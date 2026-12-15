'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const bot = path.resolve(process.argv[2] || 'bot')
const endpoint = 'http://127.0.0.1:8899'
process.env.DRY_RUN = 'false'
process.env.TS_NODE_PROJECT = path.join(bot,'src','tsconfig.json')
process.env.TS_NODE_TRANSPILE_ONLY = 'true'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'local-owner-recovery-'))
process.env.TRADE_JOURNAL_DIR = path.join(scratch,'trade')
process.env.SESSION_DIR = path.join(scratch,'sessions')
fs.mkdirSync(process.env.SESSION_DIR,{recursive:true})
require(path.join(bot,'src','node_modules','ts-node','register'))
const {Connection,Keypair,SystemProgram,TransactionMessage,VersionedTransaction,SendTransactionError,Transaction} = require(path.join(bot,'src','node_modules','@solana','web3.js'))
const bs58 = require(path.join(bot,'src','node_modules','bs58'))
const {prepareTradeJournal,markTradeJournal,recordDirectPreflightRejection,listTradeJournal,reconcileTradeJournal} = require(path.join(bot,'src','tradeJournal.ts'))
const {submitCustodyTransfer} = require(path.join(bot,'src','custodySettlement.ts'))
const {listCustodyJournal} = require(path.join(bot,'src','custodyJournal.ts'))
const {reviewManualRecoveryTradeReceipts} = require(path.join(bot,'lib','manual-recovery-trade-receipts.ts'))
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms))
async function until(check,timeout=240000) {
  const end=Date.now()+timeout
  do { if(await check())return; await pause(500) } while(Date.now()<end)
  throw Error('Local validator did not reach required finalized state')
}
async function main(){
  const conn=new Connection(endpoint,'confirmed')
  assert.equal(conn.rpcEndpoint,endpoint)
  const session='isolated_local_owner_recovery'
  const payer=Keypair.generate(), destination=Keypair.generate()
  const funding=await conn.requestAirdrop(payer.publicKey,1_000_000_000)
  await until(async()=>{
    const s=(await conn.getSignatureStatuses([funding],{searchTransactionHistory:true})).value[0]
    return s?.confirmationStatus==='finalized'&&!s.err
  })
  const before=await conn.getBalance(payer.publicKey,'finalized')
  assert.equal(before,1_000_000_000)
  const context=await conn.getLatestBlockhashAndContext('confirmed')
  const valid=await conn.isBlockhashValid(context.value.blockhash,{commitment:'confirmed'})
  assert.equal(valid.value,true)
  const tx=new VersionedTransaction(new TransactionMessage({
    payerKey:payer.publicKey,recentBlockhash:context.value.blockhash,
    instructions:[SystemProgram.transfer({fromPubkey:payer.publicKey,toPubkey:destination.publicKey,lamports:2_000_000_000})]
  }).compileToV0Message())
  tx.sign([payer])
  const signature=bs58.encode(Buffer.from(tx.signatures[0]))
  prepareTradeJournal(tx,signature,'swap',session)
  let rejection
  try {
    await conn.sendRawTransaction(tx.serialize(),{skipPreflight:false,preflightCommitment:'confirmed',maxRetries:0})
  } catch(error) { rejection=error }
  assert(rejection instanceof SendTransactionError,'Expected genuine validator preflight rejection')
  markTradeJournal(signature,'unknown',session,'Local RPC preflight rejected')
  const observedSlot=Math.max(context.context.slot,valid.context.slot)
  recordDirectPreflightRejection(tx,signature,rejection,observedSlot,context.value.lastValidBlockHeight,session)
  assert(listTradeJournal(session)[0].preflightRejection,'Exact preflight evidence not persisted')
  assert.equal((await reviewManualRecoveryTradeReceipts(conn,session)).allowed,false)
  console.log('REAL_PREFLIGHT_REJECTION_VERIFIED; OWNER_WITHDRAWAL_BLOCKED_WHILE_HASH_VALID')
  await until(async()=>{
    const height=await conn.getBlockHeight('finalized')
    return height>context.value.lastValidBlockHeight+150
  })
  const outcome=await reviewManualRecoveryTradeReceipts(conn,session)
  assert.equal(outcome.allowed,true)
  assert.equal(listTradeJournal(session)[0].state,'unknown')
  assert.equal((await reconcileTradeJournal(conn,session)).unresolved,1)
  const after=await conn.getBalance(payer.publicKey,'finalized')
  assert.equal(after,before)
  assert.equal(await conn.getBalance(destination.publicKey,'finalized'),0)
  assert.equal((await conn.getSignatureStatuses([signature],{searchTransactionHistory:true})).value[0],null)
  // Actual locally finalized custody transfer after the verified owner-only
  // recovery gate. No swap, new trade, or mainnet broadcast is permitted.
  const recoverable = 400_000_000
  const recoveryTx = new Transaction().add(SystemProgram.transfer({
    fromPubkey: payer.publicKey, toPubkey: destination.publicKey, lamports: recoverable
  }))
  const custodySig = await submitCustodyTransfer(conn,recoveryTx,payer,[],{
    sessionId:session,purpose:'owner-recovery'
  })
  const paid=(await conn.getSignatureStatuses([custodySig],{searchTransactionHistory:true})).value[0]
  assert.equal(paid?.confirmationStatus,'finalized')
  assert.equal(paid?.err,null)
  assert.equal(await conn.getBalance(destination.publicKey,'finalized'),recoverable)
  const afterRecovery=await conn.getBalance(payer.publicKey,'finalized')
  assert(afterRecovery<before-recoverable && afterRecovery>0)
  const journals=listCustodyJournal(session)
  assert(journals.some(item=>item.signature===custodySig&&item.state==='confirmed'))
  assert.equal(listTradeJournal(session)[0].state,'unknown')
  console.log('REAL_OWNER_PREFLIGHT_FUNDED_CUSTODY_PASS='+JSON.stringify({
    receipt:custodySig, recoveredLamports:recoverable,
    sourceBeforeLamports:before, sourceAfterLamports:afterRecovery,
    payeeBalanceLamports:await conn.getBalance(destination.publicKey,'finalized'),
    originalTradeJournalStillUnknown:true,mainnetTransactions:0
  }))
  console.log('REAL_OWNER_PREFLIGHT_RECOVERY_GATE_PASS='+JSON.stringify({
    rpc:endpoint,signature,preflightRejected:true,allowedAfterExpiry:true,
    tradingJournalStillUnknown:true,localBalanceBefore:before,localBalanceAfter:after,
    mainnetTransactions:0,withdrawalBroadcast:false
  }))
}
main().catch(error=>{console.error(error);process.exitCode=1}).finally(()=>fs.rmSync(scratch,{recursive:true,force:true}))

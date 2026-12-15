'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const bot=path.resolve(process.argv[2]||'bot'),rpc='http://127.0.0.1:8899'
if(process.env.RPC_URL && process.env.RPC_URL!==rpc)throw Error('LOCAL_ONLY_RPC_REQUIRED')
process.env.TS_NODE_PROJECT=path.join(bot,'src','tsconfig.json')
process.env.TS_NODE_TRANSPILE_ONLY='true'
process.env.DRY_RUN='false'
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'local-finalized-failure-'))
process.env.TRADE_JOURNAL_DIR=path.join(scratch,'trades')
process.env.SESSION_DIR=path.join(scratch,'sessions')
fs.mkdirSync(process.env.SESSION_DIR,{recursive:true})
require(path.join(bot,'src','node_modules','ts-node','register'))
const {Connection,Keypair,SystemProgram,Transaction,TransactionMessage,VersionedTransaction}=require(path.join(bot,'src','node_modules','@solana','web3.js'))
const bs58=require(path.join(bot,'src','node_modules','bs58'))
const {prepareTradeJournal,markTradeJournal,reconcileTradeJournal,listTradeJournal}=require(path.join(bot,'src','tradeJournal.ts'))
const {reviewManualRecoveryTradeReceipts}=require(path.join(bot,'lib','manual-recovery-trade-receipts.ts'))
const {submitCustodyTransfer}=require(path.join(bot,'src','custodySettlement.ts'))
const {listCustodyJournal}=require(path.join(bot,'src','custodyJournal.ts'))
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(fn,timeout=90000){
  const end=Date.now()+timeout
  do{const result=await fn();if(result)return result;await delay(300)}while(Date.now()<end)
  throw Error('LOCAL_FINALIZED_SIGNATURE_TIMEOUT')
}
async function main(){
  const conn=new Connection(rpc,'confirmed')
  assert.equal(conn.rpcEndpoint,rpc)
  const session='local_finalized_failure_recovery',payer=Keypair.generate(),payee=Keypair.generate()
  const funding=await conn.requestAirdrop(payer.publicKey,1_000_000_000)
  await until(async()=>{
    const s=(await conn.getSignatureStatuses([funding],{searchTransactionHistory:true})).value[0]
    return s?.confirmationStatus==='finalized'&&!s.err
  })
  assert.equal(await conn.getBalance(payer.publicKey,'finalized'),1_000_000_000)
  const hash=await conn.getLatestBlockhash('confirmed')
  const tx=new VersionedTransaction(new TransactionMessage({
    payerKey:payer.publicKey,recentBlockhash:hash.blockhash,
    instructions:[SystemProgram.transfer({fromPubkey:payer.publicKey,toPubkey:payee.publicKey,lamports:2_000_000_000})]
  }).compileToV0Message())
  tx.sign([payer])
  const signature=bs58.encode(Buffer.from(tx.signatures[0]))
  prepareTradeJournal(tx,signature,'swap',session)
  let sendError
  try{
    const ack=await conn.sendRawTransaction(tx.serialize(),{
      skipPreflight:true,preflightCommitment:'confirmed',maxRetries:0
    })
    assert.equal(ack,signature,'BAD_ACK_SIGNATURE')
    markTradeJournal(signature,'submitted',session,'RPC accepted test failure transaction')
  }catch(error){
    sendError=String(error?.message||error)
    markTradeJournal(signature,'unknown',session,sendError)
  }
  const failed=await until(async()=>{
    const status=(await conn.getSignatureStatuses([signature],{searchTransactionHistory:true})).value[0]
    if(status?.confirmationStatus!=='finalized')return false
    assert(status.err,'Expected real program error, not a successful economic transfer')
    return status
  })
  assert.equal(await conn.getBalance(payee.publicKey,'finalized'),0)
  const reconciled=await reconcileTradeJournal(conn,session)
  assert.equal(reconciled.unresolved,0)
  assert.equal(reconciled.failed,1)
  assert.equal((await reviewManualRecoveryTradeReceipts(conn,session)).allowed,true)
  assert.equal(listTradeJournal(session)[0].state,'failed')
  const before=await conn.getBalance(payer.publicKey,'finalized')
  const amount=400_000_000
  const recoverTx=new Transaction().add(SystemProgram.transfer({
    fromPubkey:payer.publicKey,toPubkey:payee.publicKey,lamports:amount
  }))
  const settlement=await submitCustodyTransfer(conn,recoverTx,payer,[],{sessionId:session,purpose:'owner-recovery'})
  assert.equal(await conn.getBalance(payee.publicKey,'finalized'),amount)
  assert(listCustodyJournal(session).some(row=>row.signature===settlement&&row.state==='confirmed'))
  assert.equal(listTradeJournal(session)[0].state,'failed')
  const after=await conn.getBalance(payer.publicKey,'finalized')
  assert(after<before-amount && after>0)
  console.log('REAL_FINALIZED_FAILED_TRADE_OWNER_RECOVERY_PASS='+JSON.stringify({
    tradeSignature:signature,failedError:failed.err,receiptSignature:settlement,
    tradingReceiptState:'failed',recoveredLamports:amount,
    payeeBalanceLamports:amount,sourceBeforeLamports:before,
    sourceAfterLamports:after,rpc,mainnetTransactions:0,
    oldTradeRebroadcast:false
  }))
}
main().catch(e=>{console.error('FINALIZED_REJECTION_RECOVERY_FAILURE='+String(e?.stack||e));process.exitCode=1}).finally(()=>fs.rmSync(scratch,{recursive:true,force:true}))

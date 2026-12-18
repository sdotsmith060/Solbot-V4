'use strict';
// One-shot authorized QA trade, not a trading strategy. No repeat or blind resend.
// The only wallet secret source is GitHub Actions; no key data is logged/saved.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const readline=require('node:readline'),{performance}=require('node:perf_hooks');
const {createRequire}=require('node:module');
const must=(v,s)=>{if(!v)throw Error(s)};
must(process.env.GITHUB_EVENT_NAME==='workflow_dispatch','MANUAL_DISPATCH_ONLY');
must(process.env.RAYDIUM_FUNDED_APPROVAL==='ONE_NEW_CPMM_BUY_SELL_0_001_SOL','EXPLICIT_APPROVAL_REQUIRED');
must(process.env.JITO_ENABLED==='false'&&process.env.DRY_RUN==='false','WRONG_TRADE_MODE');
const url=process.env.RPC_URL||'';
must(new URL(url).hostname==='mainnet.helius-rpc.com','HELIUS_MAINNET_REQUIRED');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,Transaction,SystemProgram}=req('@solana/web3.js');
const {createCloseAccountInstruction,TOKEN_PROGRAM_ID}=req('@solana/spl-token');
const bs58=req('bs58');
const RaydiumSwap=require(path.join(process.cwd(),'bot/src/RaydiumSwap.ts')).default;
const RPC=new Connection(url,'confirmed');
const MASTER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const CPMM='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const WSOL='So11111111111111111111111111111111111111112';
const BUY=0.001;const MAX_WAIT_MS=85000;const MIN_SOL_LAMPORTS=80000000;
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
must(raw.length===64,'EXISTING_GITHUB_TEST_KEY_MISSING');
const signer=Keypair.fromSecretKey(new Uint8Array(raw));
raw.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
must(signer.publicKey.toBase58()===MASTER,'QA_WALLET_ID_MISMATCH');
const adapter=new RaydiumSwap(url,bs58.encode(signer.secretKey));
adapter.connection=RPC;
const report={runId:process.env.GITHUB_RUN_ID,startedUtc:new Date().toISOString(),
  wallet:MASTER,buySol:BUY,mode:'real-mainnet-single-new-pool',
  maxWaitSeconds:MAX_WAIT_MS/1000,transactions:[],fundsBroadcast:false,
  closeAttempted:false,firstBuyerRankVerified:false,realizedProfitKnown:false,
  safeguards:'single buy/sell, no blind retries, classic SPL, revoked mint and freeze, 2 SOL liquidity'};
fs.mkdirSync('results',{recursive:true});
const jsonPath='results/raydium-funded-one-shot-result.json';
function safe(e){return String(e?.message||e).replace(/https?:\/\/[^\s]+/gi,'[RPC_URL]').slice(0,350)}
function note(event,payload={}){
 report.lastEvent=event;report.updatedUtc=new Date().toISOString();
 fs.writeFileSync(jsonPath,JSON.stringify(report,null,2),{mode:0o600});
 console.log('CPMM_ONE_SHOT='+JSON.stringify({event,utc:report.updatedUtc,...payload}));
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function limited(label,fun,ms=12500){
 let timer;try{return await Promise.race([fun(),new Promise((_,rej)=>{
  timer=setTimeout(()=>rej(Error('TIMEOUT_'+label)),ms)})])}finally{clearTimeout(timer)}
}
async function confirmed(signature,ms=18000){
 const start=Date.now();
 while(Date.now()-start<ms){
  const value=(await limited('sig',()=>RPC.getSignatureStatuses([signature],{
    searchTransactionHistory:true}),8000)).value[0];
  if(value?.err)return {state:'FAILED',slot:value.slot,error:value.err};
  if(value && (value.confirmationStatus==='confirmed'||value.confirmationStatus==='finalized'))
    return {state:'LANDED',slot:value.slot};
  await sleep(450);
 }
 return {state:'UNKNOWN'};
}
async function sendOnce(tx,kind){
 must(tx.message.staticAccountKeys[0].equals(signer.publicKey),'PAYER_MISMATCH');
 const sig=bs58.encode(tx.signatures[0]);
 must(tx.signatures[0].some(b=>b!==0),'NOT_SIGNED');
 const body=tx.serialize();must(body.length<=1232,'TX_OVER_PACKET_SIZE');
 const row={kind,signature:sig,submittedAtUtc:new Date().toISOString()};
 report.transactions.push(row);note('SIGNED_BEFORE_BROADCAST',{kind,signature:sig});
 try{
  const got=await limited('send',()=>RPC.sendRawTransaction(body,{skipPreflight:false,
    preflightCommitment:'confirmed',maxRetries:0}),10000);
  must(got===sig,'SIGNATURE_MISMATCH');
  report.fundsBroadcast=true;
 }catch(e){
  row.submissionError=safe(e);
  note('SUBMISSION_UNCERTAIN',{kind,signature:sig,error:row.submissionError});
 }
 try{Object.assign(row,await confirmed(sig));}
 catch(e){row.state='UNKNOWN';row.reconcileError=safe(e)}
 note('TX_STATUS',{kind,signature:sig,state:row.state,slot:row.slot});
 return row;
}
async function balances(mint){
 const rows=(await limited('tokenAccounts',()=>RPC.getParsedTokenAccountsByOwner(
   signer.publicKey,{mint:new PublicKey(mint)},'confirmed'),10000)).value;
 const sum=rows.reduce((n,r)=>n+BigInt(r.account.data.parsed.info.tokenAmount.amount),0n);
 const decimals=rows[0]?.account.data.parsed.info.tokenAmount.decimals;
 return {units:sum,decimals,rows};
}
async function checkPool(signal){
 must(signal.program===CPMM&&signal.baseMint&&signal.solVault,'NOT_CPMM_SOL_POOL');
 const accounts=await limited('poolData',()=>RPC.getMultipleAccountsInfo([
  new PublicKey(signal.pool),new PublicKey(signal.baseMint),
  new PublicKey(signal.solVault)],'confirmed'),11000);
 must(accounts.every(Boolean),'NEW_POOL_NOT_CONFIRMED_YET');
 must(accounts[0].owner.toBase58()===CPMM,'POOL_OWNER_INVALID');
 must(accounts[1].owner.equals(TOKEN_PROGRAM_ID),'TOKEN2022_NOT_IN_SCOPE');
 must(accounts[2].owner.equals(TOKEN_PROGRAM_ID),'VAULT_NOT_CLASSIC_SPL');
 const mintInfo=await limited('mintData',()=>RPC.getParsedAccountInfo(
  new PublicKey(signal.baseMint),'confirmed'),9000);
 const m=mintInfo.value?.data?.parsed?.info;
 must(m&&m.mintAuthority===null&&m.freezeAuthority===null,'MINT_OR_FREEZE_AUTHORITY_ACTIVE');
 must(Number.isInteger(m.decimals)&&m.decimals>=0&&m.decimals<=9,'TOKEN_DECIMALS_INVALID');
 const sol=await limited('vaultBalance',()=>RPC.getTokenAccountBalance(
  new PublicKey(signal.solVault),'confirmed'),9000);
 must(BigInt(sol.value.amount)>=2000000000n,'POOL_UNDER_2_SOL');
 return {pool:signal.pool,mint:signal.baseMint,creationSlot:signal.slot,
  creationSignature:signal.signature,decimals:m.decimals,solVault:signal.solVault,
  liquiditySolLamports:sol.value.amount};
}
async function observe(){
 const child=spawn('python3',['-u','qa-home/qa/raydium-cpmm-live-signal-2026-12-18.py'],
  {stdio:['ignore','pipe','pipe'],env:{...process.env}});
 const iter=readline.createInterface({input:child.stdout});
 const deadline=Date.now()+MAX_WAIT_MS;let count=0;
 const kill=()=>{if(child.exitCode===null)child.kill('SIGTERM')};
 const timeout=setTimeout(kill,MAX_WAIT_MS+1000);
 try{
  for await(const line of iter){
   if(Date.now()>deadline)break;
   if(!line.startsWith('CPMM_POOL_SIGNAL='))continue;
   count++;
   let signal;try{signal=JSON.parse(line.slice(17))}catch{continue}
   note('NEW_POOL_DETECTED',{pool:signal.pool,slot:signal.slot});
   try{
    const pool=await checkPool(signal);
    pool.signalObservedMs=signal.seenAtUnixMs;
    note('NEW_POOL_ELIGIBLE',{pool:pool.pool,liquidity:pool.liquiditySolLamports});
    return pool;
   }catch(e){note('POOL_REJECTED',{pool:signal.pool,why:safe(e)})}
   if(count>=8)break;
  }
  return null;
 }finally{clearTimeout(timeout);kill();iter.close();note('COLLECTOR_DONE',{candidates:count})}
}
async function signedSwap(direction,amount,pool){
 const t0=performance.now();
 const tx=await limited('productionBuilder',()=>adapter.buildTx(
   direction,amount,pool.mint,{id:pool.pool,type:'CPMM'},'CPMM',0.05),16000);
 note('PRODUCTION_SIGNED_'+direction.toUpperCase(),{buildMs:+(performance.now()-t0).toFixed(1)});
 return sendOnce(tx,direction.toUpperCase());
}
async function closeCreatedAta(mint){
 const state=await balances(mint);
 if(state.units!==0n || state.rows.length!==1)return;
 const account=state.rows[0];
 const bh=await RPC.getLatestBlockhash('confirmed');
 const tx=new Transaction({feePayer:signer.publicKey,recentBlockhash:bh.blockhash})
  .add(createCloseAccountInstruction(account.pubkey,signer.publicKey,signer.publicKey));
 tx.sign(signer);report.closeAttempted=true;
 await sendOnce(tx,'CLOSE_EMPTY_TOKEN_ACCOUNT');
}
// Verify absolute same-pool buyer ordering from confirmed block transaction indices.
// Refuse to claim first rank when any relevant historical window is incomplete.
async function verifyRank(pool,buy){
 const gap=buy.slot-pool.creationSlot;
 if(gap<0 || gap>12)return {verified:false,reason:'OUTSIDE_12_SLOT_RANK_WINDOW',gap};
 const list=await limited('earlyPoolHistory',()=>RPC.getSignaturesForAddress(
  new PublicKey(pool.pool),{limit:250},'confirmed'),11000);
 if(!list.length || (list.length===250 && list.at(-1).slot>pool.creationSlot))
  return {verified:false,reason:'EARLY_SIGNATURES_TRUNCATED',gap};
 const first=list.filter(x=>x.err===null && x.slot>=pool.creationSlot && x.slot<=buy.slot);
 if(first.length>55)return {verified:false,reason:'EARLY_TRANSACTION_SAMPLE_TOO_LARGE',count:first.length};
 const positions=new Map();
 for(const slot of [...new Set(first.map(x=>x.slot))]){
  const block=await limited('blockSignatures',()=>RPC.getBlock(slot,{
   commitment:'confirmed',transactionDetails:'signatures',maxSupportedTransactionVersion:1,rewards:false
  }),9000);
  if(!block?.signatures)return {verified:false,reason:'BLOCK_SIGNATURES_MISSING',slot};
  positions.set(slot,block.signatures);
 }
 const buys=[];
 for(const history of first){
  const ix=positions.get(history.slot).indexOf(history.signature);
  if(ix<0)return {verified:false,reason:'BLOCK_TX_ORDER_UNAVAILABLE',slot:history.slot};
  const tx=await limited('tradeTransaction',()=>RPC.getTransaction(history.signature,{
   commitment:'confirmed',maxSupportedTransactionVersion:1
  }),8500);
  if(!tx || tx.meta?.err)return {verified:false,reason:'EARLY_TRANSACTION_MISSING',slot:history.slot};
  const keys=[...(tx.transaction.message.staticAccountKeys||[]),
   ...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])].map(String);
  const ins=[...tx.transaction.message.compiledInstructions||[]];
  for(const group of tx.meta.innerInstructions||[])ins.push(...group.instructions);
  const programMatch=ins.some(v=>{
   if(keys[v.programIdIndex]!==CPMM || keys[v.accountKeyIndexes?.[3]]!==pool.pool)return false;
   const b=Buffer.from(v.data||[]);return b.subarray(0,8).equals(Buffer.from([143,190,90,218,196,30,51,222]))||
     b.subarray(0,8).equals(Buffer.from([55,217,98,86,163,74,180,173]));
  });
  if(!programMatch)continue;
  function solAmount(k){
   const item=(tx.meta[k]||[]).find(v=>keys[v.accountIndex]===pool.solVault);
   return item?BigInt(item.uiTokenAmount.amount):null;
  }
  const before=solAmount('preTokenBalances'),after=solAmount('postTokenBalances');
  if(before!==null && after!==null && after>before)buys.push({
   slot:history.slot,blockIndex:ix,signature:history.signature
  });
 }
 buys.sort((a,b)=>a.slot-b.slot||a.blockIndex-b.blockIndex);
 const i=buys.findIndex(x=>x.signature===buy.signature);
 if(i===-1)return {verified:false,reason:'OWN_BUY_NOT_CLASSIFIED'};
 return {verified:true,rank:i+1,totalBuysBeforeOrAtOwnSlot:buys.length,
   creationSlot:pool.creationSlot,buySlot:buy.slot,firstBuy:buys[0],
   ownBlockIndex:buys[i].blockIndex};
}
async function main(){
 note('START');
 const initial=await limited('startingBalance',()=>RPC.getBalance(signer.publicKey,'finalized'),10000);
 must(initial>=MIN_SOL_LAMPORTS,'LOW_TEST_WALLET_BALANCE');
 report.startLamports=initial;
 must(process.env.PUBLICNODE_TOKEN?.length>8,'PUBLICNODE_STREAM_CREDENTIAL_MISSING');
 const pool=await observe();
 if(!pool){report.status='NO_NEW_ELIGIBLE_POOL_IN_WINDOW';return}
 report.pool=pool;
 const before=await balances(pool.mint);
 must(before.units===0n,'WALLET_ALREADY_HOLDS_THIS_TOKEN');
 const buy=await signedSwap('buy',BUY,pool);
 report.buy=buy;
 if(buy.state!=='LANDED'){report.status='BUY_UNCONFIRMED_NO_AUTOMATIC_RETRY';return}
 report.buyCreationGapSlots=buy.slot-pool.creationSlot;
 // Perform ranking only after the purchase is confirmed. Never block the exit
 // because a read-only ranking query failed.
 try{report.rank=await verifyRank(pool,buy);report.firstBuyerRankVerified=report.rank.verified;
  note('FIRST_BUYER_RANK_EVIDENCE',report.rank)}
 catch(e){report.rank={verified:false,reason:'CHAIN_RANK_LOOKUP_FAILED',error:safe(e)};
  note('RANK_UNVERIFIED',report.rank)}
 await sleep(4500);
 const acquired=await balances(pool.mint);
 must(acquired.units>0n&&Number.isInteger(acquired.decimals),'BUY_RECEIPT_WITHOUT_TOKENS');
 const amount=Number(acquired.units)/10**acquired.decimals;
 must(Number.isSafeInteger(Number(acquired.units))&&amount>0,'TOKEN_AMOUNT_PRECISION_UNSAFE');
 const sell=await signedSwap('sell',amount,pool);
 report.sell=sell;
 if(sell.state!=='LANDED'){report.status='SELL_UNCONFIRMED_RECOVERY_REQUIRED';return}
 const after=await balances(pool.mint);
 report.remainingUnits=after.units.toString();
 if(after.units===0n && before.rows.length===0)await closeCreatedAta(pool.mint);
 const end=await limited('finalBalance',()=>RPC.getBalance(signer.publicKey,'finalized'),10000);
 report.endLamports=end;
 report.netLamports=end-initial;
 report.profitSol=report.netLamports/1e9;
 report.profitable=report.netLamports>0;
 // The direct builder does not collect the application's ordinary 0.5% fee.
 // Do not represent that hypothetical fee as a charge or realized payment.
 const hypotheticalBuyFee=5000;
 const impliedRecoveredLamports=Math.max(0,1_000_000+report.netLamports);
 const hypotheticalSellFee=Math.ceil(impliedRecoveredLamports*0.005);
 report.uncollectedAppFeeEstimateLamports=hypotheticalBuyFee+hypotheticalSellFee;
 report.netAfterEstimatedAppFeeLamports=report.netLamports-report.uncollectedAppFeeEstimateLamports;
 report.netAfterEstimatedAppFeeSol=report.netAfterEstimatedAppFeeLamports/1e9;
 report.realizedProfitKnown=after.units===0n;
 report.status=report.realizedProfitKnown?'ROUND_TRIP_VERIFIED':'TOKEN_DUST_REMAINS';
}
main().catch(e=>{report.status='FAILED_OR_UNCERTAIN';report.error=safe(e);note('ERROR',{error:report.error})})
.finally(()=>{
 note('FINAL',{status:report.status,buy:report.buy?.signature||null,
   sell:report.sell?.signature||null,netLamports:report.netLamports??null,
   profitSol:report.profitSol??null});
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '### Raydium one-shot mainnet QA\n\n'+
  'Status: '+report.status+'; buy: '+(report.buy?.signature||'none')+
  '; sell: '+(report.sell?.signature||'none')+
  '; net SOL: '+(report.profitSol??'unknown')+
  '. This run does not establish exact first-buyer rank.\n');
 if(report.status!=='ROUND_TRIP_VERIFIED')process.exitCode=2;
});

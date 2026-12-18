'use strict';
// Manual-only, one newly initialized SOL-quoted Raydium CPMM pool.
// Uses existing production RaydiumSwap.swap() (journaling + one send).
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const {spawn}=require('node:child_process'),{createRequire}=require('node:module');
const {performance}=require('node:perf_hooks');
function requireTrue(x,message){if(!x)throw Error(message)}
requireTrue(process.env.GITHUB_EVENT_NAME==='workflow_dispatch','MANUAL_RUN_REQUIRED');
requireTrue(process.env.RAYDIUM_ONE_SHOT_APPROVAL==='AUTHORIZE_SINGLE_0_001_SOL_CPMM_BUY_SELL','EXPLICIT_APPROVAL_REQUIRED');
requireTrue(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false','REAL_DIRECT_CPMM_MODE_REQUIRED');
const rpc=process.env.RPC_URL||'';
requireTrue(rpc&&new URL(rpc).hostname==='mainnet.helius-rpc.com','REQUIRE_EXISTING_HELIUS_RPC_URL_2');
requireTrue((process.env.PUBLICNODE_TOKEN||'').length>8,'EXISTING_YELLOWSTONE_TOKEN_REQUIRED');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
const tmp=process.env.RUNNER_TEMP||'/tmp';
process.env.TRADE_JOURNAL_DIR=path.join(tmp,'raydium-one-shot-trade-journal-'+process.env.GITHUB_RUN_ID);
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID}=req('@solana/spl-token');
const bs58=req('bs58');
const RaydiumSwap=require(path.join(process.cwd(),'bot/src/RaydiumSwap.ts')).default;
const WALLET='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const CPMM='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const WSOL='So11111111111111111111111111111111111111112';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
requireTrue(raw.length===64,'EXISTING_GITHUB_QA_WALLET_SECRET_MISSING');
const kp=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
requireTrue(kp.publicKey.toBase58()===WALLET,'WRONG_GITHUB_SIGNER');
const conn=new Connection(rpc,'confirmed');
const engine=new RaydiumSwap(rpc,bs58.encode(kp.secretKey));engine.connection=conn;
const out='results/raydium-real-one-shot-report.json';
fs.mkdirSync('results',{recursive:true});
const report={runId:process.env.GITHUB_RUN_ID,venue:'Raydium CPMM',
 realMainnet:true,manuallyAuthorized:true,maxBuySol:0.001,
 sourceWallet:WALLET,txs:[],firstBuyerRankProven:false,
 realizedProfitProven:false,walletKeySaved:false,status:'STARTED'};
function clean(e){return String(e?.message||e).replace(/https?:\/\/\S+/gi,'[RPC_REDACTED]').slice(0,280)}
function event(name,details={}){
 report.lastEvent=name;report.lastEventUtc=new Date().toISOString();
 fs.writeFileSync(out,JSON.stringify(report,null,2),{mode:0o600});
 console.log('RAYDIUM_FUNDED_EVENT='+JSON.stringify({name,...details}));
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function capped(name,fn,ms=9000){
 let timeout;try{return await Promise.race([fn(),new Promise((_,reject)=>{
  timeout=setTimeout(()=>reject(Error('TIMEOUT_'+name)),ms)})]);}finally{clearTimeout(timeout)}
}
async function token(mint){
 const a=await capped('TOKEN_BALANCE',()=>conn.getParsedTokenAccountsByOwner(kp.publicKey,
 {mint:new PublicKey(mint)},'confirmed'),9000);
 const units=a.value.reduce((v,r)=>v+BigInt(r.account.data.parsed.info.tokenAmount.amount),0n);
 return {units,decimals:a.value[0]?.account.data.parsed.info.tokenAmount.decimals};
}
async function validate(s){
 requireTrue(s.program===CPMM,'NOT_CPMM');
 const pool=new PublicKey(s.pool),mint=new PublicKey(s.baseMint),vault=new PublicKey(s.solVault);
 const a=await capped('POOL_ACCOUNTS',()=>conn.getMultipleAccountsInfo([pool,mint,vault],'confirmed'),8000);
 requireTrue(a.every(Boolean)&&a[0].owner.toBase58()===CPMM,'POOL_UNAVAILABLE_OR_NOT_CPMM');
 requireTrue(a[1].owner.equals(TOKEN_PROGRAM_ID)&&a[2].owner.equals(TOKEN_PROGRAM_ID),'SPL_TOKEN_REQUIRED');
 const parsed=await capped('MINT_INFO',()=>conn.getParsedAccountInfo(mint,'confirmed'),8000);
 const data=parsed.value?.data?.parsed?.info;
 requireTrue(data&&data.isInitialized&&data.mintAuthority===null&&data.freezeAuthority===null,'TOKEN_AUTHORITIES_NOT_REVOKED');
 const quote=await capped('SOL_VAULT_INFO',()=>conn.getParsedAccountInfo(vault,'confirmed'),8000);
 requireTrue(quote.value?.data?.parsed?.info?.mint===WSOL,'WRONG_SOL_QUOTE_VAULT');
 const balance=await capped('QUOTE_LIQUIDITY',()=>conn.getTokenAccountBalance(vault,'confirmed'),8000);
 requireTrue(BigInt(balance.value.amount)>=2000000000n,'LESS_THAN_TWO_SOL_LIQUIDITY');
 return {pool:s.pool,mint:s.baseMint,creationSlot:s.slot,creationSignature:s.signature,
   solLiquidityLamports:balance.value.amount,observedAtMs:s.seenAtUnixMs};
}
async function discover(){
 const py=spawn('python3',['-u','qa-home/qa/raydium-cpmm-live-signal-2026-12-18.py'],
 {env:process.env,stdio:['ignore','pipe','pipe']});
 const stream=readline.createInterface({input:py.stdout});
 const timer=setTimeout(()=>py.kill('SIGTERM'),75000);
 let candidates=0;
 try{
  for await(const line of stream){
   if(!line.startsWith('CPMM_POOL_SIGNAL='))continue;
   candidates++;
   let signal;try{signal=JSON.parse(line.slice('CPMM_POOL_SIGNAL='.length))}catch{continue}
   event('LIVE_POOL_SEEN',{pool:signal.pool,creationSlot:signal.slot});
   try{return await validate(signal)}
   catch(e){event('REJECTED_POOL',{pool:signal.pool,reason:clean(e)})}
   if(candidates>=5)break;
  }return null;
 }finally{clearTimeout(timer);py.kill('SIGTERM');stream.close();
   event('DISCOVERY_FINISHED',{candidateCount:candidates})}
}
async function oneSwap(direction,amount,market){
 const started=performance.now();
 // Uses real production swap journal and signed-only-once submitter.
 const signature=await capped('PRODUCTION_'+direction,()=>engine.swap(direction,amount,
   market.mint,{id:market.pool,type:'CPMM'},'CPMM',0.05),50000);
 requireTrue(typeof signature==='string'&&signature.length>60,'MISSING_SIGNATURE');
 let data=null;
 for(let attempt=0;attempt<6;attempt++){
   data=await capped('CHAIN_RECEIPT',()=>conn.getParsedTransaction(signature,{
    commitment:'confirmed',maxSupportedTransactionVersion:0}),9000);
   if(data)break;
   await sleep(500);
 }
 requireTrue(data?.meta?.err===null,'CONFIRMED_SWAP_RECEIPT_NOT_VERIFIED');
 const row={direction,signature,slot:data.slot,elapsedMs:Math.round(performance.now()-started),
   networkFeeLamports:data.meta.fee};
 report.txs.push(row);event('REAL_SWAP_VERIFIED',row);return row;
}
async function run(){
 event('START');
 const [start,last]=await Promise.all([
  capped('START_SOL',()=>conn.getBalance(kp.publicKey,'finalized'),9000),
  capped('START_HISTORY',()=>conn.getSignaturesForAddress(kp.publicKey,{limit:1},'confirmed'),9000)]);
 requireTrue(start>=80000000,'QA_WALLET_SOL_RESERVE_TOO_LOW');
 report.startLamports=start;report.initialWalletTx=last[0]?.signature||null;
 const market=await discover();
 if(!market){report.status='NO_ELIGIBLE_NEW_POOL_WITHIN_75_SECONDS';return}
 report.market=market;event('FRESH_POOL_VALIDATED',{pool:market.pool});
 requireTrue((await token(market.mint)).units===0n,'QA_WALLET_ALREADY_HOLDS_MINT');
 const recent=await capped('WALLET_RACE_CHECK',()=>conn.getSignaturesForAddress(kp.publicKey,{limit:1},'confirmed'),8000);
 requireTrue((recent[0]?.signature||null)===report.initialWalletTx,'QA_WALLET_CHANGED_STOP');
 const buy=await oneSwap('buy',0.001,market);report.buy=buy;
 report.buySlotGap=buy.slot-market.creationSlot;
 await sleep(5000);
 const acquired=await token(market.mint);
 requireTrue(acquired.units>0n,'BOUGHT_TOKEN_BALANCE_UNAVAILABLE');
 requireTrue(acquired.units<=BigInt(Number.MAX_SAFE_INTEGER),'TOKEN_AMOUNT_TOO_LARGE_TO_REPRESENT');
 const sellQuantity=Number(acquired.units)/10**acquired.decimals;
 requireTrue(Number.isFinite(sellQuantity)&&sellQuantity>0,'INVALID_SELL_AMOUNT');
 report.sell=await oneSwap('sell',sellQuantity,market);
 const remaining=await token(market.mint);
 report.remainingTokenUnits=remaining.units.toString();
 report.endLamports=await capped('END_SOL',()=>conn.getBalance(kp.publicKey,'finalized'),9000);
 report.walletNetLamports=report.endLamports-start;
 report.walletNetSol=report.walletNetLamports/1e9;
 report.realizedProfitProven=remaining.units===0n;
 report.estimatedUncollectedAppFeesLamports=10000;
 report.netAfterEstimatedAppFeesLamports=report.walletNetLamports-10000;
 report.status=report.realizedProfitProven?'ROUND_TRIP_COMPLETE':'REMAINING_TOKENS_NOT_RECONCILED';
}
run().catch(e=>{report.status='UNCONFIRMED_OR_FAILED_NO_AUTOMATIC_RETRY';report.error=clean(e);
 event('ERROR',{reason:report.error})}).finally(()=>{
 event('FINAL',{status:report.status,buy:report.buy?.signature||null,
   sell:report.sell?.signature||null,netSol:report.walletNetSol??null,
   buyerSlotGap:report.buySlotGap??null});
 if(report.status!=='ROUND_TRIP_COMPLETE')process.exitCode=2;
});

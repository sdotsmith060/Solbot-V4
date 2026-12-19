'use strict';
// Isolated QA: read-only RPC, original production builders, never execute/send.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const base=process.cwd(), family=['CPMM','AMM','CLMM','LaunchLab','Stable','Router'];
if(process.env.PAYMENT_AUTHORIZATION!=='NONE_NO_BROADCAST'||process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false'||process.env.ADMIN_WALLET_PRIVATE_KEY)throw Error('NO_BROADCAST_REQUIRED');
const endpoint=process.env.RPC_URL_2||'',url=new URL(endpoint);
if(url.protocol!=='https:'||url.hostname!=='mainnet.helius-rpc.com'||url.username||url.password)throw Error('PINNED_READ_ONLY_RPC_REQUIRED');
process.env.RPC_URL=endpoint;process.env.RPC_URL_FALLBACK_1='';process.env.RPC_URL_FALLBACK_2='';
const req=createRequire(path.join(base,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(base,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,VersionedTransaction,PublicKey}=req('@solana/web3.js');
const bs58=req('bs58'),SPL='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
let blocked=0,rpcCalls=0;const rpcTrace=[];
const allowed=new Set(['getBalance','getSlot','getAccountInfo','getMultipleAccounts','getTokenAccountsByOwner','getTokenAccountBalance','getMint','getLatestBlockhash','isBlockhashValid','getMinimumBalanceForRentExemption','getEpochInfo','getBlockHeight','getFeeForMessage','getGenesisHash','getSignatureStatuses','simulateTransaction']);
function deny(){blocked++;throw Error('QA_NO_BROADCAST_GUARD')}
for(const n of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])Connection.prototype[n]=deny;
const rawFetch=globalThis.fetch.bind(globalThis);
async function guardedFetch(input,options={}){
  if(new URL(typeof input==='string'?input:input.url??input.href).href!==url.href)deny();
  let calls;try{const j=JSON.parse(String(options.body));calls=Array.isArray(j)?j:[j]}catch{deny()}
  if(!calls?.length||calls.some(x=>!allowed.has(x.method)))deny();
  const t=performance.now();rpcCalls++;
  try{const signal=options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(2500)]):AbortSignal.timeout(2500);
    const r=await rawFetch(input,{...options,signal});rpcTrace.push({methods:calls.map(x=>x.method),ms:+(performance.now()-t).toFixed(2),status:r.status});return r;
  }catch(e){rpcTrace.push({methods:calls.map(x=>x.method),ms:+(performance.now()-t).toFixed(2),status:'ERROR'});throw e}
}
const conn=new Connection(endpoint,{commitment:'confirmed',fetch:guardedFetch,disableRetryOnRateLimit:true});
for(const n of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])conn[n]=deny;
const RaydiumSwap=require(path.join(base,'bot/src/RaydiumSwap.ts')).default;
const {verifySignedVersionedTransaction}=require(path.join(base,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {buildVerifiedLaunchLabTrade}=require(path.join(base,'bot/src/launch/verifiedLaunchLabDirectSwap.ts'));
const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
if(key.length!==64)throw Error('QA_SIGNER_REQUIRED');
const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
if(signer.publicKey.toBase58()!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')throw Error('QA_SIGNER_MISMATCH');
const swap=new RaydiumSwap(endpoint,bs58.encode(signer.secretKey));swap.connection=conn;
const out=path.join(base,'results');fs.mkdirSync(out,{recursive:true});
const file=path.join(out,'raydium-all-market-qa.json');
const script=path.join(base,'qa-home/qa/raydium_all_market_scan.py');
const result={runId:process.env.GITHUB_RUN_ID,sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',amountSol:0.001,slippageFraction:0.01,broadcasts:0,spentLamports:0,actualRankProven:false,rows:[],archiveRaces:[],races:[],errors:[]};
const liveControls=new Map(),archiveControls=new Map(),active=new Set(),freshCount=new Map(),seen=new Set();
const started=performance.now(),deadline=started+255000;
let aborted=false;
const ns=()=>process.hrtime.bigint(), ms=(a,b)=>+(Number(a-b)/1e6).toFixed(3);
function safe(e){return String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL REDACTED]').replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g,'[LONG VALUE REDACTED]').slice(0,220)}
function emit(t,x){console.log(t+'='+JSON.stringify(x))}
function save(){result.blockedSubmissionAttempts=blocked;result.rpcCalls=rpcCalls;result.rpcTrace=rpcTrace.slice(-100);fs.writeFileSync(file,JSON.stringify(result,null,2))}
async function bounded(name,fn,t){let timer;try{return await Promise.race([fn(),new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error(name+'_TIMEOUT')),t)})])}finally{clearTimeout(timer)}}
function rowFor(e,source){const row={family:e.family,pool:e.pool,mint:e.mint,source,variant:e.variant,slot:e.slot,status:'PENDING',signature:e.signature};result.rows.push(row);return row}
const childEnv={PATH:process.env.PATH,PUBLICNODE_TOKEN:process.env.PUBLICNODE_TOKEN,RPC_URL_2:endpoint,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',PYTHONUNBUFFERED:'1'};
function feed(mode,seconds,handler){return new Promise(resolve=>{
 const child=spawn('python',['-u',script,mode,'--seconds',String(seconds)],{env:childEnv,stdio:['ignore','pipe','pipe']});
 let stderr=0;child.stderr.on('data',()=>stderr++);
 readline.createInterface({input:child.stdout}).on('line',line=>{try{handler(JSON.parse(line))}catch(e){result.errors.push(mode+'_OUTPUT_'+safe(e))}});
 child.on('error',e=>{result.errors.push(mode+'_SPAWN_'+safe(e));resolve({code:-1,stderr})});
 const timer=setTimeout(()=>child.kill('SIGTERM'),(seconds+8)*1000);
 child.on('close',code=>{clearTimeout(timer);resolve({code,stderr})});
})}
async function trial(e,source,row=rowFor(e,source)){
 const t=ns(),detected=source==='LIVE_LAUNCH'?BigInt(e.receiptNs):t;
 row.dispatchMs=ms(t,detected);
 try{
   if(!e.solPair||!e.mint)throw Error('NON_SOL_OBSERVATION_ONLY');
   if(!['CPMM','AMM','CLMM','LaunchLab'].includes(e.family))throw Error('NO_PRODUCTION_DIRECT_ADAPTER');
   if(aborted||performance.now()>deadline-10000)throw Error('TEST_BUDGET_EXHAUSTED');
   const keys=[e.pool,...e.mints].map(x=>new PublicKey(x));
   const info=await bounded('IDENTITY_READ',()=>conn.getMultipleAccountsInfoAndContext(keys,{commitment:'processed',...(source==='LIVE_LAUNCH'?{minContextSlot:e.slot}:{})}),3000);
   if(!info.value[0]||info.value[0].owner.toBase58()!==e.program)throw Error('POOL_OWNER_OR_CONTEXT_UNAVAILABLE');
   if(info.value.slice(1).some(x=>!x||x.owner.toBase58()!==SPL))throw Error('NON_CLASSIC_SPL_OBSERVATION_ONLY');
   row.identityMs=ms(ns(),t);row.identitySlot=info.context.slot;
   const buildStart=ns();
   const tx=await bounded('BUILD',async()=>{
     if(e.family==='LaunchLab')return buildVerifiedLaunchLabTrade(conn,signer,'buy',new PublicKey(e.mint),1000000n,e.pool,100);
     let p={id:e.pool};
     if(e.family==='AMM'){const sdk=await swap.getSDK();const data=await sdk.liquidity.getPoolInfoFromRpc({poolId:e.pool});p=data.poolInfo;if(!p||p.id!==e.pool)throw Error('AMM_METADATA_MISMATCH')}
     return swap.buildTx('buy',0.001,e.mint,p,e.family,0.01);
   },8500);
   row.buildMs=ms(ns(),buildStart);
   if(!(tx instanceof VersionedTransaction)||!tx.message.staticAccountKeys[0].equals(signer.publicKey))throw Error('UNEXPECTED_ENVELOPE');
   verifySignedVersionedTransaction(tx);
   if(tx.signatures.some(s=>!s.some(x=>x!==0)))throw Error('SIGNATURE_MISSING');
   if(tx.serialize().length>1232)throw Error('PACKET_TOO_LARGE');
   const acct=tx.message.staticAccountKeys.map(x=>x.toBase58());
   if(!acct.includes(e.pool)||!acct.includes(e.program))throw Error('POOL_OR_PROGRAM_NOT_IN_STATIC_KEYS');
   const signed=ns();row.signedNs=String(signed);row.detectionToVerifiedSignedMs=ms(signed,detected);row.under15=row.detectionToVerifiedSignedMs<15;
   row.status='SIGNED_VERIFIED';
   const context=await bounded('CONTEXT',()=>conn.getLatestBlockhashAndContext('confirmed'),3000);
   const validity=await bounded('BLOCKHASH',()=>conn.isBlockhashValid(tx.message.recentBlockhash,{commitment:'confirmed'}),3000);
   if(!validity.value)throw Error('STALE_BLOCKHASH');
   const ready=ns();row.readyNs=String(ready);row.detectionToReadyMs=ms(ready,detected);row.contextSlot=context.context.slot;row.status='SIGNED_READY';
   const simStart=ns();const sim=await bounded('SIMULATION',()=>conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'}),3000);
   row.simulationMs=ms(ns(),simStart);row.simulationSlot=sim.context.slot;row.simulationPassed=!sim.value.err;row.simulationError=sim.value.err||null;row.status=row.simulationPassed?'SIGNED_READY_SIMULATED':'SIMULATION_REFUSED';
 }catch(err){row.error=safe(err);if(row.error.endsWith('_TIMEOUT'))aborted=true;row.status=row.signedNs?'SIGNED_CHECK_FAILED':'NOT_SIGNED'}
 finally{save();emit('ALL_MARKET_ROW',row)}
}
function launch(e){
 const k=e.family+':'+e.pool+':'+e.signature;if(seen.has(k))return;seen.add(k);
 const row=rowFor(e,'LIVE_LAUNCH');
 if(!e.solPair){row.status='NON_SOL_OBSERVATION_ONLY';emit('ALL_MARKET_ROW',row);return}
 if(!['CPMM','AMM','CLMM','LaunchLab'].includes(e.family)){row.status='NO_PRODUCTION_DIRECT_ADAPTER';return}
 if(active.size||aborted||(freshCount.get(e.family)||0)>=2){row.status=active.size?'BUSY_NOT_BUILT':'TRIAL_CAP_OR_TIMEOUT';emit('ALL_MARKET_ROW',row);return}
 freshCount.set(e.family,(freshCount.get(e.family)||0)+1);
 const task=trial(e,'LIVE_LAUNCH',row).finally(()=>active.delete(task));active.add(task);
}
async function main(){
 save();
 try{const t=ns();const sdk=await bounded('SDK_WARM',()=>swap.getSDK(),5000);await bounded('WALLET_WARM',()=>sdk.account.fetchWalletTokenAccounts(),3000);result.warmMs=ms(ns(),t)}catch(e){result.errors.push('WARM_'+safe(e))}
 emit('ALL_MARKET_START',{warmMs:result.warmMs,family});
 result.liveExit=await feed('live',100,msg=>{
   if(msg.kind==='EVENT'&&msg.event.type==='LAUNCH')launch(msg.event);
   if(msg.kind==='CONTROL_SAMPLE')liveControls.set(msg.event.family,msg.event);
   if(msg.kind==='LIVE_SUMMARY'){result.live=msg;emit('ALL_MARKET_TALLY',{counts:msg.counts,controls:msg.controls,limits:msg.limits,elapsedSeconds:msg.elapsedSeconds});save()}
 });
 await Promise.all([...active]);
 result.archiveExit=await feed('archive',45,msg=>{
   if(msg.kind==='ARCHIVE_SAMPLE'&&msg.sampleKind==='CONTROL')archiveControls.set(msg.event.family,msg.event);
   if(msg.kind==='ARCHIVE_RACE'){result.archiveRaces.push(msg.race);emit('ALL_MARKET_ARCHIVE_RACE',{family:msg.race.family,pool:msg.race.pool,status:msg.race.status,creationToBuySlots:msg.race.creationToBuySlots,creation:msg.race.creation?.signature,firstBuy:msg.race.firstBuy?.signature})}
   if(msg.kind==='ARCHIVE_SUMMARY'){result.archive=msg;emit('ALL_MARKET_ARCHIVE_TALLY',{counts:msg.counts,samples:msg.samples,rpcCounts:msg.rpcCounts});save()}
 });
 for(const f of family){
   const e=liveControls.get(f)||archiveControls.get(f);
   if(!e){const row={family:f,source:'CONTROL',status:'NO_REAL_CONTROL_SAMPLE'};result.rows.push(row);emit('ALL_MARKET_ROW',row);continue}
   if(!['CPMM','AMM','CLMM','LaunchLab'].includes(f)){const row=rowFor(e,'ON_CHAIN_ACTIVITY_CONTROL');row.status='OBSERVATION_ONLY_NO_ADAPTER';emit('ALL_MARKET_ROW',row);continue}
   await trial(e,liveControls.has(f)?'LIVE_EXISTING_POOL_CONTROL':'HISTORICAL_EXISTING_POOL_CONTROL');
 }
 for(const race of result.live?.races||[]){
   const e=race.launch,b=race.firstObservedBuy,row=result.rows.find(r=>r.source==='LIVE_LAUNCH'&&r.signature===e.signature&&r.pool===e.pool);
   const r={family:e.family,pool:e.pool,creationSlot:e.slot,creationSignature:e.signature,firstObservedBuySlot:b?.slot,firstObservedBuySignature:b?.signature,firstObservedBuyDelayMs:b?ms(BigInt(b.receiptNs),BigInt(e.receiptNs)):null,actualRankProven:false,coverageGap:race.gap||Object.values(race.caps).some(Boolean),result:'NO_COMPARABLE_READY_PACKET'};
   if(b&&row?.readyNs&&!r.coverageGap){r.readyVsObservedBuyMs=ms(BigInt(row.readyNs),BigInt(b.receiptNs));r.result=r.readyVsObservedBuyMs<0?'READY_BEFORE_OBSERVED_BUY':'READY_AFTER_OBSERVED_BUY'}
   result.races.push(r);emit('ALL_MARKET_RACE',r)
 }
 const summary={families:family.map(f=>({family:f,liveTx:result.live?.counts?.[f+':TX']||0,liveLaunches:result.live?.counts?.[f+':LAUNCH']||0,liveSwaps:result.live?.counts?.[f+':SWAP']||0,rows:result.rows.filter(r=>r.family===f).map(r=>({source:r.source,status:r.status,signedMs:r.detectionToVerifiedSignedMs,readyMs:r.detectionToReadyMs,simulationPassed:r.simulationPassed,error:r.error}))})),observedRaces:result.races.length,archiveRaces:result.archiveRaces.length,under15:result.rows.filter(r=>r.under15).length,broadcasts:0,spentLamports:0,blockedSubmissionAttempts:blocked,errors:result.errors,liveExit:result.liveExit,archiveExit:result.archiveExit,actualRankProven:false,elapsedSeconds:+((performance.now()-started)/1000).toFixed(2)};
 result.summary=summary;save();emit('ALL_MARKET_SUMMARY',summary);
}
main().then(()=>process.exit(blocked?1:0)).catch(e=>{result.errors.push(safe(e));save();emit('ALL_MARKET_FATAL',safe(e));process.exit(1)});

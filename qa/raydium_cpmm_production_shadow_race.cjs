'use strict';
// Production builder benchmark only. No submission path, journal, or signed bytes on disk.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const assert=require('node:assert/strict');
const base=process.cwd();
if(process.env.PAYMENT_AUTHORIZATION!=='NONE_NO_BROADCAST'||process.env.JITO_ENABLED!=='false')throw Error('NO_BROADCAST_REQUIRED');
if(process.env.ADMIN_WALLET_PRIVATE_KEY)throw Error('ADMIN_KEY_MUST_NOT_BE_PRESENT');
const endpoint=process.env.RPC_URL||'';
const url=new URL(endpoint);
if(url.protocol!=='https:'||url.hostname!=='mainnet.helius-rpc.com'||url.username||url.password)throw Error('PINNED_READ_ONLY_RPC_REQUIRED');
process.env.RPC_URL_FALLBACK_1='';process.env.RPC_URL_FALLBACK_2='';
const req=createRequire(path.join(base,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(base,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,VersionedTransaction}=req('@solana/web3.js');
const bs58=req('bs58');
// Deny any submission through web3, independent of intent and dry-run config.
let blocked=0;const rpcTrace=[];
const allowed=new Set(['getBalance','getSlot','getAccountInfo','getMultipleAccounts','getTokenAccountsByOwner','getTokenAccountBalance','getMint','getLatestBlockhash','isBlockhashValid','getMinimumBalanceForRentExemption','getEpochInfo','getBlockHeight','getFeeForMessage','getGenesisHash','getSignatureStatuses','simulateTransaction']);
function deny(){blocked++;throw Error('QA_NO_BROADCAST_GUARD')}
for(const name of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])Connection.prototype[name]=deny;
const rawFetch=globalThis.fetch.bind(globalThis);
async function guardedFetch(input,options={}){
  if(new URL(typeof input==='string'?input:input.url??input.href).href!==url.href)deny();
  let calls;
  try{const json=JSON.parse(String(options.body));calls=Array.isArray(json)?json:[json]}catch{deny()}
  if(!calls?.length||calls.some(x=>!allowed.has(x.method)))deny();
  const t=performance.now();
  try{
    const signal=options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(4500)]):AbortSignal.timeout(4500);
    const response=await rawFetch(input,{...options,signal});
    rpcTrace.push({methods:calls.map(x=>x.method),ms:+(performance.now()-t).toFixed(2),status:response.status});
    return response;
  }catch(e){rpcTrace.push({methods:calls.map(x=>x.method),ms:+(performance.now()-t).toFixed(2),status:'ERROR'});throw e}
}
const conn=new Connection(endpoint,{commitment:'confirmed',fetch:guardedFetch,disableRetryOnRateLimit:true});
for(const name of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])conn[name]=deny;
const RaydiumSwap=require(path.join(base,'bot/src/RaydiumSwap.ts')).default;
const {verifySignedVersionedTransaction}=require(path.join(base,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
if(key.length!==64)throw Error('QA_SIGNER_REQUIRED');
const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
if(signer.publicKey.toBase58()!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')throw Error('QA_SIGNER_MISMATCH');
const swap=new RaydiumSwap(endpoint,bs58.encode(signer.secretKey));swap.connection=conn;
const out=path.join(base,'results');fs.mkdirSync(out,{recursive:true});
const script=path.join(base,'qa-home/qa/raydium_cpmm_shadow_race_feed.py');
const file=path.join(out,'raydium-cpmm-shadow-race.json');
const result={runId:process.env.GITHUB_RUN_ID,sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',maxFreshTrials:3,
  amountSol:0.001,slippageFraction:0.01,broadcasts:0,spentLamports:0,actualBotRankProven:false,
  races:[],stream:null,seed:null,control:null,errors:[]};
const seen=new Map(),buys=new Map(),workers=new Set();
let active=false,queued=0,sendDeadline=0;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const now=()=>Date.now();
function safe(e){return String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL REDACTED]').replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g,'[LONG VALUE REDACTED]').slice(0,220)}
async function bounded(label,fn,ms){let timer;try{return await Promise.race([fn(),new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error(label+'_TIMEOUT')),ms)})])}finally{clearTimeout(timer)}}
function save(){result.blockedSubmissionAttempts=blocked;result.rpcTrace=rpcTrace.slice(-100);fs.writeFileSync(file,JSON.stringify(result,null,2))}
function emit(tag,data){console.log(tag+'='+JSON.stringify(data))}
const childEnv={PATH:process.env.PATH,PUBLICNODE_TOKEN:process.env.PUBLICNODE_TOKEN,RPC_URL:endpoint,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',PYTHONUNBUFFERED:'1'};
function processFeed(mode,seconds,handler,input){
  return new Promise(resolve=>{
    const args=['-u',script,mode,'--seconds',String(seconds)];if(input)args.push('--input',input);
    const child=spawn('python',args,{env:childEnv,stdio:['ignore','pipe','pipe']});
    let stderrCount=0;
    child.stderr.on('data',()=>{stderrCount++}); // no raw stderr/credential logging
    readline.createInterface({input:child.stdout}).on('line',line=>{
      try{const e=JSON.parse(line);handler(e)}catch{if(mode==='audit'&&line.startsWith('CPMM_RACE_FINALIZED_AUDIT=')){console.log(line)}else result.errors.push(mode+'_unparseable_output')}
    });
    child.on('error',e=>{result.errors.push(mode+'_spawn_'+safe(e));resolve({code:-1,stderrCount})});
    child.on('close',code=>resolve({code,stderrCount}));
    const timer=setTimeout(()=>child.kill('SIGTERM'),(seconds+8)*1000);
    child.on('close',()=>clearTimeout(timer));
  });
}
function qualifyingBuy(candidate,b){
  return b.payerIsSigner&&b.payer!==candidate.creatorOrPayer&&
      !(candidate.creationSignerKeys||[]).includes(b.payer)&&
      b.signature!==candidate.creationSignature&&
      b.slot>=candidate.creationSlot&&b.solVault===candidate.solVault&&
      b.baseVault===candidate.baseVault&&b.mint===candidate.mint;
}
async function trial(candidate,source){
  const row={source,pool:candidate.pool,candidate,detectedWallMs:candidate.feedRecvWallMs??now(),
      handlerWallMs:now(),status:'BUILD_STARTED'};
  if(source==='HISTORICAL_CONTROL')result.control=row;else result.races.push(row);
  save();
  let t=performance.now();
  try{
    const tx=await bounded('PRODUCTION_BUILD',()=>swap.buildTx('buy',0.001,candidate.mint,{id:candidate.pool,type:'CPMM'},'CPMM',0.01),6000);
    row.buildMs=+(performance.now()-t).toFixed(2);
    if(!(tx instanceof VersionedTransaction)||!tx.message.staticAccountKeys[0].equals(signer.publicKey))throw Error('UNEXPECTED_TRANSACTION_ENVELOPE');
    verifySignedVersionedTransaction(tx);
    if(!tx.signatures.every(s=>s.some(x=>x!==0)))throw Error('SIGNATURE_MISSING');
    row.signedBytes=tx.serialize().length;row.signedWallMs=now();row.detectionToSignedMs=row.signedWallMs-row.detectedWallMs;
    // Mirror the existing production submitter's context and blockhash checks,
    // never execute its submitter, and do not write any signed bytes/journal.
    t=performance.now();
    const context=await bounded('CONTEXT',()=>conn.getLatestBlockhashAndContext('confirmed'),3000);
    const validity=await bounded('BLOCKHASH',()=>conn.isBlockhashValid(tx.message.recentBlockhash,{commitment:'confirmed'}),3000);
    row.preSendChecksMs=+(performance.now()-t).toFixed(2);
    row.validationContextSlot=context.context.slot;row.validityContextSlot=validity.context.slot;
    if(!validity.value)throw Error('STALE_BLOCKHASH');
    row.preSendReadyWallMs=now();row.detectionToPreSendReadyMs=row.preSendReadyWallMs-row.detectedWallMs;row.status='SIGNED_VALIDATED';
    save();
    // If an opening is scheduled, preserve the signed-ready time and attempt
    // one simulation at the opening. No repeated buys or market orders.
    if(source!=='HISTORICAL_CONTROL'&&candidate.requestedOpenTime*1000>now()){
      const target=candidate.requestedOpenTime*1000;
      if(target>sendDeadline-5000){row.status='OPEN_BEYOND_TEST_WINDOW';return}
      const pause=target-now();if(pause>0){row.scheduledWaitMs=pause;await delay(pause)}
    }
    t=performance.now();row.simulationStartWallMs=now();
    const sim=await bounded('SIMULATION',()=>conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'}),6000);
    row.simulationMs=+(performance.now()-t).toFixed(2);row.simulationEndWallMs=now();
    row.simulationSlot=sim.context.slot;row.simulationPassed=!sim.value.err;
    row.simulationError=sim.value.err||null;row.simulationUnits=sim.value.unitsConsumed;
    row.status=row.simulationPassed?'SIGNED_VALIDATED_SIMULATED':'SIMULATION_REFUSED';
    // Read-only cost evidence outside the timed readiness path.
    try {
      const fee=await bounded('MESSAGE_FEE',()=>conn.getFeeForMessage(tx.message,'confirmed'),2500);
      row.quotedMessageFeeLamports=fee.value;
    } catch(e){row.feeQuoteError=safe(e)}
  }catch(e){row.error=safe(e);row.status=row.signedWallMs?'PRE_SEND_OR_SIM_FAILED':'BUILD_FAILED'}
  finally{save();emit(source==='HISTORICAL_CONTROL'?'CPMM_RACE_CONTROL':'CPMM_RACE_TRIAL',{
    ...row,candidate:undefined})}
}
function enqueue(e){
  if(seen.has(e.pool)||queued>=3||now()>sendDeadline-8000)return;
  seen.set(e.pool,e);queued++;
  if(active){
    result.races.push({source:e.source,pool:e.pool,candidate:e,status:'BUSY_NOT_BUILT',detectedWallMs:e.feedRecvWallMs});
    save();return;
  }
  active=true;
  const task=trial(e,e.source).finally(()=>{active=false;workers.delete(task)});
  workers.add(task);
}
function handle(e){
  if(e.kind==='BUY'){
    const a=buys.get(e.pool)||[];
    if(a.length<75){a.push({...e,handlerWallMs:now()});buys.set(e.pool,a)}
    if(buys.size>5000)buys.delete(buys.keys().next().value);
  }else if(e.kind==='LAUNCH'){enqueue(e)}
  else if(e.kind==='FEED_SUMMARY'){result.stream=e;emit('CPMM_RACE_FEED',e);save()}
  else if(e.kind==='SEED_SUMMARY'){result.seed=e;emit('CPMM_RACE_SEED',e);save()}
  else if(e.kind==='SUBSCRIBED'){result.feedSubscribedWallMs=e.wallMs}
}
function compare(){
  for(const row of result.races){
    const c=row.candidate;
    const observed=(buys.get(c.pool)||[]).filter(b=>qualifyingBuy(c,b));
    observed.sort((a,b)=>a.feedRecvWallMs-b.feedRecvWallMs);
    const unique=Array.from(new Map(observed.map(b=>[b.signature,b])).values());
    row.observedBuyerCount=unique.length;
    row.observedExternalBuys=unique.slice(0,20);
    row.firstObservedBuyer=unique[0]||null;
    for(const [name,time] of [['atSigned',row.signedWallMs],['atPreSendReady',row.preSendReadyWallMs],['atSimulationEnd',row.simulationEndWallMs]]){
      if(!Number.isFinite(time)||!unique.length)continue;
      // Timestamp equality ambiguous; separately count ties.
      const before=unique.filter(b=>b.feedRecvWallMs<time).length;
      const ties=unique.filter(b=>b.feedRecvWallMs===time).length;
      row[name]={observedBuyersAlreadySeen:before,observedTies:ties,
        leadVsFirstObservedMs:unique[0].feedRecvWallMs-time};
    }
    row.actualBotRankProven=false;
  }
}
async function main(){
  // Warm precisely the same production SDK/account path as a resident service.
  const t=performance.now();
  try{
    const sdk=await bounded('WARM_SDK',()=>swap.getSDK(),8000);
    await bounded('WARM_WALLET_ACCOUNTS',()=>sdk.account.fetchWalletTokenAccounts(),5000);
    result.warmupMs=+(performance.now()-t).toFixed(2);
    try{result.classicTokenAccountRentLamports=await bounded('RENT_QUOTE',()=>conn.getMinimumBalanceForRentExemption(165,'confirmed'),2500)}
    catch(e){result.rentQuoteError=safe(e)}
  }catch(e){result.warmupError=safe(e)}
  if(process.argv.includes('--historical-replay')){
    const fixture=JSON.parse(fs.readFileSync(path.join(base,'qa-home/qa/raydium_cpmm_race_replay_cases.json'),'utf8'));
    result.replay={sourceRun:fixture.sourceRun,selection:fixture.selection,actualFreshRace:false};
    sendDeadline=now()+55000;
    for(const candidate of fixture.cases){
      if(now()>sendDeadline-8000)break;
      await trial(candidate,'HISTORICAL_REPLAY');
      await delay(500);
    }
    // Readiness-slot sensitivity ONLY; no hypothetical actual landing or rank.
    // A launch may occur at any phase within its slot. Compare the min/max
    // readiness slot under explicit 200/400ms and 0/50/100ms feed delays.
    for(const row of result.races){
      const c=row.candidate;
      row.historicalFirstBuyLagSlots=c.firstHistoricalBuyerSlot-c.creationSlot;
      row.group=c.group;
      if(Number.isFinite(row.detectionToPreSendReadyMs)){
        row.slotSensitivity=[];
        for(const duration of [200,400])for(const feedDelay of [0,50,100]){
          const latency=row.detectionToPreSendReadyMs+feedDelay;
          const lower=Math.floor(latency/duration);
          const upper=Math.ceil(latency/duration);
          const first=row.historicalFirstBuyLagSlots;
          row.slotSensitivity.push({assumedSlotMs:duration,assumedFeedDelayMs:feedDelay,
            earliestReadySlotLag:lower,latestReadySlotLag:upper,
            readinessVsFirstBuyerSlot:upper<first?'BEFORE':lower>first?'AFTER':'OVERLAPS_OR_SAME',
            observedHistoricalBuysBeforeEarliestSlot:c.externalBuyerSlots.filter(s=>s<c.creationSlot+lower).length,
            observedHistoricalBuysThroughLatestSlot:c.externalBuyerSlots.filter(s=>s<=c.creationSlot+upper).length});
        }
      }
    }
    const builds=result.races.filter(r=>Number.isFinite(r.buildMs));
    const quant=(values,q)=>{const a=values.slice().sort((x,y)=>x-y);return a.length?a[Math.max(0,Math.ceil(q*a.length)-1)]:null};
    const ms=result.races.filter(r=>r.simulationPassed).map(r=>r.detectionToPreSendReadyMs);
    result.replaySummary={attempted:result.races.length,signed:builds.length,simulationPassed:ms.length,
      preSendReadyMs:{p50:quant(ms,.5),p95:quant(ms,.95),max:quant(ms,1)},
      referenceSensitivity:result.races.filter(r=>r.simulationPassed).map(r=>({
        group:r.group,pool:r.pool,buildMs:r.buildMs,readyMs:r.detectionToPreSendReadyMs,
        firstHistoricalBuyLagSlots:r.historicalFirstBuyLagSlots,feeLamports:r.quotedMessageFeeLamports,
        sensitivity:r.slotSensitivity}))};
    result.status='HISTORICAL_REPLAY_ONLY_NO_LIVE_RANK';save();
    emit('CPMM_REPLAY_SUMMARY',{...result.replaySummary,classicTokenAccountRentLamports:result.classicTokenAccountRentLamports,
      broadcastAttemptsBlocked:blocked,broadcasts:0,spentLamports:0,status:result.status});
    if(blocked||!ms.length||result.races.length<fixture.cases.length)process.exitCode=2;
    return;
  }
  const duration=85;sendDeadline=now()+duration*1000;
  save();
  const feed=processFeed('live',duration,handle);
  const seed=processFeed('seed',duration,handle);
  await delay(25000);
  // Control verifies real production builder still works on archived pool;
  // explicitly not an opening race, never mixed into rank or speed evidence.
  if(!result.races.length&&!active){
    active=true;
    const task=trial({pool:'EAqrN4FAYuK7GK8n69uwx3d8mLzRmsLN9GMm2sMDyrPo',mint:'8GTcgY7pN7Wm9tk8rMobsk6AX2GLWbdUgWkL4NtWPkDC'},'HISTORICAL_CONTROL')
      .finally(()=>{active=false;workers.delete(task)});
    workers.add(task);
  }
  const settled=await Promise.all([feed,seed]);result.childExit=settled;
  await Promise.all([...workers]);
  compare();save();
  if(result.races.length){
    // time-capped, independent ordered finalized history, no signing material
    await processFeed('audit',12,()=>{},file);
    try{result.finalizedAudit=JSON.parse(fs.readFileSync(path.join(out,'raydium-race-finalized-audit.json'),'utf8'))}catch{}
    // Tie the stream's first observed signature to finalized earliest observed.
    for(const row of result.races){
      const a=result.finalizedAudit?.find(x=>x.pool===row.pool);
      row.firstStreamMatchesFinalized=Boolean(a?.firstExternal&&row.firstObservedBuyer&&a.firstExternal.signature===row.firstObservedBuyer.signature);
    }
  }
  result.freshTrials=result.races.length;
  result.comparableRaces=result.races.filter(r=>r.simulationPassed&&r.firstStreamMatchesFinalized&&r.atPreSendReady).length;
  result.status=result.comparableRaces?'SHADOW_RACE_EVIDENCE':'INCONCLUSIVE_NO_VERIFIED_COMPARABLE_RACE';
  save();
  emit('CPMM_RACE_SUMMARY',{...result,rpcTrace:undefined,races:result.races.map(r=>({...r,candidate:undefined,observedExternalBuys:undefined}))});
  if(blocked||!result.comparableRaces)process.exitCode=2;
}
main().catch(e=>{result.errors.push(safe(e));save();emit('CPMM_RACE_FATAL',{error:safe(e),broadcasts:0});process.exitCode=2});

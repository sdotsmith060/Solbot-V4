'use strict';
// Isolated paired QA: original confirmed builder vs snapshot-fed variant.
// Only read-only RPC and signed simulation are permitted. Never broadcast.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const {acquireSnapshot}=require('./publicnode-snapshot-hedge.cjs');
const root=process.cwd(),src=path.join(root,'bot/src');
const req=createRequire(path.join(src,'package.json'));
process.env.TS_NODE_PROJECT=path.join(src,'tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,getAssociatedTokenAddressSync,unpackMint,unpackAccount}=req('@solana/spl-token');
const {OnlinePumpSdk,bondingCurvePda}=req('@pump-fun/pump-sdk');
const {buildDirectPumpCurveTransaction:baselineBuilder}=require(path.join(src,'pumpCurveDirect.ts'));
const EXPECTED='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const allowed=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getSlot','getTransaction','simulateTransaction','getBlockHeight','getMinimumBalanceForRentExemption','isBlockhashValid','getTokenAccountBalance','getTokenSupply','getVersion','getEpochInfo','getSignatureStatuses']);
const rows=[],cacheErrors=[],rpcCounts={},rpcFailures={},replays=[];
const crypto=require('node:crypto');
const curveTag=crypto.createHash('sha256').update('account:BondingCurve').digest().subarray(0,8);
const pumpProgram=new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const mode='optimized';
const session=process.env.QA_SESSION||'1';
if(!['1','2'].includes(session))throw Error('INVALID_SESSION');
const limit=25;
const resultPath='results/pump-latency-hedged-'+session+'.json';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const elapsed=t=>+(performance.now()-t).toFixed(3);
const check=(v,m)=>{if(!v)throw Error(m)};
const safe=e=>{const m=String(e?.message||'');return /^[A-Z][A-Z0-9_]+$/.test(m)?m:/429|rate.limit|too many/i.test(m)?'RATE_LIMIT':/minimum context slot/i.test(m)?'MIN_CONTEXT_SLOT':/timeout|abort/i.test(m)?'TIMEOUT':typeof e?.code==='number'?'RPC_'+e.code:String(e?.name||'Error')};
function save(summary){
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync(resultPath,JSON.stringify({rows,cacheErrors,rpcCounts,rpcFailures,summary,broadcasts:0},null,2));
}
function snapshotBuilder(){
 // Copy the exact production source into an isolated checkout. Change only its
 // state acquisition; keep all quote arithmetic and instruction policy checks.
 let s=fs.readFileSync(path.join(src,'pumpCurveDirect.ts'),'utf8');
 const swap=(from,to)=>{check(s.split(from).length===2,'SOURCE_PATCH_MISMATCH');s=s.replace(from,to)};
 swap("  intent: DirectPumpIntent,\n): Promise<VersionedTransaction> {","  intent: DirectPumpIntent,\n  snapshot: any,\n): Promise<VersionedTransaction> {");
 swap("  const [mintInfo, curveInfo] = await Promise.all([\n    connection.getAccountInfo(mint, 'confirmed'),\n    connection.getAccountInfo(curve, 'confirmed'),\n  ]);","  const {mintInfo, curveInfo} = snapshot;");
 swap("  const online = new OnlinePumpSdk(connection);\n  const [global,feeConfig] = await Promise.all([online.fetchGlobal(),online.fetchFeeConfig()]);","  const {global,feeConfig} = snapshot;");
 swap("    const associatedUserAccountInfo = await connection.getAccountInfo(userAta,'confirmed');","    if (!userAta.equals(snapshot.userAta)) throw Error('QA_ATA_SNAPSHOT_MISMATCH');\n    const associatedUserAccountInfo = snapshot.associatedUserAccountInfo;");
 swap("  const {blockhash} = await connection.getLatestBlockhash('confirmed');","  const {blockhash} = snapshot;");
 const target=path.join(src,'pumpCurveDirectBenchmark.ts');
 fs.writeFileSync(target,s);
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync('results/snapshot-builder-source.ts',s);
 return require(target).buildDirectPumpCurveTransaction;
}
function dist(a){const x=a.filter(Number.isFinite).sort((a,b)=>a-b);if(!x.length)return null;const q=p=>x[Math.max(0,Math.ceil(p*x.length)-1)];return {n:x.length,min:x[0],p50:q(.5),p95:q(.95),p99:q(.99),max:x.at(-1)}}
async function main(){
 check(['baseline','optimized','paired'].includes(mode),'INVALID_QA_MODE');
 check(process.env.DRY_RUN==='true'&&process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST','NO_BROADCAST_GUARD');
 const token=process.env.PUBLICNODE_TOKEN||'',url=process.env.RPC_URL_2||'';
 check(/^[a-zA-Z0-9]+$/.test(token),'MISSING_PUBLICNODE_TOKEN');
 check(url&&new URL(url).hostname==='mainnet.helius-rpc.com'&&new URL(url).protocol==='https:','MISSING_EXISTING_HELIUS_RPC');
 const pub='https://solana-rpc.publicnode.com/'+token;
 const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;delete process.env.RPC_URL_2;
 check(bytes.length===64,'MISSING_TEST_SIGNER');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
 check(owner.publicKey.toBase58()===EXPECTED,'WRONG_TEST_OWNER');
 const fastBuilder=snapshotBuilder();
 const count=(tag,method)=>{const k=tag+':'+method;rpcCounts[k]=(rpcCounts[k]||0)+1};
 const fail=(tag,reason)=>{const k=tag+':'+reason;rpcFailures[k]=(rpcFailures[k]||0)+1};
 async function transport(endpoint,init,tag){
   for(let i=0;i<3;i++){
     try{
       const res=await fetch(endpoint,{...init,signal:AbortSignal.timeout(5000)});
       if([429,502,503,504].includes(res.status)&&i<2){fail(tag,'HTTP_'+res.status);await res.text();await sleep(150*(i+1));continue;}
       if(!res.ok)fail(tag,'HTTP_'+res.status);
       return res;
     }catch(e){fail(tag,safe(e));if(i===2)throw e;await sleep(150*(i+1));}
   }
   throw Error('TRANSPORT_RETRIES_EXHAUSTED');
 }
 const connection=(tag,minSlot=0,endpoint=url)=>new Connection(endpoint,{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:async(input,init)=>{
   check([url,pub].includes(endpoint)&&String(input)===endpoint,'RPC_ENDPOINT_GUARD');
   const body=JSON.parse(String(init?.body||'{}'));
   for(const c of Array.isArray(body)?body:[body]){
     check(allowed.has(c.method),'RPC_METHOD_GUARD');count(tag,c.method);
     const i={getAccountInfo:1,getMultipleAccounts:1,getLatestBlockhash:0,simulateTransaction:1}[c.method];
     if(minSlot&&i!==undefined){c.params??=[];const cfg=c.params[i];c.params[i]={...(typeof cfg==='string'?{commitment:cfg}:cfg||{}),minContextSlot:minSlot};}
   }
   return transport(input,{...init,body:JSON.stringify(body)},tag);
 }});
 const rpc=async(endpoint,tag,method,params)=>{
   check([url,pub].includes(endpoint)&&allowed.has(method),'RAW_RPC_GUARD');count(tag,method);
   const res=await transport(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})},tag);
   let d;try{d=await res.json()}catch{fail(tag,'NON_JSON_HTTP_'+res.status);return {status:res.status,errorCode:null,result:null};}
   if(d.error)fail(tag,'RPC_'+String(d.error.code));
   return {status:res.status,errorCode:d.error?.code??null,result:d.result??null};
 };
 // A single cancellable read per hedge attempt (no hidden transport retries).
 async function readSnapshot(provider,keys,slot,signal){
   check(['helius','publicnode'].includes(provider),'SNAPSHOT_PROVIDER_GUARD');
   const endpoint=provider==='helius'?url:pub,method='getMultipleAccounts',tag='hedged_snapshot_'+provider;
   check([url,pub].includes(endpoint)&&allowed.has(method),'RAW_RPC_GUARD');
   count(tag,method);
   try{
     const reply=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:[keys.map(k=>k.toBase58()),{encoding:'base64',commitment:'processed',minContextSlot:slot}]}),signal:AbortSignal.any([signal,AbortSignal.timeout(1250)])});
     if(!reply.ok)throw Error('HTTP_'+reply.status);
     const d=await reply.json();
     if(d.error)throw Error(d.error.code===-32016?'MIN_CONTEXT_SLOT':'RPC_'+String(d.error.code));
     const v=d.result;
     check(d.id===1&&v&&Number.isSafeInteger(v.context?.slot)&&Array.isArray(v.value)&&v.value.length===keys.length,'SNAPSHOT_SCHEMA_INVALID');
     const accounts=v.value.map(a=>{
       if(a===null)return null;
       check(a&&Number.isSafeInteger(a.lamports)&&a.lamports>=0&&typeof a.owner==='string'&&typeof a.executable==='boolean'&&Array.isArray(a.data)&&a.data.length===2&&a.data[1]==='base64'&&typeof a.data[0]==='string','SNAPSHOT_ACCOUNT_SCHEMA');
       const data=Buffer.from(a.data[0],'base64');
       check(data.toString('base64')===a.data[0],'SNAPSHOT_ACCOUNT_ENCODING');
       return {lamports:a.lamports,owner:new PublicKey(a.owner),executable:a.executable,data,rentEpoch:a.rentEpoch};
     });
     return {context:v.context,value:accounts};
   }catch(err){
     const reason=safe(err);
     if(!signal.aborted)fail(tag,reason);
     throw Error(reason);
   }
 }
 const shared=connection('background');

 check(await shared.getGenesisHash()===GENESIS,'WRONG_HELIUS_NETWORK');
 check((await rpc(pub,'background','getGenesisHash',[])).result===GENESIS,'WRONG_PUBLICNODE_NETWORK');
 const balanceBefore=await shared.getBalance(owner.publicKey,'confirmed');check(balanceBefore>=12000000,'TEST_BALANCE_TOO_LOW');
 let cache=null,refreshBusy=false;
 const online=new OnlinePumpSdk(shared);
 async function refresh(){
   if(refreshBusy)return;refreshBusy=true;
   const start=performance.now();
   try{
     const [global,feeConfig,hash,slot]=await Promise.all([online.fetchGlobal(),online.fetchFeeConfig(),shared.getLatestBlockhashAndContext('finalized'),shared.getSlot('processed')]);
     const valid=await shared.isBlockhashValid(hash.value.blockhash,{commitment:'confirmed'});
     check(valid.value===true,'CACHE_BLOCKHASH_INVALID');
     cache={global,feeConfig,blockhash:hash.value.blockhash,lastValidBlockHeight:hash.value.lastValidBlockHeight,slot,validatedAt:performance.now(),refreshMs:elapsed(start)};
   }catch(e){cacheErrors.push(safe(e));}finally{refreshBusy=false;}
 }
 if(mode!=='baseline'){await refresh();check(cache,'CACHE_WARMUP_FAILED');}
 const timer=mode==='baseline'?null:setInterval(()=>{void refresh()},3000);
 const intent=e=>({direction:'buy',amount:0.001,mint:e.mint,user:owner.publicKey,slippageFraction:0.01,priorityFeeSol:0});
 function sign(tx,r){
   check(tx.message.header.numRequiredSignatures===1&&tx.message.staticAccountKeys[0].equals(owner.publicKey),'SIGNER_POLICY');
   const t=performance.now();tx.sign([owner]);r.signMs=elapsed(t);
   check(tx.signatures[0]?.some(x=>x!==0),'SIGNATURE_MISSING');
   const bytes=tx.serialize();r.packetBytes=bytes.length;check(bytes.length<=1232,'PACKET_TOO_LARGE');return bytes;
 }
 async function simulate(bytes,commitment,slot,tag){
   const packet=Buffer.from(bytes).toString('base64');
   const cfg={encoding:'base64',commitment,sigVerify:true,replaceRecentBlockhash:false,minContextSlot:slot};
   const attempts=[],start=performance.now();let result=null;
   outer: for(let round=0;round<3;round++){
     for(const [provider,endpoint] of [['helius',url],['publicnode',pub]]){
       try{
         const x=await rpc(endpoint,tag,'simulateTransaction',[packet,cfg]);const v=x.result;
         attempts.push({round,provider,http:x.status,code:x.errorCode,slot:v?.context?.slot??null,error:v?.value?.err??null});
         if(v?.context?.slot>=slot&&v.value){result=v;if(v.value.err!=='BlockhashNotFound')break outer;}
       }catch(e){attempts.push({round,provider,error:safe(e)});}
     }
     if(round<2)await sleep(120*(round+1));
   }
   return {ok:Boolean(result?.value&&result.value.err===null),ms:elapsed(start),slot:result?.context?.slot??null,error:result?.value?.err??null,units:result?.value?.unitsConsumed??null,attempts};
 }
 async function sourceConfirmed(e){
   const t=performance.now();
   for(let i=0;i<12;i++){
     try{
       const s=await shared.getSignatureStatuses([e.signature]);const v=s.value[0];
       if(v&&v.slot===e.slot&&v.err===null&&['confirmed','finalized'].includes(v.confirmationStatus))return {ok:true,ms:elapsed(t)};
       if(v?.err)break;
     }catch(err){fail('source_confirmation',safe(err));}
     await sleep(200);
   }return {ok:false,ms:elapsed(t)};
 }
 async function verify(e){
   for(let i=0;i<3;i++){
     for(const [provider,endpoint] of [['helius',url],['publicnode',pub]]){
       try{
         const x=await rpc(endpoint,'verification','getTransaction',[e.signature,{commitment:'confirmed',encoding:'json',maxSupportedTransactionVersion:1}]);const tx=x.result;
         if(tx&&tx.slot===e.slot&&tx.meta?.err===null&&tx.transaction?.signatures?.includes(e.signature))return {ok:true,provider,version:tx.version??null};
       }catch{}
     }await sleep(300);
   }return {ok:false};
 }
 async function original(e,confirmation){
   const r={mode:'baseline_confirmed',status:'FAILED'},c=connection('baseline',e.slot),t=performance.now();
   try{
     const confirmed=await confirmation;r.confirmationWaitMs=confirmed.ms;check(confirmed.ok,'SOURCE_NOT_CONFIRMED');
     const start=performance.now();const tx=await baselineBuilder(c,intent(e));r.prepareMs=elapsed(start);
     const h=performance.now();
     // Match previous baseline's conservative blockhash replacement.
     const stable=await shared.getLatestBlockhash('finalized');
     const v=await shared.isBlockhashValid(stable.blockhash,{commitment:'confirmed',minContextSlot:e.slot});
     check(v.value&&v.context.slot>=e.slot,'BASELINE_HASH_INVALID');tx.message.recentBlockhash=stable.blockhash;r.hashMs=elapsed(h);
     const bytes=sign(tx,r);r.pathToSignedMs=elapsed(t);r.arrivalToSignedMs=Date.now()-e.arrival_wall_ms;
     r.confirmedSimulation=await simulate(bytes,'confirmed',e.slot,'baseline');
     r.status=r.confirmedSimulation.ok?'SIMULATION_PASS':'SIMULATION_REJECTED';
     r.arrivalToSimulationMs=Date.now()-e.arrival_wall_ms;
   }catch(e){r.error=safe(e);}
   return r;
 }
 async function optimized(e,confirmation){
   const r={mode:'audited_atomic_rpc_snapshot',status:'FAILED'},t=performance.now();
   try{
     const w=cache;check(w&&performance.now()-w.validatedAt<=6500,'CACHE_STALE');
     r.cacheAgeMs=+(performance.now()-w.validatedAt).toFixed(3);
     r.cacheSlotLag=w.slot-e.slot;
     check(r.cacheSlotLag<=12&&r.cacheSlotLag>=-30,'BACKGROUND_SLOT_INCONSISTENT');
     const mint=new PublicKey(e.mint),curve=bondingCurvePda(mint);
     const a=e.stream_curve;
     r.curveMatched=Boolean(a);r.curveDeltaMs=e.curve_delta_ms??null;
     // Stream evidence is diagnostic. Never mix a historical streamed curve
     // with a later RPC mint/ATA snapshot for this correctness benchmark.
     const streamValid=!!(a&&a.curve===curve.toBase58()&&a.curve===e.curve&&a.signature===e.signature&&a.slot===e.slot&&a.bank_id!=null&&e.bank_id!=null&&a.bank_id===e.bank_id&&a.owner===pumpProgram.toBase58()&&a.executable===false&&Number.isSafeInteger(a.lamports)&&a.lamports>0&&Buffer.from(a.data_b64,'base64').subarray(0,8).equals(curveTag));
     r.streamValidated=streamValid;
     check(curve.toBase58()===e.curve,'SOURCE_CURVE_PDA_MISMATCH');
     const ataA=getAssociatedTokenAddressSync(mint,owner.publicKey,false,TOKEN_PROGRAM_ID);
     const ataB=getAssociatedTokenAddressSync(mint,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);
     const s=performance.now();
     r.snapshotAttempts=[];
     const {provider,value:batch}=await acquireSnapshot({
       providers:['helius','publicnode'],
       read:(provider,signal)=>readSnapshot(provider,[mint,curve,ataA,ataB],e.slot,signal),
       attempts:r.snapshotAttempts,
       hedgeMs:12,retryDelays:[25,75,150],
       validate:candidate=>{
         check(candidate.context.slot>=e.slot&&candidate.context.slot-e.slot<=12,'MARKET_SNAPSHOT_STALE');
         check(candidate.value[0]&&candidate.value[1],'PROCESSED_MARKET_NOT_VISIBLE');
       }
     });
     r.snapshotProvider=provider;
     r.stateFetchMs=elapsed(s);r.snapshotSlot=batch.context.slot;
     check(batch.context.slot>=e.slot&&batch.context.slot-e.slot<=12,'MARKET_SNAPSHOT_STALE');
     const [mintInfo,curveInfo,legacyAta,token22Ata]=batch.value;
     check(mintInfo&&curveInfo,'PROCESSED_MARKET_NOT_VISIBLE');
     check(mintInfo.owner.equals(TOKEN_PROGRAM_ID)||mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID),'MINT_PROGRAM_INVALID');
     check(!mintInfo.executable&&mintInfo.lamports>0,'MINT_ACCOUNT_INVALID');
     check(unpackMint(mint,mintInfo,mintInfo.owner).isInitialized,'MINT_UNINITIALIZED');
     check(curveInfo.owner.equals(pumpProgram)&&!curveInfo.executable&&curveInfo.lamports>0&&curveInfo.data.subarray(0,8).equals(curveTag),'CURVE_ACCOUNT_INVALID');
     for(const [address,info,program] of [[ataA,legacyAta,TOKEN_PROGRAM_ID],[ataB,token22Ata,TOKEN_2022_PROGRAM_ID]]){
       if(info){const acct=unpackAccount(address,info,program);check(acct.owner.equals(owner.publicKey)&&acct.mint.equals(mint)&&acct.isInitialized&&!acct.isFrozen&&!info.executable,'WALLET_ATA_INVALID');}
     }
     r.streamCurveBytesMatch=streamValid?Buffer.from(a.data_b64,'base64').equals(curveInfo.data):null;
     r.snapshotValidated=true;
     const legacy=mintInfo.owner.equals(TOKEN_PROGRAM_ID);
     const snap={mintInfo,curveInfo,global:w.global,feeConfig:w.feeConfig,userAta:legacy?ataA:ataB,associatedUserAccountInfo:legacy?legacyAta:token22Ata,blockhash:w.blockhash};
     // Snapshot-fed builder makes zero RPC calls; a throwing proxy makes this an explicit check.
     const noRpc=new Proxy({},{get(){throw Error('SNAPSHOT_BUILDER_NETWORK_ACCESS')}});
     const start=performance.now();const tx=await fastBuilder(noRpc,intent(e),snap);r.localBuildMs=elapsed(start);
     const bytes=sign(tx,r);r.localBuildAndSignMs=elapsed(start);
     r.pathToSignedMs=elapsed(t);r.arrivalToSignedMs=Date.now()-e.arrival_wall_ms;
     r.processedSimulation=await simulate(bytes,'processed',Math.max(e.slot,batch.context.slot),'optimized_processed');
     r.arrivalToProcessedSimulationMs=Date.now()-e.arrival_wall_ms;
     const confirmed=await confirmation;r.confirmationWaitMs=confirmed.ms;
     if(confirmed.ok){
       r.confirmedSimulation=await simulate(bytes,'confirmed',Math.max(e.slot,batch.context.slot),'optimized_confirmed');
       r.arrivalToConfirmedSimulationMs=Date.now()-e.arrival_wall_ms;
     }
     r.status=r.processedSimulation.ok&&r.confirmedSimulation?.ok?'SIMULATION_PASS':'SIMULATION_REJECTED';
     const isSlippage=x=>x?.error?.InstructionError?.[1]?.Custom===6002;
     if(isSlippage(r.processedSimulation)||isSlippage(r.confirmedSimulation))r.rejectionCategory='PUMP_BUY_SLIPPAGE_6002';
     // Replay only after live timings; no RPC, no remote simulation, no submission.
     // Fixed captured state: internal processing cost, NOT fresh live events.
     if(r.status==='SIMULATION_PASS')replays.push(async()=>{
       r.warmReplayMs=[];
       for(let i=0;i<5;i++){
         const x=performance.now();const z=await fastBuilder(noRpc,intent(e),snap);sign(z,{});r.warmReplayMs.push(elapsed(x));
       }
     });
   }catch(e){r.error=safe(e);}
   return r;
 }
 const child=spawn('python',['-u','qa-home/qa/publicnode-pump-extended-collector.py'],{cwd:root,env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,QA_SAMPLE_LIMIT:String(limit),QA_SAMPLE_DURATION:'600',QA_SAMPLE_SPACING:mode==='paired'?'0':'5'},stdio:['ignore','pipe','pipe']});
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
 child.stderr.on('data',()=>{});
 let collector=null;
 try{
   for await(const line of readline.createInterface({input:child.stdout,crlfDelay:Infinity})){
     const e=JSON.parse(line);
     if(e.kind==='collector_summary'){collector=e;continue;}
     const {stream_curve,...publicEvent}=e;
     const row={event:publicEvent,queueMs:Date.now()-e.arrival_wall_ms,curveMatched:!!stream_curve};
     rows.push(row);
     try{
       check(['launch','buy'].includes(e.kind)&&Number.isSafeInteger(e.slot)&&e.slot>0,'INVALID_EVENT');
       check(new PublicKey(e.mint).toBase58()===e.mint,'INVALID_MINT');
       if(row.queueMs>5000){row.skip='STALE_QUEUE';continue;}
       const confirmation=sourceConfirmed(e).catch(()=>({ok:false,ms:null}));
       // Paired same-event runs start together; concurrent RPC use may affect timings.
       if(mode==='paired')[row.baseline,row.optimized]=await Promise.all([original(e,confirmation),optimized(e,confirmation)]);
       else if(mode==='baseline')row.baseline=await original(e,confirmation);
       else row.optimized=await optimized(e,confirmation);
       // Historical source verification is deliberately deferred until collection ends.
     }catch(err){row.error=safe(err);}
     finally{console.log(JSON.stringify(row));save();}
   }
 }finally{clearInterval(timer);}
 // Drain stdout to EOF before checking exit; do not kill a normally exiting
 // collector just because the OS has not delivered its exit event yet.
 const code=await exit;
 for(const row of rows){try{row.source=await verify(row.event);}catch(err){row.source={ok:false,error:safe(err)};}}
 for(const replay of replays){try{await replay();}catch(err){fail('replay',safe(err));}}
 let balanceAfter=null;
 for(let i=0;i<3&&balanceAfter===null;i++){
   try{balanceAfter=await shared.getBalance(owner.publicKey,'confirmed');}
   catch(err){fail('balance_after',safe(err));await sleep(300*(i+1));}
 }
 const reports={};
 for(const kind of ['launch','buy']){
   const rr=rows.filter(r=>r.event.kind===kind);
   const modeStats={};
   for(const mode of ['optimized']){
     const all=rr.map(r=>r[mode]).filter(Boolean);
     const ok=rr.filter(r=>r.source?.ok&&r[mode]?.status==='SIMULATION_PASS').map(r=>r[mode]);
     modeStats[mode]={observed:rr.length,attempted:all.length,verifiedSimulationPass:ok.length,arrivalToSigned:dist(ok.map(r=>r.arrivalToSignedMs)),pathToSigned:dist(ok.map(r=>r.pathToSignedMs)),localBuildAndSign:dist(ok.map(r=>r.localBuildAndSignMs)),marketStateFetch:dist(ok.map(r=>r.stateFetchMs)),warmReplay:dist(ok.flatMap(r=>r.warmReplayMs||[])),under50ms:ok.filter(r=>r.arrivalToSignedMs<=50).length,under15ms:ok.filter(r=>r.arrivalToSignedMs<=15).length};
   }
   const paired=rr.filter(r=>r.source?.ok&&r.baseline?.status==='SIMULATION_PASS'&&r.optimized?.status==='SIMULATION_PASS');
   modeStats.pairedComparison={n:paired.length,baselineMinusOptimizedMs:dist(paired.map(r=>r.baseline.arrivalToSignedMs-r.optimized.arrivalToSignedMs)),speedup:dist(paired.filter(r=>r.optimized.arrivalToSignedMs>0).map(r=>r.baseline.arrivalToSignedMs/r.optimized.arrivalToSignedMs))};
   modeStats.streamCoverage={observed:rr.length,matched:rr.filter(r=>r.curveMatched).length,availableAtSignal:rr.filter(r=>r.curveMatched&&r.event.curve_delta_ms<=0).length,within15ms:rr.filter(r=>r.curveMatched&&r.event.curve_delta_ms<=15).length,curveMinusTransactionMs:dist(rr.filter(r=>r.curveMatched).map(r=>r.event.curve_delta_ms))};
   reports[kind]=modeStats;
 }
 const failures=rows.filter(r=>!(r.source?.ok&&r.optimized?.status==='SIMULATION_PASS')).map(r=>({kind:r.event.kind,sourceVerified:!!r.source?.ok,snapshotValidated:!!r.optimized?.snapshotValidated,stage:r.skip?'QUEUE':r.error?'EVENT':!r.optimized?.snapshotValidated?'SNAPSHOT_OR_CACHE':r.optimized?.error?'BUILD_OR_SIGN':!r.optimized?.processedSimulation?.ok?'PROCESSED_SIMULATION':!r.optimized?.confirmedSimulation?.ok?'CONFIRMED_SIMULATION':!r.source?.ok?'SOURCE_VERIFICATION':'OTHER',reason:r.skip||r.error||r.optimized?.error||r.optimized?.rejectionCategory||null,processedError:r.optimized?.processedSimulation?.error??null,confirmedError:r.optimized?.confirmedSimulation?.error??null}));
 const snapshotReads=rows.flatMap(r=>r.optimized?.snapshotAttempts||[]);
 const summary={session,mode,reports,collector,collectorExitCode:code,balanceBefore,balanceAfter,broadcasts:0,failures,rpcFailures,cacheErrors,snapshotPolicy:{hedgeMs:12,retryDelaysMs:[25,75,150],maxReadsPerEvent:8,readRequests:snapshotReads.length,accepted:snapshotReads.filter(x=>x.status==='accepted').length,cancelled:snapshotReads.filter(x=>x.status==='cancelled_after_winner').length,providerWins:rows.reduce((a,r)=>{const p=r.optimized?.snapshotProvider;if(p)a[p]=(a[p]||0)+1;return a;},{})},snapshotAudit:{observed:rows.length,validated:rows.filter(r=>r.optimized?.snapshotValidated).length,streamValidated:rows.filter(r=>r.optimized?.streamValidated).length,streamBytesMatch:rows.filter(r=>r.optimized?.streamCurveBytesMatch===true).length,sourceVerified:rows.filter(r=>r.source?.ok).length},notes:'Bounded hedged RPC snapshot retrieval; one coherent RPC account batch for mint, curve and both wallet ATAs; streamed curve is independent evidence, never substituted for current RPC data. Config and blockhash TTL cached. Paced samples. Both exact signed simulations and source verification required. No broadcast or inclusion test.'};
 save(summary);console.log('LATENCY_SUMMARY='+JSON.stringify(summary));
 fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## Integrated account validation and signed simulation (no send): '+mode+'\n\n'+
  '| Signal | Mode | Verified simulations | P50 live signed ms | P95 live signed ms | P50 local build/sign ms | Under 50 ms | Under 15 ms |\n|---|---|---:|---:|---:|---:|---:|---:|\n'+
  Object.entries(reports).flatMap(([kind,modes])=>Object.entries(modes).filter(([mode])=>mode==='optimized').map(([mode,x])=>'| '+[kind,mode,x.verifiedSimulationPass+'/'+x.observed,x.arrivalToSigned?.p50??'N/A',x.arrivalToSigned?.p95??'N/A',x.localBuildAndSign?.p50??'N/A',x.under50ms,x.under15ms].join(' | ')+' |')).join('\n')+
  '\n\nWarm replay is not live latency. Processed-state execution is experimental and not broadcast. Targets are reported, not assumed.\n');
 check(code===0&&collector,'COLLECTOR_FAILED');
 check(collector.completed===true,'COLLECTOR_INCOMPLETE');
 check(balanceAfter!==null,'FINAL_BALANCE_UNVERIFIED');
 check(balanceBefore===balanceAfter,'BALANCE_CHANGED');
 // Minimum evidence threshold for BOTH arms and both event types; targets
 // remain separate so a green job does not imply 50 ms latency was achieved.
 if(Object.values(reports).some(x=>x.optimized.observed!==limit||x.optimized.verifiedSimulationPass<limit-1)||summary.snapshotAudit.sourceVerified!==2*limit||summary.snapshotAudit.validated!==2*limit)process.exitCode=2;
 if(Object.values(reports).reduce((n,x)=>n+x.optimized.verifiedSimulationPass,0)<2*limit-1)process.exitCode=2;
}
main().catch(e=>{console.error('LATENCY_QA_FAILED='+safe(e));if(!fs.existsSync(resultPath))save();process.exitCode=1});

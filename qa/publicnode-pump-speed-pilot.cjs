'use strict';
// Isolated signing-only QA. Ephemeral unfunded signer; no signed packets leave the process.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');
const {streamEvidence}=require('./publicnode-pump-stream-state.cjs');
const root=process.cwd(),src=path.join(root,'bot/src');
const req=createRequire(path.join(src,'package.json'));
process.env.TS_NODE_PROJECT=path.join(src,'tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,unpackMint,unpackAccount}=req('@solana/spl-token');
const {OnlinePumpSdk,bondingCurvePda}=req('@pump-fun/pump-sdk');
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const allowed=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getSlot','getTransaction','getBlockHeight','getMinimumBalanceForRentExemption','isBlockhashValid','getTokenAccountBalance','getTokenSupply','getVersion','getEpochInfo','getSignatureStatuses']);
const rows=[],cacheErrors=[],rpcCounts={},rpcFailures={};
const crypto=require('node:crypto');
const curveTag=crypto.createHash('sha256').update('account:BondingCurve').digest().subarray(0,8);
const pumpProgram=new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const mode='optimized';
const limit=5;
const resultPath='results/pump-speed-pilot.json';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const elapsed=t=>+(performance.now()-t).toFixed(3);
const check=(v,m)=>{if(!v)throw Error(m)};
const safe=e=>{const m=String(e?.message||'');return /^[A-Z][A-Z0-9_]+$/.test(m)?m:/429|rate.limit|too many/i.test(m)?'RATE_LIMIT':/minimum context slot/i.test(m)?'MIN_CONTEXT_SLOT':/timeout|abort/i.test(m)?'TIMEOUT':typeof e?.code==='number'?'RPC_'+e.code:String(e?.name||'Error')};
function save(summary){
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync(resultPath,JSON.stringify({rows,cacheErrors,rpcCounts,rpcFailures,summary,broadcasts:0},null,2));
}
function patchStreamBuilder(s){
 const swap=(from,to)=>{check(s.split(from).length===2,'SOURCE_PATCH_MISMATCH');s=s.replace(from,to)};
 swap("  intent: DirectPumpIntent,\n): Promise<VersionedTransaction> {","  intent: DirectPumpIntent,\n  snapshot: any,\n): Promise<VersionedTransaction> {");
 swap("  const [mintInfo, curveInfo] = await Promise.all([\n    connection.getAccountInfo(mint, 'confirmed'),\n    connection.getAccountInfo(curve, 'confirmed'),\n  ]);","  const {mintInfo,curveInfo,mintDescriptor}=snapshot;\n  if (mintDescriptor && intent.direction !== 'buy') throw Error('QA_STREAM_BUY_ONLY');\n  const mintOwner=mintDescriptor?.program ?? mintInfo?.owner;");
 swap("  if (!mintInfo || ![TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintInfo.owner.toBase58())) {","  if (!mintOwner || ![TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintOwner.toBase58())) {");
 swap("  if (mintInfo.data.length < 82) throw Error('PUMP_DIRECT_INVALID_MINT_DATA');\n  const decimals = mintInfo.data[44];","  if (!mintDescriptor && (!mintInfo || mintInfo.data.length < 82)) throw Error('PUMP_DIRECT_INVALID_MINT_DATA');\n  const decimals = mintDescriptor?.decimals ?? mintInfo.data[44];\n  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw Error('QA_STREAM_INVALID_DECIMALS');");
 swap("  const online = new OnlinePumpSdk(connection);\n  const [global,feeConfig] = await Promise.all([online.fetchGlobal(),online.fetchFeeConfig()]);","  const {global,feeConfig} = snapshot;");
 swap("    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintInfo.owner);","    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintOwner);");
 swap("    const associatedUserAccountInfo = await connection.getAccountInfo(userAta,'confirmed');","    if (!userAta.equals(snapshot.userAta)) throw Error('QA_ATA_SNAPSHOT_MISMATCH');\n    const associatedUserAccountInfo = snapshot.associatedUserAccountInfo;");
 swap("slippage:intent.slippageFraction*100,tokenProgram:mintInfo.owner,\n    });","slippage:intent.slippageFraction*100,tokenProgram:mintOwner,\n    });");
 swap("tokenProgram:mintInfo.owner,\n      mayhemMode:","tokenProgram:mintOwner,\n      mayhemMode:");
 // In the stream path, request the SDK's normal account creation plan,
 // then explicitly use the canonical idempotent instruction for our wallet ATA.
 // Do not create a fictional mint account or claim the wallet ATA is absent.
 swap("  ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,","  ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,");
 swap("    });\n  } else {\n    requestedBaseAmount = units(intent.amount,decimals);","    });\n    if (mintDescriptor) {\n      const matching = instructions.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && ix.keys[1]?.pubkey.equals(userAta));\n      if (matching.length > 1 || matching.some(ix => !ix.keys[0]?.pubkey.equals(intent.user) || !ix.keys[2]?.pubkey.equals(intent.user) || !ix.keys[3]?.pubkey.equals(mint) || !ix.keys[5]?.pubkey.equals(mintOwner))) throw Error('QA_STREAM_UNEXPECTED_ATA_CREATE');\n      instructions = [createAssociatedTokenAccountIdempotentInstruction(intent.user,userAta,intent.user,mint,mintOwner), ...instructions.filter(ix=>!matching.includes(ix))];\n    }\n  } else {\n    requestedBaseAmount = units(intent.amount,decimals);");
 swap("  const {blockhash} = await connection.getLatestBlockhash('confirmed');","  const {blockhash} = snapshot;");
 return s;
}
function snapshotBuilder(){
 const s=patchStreamBuilder(fs.readFileSync(path.join(src,'pumpCurveDirect.ts'),'utf8'));
 const target=path.join(src,'pumpCurveDirectStreamBenchmark.ts');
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
 const owner=Keypair.generate();delete process.env.RPC_URL_2;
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
     const i={getAccountInfo:1,getMultipleAccounts:1,getLatestBlockhash:0}[c.method];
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
 let cache=null,refreshBusy=false,collectorInput=null;
 function publishWatermark(slot){if(!collectorInput||collectorInput.destroyed||collectorInput.writableEnded||collectorInput.writableLength>10000)return;try{collectorInput.write(JSON.stringify({kind:'rpc_watermark',slot,wall_ms:Date.now()})+'\n')}catch(err){fail('watermark',safe(err));}}
 const online=new OnlinePumpSdk(shared);
 async function refresh(){
   if(refreshBusy)return;refreshBusy=true;
   const start=performance.now();
   try{
     const [global,feeConfig,hash,slot]=await Promise.all([online.fetchGlobal(),online.fetchFeeConfig(),shared.getLatestBlockhashAndContext('finalized'),shared.getSlot('processed')]);
     const valid=await shared.isBlockhashValid(hash.value.blockhash,{commitment:'confirmed'});
     check(valid.value===true,'CACHE_BLOCKHASH_INVALID');
     cache={global,feeConfig,blockhash:hash.value.blockhash,lastValidBlockHeight:hash.value.lastValidBlockHeight,slot,validatedAt:performance.now(),refreshMs:elapsed(start)};
     publishWatermark(slot);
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
 async function optimized(e){
   const r={mode:'stream_first_signing_only',status:'FAILED'},t=performance.now();
   try{
     const w=cache;check(w&&performance.now()-w.validatedAt<=6500,'CACHE_STALE');
     r.cacheAgeMs=+(performance.now()-w.validatedAt).toFixed(3);
     r.cacheSlotLag=w.slot-e.slot;
     r.feedCreatedAgeMs=Number.isFinite(e.stream_created_ms)?Date.now()-e.stream_created_ms:null;
     r.feedWatermarkLag=e.watermark_lag_slots??null;
     check(r.cacheSlotLag<=12&&r.cacheSlotLag>=-30,'BACKGROUND_SLOT_INCONSISTENT');
     const mint=new PublicKey(e.mint),curve=bondingCurvePda(mint);
     const a=e.stream_curve;
     r.curveMatched=Boolean(a);r.curveDeltaMs=e.curve_delta_ms??null;
     check(curve.toBase58()===e.curve,'SOURCE_CURVE_PDA_MISMATCH');
     const ataA=getAssociatedTokenAddressSync(mint,owner.publicKey,false,TOKEN_PROGRAM_ID);
     const ataB=getAssociatedTokenAddressSync(mint,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);

     // A coherent RPC batch remains mandatory for fallback. Stream-only signing
     // is not independently audited in this pilot.
     async function audit(){
       const started=performance.now();r.snapshotAttempts=[];
       const {provider,value:batch}=await acquireSnapshot({
         providers:['helius','publicnode'],
         read:(provider,signal)=>readSnapshot(provider,[mint,curve,ataA,ataB],e.slot,signal),
         attempts:r.snapshotAttempts,hedgeMs:12,retryDelays:[25,75,150],
         validate:candidate=>{
           check(candidate.context.slot>=e.slot&&candidate.context.slot-e.slot<=12,'MARKET_SNAPSHOT_STALE');
           check(candidate.value[0]&&candidate.value[1],'PROCESSED_MARKET_NOT_VISIBLE');
         }
       });
       r.snapshotProvider=provider;r.auditSlot=batch.context.slot;r.auditMs=elapsed(started);
       const [mintInfo,curveInfo,legacyAta,token22Ata]=batch.value;
       check(mintInfo&&curveInfo,'PROCESSED_MARKET_NOT_VISIBLE');
       check(mintInfo.owner.equals(TOKEN_PROGRAM_ID)||mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID),'MINT_PROGRAM_INVALID');
       check(!mintInfo.executable&&mintInfo.lamports>0,'MINT_ACCOUNT_INVALID');
       const decodedMint=unpackMint(mint,mintInfo,mintInfo.owner);
       check(decodedMint.isInitialized,'MINT_UNINITIALIZED');
       check(curveInfo.owner.equals(pumpProgram)&&!curveInfo.executable&&curveInfo.lamports>0&&curveInfo.data.subarray(0,8).equals(curveTag),'CURVE_ACCOUNT_INVALID');
       for(const [address,info,program] of [[ataA,legacyAta,TOKEN_PROGRAM_ID],[ataB,token22Ata,TOKEN_2022_PROGRAM_ID]]){
         if(info){const acct=unpackAccount(address,info,program);check(acct.owner.equals(owner.publicKey)&&acct.mint.equals(mint)&&acct.isInitialized&&!acct.isFrozen&&!info.executable,'WALLET_ATA_INVALID');}
       }
       r.streamCurveBytesMatch=r.streamValidated?Buffer.from(a.data_b64,'base64').equals(curveInfo.data):null;
       const legacy=mintInfo.owner.equals(TOKEN_PROGRAM_ID);
       return {slot:batch.context.slot,mintInfo,decimals:decodedMint.decimals,curveInfo,userAta:legacy?ataA:ataB,associatedUserAccountInfo:legacy?legacyAta:token22Ata};
     }

     const noRpc=new Proxy({},{get(){throw Error('SNAPSHOT_BUILDER_NETWORK_ACCESS')}});
     let evidence=null,snap=null,tx=null,buildStarted=null;
     const localStateStarted=performance.now();
     try{
       evidence=streamEvidence(e,{expectedCurve:curve.toBase58(),pumpProgram:pumpProgram.toBase58(),curveTag,
         deriveCurveAta:program=>getAssociatedTokenAddressSync(mint,curve,true,new PublicKey(program)).toBase58(),
         maxAgeMs:100});
       r.streamValidated=true;r.fastEligible=true;
     }catch(err){r.streamValidated=false;r.fastEligible=false;r.fastFallbackReason=safe(err);}
     r.streamStateLookupMs=elapsed(localStateStarted);

     if(evidence){
       const program=new PublicKey(evidence.proof.program);
       const userAta=getAssociatedTokenAddressSync(mint,owner.publicKey,false,program);
       snap={mintDescriptor:{program,decimals:evidence.proof.decimals},curveInfo:{owner:pumpProgram,lamports:evidence.lamports,executable:false,data:evidence.data},userAta,associatedUserAccountInfo:null,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash};
       // Null is only an instruction-generation hint; the explicit idempotent
       // create below is required regardless of actual account existence.
       try{
         buildStarted=performance.now();
         tx=await fastBuilder(noRpc,intent(e),snap);
         const message=tx.message;
         const matches=message.compiledInstructions.filter(ix=>message.staticAccountKeys[ix.programIdIndex].equals(ASSOCIATED_TOKEN_PROGRAM_ID)&&message.staticAccountKeys[ix.accountKeyIndexes[1]]?.equals(userAta));
         check(matches.length===1,'QA_STREAM_ATA_CREATE_COUNT');
         const ix=matches[0],keys=Array.from(ix.accountKeyIndexes,i=>message.staticAccountKeys[i]);
         check(ix.data.length===1&&ix.data[0]===1&&keys[0]?.equals(owner.publicKey)&&keys[2]?.equals(owner.publicKey)&&keys[3]?.equals(mint)&&keys[4]?.toBase58()==='11111111111111111111111111111111'&&keys[5]?.equals(program),'QA_STREAM_ATA_NOT_IDEMPOTENT');
         r.idempotentAtaVerified=true;
         r.path='stream';r.stateFetchMs=r.streamStateLookupMs;r.snapshotSlot=e.slot;
       }catch(err){r.fastFallbackReason=safe(err);tx=null;snap=null;}
     }

     if(!tx){
       r.path='rpc_fallback';
       const stateStarted=performance.now(),b=await audit();
       r.stateFetchMs=elapsed(stateStarted);r.snapshotSlot=b.slot;r.snapshotValidated=true;
       snap={...b,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash};
       buildStarted=performance.now();tx=await fastBuilder(noRpc,intent(e),snap);
     }
     r.localBuildMs=elapsed(buildStarted);
     sign(tx,r);r.localBuildAndSignMs=elapsed(buildStarted);
     r.pathToSignedMs=elapsed(t);r.arrivalToSignedMs=Date.now()-e.arrival_wall_ms;
     r.status='SIGNED_ONLY';
   }catch(err){r.error=safe(err);}
   return r;
 }
 const child=spawn('python',['-u','qa-home/qa/publicnode-pump-speed-collector.py'],{cwd:root,env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,QA_SAMPLE_LIMIT:String(limit)},stdio:['pipe','pipe','pipe']});
 collectorInput=child.stdin;collectorInput.on('error',err=>fail('watermark',safe(err)));if(cache)publishWatermark(cache.slot);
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
       row.optimized=await optimized(e);
     }catch(err){row.error=safe(err);}
     finally{console.log(JSON.stringify(row));save();}
   }
 }finally{clearInterval(timer);}
 // Drain stdout to EOF before checking exit; do not kill a normally exiting
 // collector just because the OS has not delivered its exit event yet.
 const code=await exit;
 const reports={};
 const signed=r=>r.optimized?.status==='SIGNED_ONLY'&&Number.isFinite(r.optimized.arrivalToSignedMs)&&r.optimized.arrivalToSignedMs>=0;
 for(const kind of ['launch','buy']){
   const cohort=rows.filter(r=>r.event.kind===kind),successes=cohort.filter(signed).map(r=>r.optimized);
   reports[kind]={observed:cohort.length,signed:successes.length,streamSigned:successes.filter(r=>r.path==='stream').length,
     fallbackSigned:successes.filter(r=>r.path==='rpc_fallback').length,arrivalToSigned:dist(successes.map(r=>r.arrivalToSignedMs)),
     localBuildAndSign:dist(successes.map(r=>r.localBuildAndSignMs)),feedCreatedAgeMs:dist(successes.map(r=>r.feedCreatedAgeMs)),
     under15ms:successes.filter(r=>r.arrivalToSignedMs<15).length,under50ms:successes.filter(r=>r.arrivalToSignedMs<50).length};
 }
 const unique=new Set(rows.map(r=>JSON.stringify([r.event.signature,r.event.curve,r.event.slot]))).size;
 const speed=code===0&&collector?.completed===true&&unique===2*limit&&rows.length===2*limit&&Object.values(reports).every(r=>r.observed===limit&&r.signed===limit&&r.under15ms>=Math.ceil(limit/2)&&r.under50ms===limit);
 const summary={observed:rows.length,unique,signed:rows.filter(signed).length,speedPilotPassed:speed,collector,collectorExitCode:code,reports,
   broadcasts:0,simulations:0,sourceConfirmation:'not performed',signer:'ephemeral unfunded',notes:'Small live pilot, not a population P99 estimate; all sampled failures count as misses.'};
 save(summary);console.log('SPEED_PILOT_AGGREGATE='+JSON.stringify(summary));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## Signing-only pilot: '+(speed?'PASS':'FAIL')+'\n\n'+
  '| Signal | Signed | Median arrival-to-sign (ms) | Maximum (ms) | Under 15 ms | Under 50 ms |\n|---|---:|---:|---:|---:|---:|\n'+
  Object.entries(reports).map(([k,r])=>'| '+[k,r.signed+'/'+limit,r.arrivalToSigned?.p50??'N/A',r.arrivalToSigned?.max??'N/A',r.under15ms,r.under50ms].join(' | ')+' |').join('\n')+
  '\n\nNo simulation, confirmation, or broadcast; no funded key. Sample sizes are too small to establish a production P99.\n');
 process.exitCode=speed?0:2;
}
main().catch(e=>{console.error('SPEED_PILOT_FAILED='+safe(e));if(!fs.existsSync(resultPath))save();process.exitCode=1});

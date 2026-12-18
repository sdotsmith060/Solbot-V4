'use strict';
// Isolated paired QA: original confirmed builder vs snapshot-fed variant.
// Only read-only RPC and signed simulation are permitted. Never broadcast.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');
const {sameBounds,rejectionType,recoveryTrigger,refreshWithBackup}=require('./publicnode-pump-recovery-policy.cjs');
const {rewriteLegacyBuy,readFixedBudgetBounds}=require('./publicnode-pump-fixed-budget.cjs');
const {streamEvidence,confirmedProof,confirmedCurveWriteProof}=require('./publicnode-pump-stream-state.cjs');
const {evaluate,createWorkPool}=require('./publicnode-pump-acceptance.cjs');
const {patchStreamBuilder}=require('./publicnode-pump-builder-patch.cjs');
const root=process.cwd(),src=path.join(root,'bot/src');
const req=createRequire(path.join(src,'package.json'));
process.env.TS_NODE_PROJECT=path.join(src,'tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,unpackMint,unpackAccount}=req('@solana/spl-token');
const {OnlinePumpSdk,PUMP_SDK,bondingCurvePda,getBuySolAmountFromTokenAmount,getBuyTokenAmountFromSolAmount}=req('@pump-fun/pump-sdk');
const BN=req('bn.js');
const SOL_MINT=new PublicKey('So11111111111111111111111111111111111111112');
const EXPECTED='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const allowed=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getSlot','getTransaction','simulateTransaction','getBlockHeight','getMinimumBalanceForRentExemption','isBlockhashValid','getTokenAccountBalance','getTokenSupply','getVersion','getEpochInfo','getSignatureStatuses']);
const rows=[],cacheErrors=[],rpcCounts={},rpcFailures={};
const crypto=require('node:crypto');
const curveTag=crypto.createHash('sha256').update('account:BondingCurve').digest().subarray(0,8);
const pumpProgram=new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const mode='optimized';
const limit=50;
const collectionSeconds=480;
const maxInFlight=4;
const resultPath='results/pump-consolidated-acceptance.json';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const elapsed=t=>+(performance.now()-t).toFixed(3);
const check=(v,m)=>{if(!v)throw Error(m)};
const safe=e=>{const m=String(e?.message||'');return /^[A-Z][A-Z0-9_]+$/.test(m)?m:/429|rate.limit|too many/i.test(m)?'RATE_LIMIT':/minimum context slot/i.test(m)?'MIN_CONTEXT_SLOT':/timeout|abort/i.test(m)?'TIMEOUT':typeof e?.code==='number'?'RPC_'+e.code:String(e?.name||'Error')};
function save(summary){
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync(resultPath,JSON.stringify({rows,cacheErrors,rpcCounts,rpcFailures,summary,broadcasts:0},null,2));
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
 const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;delete process.env.RPC_URL_2;
 check(bytes.length===64,'MISSING_TEST_SIGNER');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));bytes.fill(0);
 check(owner.publicKey.toBase58()===EXPECTED,'WRONG_TEST_OWNER');
 const fastBuilder=snapshotBuilder();
 const count=(tag,method)=>{const k=tag+':'+method;rpcCounts[k]=(rpcCounts[k]||0)+1};
 const fail=(tag,reason)=>{const k=tag+':'+reason;rpcFailures[k]=(rpcFailures[k]||0)+1};
 async function transport(endpoint,init,tag){
   const cacheRead=tag==='cache_primary'||tag==='cache_backup';
   const tries=cacheRead?1:3;
   for(let i=0;i<tries;i++){
     try{
       const res=await fetch(endpoint,{...init,signal:AbortSignal.timeout(cacheRead?1500:5000)});
       if([429,502,503,504].includes(res.status)&&i<tries-1){fail(tag,'HTTP_'+res.status);await res.text();await sleep(150*(i+1));continue;}
       if(!res.ok)fail(tag,'HTTP_'+res.status);
       return res;
     }catch(e){fail(tag,safe(e));if(i===tries-1)throw e;await sleep(150*(i+1));}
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
 let cache=null,refreshBusy=false,collectorInput=null;
 function publishWatermark(slot){if(!collectorInput||collectorInput.destroyed||collectorInput.writableEnded||collectorInput.writableLength>10000)return;try{collectorInput.write(JSON.stringify({kind:'rpc_watermark',slot,wall_ms:Date.now()})+'\n')}catch(err){fail('watermark',safe(err));}}
 const cachePrimary=connection('cache_primary');
 const cacheBackup=connection('cache_backup',0,pub);
 async function refresh(){

   if(refreshBusy)return;refreshBusy=true;
   const start=performance.now();
   try{
     async function from(c){
       const online=new OnlinePumpSdk(c);
       const [global,feeConfig,hash,slot]=await Promise.all([online.fetchGlobal(),online.fetchFeeConfig(),c.getLatestBlockhashAndContext('finalized'),c.getSlot('processed')]);
       const valid=await c.isBlockhashValid(hash.value.blockhash,{commitment:'confirmed'});
       check(valid.value===true,'CACHE_BLOCKHASH_INVALID');
       return {global,feeConfig,blockhash:hash.value.blockhash,lastValidBlockHeight:hash.value.lastValidBlockHeight,slot,validatedAt:performance.now(),refreshMs:elapsed(start)};
     }
     const next=await refreshWithBackup(()=>from(cachePrimary),()=>from(cacheBackup),(provider,err)=>cacheErrors.push(provider+':'+safe(err)));
     if(next){cache=next;publishWatermark(next.slot);}
   }finally{refreshBusy=false;}
 }
 if(mode!=='baseline'){await refresh();check(cache,'CACHE_WARMUP_FAILED');}
 const timer=mode==='baseline'?null:setInterval(()=>{void refresh()},3000);
 const intent=e=>({direction:'buy',amount:0.001,mint:e.mint,user:owner.publicKey,slippageFraction:0.01,priorityFeeSol:0});
 function fixedInputRewrite(target,prior=null){
   return (ix,budget,tokens)=>{
     const rewritten=rewriteLegacyBuy(ix,budget,tokens,prior);
     target.budgetIntent=rewritten.bounds;target.initialQuotedTokens=rewritten.quotedTokens;
     return rewritten.data;
   };
 }
 function encodedBudget(tx,target){
   const trades=tx.message.compiledInstructions.filter(i=>tx.message.staticAccountKeys[i.programIdIndex].equals(pumpProgram));
   check(trades.length===1,'FIXED_BUDGET_TRADE_COUNT');
   const bounds=readFixedBudgetBounds(trades[0].data);
   sameBounds(bounds,target.budgetIntent);
   target.signedBudget=bounds;
   return bounds;
 }
 function sign(tx,r){
   check(tx.message.header.numRequiredSignatures===1&&tx.message.staticAccountKeys[0].equals(owner.publicKey),'SIGNER_POLICY');
   const t=performance.now();tx.sign([owner]);r.signMs=elapsed(t);
   check(tx.signatures[0]?.some(x=>x!==0),'SIGNATURE_MISSING');
   const bytes=tx.serialize();r.packetBytes=bytes.length;check(bytes.length<=1232,'PACKET_TOO_LARGE');return bytes;
 }
 async function simulate(bytes,commitment,slot,tag){
   const packet=Buffer.from(bytes).toString('base64');
   const cfg={encoding:'base64',commitment,sigVerify:true,replaceRecentBlockhash:false,minContextSlot:slot};
   const attempts=[],start=performance.now();let result=null,provider=null;
   // Same exact signed packet, no broadcast. First responsive IN-CONTEXT
   // result wins whether its execution succeeded or was rejected.
   // Never choose a provider based on whether the trade passed.
   try{
     const winner=await acquireSnapshot({
       providers:['helius','publicnode'],attempts,hedgeMs:12,retryDelays:[50,150,350],
       read:async(p,signal)=>{
         const endpoint=p==='helius'?url:pub,method='simulateTransaction';
         check([url,pub].includes(endpoint)&&allowed.has(method),'RAW_RPC_GUARD');
         count(tag+'_'+p,method);
         try{
           const res=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:[packet,cfg]}),signal:AbortSignal.any([signal,AbortSignal.timeout(1250)])});
           if(!res.ok)throw Error('HTTP_'+res.status);
           const d=await res.json();
           if(d.error)throw Error(d.error.code===-32016?'MIN_CONTEXT_SLOT':'RPC_RESPONSE_ERROR');
           check(d.id===1&&d.result,'SIMULATION_RESPONSE_INVALID');
           return d.result;
         }catch(err){const reason=safe(err);if(!signal.aborted)fail(tag+'_'+p,reason);throw Error(reason);}
       },
       validate:v=>{
         check(Number.isSafeInteger(v.context?.slot)&&v.context.slot>=slot&&v.value&&Object.hasOwn(v.value,'err'),'SIMULATION_CONTEXT_INVALID');
         check(v.value.err!=='BlockhashNotFound','SIMULATION_BLOCKHASH_NOT_FOUND');
       }
     });
     result=winner.value;provider=winner.provider;
   }catch(err){fail(tag,safe(err))}
   const anchorErrors=(result?.value?.logs||[]).filter(line=>typeof line==='string'&&line.includes('AnchorError')).map(line=>({account:line.match(/caused by account: ([A-Za-z0-9_]+)/)?.[1]??null,code:line.match(/Error Code: ([A-Za-z0-9_]+)/)?.[1]??null,number:Number(line.match(/Error Number: (\d+)/)?.[1]||0)})).filter(x=>x.code&&x.number).slice(0,5);
   return {ok:Boolean(result?.value&&result.value.err===null),ms:elapsed(start),provider,slot:result?.context?.slot??null,error:result?.value?.err??null,units:result?.value?.unitsConsumed??null,anchorErrors,attempts};
 }
 async function sourceConfirmed(e){
   const started=performance.now(),attempts=[];
   try{
     const winner=await acquireSnapshot({
       providers:['helius','publicnode'],hedgeMs:12,retryDelays:[250,500,1000],attempts,
       read:async(p,signal)=>{
         const endpoint=p==='helius'?url:pub,method='getSignatureStatuses',tag='source_confirmation_'+p;
         check([url,pub].includes(endpoint)&&allowed.has(method),'RAW_RPC_GUARD');count(tag,method);
         try{
           const res=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:[[e.signature]]}),signal:AbortSignal.any([signal,AbortSignal.timeout(1250)])});
           if(!res.ok)throw Error('HTTP_'+res.status);
           const d=await res.json();
           check(d.id===1&&!d.error&&Number.isSafeInteger(d.result?.context?.slot)&&Array.isArray(d.result.value)&&d.result.value.length===1,'SOURCE_STATUS_SCHEMA');
           return {context:d.result.context,value:d.result.value[0]};
         }catch(err){if(!signal.aborted)fail(tag,safe(err));throw err;}
       },
       validate:x=>{
         const v=x.value;
         check(v&&v.slot===e.slot&&x.context.slot>=e.slot&&Object.hasOwn(v,'err'),'SOURCE_STATUS_NOT_VISIBLE');
         check(v.err!==null||['confirmed','finalized'].includes(v.confirmationStatus),'SOURCE_NOT_CONFIRMED');
       }
     });
     return {ok:winner.value.value.err===null,ms:elapsed(started),provider:winner.provider};
   }catch(err){fail('source_confirmation',safe(err));return {ok:false,ms:elapsed(started)};}
 }
 async function verify(e,proof=confirmedProof){
   for(let i=0;i<3;i++){
     for(const [provider,endpoint] of [['helius',url],['publicnode',pub]]){
       try{
         const x=await rpc(endpoint,'verification','getTransaction',[e.signature,{commitment:'confirmed',encoding:'json',maxSupportedTransactionVersion:1}]);const tx=x.result;
         if(tx&&tx.slot===e.slot&&tx.meta?.err===null&&tx.transaction?.signatures?.includes(e.signature))return {ok:true,provider,version:tx.version??null,mintProofVerified:proof(e,tx)};
       }catch{}
     }await sleep(300);
   }return {ok:false};
 }
 async function optimized(e,confirmation){
   const r={mode:'stream_first_with_independent_audit',status:'FAILED'},t=performance.now();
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

     // The existing coherent batch remains mandatory for fallback and is
     // independently audited after signing on the experimental stream route.
     async function audit(minSlot=e.slot,metrics=r){
       const started=performance.now();metrics.snapshotAttempts=[];
       function validateBatch(batch){
         check(batch.context.slot>=minSlot&&batch.context.slot-e.slot<=12,'MARKET_SNAPSHOT_STALE');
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
         const legacy=mintInfo.owner.equals(TOKEN_PROGRAM_ID);
         return {slot:batch.context.slot,mintInfo,decimals:decodedMint.decimals,curveInfo,userAta:legacy?ataA:ataB,associatedUserAccountInfo:legacy?legacyAta:token22Ata};
       }
       const {provider,value:batch}=await acquireSnapshot({
         providers:['helius','publicnode'],
         read:(provider,signal)=>readSnapshot(provider,[mint,curve,ataA,ataB],minSlot,signal),
         attempts:metrics.snapshotAttempts,hedgeMs:12,retryDelays:[25,75,150],
         validate:validateBatch
       });
       metrics.snapshotProvider=provider;metrics.auditSlot=batch.context.slot;metrics.auditMs=elapsed(started);
       const validated=validateBatch(batch);
       metrics.streamCurveBytesMatch=r.streamValidated?Buffer.from((r.streamStateKind==='same_bank_latest'?e.stream_newer_curve:a).data_b64,'base64').equals(validated.curveInfo.data):null;
       return validated;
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
       snap={mintDescriptor:{program,decimals:evidence.proof.decimals},curveInfo:{owner:pumpProgram,lamports:evidence.lamports,executable:false,data:evidence.data},userAta,associatedUserAccountInfo:null,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash,fixedInputRewrite:fixedInputRewrite(r)};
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
         r.path='stream';r.streamStateKind=evidence.stateKind;r.stateWrite=evidence.stateWrite;r.stateFetchMs=r.streamStateLookupMs;r.snapshotSlot=e.slot;
       }catch(err){r.fastFallbackReason=safe(err);tx=null;snap=null;}
     }

     if(!tx){
       r.path='rpc_fallback';
       const stateStarted=performance.now(),b=await audit();
       r.stateFetchMs=elapsed(stateStarted);r.snapshotSlot=b.slot;r.snapshotValidated=true;
       snap={...b,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash,fixedInputRewrite:fixedInputRewrite(r)};
       buildStarted=performance.now();tx=await fastBuilder(noRpc,intent(e),snap);
     }
     r.localBuildMs=elapsed(buildStarted);
     const budgetBounds=encodedBudget(tx,r);const bytes=sign(tx,r);r.localBuildAndSignMs=elapsed(buildStarted);
     r.pathToSignedMs=elapsed(t);r.arrivalToSignedMs=Date.now()-e.arrival_wall_ms;
     // Do not time the asynchronous audit as local signing. A stream candidate
     // never counts as successful without this independent audit and exact
     // signed simulations at both commitments.
     let auditPromise=null;
     if(r.path==='stream'){
       auditPromise=audit().then(b=>{
         check(b.mintInfo.owner.equals(snap.mintDescriptor.program)&&b.decimals===snap.mintDescriptor.decimals,'STREAM_MINT_AUDIT_MISMATCH');
         r.snapshotValidated=true;r.mintDescriptorAudited=true;
         // Diagnose price drift at the independently fetched state without
         // modifying the original signed packet, its price cap or acceptance.
         try{
           const before=PUMP_SDK.decodeBondingCurve(snap.curveInfo),after=PUMP_SDK.decodeBondingCurve(b.curveInfo);
           const fields=['virtualTokenReserves','virtualSolReserves','virtualQuoteReserves','realTokenReserves','tokenTotalSupply'];
           r.curveAudit={creatorChanged:before.creator?.toBase58()!==after.creator?.toBase58(),completeChanged:before.complete!==after.complete,changedFields:fields.filter(k=>String(before[k])!==String(after[k]))};
           const quote=getBuySolAmountFromTokenAmount({global:w.global,feeConfig:w.feeConfig,mintSupply:after.tokenTotalSupply,bondingCurve:after,quoteMint:SOL_MINT,amount:new BN(budgetBounds.tokens)});
           const output=getBuyTokenAmountFromSolAmount({global:w.global,feeConfig:w.feeConfig,mintSupply:after.tokenTotalSupply,bondingCurve:after,quoteMint:SOL_MINT,amount:new BN(budgetBounds.cap)});
           r.signedQuoteAudit={instructionTag:budgetBounds.tag,minTokensOut:budgetBounds.tokens,spendLamports:budgetBounds.cap,auditQuoteLamports:quote.toString(),auditQuoteTokens:output.toString(),auditQuoteBelowMin:BigInt(output.toString())<BigInt(budgetBounds.tokens)};
         }catch(err){r.quoteAuditError=safe(err);}
         return true;
       }).catch(err=>{r.auditError=safe(err);return false;});
     }
     async function both(packet,slot,tag,target){
       const processed=simulate(packet,'processed',slot,tag+'_processed').then(x=>{target.processedSimulation=x;target.arrivalToProcessedSimulationMs=Date.now()-e.arrival_wall_ms;});
       const confirmedWork=confirmation.then(async c=>{
         target.confirmationWaitMs=c.ms;
         if(c.ok){target.confirmedSimulation=await simulate(packet,'confirmed',slot,tag+'_confirmed');target.arrivalToConfirmedSimulationMs=Date.now()-e.arrival_wall_ms;}
       });
       await Promise.all([processed,confirmedWork]);
     }
     await both(bytes,Math.max(e.slot,r.snapshotSlot),'initial',r);
     if(auditPromise)await auditPromise;
     r.initialStatus=r.snapshotValidated&&r.processedSimulation?.ok&&r.confirmedSimulation?.ok?'SIMULATION_PASS':r.auditError?'AUDIT_REJECTED':'SIMULATION_REJECTED';
     r.status=r.initialStatus;
     r.initialOutcomes={processed:rejectionType(r.processedSimulation),confirmed:rejectionType(r.confirmedSimulation)};
     const trigger=recoveryTrigger(r.processedSimulation,r.confirmedSimulation);
     // One fresh-state recovery, never an RPC retry that shops for a successful
     // execution. Exact original minimum output AND spend remain unchanged.
     if(r.status!=='SIMULATION_PASS'&&trigger&&r.snapshotValidated&&(r.path!=='stream'||r.mintDescriptorAudited)){
       const recovery=r.recovery={trigger,status:'FAILED'};
       try{
         check(Date.now()-e.arrival_wall_ms<=2000,'RECOVERY_SIGNAL_EXPIRED');
         const ix=tx.message.compiledInstructions.find(i=>tx.message.staticAccountKeys[i.programIdIndex].equals(pumpProgram));
         const bounds=readFixedBudgetBounds(ix.data);sameBounds(bounds,budgetBounds);recovery.originalBounds=bounds;
         const minSlot=Math.max(e.slot,r.auditSlot||0,r.snapshotSlot||0,r.processedSimulation?.slot||0,r.confirmedSimulation?.slot||0);
         const b=await audit(minSlot,recovery);
         const freshCache=cache;
         check(freshCache&&performance.now()-freshCache.validatedAt<=6500,'RECOVERY_CACHE_STALE');
         check(freshCache.slot-b.slot<=12&&freshCache.slot-b.slot>=-30,'RECOVERY_CACHE_SLOT_MISMATCH');
         if(r.path==='stream')check(b.mintInfo.owner.equals(snap.mintDescriptor.program)&&b.decimals===snap.mintDescriptor.decimals,'RECOVERY_MINT_MISMATCH');
         else check(b.mintInfo.owner.equals(snap.mintInfo.owner)&&b.decimals===snap.decimals,'RECOVERY_MINT_MISMATCH');
         const fresh=PUMP_SDK.decodeBondingCurve(b.curveInfo);
         check(!fresh.complete,'RECOVERY_CURVE_COMPLETE');
         const quote=getBuySolAmountFromTokenAmount({global:freshCache.global,feeConfig:freshCache.feeConfig,mintSupply:fresh.tokenTotalSupply,bondingCurve:fresh,quoteMint:SOL_MINT,amount:new BN(bounds.tokens)});
         const output=getBuyTokenAmountFromSolAmount({global:freshCache.global,feeConfig:freshCache.feeConfig,mintSupply:fresh.tokenTotalSupply,bondingCurve:fresh,quoteMint:SOL_MINT,amount:new BN(bounds.cap)});
         recovery.freshQuoteLamports=quote.toString();recovery.freshQuoteTokens=output.toString();
         if(BigInt(output.toString())<BigInt(bounds.tokens)){
           // Count a protected refusal only when both SDK quote directions agree.
           check(BigInt(quote.toString())>BigInt(bounds.cap),'RECOVERY_QUOTE_ROUNDING_MISMATCH');
           throw Error('RECOVERY_PRICE_CAP_EXCEEDED');
         }
         check(BigInt(quote.toString())<=BigInt(bounds.cap),'RECOVERY_QUOTE_ROUNDING_MISMATCH');
         check(Date.now()-e.arrival_wall_ms<=2000,'RECOVERY_SIGNAL_EXPIRED');
         const recovered=await fastBuilder(noRpc,intent(e),{...b,global:freshCache.global,feeConfig:freshCache.feeConfig,blockhash:freshCache.blockhash,fixedInputRewrite:fixedInputRewrite(recovery,bounds),fixedInputRecovery:true});
         const recoveredBounds=encodedBudget(recovered,recovery);sameBounds(bounds,recoveredBounds);recovery.recoveredBounds=recoveredBounds;
         check(Date.now()-e.arrival_wall_ms<=2000,'RECOVERY_SIGNAL_EXPIRED');
         const packet=sign(recovered,recovery);recovery.signedAtMs=Date.now()-e.arrival_wall_ms;
         await both(packet,b.slot,'recovery',recovery);
         recovery.status=recovery.processedSimulation?.ok&&recovery.confirmedSimulation?.ok?'SIMULATION_PASS':'SIMULATION_REJECTED';
         if(recovery.status==='SIMULATION_PASS')r.status='SIMULATION_PASS';
       }catch(err){recovery.error=safe(err);recovery.status=recovery.error==='RECOVERY_PRICE_CAP_EXCEEDED'?'SAFE_PRICE_REFUSAL':'RECOVERY_UNAVAILABLE';}
     }
   }catch(err){r.error=safe(err);}
   return r;
 }
 const child=spawn('python',['-u','qa-home/qa/publicnode-pump-execution-collector.py'],{cwd:root,env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,QA_SAMPLE_LIMIT:String(limit),QA_COLLECTION_SECONDS:String(collectionSeconds)},stdio:['pipe','pipe','pipe']});
 collectorInput=child.stdin;collectorInput.on('error',err=>fail('watermark',safe(err)));if(cache)publishWatermark(cache.slot);
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
 child.stderr.on('data',()=>{});
 const pool=createWorkPool(maxInFlight);
 let collector=null,peakInFlight=0;
 try{
   for await(const line of readline.createInterface({input:child.stdout,crlfDelay:Infinity})){
     const e=JSON.parse(line);
     if(e.kind==='collector_summary'){collector=e;continue;}
     const {stream_curve,stream_newer_curve,...publicEvent}=e;
     const row={event:publicEvent,queueMs:Date.now()-e.arrival_wall_ms,curveMatched:!!stream_curve};
     rows.push(row);
     const started=pool.start(async()=>{
       try{
         check(['launch','buy'].includes(e.kind)&&Number.isSafeInteger(e.slot)&&e.slot>0,'INVALID_EVENT');
         check(new PublicKey(e.mint).toBase58()===e.mint,'INVALID_MINT');
         if(row.queueMs>5000){row.skip='STALE_QUEUE';return;}
         const confirmation=sourceConfirmed(e).catch(()=>({ok:false,ms:null}));
         row.optimized=await optimized(e,confirmation);
         row.source=await verify(row.event);
         if(row.optimized?.path==='stream'&&!row.source?.mintProofVerified){
           row.optimized.status='SOURCE_PROOF_REJECTED';row.optimized.error='CONFIRMED_MINT_PROOF_MISMATCH';
         }else if(row.optimized?.path==='stream'&&row.optimized.streamStateKind==='same_bank_latest'){
           const verifiedWrite=await verify(row.optimized.stateWrite,(w,tx)=>confirmedCurveWriteProof(w,tx,pumpProgram.toBase58()));
           row.source.newerStateVerified=verifiedWrite.ok&&verifiedWrite.mintProofVerified;
           if(!row.source.newerStateVerified){
             row.optimized.status='NEWER_WRITE_PROOF_REJECTED';row.optimized.error='CONFIRMED_NEWER_CURVE_WRITE_MISMATCH';
           }
         }
       }catch(err){row.error=safe(err);}
       finally{console.log(JSON.stringify(row));}
     },err=>{row.error=safe(err);console.log(JSON.stringify(row));});
     if(!started){row.skip='QA_IN_FLIGHT_LIMIT';console.log(JSON.stringify(row));}
     peakInFlight=Math.max(peakInFlight,pool.active);
   }
 }finally{
   await pool.drain();
   clearInterval(timer);
 }
 const code=await exit;
 let balanceAfter=null;
 for(let i=0;i<3&&balanceAfter===null;i++){
   try{balanceAfter=await shared.getBalance(owner.publicKey,'confirmed');}
   catch(err){fail('balance_after',safe(err));await sleep(300*(i+1));}
 }
 const gate=evaluate(rows,{limit,collector,collectorExitCode:code,balanceBefore,balanceAfter,broadcasts:0,requireFixedInput:true});
 const summary={...gate,collector,collectorExitCode:code,balanceBefore,balanceAfter,broadcasts:0,peakInFlight,cacheErrors,rpcCounts,rpcFailures,
  intentPolicy:{mode:'fixed_input',spendLamports:1000000,minOutputSlippageBps:100},
  notes:'100 sampled unique launch/buy events; fixed-input exact signed simulations; no broadcasts. Initial signing and signing of the eventually executable packet are reported separately. Economic refusals are not executions; technical reliability does not override the original combined gate.'};
 save(summary);console.log('CONSOLIDATED_ACCEPTANCE='+JSON.stringify(summary));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '## Consolidated no-send acceptance\n\nInitial signing: '+(gate.initialSpeedPassed?'PASS':'FAIL')+' · Technical: '+(gate.technicalPassed?'PASS':'FAIL')+' · Execution: '+(gate.executionPassed?'PASS':'FAIL')+' · Combined: '+(gate.combinedPassed?'PASS':'FAIL')+'\n\n'+
  '| Signal | Observed | Initial median (ms) | Executable median (ms) | First pass | Recovered | Executable | Safe refusals |\n|---|---:|---:|---:|---:|---:|---:|---:|\n'+
  Object.entries(gate.reports).map(([k,r])=>'| '+[k,r.observed,r.initialSigningMs?.p50??'N/A',r.executableSigningMs?.p50??'N/A',r.firstBothPass,r.recoveredPass,r.executionPass,r.safePriceRefusal].join(' | ')+' | ').join('\n')+
  '\n\nVerified '+gate.verified+'/100; initial signing <50 ms '+gate.initialUnder50+'/100; executable packet signing <50 ms '+gate.executableUnder50+'/100. Missing and rejected events remain in the denominator. Zero broadcasts; unchanged test balance: '+gate.safe+'.\n');
 process.exitCode=gate.combinedPassed?0:2;
}
main().catch(e=>{console.error('CONSOLIDATED_ACCEPTANCE_FAILED='+safe(e));if(!fs.existsSync(resultPath))save();process.exitCode=1});

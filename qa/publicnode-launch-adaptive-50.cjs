'use strict';
// Isolated paired QA: original confirmed builder vs snapshot-fed variant.
// Only read-only RPC and signed simulation are permitted. Never broadcast.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {spawn}=require('node:child_process'),readline=require('node:readline');
const {performance}=require('node:perf_hooks');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');
const {dualSimulation}=require('./publicnode-fixed-input-dual-simulation.cjs');
const {refreshWithBackup}=require('./publicnode-pump-recovery-policy.cjs');
const {createFixedBuilder}=require('./publicnode-fixed-input-stream-builder.cjs');
const {BUDGET,TAG,floorOutput,checkInstruction}=require('./publicnode-fixed-input-policy.cjs');
const {streamEvidence,confirmedProof,confirmedCurveWriteProof}=require('./publicnode-fixed-input-stream-state.cjs');
const {outcome,createWorkPool}=require('./publicnode-fixed-input-stream-acceptance.cjs');
const {launchProof,priority,floor,model}=require('./publicnode-launch-paper-policy.cjs');
const {RULE,scenarios,threshold,gate,summarizeAdaptive}=require('./publicnode-launch-adaptive-policy.cjs');
const HORIZONS=[5,15];

const root=process.cwd(),src=path.join(root,'bot/src');
const req=createRequire(path.join(src,'package.json'));
process.env.TS_NODE_PROJECT=path.join(src,'tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,TransactionMessage,VersionedTransaction,ComputeBudgetProgram}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,unpackMint,unpackAccount}=req('@solana/spl-token');
const {OnlinePumpSdk,PUMP_SDK,bondingCurvePda,getBuyV3TokenAmountFromQuoteAmount,getSellSolAmountFromTokenAmount}=req('@pump-fun/pump-sdk');
const BN=req('bn.js');
const SOL_MINT=new PublicKey('So11111111111111111111111111111111111111112');
const EXPECTED='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const allowed=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getSlot','getTransaction','simulateTransaction','getBlockHeight','getMinimumBalanceForRentExemption','isBlockhashValid','getTokenAccountBalance','getTokenSupply','getVersion','getEpochInfo','getSignatureStatuses','getFeeForMessage','getRecentPrioritizationFees']);
const rows=[],cacheErrors=[],rpcCounts={},rpcFailures={};
const crypto=require('node:crypto');
const curveTag=crypto.createHash('sha256').update('account:BondingCurve').digest().subarray(0,8);
const pumpProgram=new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const mode='optimized';
const limit=50;
const sessions=1,sessionLimit=50,collectionSeconds=360;
checkSamplePolicy();
function checkSamplePolicy(){if(sessions*sessionLimit!==limit)throw Error('INVALID_SAMPLE_POLICY');}
const maxInFlight=4;
const markTasks=[];
const watchers=new Map();
const observedTrades=new Map(),observedCurves=new Map(),pathContexts=new Map(),truncatedCurves=new Set(),truncatedTrades=new Set();
const resultPath='results/launch-paper-adaptive-50.json';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const elapsed=t=>+(performance.now()-t).toFixed(3);
const check=(v,m)=>{if(!v)throw Error(m)};
const safe=e=>{const m=String(e?.message||'');return /^[A-Z][A-Z0-9_]+$/.test(m)?m:/429|rate.limit|too many/i.test(m)?'RATE_LIMIT':/minimum context slot/i.test(m)?'MIN_CONTEXT_SLOT':/timeout|abort/i.test(m)?'TIMEOUT':typeof e?.code==='number'?'RPC_'+e.code:String(e?.name||'Error')};
function save(summary){
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync(resultPath,JSON.stringify({rows,cacheErrors,rpcCounts,rpcFailures,summary,broadcasts:0},null,2));
 fs.writeFileSync('results/observed-launch-activity.json',JSON.stringify({trades:Object.fromEntries(observedTrades),curves:Object.fromEntries(observedCurves),truncatedCurves:[...truncatedCurves],truncatedTrades:[...truncatedTrades]}));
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
 const fixed=createFixedBuilder({PUMP_SDK,getBuyV3TokenAmountFromQuoteAmount,BN,PublicKey,TransactionMessage,VersionedTransaction,ComputeBudgetProgram,TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,pumpProgram,SOL_MINT});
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
       check((global.buybackFeeRecipients||[]).some(k=>k&&!k.equals(PublicKey.default)),'FIXED_BUYBACK_RECIPIENT_MISSING');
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

 function sign(tx,r){
   check(tx.message.header.numRequiredSignatures===1&&tx.message.staticAccountKeys[0].equals(owner.publicKey),'SIGNER_POLICY');
   const t=performance.now();tx.sign([owner]);r.signMs=elapsed(t);
   check(tx.signatures[0]?.some(x=>x!==0),'SIGNATURE_MISSING');
   const bytes=tx.serialize();r.packetBytes=bytes.length;check(bytes.length<=1232,'PACKET_TOO_LARGE');return bytes;
 }
 async function simulate(bytes,commitment,slot,tag,output,retryDelays=[50,150,350]){
   const packet=Buffer.from(bytes).toString('base64');
   const cfg={encoding:'base64',commitment,sigVerify:true,replaceRecentBlockhash:false,minContextSlot:slot,accounts:{encoding:'base64',addresses:[output.userAta.toBase58()]}};
   const attempts=[],start=performance.now();let result=null,provider=null;
   // Same exact signed packet, no broadcast. First responsive IN-CONTEXT
   // result wins whether its execution succeeded or was rejected.
   // Never choose a provider based on whether the trade passed.
   try{
     const winner=await acquireSnapshot({
       providers:['helius','publicnode'],attempts,hedgeMs:12,retryDelays,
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
   let postTokens=null,outputError=null;
   if(result?.value?.err===null)try{
     const z=result.value.accounts?.[0];check(z&&z.owner===output.program.toBase58()&&z.data?.[1]==='base64','SIMULATION_OUTPUT_MISSING');
     const acct=unpackAccount(output.userAta,{...z,owner:new PublicKey(z.owner),data:Buffer.from(z.data[0],'base64')},output.program);
     check(acct.mint.equals(output.mint)&&acct.owner.equals(owner.publicKey),'SIMULATION_OUTPUT_ACCOUNT_MISMATCH');postTokens=acct.amount.toString();
     var postAtaLamports=z.lamports;
   }catch(err){outputError=safe(err);}
   return {ok:Boolean(result?.value&&result.value.err===null),ms:elapsed(start),provider,slot:result?.context?.slot??null,error:result?.value?.err??null,units:result?.value?.unitsConsumed??null,anchorErrors,attempts,postTokens,postAtaLamports,outputError};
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
         if(tx&&tx.slot===e.slot&&tx.meta?.err===null&&tx.transaction?.signatures?.includes(e.signature))return {ok:true,provider,version:tx.version??null,mintProofVerified:proof(e,tx),launchVerified:launchProof(e,tx)};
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
     const curveAtaA=getAssociatedTokenAddressSync(mint,curve,true,TOKEN_PROGRAM_ID),curveAtaB=getAssociatedTokenAddressSync(mint,curve,true,TOKEN_2022_PROGRAM_ID);

     // The existing coherent batch remains mandatory for fallback and is
     // independently audited after signing on the experimental stream route.
     async function audit(minSlot=e.slot,metrics=r){
       const started=performance.now();metrics.snapshotAttempts=[];
       function validateBatch(batch){
         check(batch.context.slot>=minSlot&&batch.context.slot-e.slot<=12,'MARKET_SNAPSHOT_STALE');
         const [mintInfo,curveInfo,legacyAta,token22Ata,legacyCurveAta,token22CurveAta]=batch.value;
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
         const baseInfo=legacy?legacyCurveAta:token22CurveAta,baseAddress=legacy?curveAtaA:curveAtaB;
         check(baseInfo?.owner.equals(mintInfo.owner)&&!baseInfo.executable,'CURVE_TOKEN_ACCOUNT_MISSING');
         const base=unpackAccount(baseAddress,baseInfo,mintInfo.owner);
         check(base.owner.equals(curve)&&base.mint.equals(mint)&&base.isInitialized&&!base.isFrozen,'CURVE_TOKEN_ACCOUNT_INVALID');
         const userInfo=legacy?legacyAta:token22Ata,userAta=legacy?ataA:ataB;
         return {slot:batch.context.slot,mintInfo,decimals:decodedMint.decimals,curveInfo,userAta,associatedUserAccountInfo:userInfo,curveBaseTokenBalance:base.amount.toString(),preTokens:userInfo?unpackAccount(userAta,userInfo,mintInfo.owner).amount.toString():'0'};
       }
       const {provider,value:batch}=await acquireSnapshot({
         providers:['helius','publicnode'],
         read:(provider,signal)=>readSnapshot(provider,[mint,curve,ataA,ataB,curveAtaA,curveAtaB],minSlot,signal),
         attempts:metrics.snapshotAttempts,hedgeMs:12,retryDelays:[25,75,150],
         validate:validateBatch
       });
       metrics.snapshotProvider=provider;metrics.auditSlot=batch.context.slot;metrics.auditMs=elapsed(started);
       const validated=validateBatch(batch);
       metrics.streamCurveBytesMatch=r.streamValidated?Buffer.from((r.streamStateKind==='same_bank_latest'?e.stream_newer_curve:a).data_b64,'base64').equals(validated.curveInfo.data):null;
       return validated;
     }


     let evidence=null,snap=null,tx=null,built=null,buildStarted=null,auditSnapshot=null,acceptedTx=null;
     const localStateStarted=performance.now();
     try{
       evidence=streamEvidence(e,{expectedCurve:curve.toBase58(),pumpProgram:pumpProgram.toBase58(),curveTag,
         deriveCurveAta:program=>getAssociatedTokenAddressSync(mint,curve,true,new PublicKey(program)).toBase58(),
         maxAgeMs:100});
       r.streamValidated=true;
       // A newer curve write does not carry the newer token-account balance.
       // Use a coherent RPC snapshot rather than pretending the previous balance is current.
       if(evidence.stateKind!=='source_exact'){r.fastFallbackReason='NEWER_CURVE_BALANCE_REQUIRES_COHERENT_READ';evidence=null;}
       r.fastEligible=Boolean(evidence);
     }catch(err){r.streamValidated=false;r.fastEligible=false;r.fastFallbackReason=safe(err);}
     r.streamStateLookupMs=elapsed(localStateStarted);

     if(evidence){
       const program=new PublicKey(evidence.proof.program);
       const userAta=getAssociatedTokenAddressSync(mint,owner.publicKey,false,program);
       snap={mintDescriptor:{program,decimals:evidence.proof.decimals},curveInfo:{owner:pumpProgram,lamports:evidence.lamports,executable:false,data:evidence.data},curveBaseTokenBalance:evidence.proof.balance_amount,userAta,associatedUserAccountInfo:null,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash};
       // Null is only an instruction-generation hint; the explicit idempotent
       // create below is required regardless of actual account existence.
       try{
         buildStarted=performance.now();
         built=await fixed.build({mint,user:owner.publicKey,snap});tx=built.tx;
         const message=tx.message;
         const matches=message.compiledInstructions.filter(ix=>message.staticAccountKeys[ix.programIdIndex].equals(ASSOCIATED_TOKEN_PROGRAM_ID)&&message.staticAccountKeys[ix.accountKeyIndexes[1]]?.equals(userAta));
         check(matches.length===1,'QA_STREAM_ATA_CREATE_COUNT');
         const ix=matches[0],keys=Array.from(ix.accountKeyIndexes,i=>message.staticAccountKeys[i]);
         check(ix.data.length===1&&ix.data[0]===1&&keys[0]?.equals(owner.publicKey)&&keys[2]?.equals(owner.publicKey)&&keys[3]?.equals(mint)&&keys[4]?.toBase58()==='11111111111111111111111111111111'&&keys[5]?.equals(program),'QA_STREAM_ATA_NOT_IDEMPOTENT');
         r.idempotentAtaVerified=true;
         r.path='stream';r.streamStateKind=evidence.stateKind;r.stateWrite=evidence.stateWrite;r.stateFetchMs=r.streamStateLookupMs;r.snapshotSlot=e.slot;
       }catch(err){r.fastFallbackReason=safe(err);tx=null;built=null;snap=null;}
     }

     if(!tx){
       r.path='rpc_fallback';
       const stateStarted=performance.now(),b=await audit();
       r.stateFetchMs=elapsed(stateStarted);r.snapshotSlot=b.slot;r.snapshotValidated=true;auditSnapshot=b;
       snap={...b,global:w.global,feeConfig:w.feeConfig,blockhash:w.blockhash};
       buildStarted=performance.now();built=await fixed.build({mint,user:owner.publicKey,snap});tx=built.tx;
     }
     r.bounds=built.bounds;const output={mint,userAta:snap.userAta,program:snap.mintDescriptor?.program??snap.mintInfo.owner};
     r.localBuildMs=elapsed(buildStarted);
     const bytes=sign(tx,r);acceptedTx=tx;r.localBuildAndSignMs=elapsed(buildStarted);
     r.pathToSignedMs=elapsed(t);r.arrivalToSignedMs=Date.now()-e.arrival_wall_ms;
     // Do not time the asynchronous audit as local signing. A stream candidate
     // never counts as successful without this independent audit and exact
     // signed simulations at both commitments.
     let auditPromise=null;
     if(r.path==='stream'){
       auditPromise=audit().then(b=>{
         check(b.mintInfo.owner.equals(snap.mintDescriptor.program)&&b.decimals===snap.mintDescriptor.decimals,'STREAM_MINT_AUDIT_MISMATCH');
         r.snapshotValidated=true;r.mintDescriptorAudited=true;
         auditSnapshot=b;
         try{r.auditQuoteOutput=fixed.quote({...b,global:w.global,feeConfig:w.feeConfig}).quoted.toString();}
         catch(err){r.quoteAuditError=safe(err);}
         return true;
       }).catch(err=>{r.auditError=safe(err);return false;});
     }
     async function both(packet,slot,tag,target){
       await dualSimulation({target,slot,confirmation,now:()=>Date.now()-e.arrival_wall_ms,
         simulate:(commitment,minSlot,suffix,delays)=>simulate(packet,commitment,minSlot,tag+'_'+suffix,output,delays)});
     }
     await both(bytes,Math.max(e.slot,r.snapshotSlot),'initial',r);
     if(auditPromise)await auditPromise;
     function validateOutputs(target,startingTokens){
       for(const sim of [target.processedSimulation,target.confirmedSimulation]){
         if(!sim||!sim.ok)continue;
         try{
           check(sim.postTokens!=null&&startingTokens!=null,'SIMULATION_OUTPUT_EVIDENCE_MISSING');
           const received=BigInt(sim.postTokens)-BigInt(startingTokens);
           check(received>=BigInt(r.bounds.minimumOutput),'SIMULATION_OUTPUT_BELOW_FLOOR');
           sim.receivedTokens=received.toString();sim.outputVerified=true;
         }catch(err){sim.outputVerified=false;sim.outputError=safe(err);}
       }
     }
     const bothPass=o=>o.processedSimulation?.ok===true&&o.processedSimulation?.outputVerified===true&&o.confirmedSimulation?.ok===true&&o.confirmedSimulation?.outputVerified===true;
     const kind=sim=>sim?.ok?(sim.outputVerified?'passed':'output_unverified'):sim?.slot==null?'unavailable':sim.error?.InstructionError?.[1]?.Custom===6042&&sim.anchorErrors?.some(x=>x.number===6042&&x.code.toLowerCase()==='buyslippagebelowmintokensout')?'price_floor':'other';
     validateOutputs(r,auditSnapshot?.preTokens);
     r.initialStatus=r.snapshotValidated&&bothPass(r)?'SIMULATION_PASS':r.auditError?'AUDIT_REJECTED':'SIMULATION_REJECTED';
     r.status=r.initialStatus;
     r.initialOutcomes={processed:kind(r.processedSimulation),confirmed:kind(r.confirmedSimulation)};
     const types=Object.values(r.initialOutcomes);
     // Same budget, same original minimum output; no tolerance increase or
     // retry after arbitrary program errors. The fresh read verifies price drift.
     if(r.status!=='SIMULATION_PASS'&&types.includes('price_floor')&&types.every(x=>x==='price_floor'||x==='passed')&&r.snapshotValidated&&(r.path!=='stream'||r.mintDescriptorAudited)){
       const recovery=r.recovery={trigger:'price_floor',status:'FAILED',originalBounds:r.bounds};
       try{
         const minSlot=Math.max(e.slot,r.auditSlot||0,r.snapshotSlot||0,r.processedSimulation?.slot||0,r.confirmedSimulation?.slot||0);
         const b=auditSnapshot?.slot>=minSlot?auditSnapshot:await audit(minSlot,recovery);
         recovery.auditSlot=b.slot;
         const freshCache=cache;
         check(freshCache&&performance.now()-freshCache.validatedAt<=6500,'RECOVERY_CACHE_STALE');
         check(freshCache.slot-b.slot<=12&&freshCache.slot-b.slot>=-30,'RECOVERY_CACHE_SLOT_MISMATCH');
         check(b.mintInfo.owner.equals(output.program),'RECOVERY_MINT_MISMATCH');
         const fresh={...b,global:freshCache.global,feeConfig:freshCache.feeConfig,blockhash:freshCache.blockhash};
         const quote=fixed.quote(fresh).quoted;
         recovery.freshQuoteOutput=quote.toString();
         check(quote>=BigInt(r.bounds.minimumOutput),'FIXED_PRICE_CAP_EXCEEDED');
         check(Date.now()-e.arrival_wall_ms<=2000,'RECOVERY_SIGNAL_EXPIRED');
         const candidate=await fixed.build({mint,user:owner.publicKey,snap:fresh,prior:r.bounds});
         recovery.recoveredBounds=candidate.bounds;
         check(JSON.stringify(candidate.bounds)===JSON.stringify(r.bounds),'FIXED_RECOVERY_BOUND_MISMATCH');
         check(Date.now()-e.arrival_wall_ms<=2000,'RECOVERY_SIGNAL_EXPIRED');
         const packet=sign(candidate.tx,recovery);recovery.signedAtMs=Date.now()-e.arrival_wall_ms;
         await both(packet,b.slot,'recovery',recovery);validateOutputs(recovery,b.preTokens);
         recovery.status=bothPass(recovery)?'SIMULATION_PASS':'SIMULATION_REJECTED';
         if(recovery.status==='SIMULATION_PASS'){r.status='SIMULATION_PASS';acceptedTx=candidate.tx;}
       }catch(err){recovery.error=safe(err);recovery.status=recovery.error==='FIXED_PRICE_CAP_EXCEEDED'?'SAFE_PRICE_REFUSAL':'RECOVERY_UNAVAILABLE';}
     }
     if(r.status==='SIMULATION_PASS'){
       const selected=r.recovery?.status==='SIMULATION_PASS'?r.recovery:r;
       const ps=selected.processedSimulation,cs=selected.confirmedSimulation;
       const inventory=[BigInt(ps.receivedTokens),BigInt(cs.receivedTokens)].reduce((a,b)=>a<b?a:b);
       const entryAt=Date.now(),entrySlot=Math.max(ps.slot,cs.slot);
       const oldRent=auditSnapshot?.associatedUserAccountInfo?.lamports??0;
       const rent=Math.max(0,(cs.postAtaLamports??0)-oldRent);
       const paper=r.paper={entryAccepted:true,entryAtUtc:new Date(entryAt).toISOString(),entryElapsedMs:entryAt-e.arrival_wall_ms,entrySlot,inventory:inventory.toString(),ataRentLocked:rent,horizonsSeconds:HORIZONS,marks:Object.fromEntries(HORIZONS.map(s=>[String(s),{status:'PENDING'}]))};
       paper.adaptive={decision:null,mark:{status:'PENDING'},gate:null,streamQuotes:0,lateUpdates:0};
       // Both observed-cost lookups have a bounded independent fallback; a
       // missing fee must never remove a priced position from the explicit
       // base and stress scenarios.
       const fees=async(message)=>{
         const read=async(c)=>Promise.allSettled([c.getFeeForMessage(message,'confirmed'),c.getRecentPrioritizationFees({lockedWritableAccounts:[curve]})]);
         const extract=([base,f])=>({base:base.status==='fulfilled'&&Number.isSafeInteger(base.value?.value)?base.value.value:null,
           rates:f.status==='fulfilled'?f.value.map(x=>x.prioritizationFee).filter(x=>Number.isSafeInteger(x)&&x>=0).sort((a,b)=>a-b):[]});
         let v=extract(await read(shared)),fallback=false;
         if(v.base===null||!v.rates.length){const other=extract(await read(cacheBackup));fallback=true;v={base:v.base??other.base,rates:v.rates.length?v.rates:other.rates};}
         if(v.base===null||!v.rates.length)return null;
         const p90=v.rates[Math.max(0,Math.ceil(v.rates.length*.9)-1)];
         return {base:v.base,priority:priority(p90).toString(),p90MicroLamportsPerCU:p90,prioritySamples:v.rates.length,fallback};
       };
       const entryCosts=fees(acceptedTx.message).then(x=>{paper.entryCosts=x;return x}).catch(()=>null);
       pathContexts.set(e.mint,{global:w.global,feeConfig:w.feeConfig});
       // First responsive independent state at the scheduled quote time;
       // never select a later, better price. No exit is submitted.
       const capture=async(mark,dueAt,minSlot,label)=>{
         try{
           await sleep(Math.max(0,dueAt-Date.now()));
           mark.requestedElapsedMs=Date.now()-entryAt;
           const curveAta=getAssociatedTokenAddressSync(mint,curve,true,output.program);
           const attempts=[];
           const {provider,value:batch}=await acquireSnapshot({providers:['helius','publicnode'],attempts,hedgeMs:12,retryDelays:[25,75,150],read:(p,signal)=>readSnapshot(p,[curve,curveAta],minSlot,signal),validate:x=>{
             check(x.context.slot>=minSlot&&x.value[0]?.owner.equals(pumpProgram)&&x.value[1]?.owner.equals(output.program),'PAPER_MARK_INVALID');
           }});
           mark.elapsedMs=Date.now()-entryAt;mark.slot=batch.context.slot;mark.provider=provider;mark.attempts=attempts;
           check(Date.now()<=dueAt+2000,'PAPER_MARK_LATE');
           const [ci,ai]=batch.value,curveState=PUMP_SDK.decodeBondingCurve(ci);
           check(!curveState.complete,'PAPER_MIGRATED_UNPRICED');
           check(!curveState.isCashbackCoin&&(!curveState.quoteMint||curveState.quoteMint.equals(PublicKey.default)||curveState.quoteMint.equals(SOL_MINT)),'PAPER_EXIT_SCOPE');
           const ata=unpackAccount(curveAta,ai,output.program);check(ata.owner.equals(curve)&&ata.mint.equals(mint),'PAPER_EXIT_ATA_MISMATCH');
           const cw=cache;check(cw&&performance.now()-cw.validatedAt<=6500,'PAPER_FEE_CACHE_STALE');
           const quoted=BigInt(getSellSolAmountFromTokenAmount({global:cw.global,feeConfig:cw.feeConfig,mintSupply:curveState.tokenTotalSupply,bondingCurve:curveState,amount:new BN(inventory.toString())}).toString());
           check(quoted>0n,'PAPER_EXIT_ZERO_QUOTE');
           const protectedProceeds=floor(quoted);mark.venueNetQuoteLamports=quoted.toString();mark.protectedProceedsLamports=protectedProceeds.toString();
           const buyback=(cw.global.buybackFeeRecipients||[]).find(k=>k&&!k.equals(PublicKey.default));check(buyback,'PAPER_EXIT_BUYBACK');
           const buildStarted=performance.now();
           const ix=await PUMP_SDK.getSellV3InstructionRaw({user:owner.publicKey,mint,amount:new BN(inventory.toString()),quoteAmount:new BN(protectedProceeds.toString()),tokenProgram:output.program,quoteMint:SOL_MINT,quoteTokenProgram:TOKEN_PROGRAM_ID,buybackFeeRecipient:buyback});
           const d=Buffer.from(ix.data),disc=crypto.createHash('sha256').update('global:sell_v3').digest().subarray(0,8);
           check(ix.programId.equals(pumpProgram)&&d.length>=24&&d.subarray(0,8).equals(disc)&&d.readBigUInt64LE(8)===inventory&&d.readBigUInt64LE(16)===protectedProceeds&&ix.keys.length===17&&ix.keys[1].pubkey.equals(mint)&&ix.keys[5].pubkey.equals(curve)&&ix.keys[8].pubkey.equals(owner.publicKey)&&ix.keys[9].pubkey.equals(output.userAta),'PAPER_SELL_INTENT');
           const exit=new VersionedTransaction(new TransactionMessage({payerKey:owner.publicKey,recentBlockhash:cw.blockhash,instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:400000}),ix]}).compileToV0Message());
           check(exit.message.header.numRequiredSignatures===1&&exit.message.staticAccountKeys[0].equals(owner.publicKey),'PAPER_EXIT_SIGNER');
           exit.sign([owner]);check(exit.serialize().length<=1232,'PAPER_SELL_PACKET_TOO_LARGE');
           mark.exitBuildSignMs=elapsed(buildStarted);mark.exitSigned=true;
           const ss=scenarios(quoted,BigInt(rent));mark.baseModel=ss.base;mark.stressModel=ss.stress;
           mark.status='SHADOW_QUOTE';
           const [ec,xc]=await Promise.all([entryCosts,fees(exit.message).catch(()=>null)]);mark.exitCosts=xc;
           mark.observedFeesComplete=Boolean(ec&&xc);
           if(ec&&xc)mark.model=model({proceeds:protectedProceeds,entryFee:ec.base,exitFee:xc.base,entryPriority:ec.priority,exitPriority:xc.priority,rent});
           // Shadow mark: the hypothetical buy never populated a real ATA.
         }catch(err){mark.status='UNPRICED';mark.error=safe(err);}
         finally{console.log('PAPER_EXIT='+JSON.stringify({mint:e.mint,signature:e.signature,label,mark}));}
       };
       for(const seconds of HORIZONS)markTasks.push(capture(paper.marks[String(seconds)],entryAt+seconds*1000,entrySlot,String(seconds)));
       const adaptive=paper.adaptive;let last=null,extended=false,latestSlot=-1,latestWrite=-1;
       const decide=(reason,signal=null,extra={})=>{
         if(adaptive.decision)return;
         const now=Date.now();adaptive.decision={reason,elapsedMs:now-entryAt,utc:new Date(now).toISOString(),signal:signal?{slot:signal.slot,quote:signal.quote.toString(),arrivalElapsedMs:signal.wallMs-entryAt}:null,...extra};
         watchers.delete(e.mint);
         markTasks.push(capture(adaptive.mark,now+RULE.reactionMs,Math.max(entrySlot,signal?.slot??0),'adaptive'));
       };
       watchers.set(e.mint,(a)=>{
         if(adaptive.decision)return;
         const now=Date.now();
         try{
           if(a.arrival_wall_ms<entryAt||a.slot<entrySlot||a.slot<latestSlot||(a.slot===latestSlot&&a.write_version<=latestWrite))return;
           if(now-a.arrival_wall_ms>1500){adaptive.lateUpdates++;return;}
           if(now-entryAt>RULE.hardDeadlineMs){decide('time_exit_15s',last);return;}
           const data=Buffer.from(a.data_b64,'base64');
           check(a.curve===e.curve&&a.owner===pumpProgram.toBase58()&&!a.executable&&data.subarray(0,8).equals(curveTag),'ADAPTIVE_STREAM_SCHEMA');
           const st=PUMP_SDK.decodeBondingCurve({data,owner:pumpProgram,lamports:a.lamports,executable:false});
           if(st.complete){decide('migration_observed',last);return;}
           if(st.isCashbackCoin||(st.quoteMint&&!st.quoteMint.equals(PublicKey.default)&&!st.quoteMint.equals(SOL_MINT)))return;
           const q=BigInt(getSellSolAmountFromTokenAmount({global:w.global,feeConfig:w.feeConfig,mintSupply:st.tokenTotalSupply,bondingCurve:st,amount:new BN(inventory.toString())}).toString());
           if(q<=0n)return;
           latestSlot=a.slot;latestWrite=a.write_version;last={slot:a.slot,quote:q,wallMs:a.arrival_wall_ms};adaptive.streamQuotes++;
           const why=threshold(q);if(why)decide(why,last);
         }catch(err){adaptive.lastStreamError=safe(err);}
       });
       markTasks.push((async()=>{
         await sleep(Math.max(0,entryAt+RULE.gateMs-Date.now()));
         if(adaptive.decision)return;
         const now=Date.now(),tr=(observedTrades.get(e.mint)||[]).filter(t=>!t.same_launch_transaction&&t.observed_wall_ms>now-RULE.gateWindowMs&&t.observed_wall_ms<=now);
         const buyCount=new Set(tr.filter(t=>t.trade.startsWith('buy')).map(t=>t.signature)).size,sellCount=new Set(tr.filter(t=>t.trade.startsWith('sell')).map(t=>t.signature)).size;
         const quoteAgeMs=last?now-last.wallMs:null;
         const result=gate({quote:last?.quote,quoteAgeMs,buyCount,sellCount});
         adaptive.gate={elapsedMs:now-entryAt,result,buyCount,sellCount,quoteAgeMs,venueQuoteLamports:last?.quote.toString()??null};
         if(result==='extend'){extended=true;return;}
         decide(result,last);
       })());
       markTasks.push((async()=>{
         await sleep(Math.max(0,entryAt+RULE.hardDeadlineMs-Date.now()));
         if(!adaptive.decision)decide('time_exit_15s',last,{extended});
       })());
     }
   }catch(err){r.error=safe(err);if(['FIXED_V3_CASHBACK_UNSUPPORTED','FIXED_NON_SOL_CURVE','FIXED_CURVE_COMPLETE','FIXED_MIGRATION_BOUNDARY_EXCLUDED'].includes(r.error))r.status='OUTSIDE_V3_SCOPE';}
   return r;
 }
 let peakInFlight=0,hardStop=false;
 async function collectSession(session){
   const child=spawn('python',['-u','qa-home/qa/publicnode-launch-adaptive-collector.py'],{cwd:root,env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,QA_SAMPLE_LIMIT:String(sessionLimit),QA_COLLECTION_SECONDS:String(collectionSeconds)},stdio:['pipe','pipe','pipe']});
   collectorInput=child.stdin;collectorInput.on('error',err=>fail('watermark',safe(err)));if(cache)publishWatermark(cache.slot);
   const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
   child.stderr.on('data',()=>{});
   let collector=null;
   const pool=createWorkPool(maxInFlight);
   try{
     for await(const line of readline.createInterface({input:child.stdout,crlfDelay:Infinity})){
       const e=JSON.parse(line);
       if(e.kind==='collector_summary'){collector=e;continue;}
       if(e.kind==='observed_trade'){
         const v=observedTrades.get(e.mint)||[];if(v.length<10000)v.push(e);else truncatedTrades.add(e.mint);observedTrades.set(e.mint,v);continue;
       }
       if(e.kind==='observed_curve'){
         const v=observedCurves.get(e.mint)||[];if(v.length<10000)v.push(e.account);else truncatedCurves.add(e.mint);observedCurves.set(e.mint,v);watchers.get(e.mint)?.(e.account);continue;
       }
       const {stream_curve,stream_newer_curve,...publicEvent}=e;
       const row={event:publicEvent,session,queueMs:Date.now()-e.arrival_wall_ms,curveMatched:!!stream_curve};
       rows.push(row);
       const started=pool.start(async()=>{
         try{
           check(e.kind==='launch'&&Number.isSafeInteger(e.slot)&&e.slot>0,'INVALID_EVENT');
           check(new PublicKey(e.mint).toBase58()===e.mint,'INVALID_MINT');
           if(row.queueMs>5000){row.skip='STALE_QUEUE';return;}
           const confirmation=sourceConfirmed(e).catch(()=>({ok:false,ms:null}));
           row.optimized=await optimized(e,confirmation);
           row.source=await verify(row.event);
           if(!row.source?.launchVerified){row.optimized.status='LAUNCH_PROOF_REJECTED';row.optimized.error='NOT_CONFIRMED_CREATION';}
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
         finally{
         const o=row.optimized||{};
         if(['SDK_V3_ACCOUNT_LAYOUT','WRONG_V3_DISCRIMINATOR','FIXED_SPEND_MISMATCH','OUTPUT_FLOOR_MISMATCH','PARTIAL_FILL_NOT_DISABLED','FIXED_BUYBACK_RECIPIENT_MISSING'].includes(o.error)||[o.processedSimulation,o.confirmedSimulation].some(x=>x?.error?.InstructionError?.[1]?.Custom===101)){hardStop=true;child.kill('SIGTERM');}
         console.log(JSON.stringify(row));
       }
       },err=>{row.error=safe(err);console.log(JSON.stringify(row));});
       if(!started){row.skip='QA_IN_FLIGHT_LIMIT';console.log(JSON.stringify(row));}
       peakInFlight=Math.max(peakInFlight,pool.active);
     }
   }finally{
     await pool.drain();
     collectorInput=null;
   }
   const code=await exit;
   return {session,collector,code};
 }
 const sessionEvidence=[];
 try{
   for(let session=1;session<=sessions;session++){
     const proof=await collectSession(session);
     sessionEvidence.push(proof);console.log('COLLECTION_SESSION='+JSON.stringify(proof));
     if(hardStop)break;
   }
   for(let n=0;n<markTasks.length;){n=markTasks.length;await Promise.allSettled(markTasks.slice(0,n));}
 }finally{clearInterval(timer);}
 const code=sessionEvidence.length===sessions&&sessionEvidence.every(s=>s.code===0)?0:1;
 const collector={completed:sessionEvidence.length===sessions&&sessionEvidence.every(s=>s.collector?.completed===true),sessions:sessionEvidence};
 let balanceAfter=null;
 for(let i=0;i<3&&balanceAfter===null;i++){
   try{balanceAfter=await shared.getBalance(owner.publicKey,'confirmed');}
   catch(err){fail('balance_after',safe(err));await sleep(300*(i+1));}
 }
 // Process observed activity only after the live entries and fixed marks have finished.
 // This avoids adding quote-path work to the latency-critical signing route.
 for(const row of rows){
   const e=row.event,o=row.optimized,p=o?.paper;
   if(!p?.entryAccepted||!row.source?.launchVerified||o.status!=='SIMULATION_PASS')continue;
   const entryAt=Date.parse(p.entryAtUtc),signedAt=e.arrival_wall_ms+o.arrivalToSignedMs;
   const trades=observedTrades.get(e.mint)||[],buys=trades.filter(t=>t.trade.startsWith('buy'));
   const distinct=(arr)=>new Set(arr.map(t=>t.signature)).size;
   const ext=buys.filter(t=>!t.same_launch_transaction&&t.slot>=e.slot);
   row.buyerObservation={beforeFirstSigning:distinct(ext.filter(t=>t.observed_wall_ms<=signedAt)),beforeEntrySimulation:distinct(ext.filter(t=>t.observed_wall_ms<=entryAt)),sameLaunchBuy:buys.some(t=>t.same_launch_transaction),firstExternalBuyObservedMs:ext.length?Math.min(...ext.map(t=>t.observed_wall_ms-e.arrival_wall_ms)):null,tradesTruncated:truncatedTrades.has(e.mint),note:'Observed processed stream arrivals, not proven inclusion order or actual buyer rank.'};
   const ctx=pathContexts.get(e.mint);if(!ctx)continue;
   const points=[],seen=new Set();let invalid=0;
   for(const a of observedCurves.get(e.mint)||[]){
     const elapsed=a.arrival_wall_ms-entryAt;
     if(elapsed<0||elapsed>15000||a.slot<p.entrySlot)continue;
     const id=a.slot+':'+a.write_version+':'+a.signature;if(seen.has(id))continue;seen.add(id);
     try{
       const data=Buffer.from(a.data_b64,'base64');
       check(a.curve===e.curve&&a.owner===pumpProgram.toBase58()&&!a.executable&&data.subarray(0,8).equals(curveTag),'STREAM_PATH_SCHEMA');
       const st=PUMP_SDK.decodeBondingCurve({data,owner:pumpProgram,lamports:a.lamports,executable:false});
       if(st.complete||st.isCashbackCoin||(st.quoteMint&&!st.quoteMint.equals(PublicKey.default)&&!st.quoteMint.equals(SOL_MINT)))continue;
       const q=BigInt(getSellSolAmountFromTokenAmount({global:ctx.global,feeConfig:ctx.feeConfig,mintSupply:st.tokenTotalSupply,bondingCurve:st,amount:new BN(p.inventory)}).toString());
       if(q>0n)points.push({elapsedMs:Math.round(elapsed),slot:a.slot,signature:a.signature,venueQuoteLamports:q.toString()});
     }catch{invalid++}
   }
   points.sort((a,b)=>a.elapsedMs-b.elapsedMs);
   const peak=points.reduce((a,x)=>!a||BigInt(x.venueQuoteLamports)>BigInt(a.venueQuoteLamports)?x:a,null);
   const trough=points.reduce((a,x)=>!a||BigInt(x.venueQuoteLamports)<BigInt(a.venueQuoteLamports)?x:a,null);
   row.trajectory={count:points.length,invalid,truncated:truncatedCurves.has(e.mint),peak,trough,firstObservedDown20:points.find(x=>BigInt(x.venueQuoteLamports)<=800000n)||null,firstObservedUp25:points.find(x=>BigInt(x.venueQuoteLamports)>=1250000n)||null,points,note:'Indicative observed bonding-curve quotes using entry fee config; not independently verified point-by-point, nor executable fills. No interpolation or fabricated prices.'};
 }
 const paper=summarizeAdaptive(rows,limit);
 const technical=rows.map(outcome);
 const summary={...paper,collector,collectorExitCode:code,collectionComplete:collector.completed,balanceBefore,balanceAfter,balanceUnchanged:balanceBefore===balanceAfter,broadcasts:0,peakInFlight,cacheErrors,rpcCounts,rpcFailures,priceRefusals:technical.filter(x=>x.price).length,technicalEntryPass:technical.filter(x=>x.executable).length,protocol:'50 new Pump CreateV2 SOL curve launches at original 3s cadence; unchanged immediate 0.001 SOL entry and 1% guard; fixed 5/15s reference quotes, one adaptive no-send exit per accepted launch; observed curve quote triggers modeled net -20% or +25%; at 5s extend only for a fresh positive net quote and more observed external buy than sell transactions, hard deadline 15s; quote independent current state 250ms after adaptive decision (modeled landing delay, not actual execution); 1% exit allowance, 0.5% modeled application fee per leg, actual fee lookups separately from base 5k/leg and +20k priority stress scenario; no real fills or proven profitability.'};
 summary.evaluationComplete=paper.complete&&collector.completed&&code===0&&balanceBefore===balanceAfter;
 save(summary);console.log('LAUNCH_ADAPTIVE_50='+JSON.stringify(summary));process.exitCode=summary.evaluationComplete?0:2;
}
main().catch(e=>{console.error('CONSOLIDATED_ACCEPTANCE_FAILED='+safe(e));if(!fs.existsSync(resultPath))save();process.exitCode=1});

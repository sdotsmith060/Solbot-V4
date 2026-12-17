'use strict';
// QA only: measure the existing direct Pump builder, sign with the existing
// Test owner and simulate. No transaction bytes or secrets are logged or stored.
const path=require('node:path'), {createRequire}=require('node:module');
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const fs=require('node:fs');
const {performance}=require('node:perf_hooks');
const root=process.cwd();
const req=createRequire(path.join(root,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(root,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {buildDirectPumpCurveTransaction}=require(path.join(root,'bot/src/pumpCurveDirect.ts'));
const EXPECTED='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const EXPECTED_GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const rows=[];
const allow=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getSlot','getTransaction','simulateTransaction','getBlockHeight','getMinimumBalanceForRentExemption','isBlockhashValid','getTokenAccountBalance','getTokenSupply','getVersion','getEpochInfo','getSignatureStatuses']);
const stats={};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function check(c,m){if(!c)throw Error(m)}
function elapsed(t){return +(performance.now()-t).toFixed(3)}
function safeError(e){
 const m=String(e?.message||'');
 return /^[A-Z][A-Z0-9_]+(?:: [A-Za-z0-9]+)?$/.test(m)?m:(e?.name||'Error');
}
function save(){
 fs.mkdirSync('results',{recursive:true});
 fs.writeFileSync('results/pump-execution.json',JSON.stringify({rows,rpc:stats,broadcasts:0},null,2));
}
async function main(){
 check(process.env.DRY_RUN==='true'&&process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST','NO_SPEND_GUARD');
 const token=process.env.PUBLICNODE_TOKEN||'';
 check(/^[a-zA-Z0-9]+$/.test(token),'MISSING_PUBLICNODE_TOKEN');
 const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 check(bytes.length===64,'EXISTING_TEST_ENV_SIGNER_MISSING');
 const owner=Keypair.fromSecretKey(Uint8Array.from(bytes));
 bytes.fill(0);
 check(owner.publicKey.toBase58()===EXPECTED,'WRONG_TEST_OWNER');
 const publicUrl='https://solana-rpc.publicnode.com/'+token;
 const url=process.env.RPC_URL_2||'';
 check(url&&new URL(url).protocol==='https:'&&new URL(url).hostname==='mainnet.helius-rpc.com','EXISTING_HELIUS_TEST_RPC_MISSING');
 delete process.env.RPC_URL_2;
 let minimumSlot=0;
 const conn=new Connection(url,{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:async(input,init)=>{
   check(String(input)===url,'RPC_ENDPOINT_NOT_ALLOWED');
   const body=JSON.parse(String(init?.body||'{}'));
   const calls=Array.isArray(body)?body:[body];
   for(const c of calls){
     check(allow.has(c.method),'RPC_METHOD_NOT_ALLOWED');
     const index={getAccountInfo:1,getMultipleAccounts:1,getLatestBlockhash:0,simulateTransaction:1}[c.method];
     if(minimumSlot&&index!==undefined){
       c.params??=[];
       const cfg=c.params[index];
       c.params[index]={...(typeof cfg==='string'?{commitment:cfg}:cfg||{}),minContextSlot:minimumSlot};
     }
   }
   const t=performance.now();
   try{return await fetch(input,{...init,body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});}
   finally{for(const c of calls){const a=stats[c.method]??=[];a.push(elapsed(t));}}
 }});
 // The builder cannot call any write method through the allowlisted RPC transport.
 check(await conn.getGenesisHash()===EXPECTED_GENESIS,'WRONG_NETWORK');
 const rpcRead=async(endpoint,method,params)=>{
   check([url,publicUrl].includes(endpoint)&&allow.has(method),'READ_ONLY_RPC_GUARD');
   const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(5000)});
   const body=await response.json();
   const msg=String(body.error?.message||'');
   const reason=/minimum context slot/i.test(msg)?'MIN_CONTEXT_SLOT':/blockhash not found/i.test(msg)?'BLOCKHASH_NOT_FOUND':/signature verification/i.test(msg)?'SIGNATURE_VERIFICATION':/rate limit|too many/i.test(msg)?'RATE_LIMIT':body.error?'RPC_ERROR':null;
   return {status:response.status,errorCode:body.error?.code??null,reason,result:body.result??null};
 };
 const pn=await rpcRead(publicUrl,'getGenesisHash',[]);
 check(pn.result===EXPECTED_GENESIS,'PUBLICNODE_WRONG_NETWORK');
 const before=await conn.getBalance(owner.publicKey,'confirmed');
 console.log(JSON.stringify({kind:'preflight',owner:EXPECTED,balanceLamports:before,stateRpc:'helius-existing',eventRpc:'publicnode-grpc',broadcasts:0}));
 check(before>=12000000,'TEST_OWNER_INSUFFICIENT_EXISTING_BALANCE');
 const child=spawn('python',['-u','qa-home/qa/publicnode-pump-event-sample.py'],{cwd:root,env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token},stdio:['ignore','pipe','pipe']});
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 child.stderr.on('data',()=>{}); // do not echo unreviewed provider exception strings
 const lines=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
 let collectorSummary=null;
 try{
   for await(const line of lines){
     const e=JSON.parse(line);
     if(e.kind==='collector_summary'){collectorSummary=e;console.log(JSON.stringify(e));continue;}
     const row={...e,queueAndHandoffMs:Date.now()-e.arrival_wall_ms,status:'FAILED'};
     rows.push(row);let stage='validate';
     try{
       check(['launch','buy'].includes(e.kind),'UNKNOWN_EVENT_KIND');
       check(Number.isSafeInteger(e.slot)&&e.slot>0,'BAD_EVENT_SLOT');
       check(new PublicKey(e.mint).toBase58()===e.mint,'BAD_MINT');
       // Measure current state independently; stale samples are explicitly marked.
       const refStart=performance.now();
       const slot=await conn.getSlot('processed');
       row.slotCheckMs=elapsed(refStart);row.slotLag=slot-e.slot;
       if(row.slotLag>12||row.slotLag< -12||row.queueAndHandoffMs>5000){row.status='STALE_OR_INCONSISTENT_SAMPLE';continue;}
       // The unmodified builder uses confirmed commitment. Record this wait as
       // real latency; do not pretend a processed launch is already confirmed.
       stage='source_confirmation';
       const wait=performance.now();
       let confirmed=false;
       for(let attempt=0;attempt<14;attempt++){
         const st=await conn.getSignatureStatuses([e.signature]);
         const v=st.value[0];
         if(v&&v.slot===e.slot&&v.err===null&&['confirmed','finalized'].includes(v.confirmationStatus)){confirmed=true;break;}
         if(v&&v.err!==null)break;
         await sleep(200);
       }
       row.confirmationWaitMs=elapsed(wait);
       if(!confirmed){row.status='SOURCE_NOT_CONFIRMED_IN_WINDOW';continue;}
       row.sourceStatusConfirmed=true;
       minimumSlot=e.slot;
       stage='prepare';
       const t=performance.now();
       const tx=await buildDirectPumpCurveTransaction(conn,{
         direction:'buy',amount:0.001,mint:e.mint,user:owner.publicKey,
         slippageFraction:0.01,priorityFeeSol:0
       });
       row.prepareMs=elapsed(t);
       check(tx.message.header.numRequiredSignatures===1&&tx.message.staticAccountKeys[0].equals(owner.publicKey),'WRONG_SIGNER');
       // Use a still-valid finalized blockhash, which is shared by confirmed banks.
       // This is a QA-only envelope change before signing; all swap instructions
       // and the original source slot remain unchanged. Record its extra latency.
       stage='blockhash_check';
       const hashStart=performance.now();
       const oldHash=tx.message.recentBlockhash;
       const original=await rpcRead(url,'isBlockhashValid',[oldHash,{commitment:'confirmed',minContextSlot:e.slot}]);
       row.originalBlockhashValid=original.result?.value??null;
       row.originalBlockhashCheck={http:original.status,errorCode:original.errorCode,reason:original.reason,contextSlot:original.result?.context?.slot??null};
       const stable=await rpcRead(url,'getLatestBlockhash',[{commitment:'finalized'}]);
       const hash=stable.result?.value?.blockhash;
       check(typeof hash==='string'&&new PublicKey(hash).toBase58()===hash,'FINALIZED_BLOCKHASH_UNAVAILABLE');
       const validity=await rpcRead(url,'isBlockhashValid',[hash,{commitment:'confirmed',minContextSlot:e.slot}]);
       row.finalizedBlockhashCheck={http:validity.status,errorCode:validity.errorCode,reason:validity.reason,valid:validity.result?.value??null,contextSlot:validity.result?.context?.slot??null};
       check(validity.result?.value===true&&validity.result.context.slot>=e.slot,'FINALIZED_BLOCKHASH_NOT_VALID_AT_SOURCE');
       tx.message.recentBlockhash=hash;
       row.blockhashCheckMs=elapsed(hashStart);
       stage='sign';
       const sign=performance.now();tx.sign([owner]);row.signMs=elapsed(sign);
       check(tx.signatures.length===1&&tx.signatures[0].some(x=>x!==0),'MISSING_SIGNATURE');
       row.packetBytes=tx.serialize().length;check(row.packetBytes<=1232,'PACKET_TOO_LARGE');
       row.approxArrivalToSignedMs=Date.now()-e.arrival_wall_ms;
       stage='simulate';
       const sim=performance.now();
       // Use raw JSON-RPC for explicit sanitized diagnostics, retaining exact signed bytes,
       // sigVerify=true, replaceRecentBlockhash=false and minimum source context.
       const packet=Buffer.from(tx.serialize()).toString('base64');
       const cfg={encoding:'base64',commitment:'confirmed',sigVerify:true,replaceRecentBlockhash:false,minContextSlot:e.slot};
       row.simulationAttempts=[];
       let result=null;
       for(const [provider,endpoint] of [['helius',url],['publicnode',publicUrl]]){
         try{
           const st=performance.now();
           const response=await rpcRead(endpoint,'simulateTransaction',[packet,cfg]);
           const v=response.result;
           row.simulationAttempts.push({provider,ms:elapsed(st),http:response.status,errorCode:response.errorCode,reason:response.reason,slot:v?.context?.slot??null,error:v?.value?.err??null,units:v?.value?.unitsConsumed??null});
           if(v?.context?.slot>=e.slot&&v.value){
             result=v;
             row.simulatedBy=provider;
             // Do not retry genuine instruction failures with another provider.
             if(v.value.err!=='BlockhashNotFound')break;
           }
         }catch(err){row.simulationAttempts.push({provider,error:safeError(err)});}
       }
       row.simulateMs=elapsed(sim);
       check(result&&result.context.slot>=e.slot,'SIMULATION_CONTEXT_OR_RPC_UNAVAILABLE');
       row.simulationSlot=result.context.slot;
       row.unitsConsumed=result.value.unitsConsumed??null;row.simulationError=result.value.err;
       row.status=result.value.err===null?'SIMULATION_PASS':'SIMULATION_REJECTED';
       row.approxArrivalToSimulationMs=Date.now()-e.arrival_wall_ms;
       // Never send, reserve, execute or persist the signed envelope.
     }catch(err){row.failureStage=stage;row.error=safeError(err);}
     finally{minimumSlot=0;console.log(JSON.stringify({kind:'sample',...row}));save();}
   }
 }finally{if(child.exitCode===null)child.kill();}
 const code=await exit;check(code===0,'COLLECTOR_EXIT_NONZERO');
 check(collectorSummary,'COLLECTOR_SUMMARY_MISSING');
 // Verify original signature and slot via raw RPC response from independent
 // Helius, with PublicNode as an explicitly labeled secondary observation.
 for(const row of rows){
   row.sourceVerified=false;row.sourceVerification=[];
   for(let attempt=0;attempt<3&&!row.sourceVerified;attempt++){
     for(const [provider,endpoint] of [['helius',url],['publicnode',publicUrl]]){
       try{
         const x=await rpcRead(endpoint,'getTransaction',[row.signature,{commitment:'confirmed',encoding:'json',maxSupportedTransactionVersion:1}]);
         const tx=x.result;
         const ok=Boolean(tx&&tx.slot===row.slot&&tx.meta?.err===null&&tx.transaction?.signatures?.includes(row.signature));
         row.sourceVerification.push({provider,http:x.status,rpcErrorCode:x.errorCode,reason:x.reason,found:!!tx,slot:tx?.slot??null,version:tx?.version??null,matched:ok});
         if(ok){row.sourceVerified=true;row.verifiedBy=provider;break;}
       }catch(e){row.sourceVerification.push({provider,error:safeError(e)});}
     }
     if(!row.sourceVerified)await sleep(400);
   }
 }
 for(const row of rows)console.log(JSON.stringify({kind:'source_verification',eventKind:row.kind,signature:row.signature,verified:row.sourceVerified,attempts:row.sourceVerification}));
 const after=await conn.getBalance(owner.publicKey,'confirmed');
 const outcomes=['launch','buy'].map(kind=>({kind,observed:rows.filter(r=>r.kind===kind).length,passed:rows.filter(r=>r.kind===kind&&r.status==='SIMULATION_PASS'&&r.sourceVerified).length}));
 console.log(JSON.stringify({kind:'summary',outcomes,balanceBefore:before,balanceAfter:after,collectorSummary,broadcasts:0,rpc:stats}));
 fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
   '## Read-only live Pump transaction construction and simulation\n\n'+
   '| Signal | Observed | Verified source + signed simulation pass |\n|---|---:|---:|\n'+
   outcomes.map(x=>'| '+x.kind+' | '+x.observed+' | '+x.passed+' |').join('\n')+
   '\n\nNo transaction was broadcast. Signing and simulation use the existing Test owner; wall-clock arrival-to-stage intervals include handoff, queue, slot check and confirmed-source wait. Existing Helius RPC provides state; both RPCs may simulate the exact same signed envelope. The QA-only finalized blockhash validity check is timed separately. PublicNode provides gRPC events. See JSON for each stage. No claim about inclusion speed.\n');
 save();
 check(before===after,'TEST_BALANCE_CHANGED_DURING_RUN');
 if(outcomes.some(x=>x.passed<1))process.exitCode=2;
}
main().catch(e=>{console.error(JSON.stringify({kind:'fatal',error:safeError(e),broadcasts:0}));save();process.exitCode=1});

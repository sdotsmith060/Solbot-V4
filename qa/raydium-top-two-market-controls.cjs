'use strict';
// Isolated QA: read-only RPC, original production builders, never execute/send.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const http=require('node:http'),https=require('node:https');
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
let blocked=0,rpcCalls=0,mode='live',recorded=new Map(),replayReads=0;const rpcTrace=[];
const secondary='https://solana-rpc.publicnode.com/'+(process.env.PUBLICNODE_TOKEN||'');
if(!/^[a-zA-Z0-9]+$/.test(process.env.PUBLICNODE_TOKEN||''))throw Error('PUBLICNODE_REQUIRED');
const allowed=new Set(['getBalance','getSlot','getAccountInfo','getMultipleAccounts','getTokenAccountsByOwner','getTokenAccountBalance','getMint','getLatestBlockhash','isBlockhashValid','getMinimumBalanceForRentExemption','getEpochInfo','getBlockHeight','getFeeForMessage','getGenesisHash','getSignatureStatuses','simulateTransaction']);
function deny(){blocked++;throw Error('QA_NO_BROADCAST_GUARD')}
for(const n of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])Connection.prototype[n]=deny;
const rawFetch=globalThis.fetch.bind(globalThis);
async function guardedFetch(input,options={}){
  if(new URL(typeof input==='string'?input:input.url??input.href).href!==url.href)deny();
  let calls;try{const j=JSON.parse(String(options.body));calls=Array.isArray(j)?j:[j]}catch{deny()}
  if(!calls?.length||calls.some(x=>!allowed.has(x.method)))deny();
  const t=performance.now();
  const keys=calls.map(x=>JSON.stringify([x.method,x.params??[]]));
  if(mode==='replay'){
    const res=calls.map((x,i)=>{if(!recorded.has(keys[i]))throw Error('CACHE_MISS_'+x.method);replayReads++;const body=structuredClone(recorded.get(keys[i]));return {...body,id:x.id}});
    return new Response(JSON.stringify(Array.isArray(JSON.parse(String(options.body)))?res:res[0]),{status:200,headers:{'content-type':'application/json'}});
  }
  rpcCalls++;
  try{
    const signal=options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(2400)]):AbortSignal.timeout(2400);
    let r=await rawFetch(input,{...options,signal,redirect:'error'});
    if(r.status===429||r.status>=500){rpcCalls++;r=await rawFetch(secondary,{...options,signal,redirect:'error'})}
    rpcTrace.push({methods:calls.map(x=>x.method),ms:+(performance.now()-t).toFixed(2),status:r.status});
    if(mode==='capture'&&r.ok){
      const j=await r.clone().json();const values=Array.isArray(j)?j:[j];
      for(let i=0;i<calls.length;i++){const v=values.find(v=>v.id===calls[i].id);if(v&&!v.error&&Object.hasOwn(v,'result'))recorded.set(keys[i],v)}
    }
    return r;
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
const result={sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',rows:[],broadcasts:0,spentLamports:0,actualRankProven:false};
const file=path.join(out,'top-two-market-controls.json');
const started=performance.now(),deadline=started+63000;
const ms=t=>+(performance.now()-t).toFixed(3);
const safe=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g,'[REDACTED]').slice(0,180);
function emit(t,x){console.log(t+'='+JSON.stringify(x))}
function save(){result.rpcCalls=rpcCalls;result.blockedSubmissionAttempts=blocked;result.rpcTrace=rpcTrace.slice(-120);fs.writeFileSync(file,JSON.stringify(result,null,2))}
function getFile(n){try{return JSON.parse(fs.readFileSync(path.join(out,n)))}catch{return {}}}
function verify(tx,e){
 if(!(tx instanceof VersionedTransaction)||!tx.message.staticAccountKeys[0].equals(signer.publicKey))throw Error('UNEXPECTED_ENVELOPE');
 verifySignedVersionedTransaction(tx);
 if(tx.signatures.some(s=>!s.some(x=>x!==0))||tx.serialize().length>1232)throw Error('INVALID_PACKET');
 const keys=tx.message.staticAccountKeys.map(x=>x.toBase58());
 if(!keys.includes(e.pool)||!keys.includes(e.program))throw Error('POOL_OR_PROGRAM_NOT_IN_STATIC_KEYS');
 return tx
}
async function build(e){
 if(e.family==='LaunchLab')return buildVerifiedLaunchLabTrade(conn,signer,'buy',new PublicKey(e.mint),1000000n,e.pool,100);
 let p={id:e.pool};
 if(e.family==='AMM'){const sdk=await swap.getSDK();const data=await sdk.liquidity.getPoolInfoFromRpc({poolId:e.pool});p=data.poolInfo;if(!p||p.id!==e.pool)throw Error('AMM_METADATA_MISMATCH')}
 return swap.buildTx('buy',0.001,e.mint,p,e.family,0.01)
}
async function trial(e,source){
 const r={family:e.family,pool:e.pool,source,sourceSignature:e.signature,status:'NOT_SIGNED'};result.rows.push(r);
 let start=performance.now();try{
  const identity=await conn.getMultipleAccountsInfoAndContext([e.pool,...e.mints].map(x=>new PublicKey(x)),{commitment:'processed'});
  if(!identity.value[0]||identity.value[0].owner.toBase58()!==e.program)throw Error('POOL_OWNER_MISMATCH');
  if(identity.value.slice(1).some(x=>!x||x.owner.toBase58()!==SPL))throw Error('NON_CLASSIC_SPL_OBSERVATION_ONLY');
  r.identityMs=ms(start);r.identitySlot=identity.context.slot;
  recorded=new Map();mode='capture';const buildStart=performance.now(),tx=verify(await build(e),e);r.coldBuildVerifiedMs=ms(buildStart);r.coldIdentityToVerifiedMs=ms(start);r.status='COLD_SIGNED';r.cachedRpcKeys=recorded.size;mode='live';
  // Simulate freshly built signed packet on real mainnet. No sender.
  let valid=await conn.isBlockhashValid(tx.message.recentBlockhash,{commitment:'confirmed'});
  if(!valid.value)throw Error('COLD_BLOCKHASH_INVALID');
  const sim=await conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'});
  r.coldSimulationPassed=!sim.value.err;r.coldSimulationError=sim.value.err||null;r.coldSimulationSlot=sim.context.slot;
  if(!r.coldSimulationPassed){r.status='COLD_SIMULATION_REFUSED';return}
  // Diagnostic only: repeat original computation against identical captured read
  // responses, never reuse a signed tx or invoke a send. Any unseen read fails.
  // No external HTTP during this window. Report cache preparation outside timer.
  const oldHttp=http.request,oldHttps=https.request,oldHttpGet=http.get,oldHttpsGet=https.get,oldFetch=globalThis.fetch;
  const miss=()=>{throw Error('UNCACHED_EXTERNAL_NETWORK')};
  let cached=null;
  try{
    http.request=https.request=http.get=https.get=miss;globalThis.fetch=async()=>miss();
    mode='replay';replayReads=0;const t=performance.now();cached=verify(await build(e),e);r.cacheFedBuildVerifiedMs=ms(t);r.cacheReplayReads=replayReads;
    // Compare total signed message, including all actual instruction parameters,
    // accounts, signer, and blockhash. If different, refuse equivalence claim.
    r.cacheMessageMatchesCold=Buffer.from(cached.message.serialize()).equals(Buffer.from(tx.message.serialize()));
    r.status='CACHE_BUILD_VERIFIED_ONLY';
  }catch(err){r.cacheError=safe(err);r.status='COLD_PASS_CACHE_REFUSED'}
  finally{mode='live';http.request=oldHttp;https.request=oldHttps;http.get=oldHttpGet;https.get=oldHttpsGet;globalThis.fetch=oldFetch}
  if(cached&&r.cacheMessageMatchesCold){
    const validity=await conn.isBlockhashValid(cached.message.recentBlockhash,{commitment:'confirmed'});
    if(!validity.value)throw Error('CACHE_BLOCKHASH_INVALID');
    const v=await conn.simulateTransaction(cached,{sigVerify:true,commitment:'confirmed'});
    r.cacheSimulationPassed=!v.value.err;r.cacheSimulationError=v.value.err||null;r.status=r.cacheSimulationPassed?'COLD_AND_CACHE_SIM_PASS':'CACHE_SIMULATION_REFUSED';
  }
 }catch(err){r.error=safe(err)}finally{mode='live';save();emit('TOP_TWO_CONTROL_ROW',r)}
}
async function main(){
 const recent=getFile('top-two-live-controls.json'),archive=getFile('top-two-controls.json');
 try{const sdk=await swap.getSDK();await sdk.account.fetchWalletTokenAccounts()}catch(e){result.warmError=safe(e)}
 for(const f of ['CPMM','AMM','CLMM','LaunchLab','Stable','Router']){
  const list=[...(recent[f]||[]).map(e=>({e,source:'LIVE_OBSERVED_CONTROL'})),...(archive[f]||[]).map(e=>({e,source:'FINALIZED_ARCHIVE_CONTROL'}))];
  const unique=new Map();for(const x of list)if(x.e.solPair&&x.e.mint&&x.e.tokenPrograms?.every(v=>v===SPL)&&!unique.has(x.e.pool))unique.set(x.e.pool,x);
  if(!['CPMM','AMM','CLMM','LaunchLab'].includes(f)){emit('TOP_TWO_CONTROL_SCOPE',{family:f,realControls:list.length,compatible:unique.size,status:'OBSERVATION_ONLY_NO_DIRECT_ADAPTER'});continue}
  let attempts=0,passes=0;
  for(const x of unique.values()){
   if(attempts>=6||passes>=3||performance.now()>deadline-5000)break;
   attempts++;await trial(x.e,x.source);if(result.rows.at(-1).coldSimulationPassed)passes++;
  }
  emit('TOP_TWO_CONTROL_SCOPE',{family:f,realControls:list.length,compatible:unique.size,attempts,coldSimulationPasses:passes});
 }
 const summary=family.map(f=>{const rs=result.rows.filter(x=>x.family===f),c=rs.filter(x=>x.coldSimulationPassed),w=rs.filter(x=>x.cacheSimulationPassed);
  return {family:f,attempted:rs.length,coldSigned:rs.filter(x=>Number.isFinite(x.coldIdentityToVerifiedMs)).length,coldUnder15:rs.filter(x=>x.coldIdentityToVerifiedMs<15).length,coldSimulationPasses:c.length,cacheSigned:rs.filter(x=>Number.isFinite(x.cacheFedBuildVerifiedMs)).length,cacheUnder15AndSim:w.filter(x=>x.cacheFedBuildVerifiedMs<15).length,cacheSimulationPasses:w.length,coldMs:c.map(x=>x.coldIdentityToVerifiedMs),cacheMs:rs.filter(x=>Number.isFinite(x.cacheFedBuildVerifiedMs)).map(x=>x.cacheFedBuildVerifiedMs),errors:rs.filter(x=>x.error||x.cacheError).map(x=>x.error||x.cacheError)}
 });
 result.summary={families:summary,rpcCalls,blockedSubmissionAttempts:blocked,broadcasts:0,spentLamports:0,actualRankProven:false,cacheReplayIsNotLiveDetection:true,elapsedSeconds:ms(started)/1000};
 save();emit('TOP_TWO_MARKET_SUMMARY',result.summary);
}
main().then(()=>process.exit(blocked?1:0)).catch(e=>{result.error=safe(e);save();emit('TOP_TWO_CONTROL_FATAL',safe(e));process.exit(1)});

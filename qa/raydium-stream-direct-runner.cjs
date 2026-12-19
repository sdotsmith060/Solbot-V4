'use strict';
// QA only. First live stream observation to verified signed packet.
// Cache validation, matching, process IPC and signing are all in the detector clock.
// There is no submission path. No signature bytes or secrets leave memory.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {performance}=require('node:perf_hooks'),{createHash}=require('node:crypto');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');

const {BUDGET,check,floorOutput,checkSwap,fresh}=require('./raydium-cpmm-fast-policy.cjs');
const {createAdapters}=require('./raydium-stream-direct-adapters.cjs');
const ROOT=process.cwd(), OUT=path.join(ROOT,'results');
check(process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST'&&process.env.DRY_RUN==='true'&&process.env.JITO_ENABLED==='false','NO_BROADCAST_REQUIRED');
check(!process.env.ADMIN_WALLET_PRIVATE_KEY,'ADMIN_KEY_FORBIDDEN');
const helius=new URL(process.env.RPC_URL_2||'');
check(helius.protocol==='https:'&&helius.hostname==='mainnet.helius-rpc.com'&&!helius.username&&!helius.password,'HELIUS_REQUIRED');
const token=process.env.PUBLICNODE_TOKEN||'';
check(/^[a-zA-Z0-9]+$/.test(token),'PUBLICNODE_REQUIRED');
const endpoints={helius:helius.href,publicnode:'https://solana-rpc.publicnode.com/'+token};
const req=createRequire(path.join(ROOT,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(ROOT,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,PublicKey,Keypair,VersionedTransaction,TransactionMessage,ComputeBudgetProgram,SystemProgram}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,NATIVE_MINT,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,createSyncNativeInstruction,unpackAccount,unpackMint}=req('@solana/spl-token');
const {CpmmPoolInfoLayout,CpmmConfigInfoLayout,getPdaPoolAuthority,getPdaObservationId,getPdaVault,makeSwapCpmmBaseInInstruction}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js');
const {quoteCpmmExactInput}=require(path.join(ROOT,'bot/src/RaydiumSwap.ts'));
const {verifySignedVersionedTransaction}=require(path.join(ROOT,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
for(const f of [CpmmPoolInfoLayout?.decode,CpmmConfigInfoLayout?.decode,getPdaPoolAuthority,getPdaObservationId,getPdaVault,makeSwapCpmmBaseInInstruction,quoteCpmmExactInput])check(typeof f==='function','PINNED_SDK_API_UNAVAILABLE');
const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
check(key.length===64,'QA_SIGNER_REQUIRED');
const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
check(signer.publicKey.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs','QA_SIGNER_MISMATCH');
const adapters=createAdapters({req,signer,verifySignedVersionedTransaction});
const getLaunchAuth=program=>req('@raydium-io/raydium-sdk-v2').getPdaLaunchpadAuth(program).publicKey;
const OWNER=signer.publicKey, PROGRAM=new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
const AUTH=getPdaPoolAuthority(PROGRAM).publicKey;
const WSOL=getAssociatedTokenAddressSync(NATIVE_MINT,OWNER,false,TOKEN_PROGRAM_ID);
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
let blocked=0,seq=0;const counts={},attempts=[];
const allow=new Set(['getGenesisHash','getMultipleAccounts','getLatestBlockhash','isBlockhashValid','simulateTransaction','getFeeForMessage','getBalance','getMinimumBalanceForRentExemption']);
const FRESH_ONLY=process.env.FRESH_ONLY==='1', WATCH_SECONDS=FRESH_ONLY?180:120;
const deny=()=>{blocked++;throw Error('QA_NO_BROADCAST_GUARD')};
for(const n of ['sendRawTransaction','sendEncodedTransaction','sendTransaction','_rpcRequest','_rpcBatchRequest'])Connection.prototype[n]=deny;
const rawFetch=globalThis.fetch.bind(globalThis);
globalThis.fetch=async()=>deny(); // only the closed read-only RPC function below may use rawFetch
const elapsed=t=>+(performance.now()-t).toFixed(3), delay=ms=>new Promise(r=>setTimeout(r,ms));
const safe=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g,'[REDACTED]').slice(0,180);
async function rpc(provider,method,params,signal){
 if(!Object.hasOwn(endpoints,provider)||!allow.has(method))deny();
 const k=provider+':'+method;counts[k]=(counts[k]||0)+1;
 const id=++seq, t=performance.now();
 try{
  const a=await rawFetch(endpoints[provider],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id,method,params}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(2400)]):AbortSignal.timeout(2400),redirect:'error'});
  if(!a.ok){if(a.status===429)counts[provider+':HTTP_429']=(counts[provider+':HTTP_429']||0)+1;throw Error('HTTP_'+a.status);}
  const j=await a.json();if(j.id!==id)throw Error('RPC_ID');
  if(j.error){const code=j.error.code; if(code===429)counts[provider+':RPC_429']=(counts[provider+':RPC_429']||0)+1;throw Error('RPC_'+code);}
  check(Object.hasOwn(j,'result'),'RPC_MISSING_RESULT');return j.result;
 }catch(e){throw Error(safe(e))}finally{counts[provider+':wallMs']=(counts[provider+':wallMs']||0)+elapsed(t)}
}
async function readPair(method,params,validate,preferred='helius'){
 const trace=[];const t=performance.now();
 try {
   const r=await acquireSnapshot({providers:preferred==='helius'?['helius','publicnode']:['publicnode','helius'],hedgeMs:12,retryDelays:[250,650],attemptTimeoutMs:2500,attempts:trace,
    read:async(p,signal)=>{const r=await rpc(p,method,params,signal);return r?.context?r:{context:{slot:0},value:r}},
    validate});
   return {...r,ms:elapsed(t)};
 } finally {attempts.push({method,trace});}
}
function account(a,owner,tag){
 check(a&&Array.isArray(a.data)&&a.data[1]==='base64'&&typeof a.data[0]==='string'&&a.owner===owner.toBase58()&&!a.executable&&Number.isSafeInteger(a.lamports),'ACCOUNT_'+tag);
 const data=Buffer.from(a.data[0],'base64');check(data.toString('base64')===a.data[0],'ACCOUNT_ENCODING');
 return {data,owner:new PublicKey(a.owner),lamports:a.lamports,executable:false,rentEpoch:a.rentEpoch||0};
}
function disc(name){return createHash('sha256').update('account:'+name).digest().subarray(0,8)}
function decoded(a,layout,type){
 const x=account(a,PROGRAM,type);check(x.data.length===layout.span&&x.data.subarray(0,8).equals(disc(type)),'LAYOUT_'+type);
 return layout.decode(x.data);
}
function poolMeta(a,c){
 const p=decoded(a,CpmmPoolInfoLayout,'PoolState'),pool=new PublicKey(c.pool),mint=new PublicKey(c.mint);
 check(p.mintProgramA.equals(TOKEN_PROGRAM_ID)&&p.mintProgramB.equals(TOKEN_PROGRAM_ID),'NON_CLASSIC_SPL');
 check(p.mintA.equals(NATIVE_MINT)!==p.mintB.equals(NATIVE_MINT),'NON_SOL_PAIR');
 const baseIn=p.mintA.equals(NATIVE_MINT),inVault=baseIn?p.vaultA:p.vaultB,outVault=baseIn?p.vaultB:p.vaultA;
 check((baseIn?p.mintB:p.mintA).equals(mint)&&inVault.toBase58()===c.solVault&&outVault.toBase58()===c.baseVault,'FIXTURE_ACCOUNT_MISMATCH');
 check(getPdaVault(PROGRAM,pool,p.mintA).publicKey.equals(p.vaultA)&&getPdaVault(PROGRAM,pool,p.mintB).publicKey.equals(p.vaultB)&&getPdaObservationId(PROGRAM,pool).publicKey.equals(p.observationId),'POOL_PDAS');
 check(Number.isInteger(p.status)&&(p.status&4)===0,'SWAP_DISABLED');
 const openTime=Number(p.openTime.toString());check(Number.isSafeInteger(openTime),'OPEN_TIME');
 return {p,pool,mint,baseIn,inVault,outVault,openTime,userOut:getAssociatedTokenAddressSync(mint,OWNER,false,TOKEN_PROGRAM_ID)};
}
function tokenAccount(a,pubkey,mint,owner,tag,optional=false){
 if(!a&&optional)return null;
 const x=unpackAccount(pubkey,account(a,TOKEN_PROGRAM_ID,tag),TOKEN_PROGRAM_ID);
 check(x.mint.equals(mint)&&x.owner.equals(owner)&&x.isInitialized&&!x.isFrozen,'TOKEN_ACCOUNT_'+tag);
 return x;
}
function snapshot(value,c,old){
 const {context,value:v}=value;check(Number.isSafeInteger(context.slot)&&context.slot>0&&Array.isArray(v)&&v.length===9,'SNAPSHOT_SCHEMA');
 const m=poolMeta(v[0],c),p=m.p;
 check(p.configId.equals(old.p.configId)&&p.observationId.equals(old.p.observationId)&&m.userOut.equals(old.userOut),'POOL_STATIC_CHANGED');
 const configInfo=decoded(v[1],CpmmConfigInfoLayout,'AmmConfig');
 const va=tokenAccount(v[2],p.vaultA,p.mintA,AUTH,'VAULT_A'),vb=tokenAccount(v[3],p.vaultB,p.mintB,AUTH,'VAULT_B');
 const ma=unpackMint(p.mintA,account(v[4],TOKEN_PROGRAM_ID,'MINT_A'),TOKEN_PROGRAM_ID),mb=unpackMint(p.mintB,account(v[5],TOKEN_PROGRAM_ID,'MINT_B'),TOKEN_PROGRAM_ID);
 check(ma.isInitialized&&mb.isInitialized&&ma.decimals===p.mintDecimalA&&mb.decimals===p.mintDecimalB,'MINT_LAYOUT');
 account(v[6],PROGRAM,'OBSERVATION');
 const ws=tokenAccount(v[7],WSOL,NATIVE_MINT,OWNER,'WSOL',true);
 const out=tokenAccount(v[8],m.userOut,m.mint,OWNER,'OUT',true);
 const res=(amt,...fee)=>new BN(amt.toString()).sub(fee.reduce((sum,x)=>sum.add(x),new BN(0)));
 const baseReserve=res(va.amount,p.protocolFeesMintA,p.fundFeesMintA,p.creatorFeesMintA);
 const quoteReserve=res(vb.amount,p.protocolFeesMintB,p.fundFeesMintB,p.creatorFeesMintB);
 check(baseReserve.gtn(0)&&quoteReserve.gtn(0),'EMPTY_RESERVE');
 check((m.baseIn?baseReserve:quoteReserve).gten(1000000),'SOL_RESERVE_TOO_SMALL');
 return {...m,configInfo,baseReserve,quoteReserve,feeOn:p.feeOn,enableCreatorFee:p.enableCreatorFee,preOut:out?.amount??0n,
   preWSOL:ws?.amount??0n,mintAuthority:(m.baseIn?mb:ma).mintAuthority!==null,freezeAuthority:(m.baseIn?mb:ma).freezeAuthority!==null,
   slot:context.slot,cachedAt:performance.now()};
}
let blockhash=null;
async function refreshHash(){
 if(blockhash&&performance.now()-blockhash.cachedAt<850)return 0;
 const t=performance.now();const h=await readPair('getLatestBlockhash',[{commitment:'confirmed'}],r=>check(Number.isSafeInteger(r.context.slot)&&typeof r.value?.blockhash==='string'&&Number.isSafeInteger(r.value?.lastValidBlockHeight),'BLOCKHASH_SCHEMA'));
 const v=await readPair('isBlockhashValid',[h.value.value.blockhash,{commitment:'confirmed'}],r=>check(r.value===true&&r.context.slot>=h.value.context.slot,'BLOCKHASH_INVALID'),h.provider);
 blockhash={hash:h.value.value.blockhash,slot:h.value.context.slot,cachedAt:performance.now(),provider:v.provider};
 return elapsed(t);
}
function hot(s,h){
 const start=performance.now();
 fresh({stateAgeMs:start-s.cachedAt,hashAgeMs:start-h.cachedAt,stateSlot:s.slot,hashSlot:h.slot,nowSeconds:Math.floor(Date.now()/1000),openTime:s.openTime});
 // Same pinned production quote (including creator-fee direction), strict fixed budget.
 const q=quoteCpmmExactInput(s,new BN(BUDGET.toString()),s.baseIn);
 const quoted=BigInt(q.outputAmount.toString()),minimum=floorOutput(quoted);
 const ix=makeSwapCpmmBaseInInstruction(PROGRAM,OWNER,AUTH,s.p.configId,s.pool,WSOL,s.userOut,s.inVault,s.outVault,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID,NATIVE_MINT,s.mint,s.p.observationId,new BN(BUDGET.toString()),new BN(minimum.toString()));
 checkSwap(ix.data,minimum);
 const expected=[OWNER,AUTH,s.p.configId,s.pool,WSOL,s.userOut,s.inVault,s.outVault,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID,NATIVE_MINT,s.mint,s.p.observationId];
 check(ix.programId.equals(PROGRAM)&&ix.keys.length===expected.length&&ix.keys.every((k,i)=>k.pubkey.equals(expected[i])&&k.isSigner===(i===0)),'SWAP_ACCOUNT_LAYOUT');
 const instructions=[ComputeBudgetProgram.setComputeUnitLimit({units:600000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000}),
 createAssociatedTokenAccountIdempotentInstruction(OWNER,WSOL,OWNER,NATIVE_MINT,TOKEN_PROGRAM_ID),
 createAssociatedTokenAccountIdempotentInstruction(OWNER,s.userOut,OWNER,s.mint,TOKEN_PROGRAM_ID),
 SystemProgram.transfer({fromPubkey:OWNER,toPubkey:WSOL,lamports:Number(BUDGET)}),createSyncNativeInstruction(WSOL,TOKEN_PROGRAM_ID),ix];
 const m=new TransactionMessage({payerKey:OWNER,recentBlockhash:h.hash,instructions}).compileToV0Message();
 check(m.header.numRequiredSignatures===1&&m.staticAccountKeys[0].equals(OWNER),'SIGNER_LAYOUT');
 const swaps=m.compiledInstructions.filter(i=>m.staticAccountKeys[i.programIdIndex].equals(PROGRAM));check(swaps.length===1,'SWAP_COUNT');checkSwap(swaps[0].data,minimum);
 const tx=new VersionedTransaction(m);tx.sign([signer]);const signedAtNs=process.hrtime.bigint(),signedMs=elapsed(start);
 verifySignedVersionedTransaction(tx);const packet=tx.serialize();check(packet.length<=1232,'PACKET_TOO_LARGE');
 const verifiedAtNs=process.hrtime.bigint();return {tx,packet,signedMs,verifiedMs:elapsed(start),signedAtNs,verifiedAtNs,quoted,minimum};
}
async function simulate(b,s,commitment,preferred){
 const cfg={encoding:'base64',commitment,sigVerify:true,replaceRecentBlockhash:false,minContextSlot:s.slot,accounts:{encoding:'base64',addresses:[s.userOut.toBase58()]}};
 const r=await readPair('simulateTransaction',[Buffer.from(b.packet).toString('base64'),cfg],v=>check(Number.isSafeInteger(v.context.slot)&&v.context.slot>=s.slot&&v.value&&Object.hasOwn(v.value,'err')&&v.value.err!=='BlockhashNotFound','SIM_CONTEXT'),preferred);
 const v=r.value.value;
 if(v.err)return {ok:false,provider:r.provider,slot:r.value.context.slot,ms:r.ms,error:JSON.stringify(v.err).slice(0,180)};
 const out=tokenAccount(v.accounts?.[0],s.userOut,s.mint,OWNER,'SIM_OUTPUT');
 const delta=out.amount-s.preOut;check(delta>=b.minimum,'SIM_OUTPUT_UNDER_FLOOR');
 return {ok:true,provider:r.provider,slot:r.value.context.slot,ms:r.ms,received:delta.toString(),units:v.unitsConsumed};
}
const {spawn}=require('node:child_process'),readline=require('node:readline');
const report={kind:'MULTIVENUE_DIRECT_STREAM_SIGNING_QA',sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',noLiveRank:true,broadcasts:0,spentLamports:0,rows:[]};
const configs=new Map(),configInvalidations=new Set();
const launchDependencies=new Map(),dependencyBusy=new Set(),cpmmHydrateBusy=new Set();const marketControls={};let allLaunches=[],allRaces=[];let feedSummary=null,raceSummary=null,epoch=0,refreshBusy=false,configGeneration=0,feedSubscribed=false;
const hr=()=>process.hrtime.bigint(),since=ns=>Number(hr()-BigInt(ns))/1e6;
const configFingerprint=c=>['tradeFeeRate','creatorFeeRate','protocolFeeRate','fundFeeRate'].map(k=>c[k]?.toString()).join(':');
function save(){report.directRows=directRows;report.rpcCounts=counts;report.providerAttempts=attempts;report.blockedSubmissionAttempts=blocked;report.feedSummary=feedSummary;fs.writeFileSync(path.join(OUT,'direct-stream-fast.json'),JSON.stringify(report,null,2))}
function emit(tag,v){console.log(tag+'='+JSON.stringify(v))}
async function warmConfigs(){
 const keys=JSON.parse(fs.readFileSync(path.join(ROOT,'qa-home/qa/raydium-cpmm-stream-configs.json'),'utf8')).configs;
 check(keys.length>0&&keys.length<=20&&new Set(keys).size===keys.length,'CONFIG_FIXTURE');
 const generation=configGeneration;
 const r=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'confirmed'}],x=>check(x.value?.length===keys.length&&Number.isSafeInteger(x.context.slot),'CONFIG_SCHEMA'));
 if(generation!==configGeneration)return;
 for(let i=0;i<keys.length;i++){try{
  const c=decoded(r.value.value[i],CpmmConfigInfoLayout,'AmmConfig');
  if(!configInvalidations.has(keys[i]))configs.set(keys[i],{c,slot:r.value.context.slot});
 }catch(e){report.configWarmErrors??=[];report.configWarmErrors.push(safe(e))}}
 report.configWarmCount=configs.size;
 check(configs.size>0,'NO_VALID_CONFIGS');
}
function fromStream(e,a){
 check(a&&e.vaultProof?.length===2&&a.epoch===e.epoch&&a.epoch===epoch,'STREAM_PROOF_MISSING');
 check(a.account===e.pool&&a.signature===e.signature&&a.slot===e.slot&&a.bank!=null&&a.bank===e.bank,'SOURCE_BANK_MISMATCH');
 const stateAge=since(a.receivedNs);
 check(stateAge>=-1&&stateAge<=3000,'STREAM_WRITE_STALE');
 const m=poolMeta(a,e),p=m.p;
 const byVault=new Map(e.vaultProof.map(v=>[v.vault,v]));
 check(byVault.size===2,'VAULT_PROOF_DUPLICATE');
 const amount=(vault,mint,dec)=>{
  const v=byVault.get(vault.toBase58());
  check(v&&v.mint===mint.toBase58()&&v.owner===AUTH.toBase58()&&v.program===TOKEN_PROGRAM_ID.toBase58()&&v.decimals===dec&&/^\d+$/.test(v.amount),'VAULT_PROOF_INVALID');
  return BigInt(v.amount);
 };
 const aAmount=amount(p.vaultA,p.mintA,p.mintDecimalA),bAmount=amount(p.vaultB,p.mintB,p.mintDecimalB);
 const reserve=(amt,...fees)=>new BN(amt.toString()).sub(fees.reduce((n,v)=>n.add(v),new BN(0)));
 const baseReserve=reserve(aAmount,p.protocolFeesMintA,p.fundFeesMintA,p.creatorFeesMintA);
 const quoteReserve=reserve(bAmount,p.protocolFeesMintB,p.fundFeesMintB,p.creatorFeesMintB);
 check(baseReserve.gtn(0)&&quoteReserve.gtn(0),'EMPTY_RESERVE');
 check((m.baseIn?baseReserve:quoteReserve).gten(1000000),'SOL_RESERVE_TOO_SMALL');
 const cfg=configs.get(p.configId.toBase58());
 if(!cfg&&!configInvalidations.has(p.configId.toBase58()))hydrateCpmm(p.configId.toBase58(),e.slot,epoch);
 check(cfg&&!configInvalidations.has(p.configId.toBase58())&&cfg.slot<=e.slot,'CONFIG_CACHE_MISS');
 return {...m,configInfo:cfg.c,baseReserve,quoteReserve,feeOn:p.feeOn,enableCreatorFee:p.enableCreatorFee,slot:e.slot,
  cachedAt:performance.now()-Math.max(0,stateAge)};
}
// Warm actual LaunchLab global/platform state read-only, outside the signal timer.
const knownLaunchPools=['8tBNeQtHt2i3UtK2pMJkwxCek3tApL5KsjMzsZBF6APM','9p6qr6oPH6yJrZ2LnPofuNDxFWMqeZPZ9Vjf8k4Yntcm','J1eUJ5zeJSrCnaAPHqkFaEcDxNpysdTscJekTyoA6DMq'];
function storeDependency(id,a,type,slot,e){
 const value=adapters.launchDependency(a,type),prev=launchDependencies.get(id);
 if(e===epoch&&(!prev||prev.slot<=slot))launchDependencies.set(id,{value,type,slot,epoch:e});
}
async function hydrateLaunch(keys,slot,e){
 if(!adapters.launchAvailable||dependencyBusy.size>=12)return;
 const pending=keys.filter(([k])=>!launchDependencies.has(k)&&!dependencyBusy.has(k));
 if(!pending.length)return;for(const [k] of pending)dependencyBusy.add(k);
 try{
  const r=await readPair('getMultipleAccounts',[pending.map(x=>x[0]),{encoding:'base64',commitment:'processed',...(slot?{minContextSlot:slot}:{})}],v=>check(v.value?.length===pending.length&&Number.isSafeInteger(v.context.slot)&&(!slot||v.context.slot>=slot),'DEP_SNAPSHOT'));
  for(let i=0;i<pending.length;i++)try{storeDependency(pending[i][0],r.value.value[i],pending[i][1],r.value.context.slot,e)}catch(err){(report.dependencyErrors??=[]).push(safe(err))}
 }catch(err){(report.dependencyErrors??=[]).push(safe(err))}
 finally{for(const [k] of pending)dependencyBusy.delete(k)}
}
async function warmLaunch(e){
 if(!adapters.launchAvailable)return;
 try{
  const r=await readPair('getMultipleAccounts',[knownLaunchPools,{encoding:'base64',commitment:'confirmed'}],v=>check(v.value?.length===knownLaunchPools.length,'LAUNCH_SEED_SCHEMA'));
  const m=new Map();for(const a of r.value.value){try{const d=adapters.launchDeps(a);m.set(d.config,'config');m.set(d.platform,'platform')}catch{}}
  await hydrateLaunch([...m],0,e);
 }catch(err){(report.dependencyErrors??=[]).push(safe(err))}
}
function hydrateCpmm(id,slot,e){
 if(!id||cpmmHydrateBusy.has(id)||cpmmHydrateBusy.size>=4)return;
 cpmmHydrateBusy.add(id);
 readPair('getMultipleAccounts',[[id],{encoding:'base64',commitment:'processed',minContextSlot:slot}],v=>check(v.value?.length===1&&v.context.slot>=slot,'CONFIG_HYDRATE_CONTEXT'))
 .then(r=>{if(e!==epoch||configInvalidations.has(id))return;const c=decoded(r.value.value[0],CpmmConfigInfoLayout,'AmmConfig');configs.set(id,{c,slot:r.value.context.slot});report.configHydrated=(report.configHydrated||0)+1})
 .catch(err=>(report.configWarmErrors??=[]).push(safe(err))).finally(()=>cpmmHydrateBusy.delete(id));
}
const directRows=[];
function directSignal(msg){
 const e=msg.signal,row={family:e.family,kind:e.kind,pool:e.pool,slot:e.slot,sourceSignature:e.signature,match:msg.status,status:'UNSIGNED'};directRows.push(row);
 try{
  check(msg.status==='EXACT',msg.status);check(blockhash,'BLOCKHASH_CACHE_MISS');
  if(e.family==='LaunchLab'){
   const d=adapters.launchDeps(msg.state);
   if(!launchDependencies.has(d.config)||!launchDependencies.has(d.platform)){
    void hydrateLaunch([[d.config,'config'],[d.platform,'platform']],e.slot,epoch);
    throw Error('LAUNCH_DEPENDENCY_CACHE_MISS');
   }
  }
  const b=adapters.build(e,msg.state,blockhash,{epoch,nowNs:hr(),nowSeconds:Math.floor(Date.now()/1000),dependencies:launchDependencies});
  row.detectToVerifiedMs=+(Number(b.verifiedAtNs-BigInt(e.receivedNs))/1e6).toFixed(3);row.localVerifiedMs=+b.localMs.toFixed(3);
  row.verifiedAtNs=b.verifiedAtNs.toString();row.under15=row.detectToVerifiedMs>=0&&row.detectToVerifiedMs<15;row.quote=b.quote.toString();row.minimum=b.minimum.toString();row.packetBytes=b.packet.length;row.status='VERIFIED_PACKET';
  emit('DIRECT_STREAM_TIMING',row);
  auditQueue.push({direct:true,e,s:{slot:e.slot,pool:b.pool,mint:b.mint,userOut:b.userOut},b,row});drain();
 }catch(err){row.error=safe(err);row.detectToRefusalMs=+since(e.receivedNs).toFixed(3);emit('DIRECT_STREAM_ROW',row);save()}
}
const auditQueue=[],active=new Set();let auditCutoff=Infinity;
async function auditAndSim(job){
 const {e,s,b,row}=job;
 try{
  check(performance.now()<auditCutoff,'AUDIT_DEADLINE');
  if(FRESH_ONLY&&e.kind==='LAUNCH'){
   try{const fee=await readPair('getFeeForMessage',[Buffer.from(b.tx.message.serialize()).toString('base64'),{commitment:'confirmed'}],v=>check(Number.isSafeInteger(v.value)&&v.value>0,'FRESH_FEE_SCHEMA'));row.actualPacketFeeLamports=fee.value.value;}catch(err){row.feeQuoteError=safe(err)}
  }
  if(job.direct){
   const keys=[e.pool,e.solVault,e.baseVault,'So11111111111111111111111111111111111111112',e.mint,WSOL.toBase58(),s.userOut.toBase58()];
   const a=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'processed',minContextSlot:e.slot}],v=>check(v.context.slot>=e.slot&&v.value?.length===keys.length,'DIRECT_AUDIT_CONTEXT'));
   const rs=a.value.value,program=adapters.programs[e.family];account(rs[0],program,'DIRECT_POOL');
   const auth=e.family==='AMM'?PublicKey.findProgramAddressSync([Buffer.from('amm authority')],program)[0]:getLaunchAuth(program);
   tokenAccount(rs[1],new PublicKey(e.solVault),NATIVE_MINT,auth,'DIRECT_SOL_VAULT');
   tokenAccount(rs[2],new PublicKey(e.baseVault),s.mint,auth,'DIRECT_BASE_VAULT');
   const solMint=unpackMint(NATIVE_MINT,account(rs[3],TOKEN_PROGRAM_ID,'DIRECT_SOL_MINT'),TOKEN_PROGRAM_ID);
   const mint=unpackMint(s.mint,account(rs[4],TOKEN_PROGRAM_ID,'DIRECT_MINT'),TOKEN_PROGRAM_ID);
   check(solMint.isInitialized&&mint.isInitialized,'DIRECT_MINT_UNINITIALIZED');
   tokenAccount(rs[5],WSOL,NATIVE_MINT,OWNER,'DIRECT_WS',true);
   s.preOut=tokenAccount(rs[6],s.userOut,s.mint,OWNER,'DIRECT_OUT',true)?.amount??0n;
   row.auditSlot=a.value.context.slot;row.auditMs=a.ms;
   row.processed=await simulate(b,s,'processed','helius');row.confirmed=await simulate(b,s,'confirmed','publicnode');
   row.dualSimulationPass=row.processed.ok&&row.confirmed.ok;row.status=row.dualSimulationPass?'DUAL_SIM_PASS':'SAFE_SIM_REFUSED';return;
  }
  const p=s.p,keys=[s.pool,p.configId,p.vaultA,p.vaultB,p.mintA,p.mintB,p.observationId,WSOL,s.userOut].map(x=>x.toBase58());
  const a=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'processed',minContextSlot:e.slot}],v=>{check(v.context.slot>=e.slot,'AUDIT_CONTEXT');snapshot(v,e,s);});
  const audited=snapshot(a.value,e,s);
  check(configFingerprint(audited.configInfo)===configFingerprint(s.configInfo),'CONFIG_CHANGED');
  check(audited.p.feeOn===s.p.feeOn&&audited.p.enableCreatorFee===s.p.enableCreatorFee,'FEE_DIRECTION_CHANGED');
  s.preOut=audited.preOut;
  row.auditSlot=audited.slot;row.auditMs=a.ms;row.sameReserveAsAudit=audited.baseReserve.eq(s.baseReserve)&&audited.quoteReserve.eq(s.quoteReserve);
  row.mintAuthority=audited.mintAuthority;row.freezeAuthority=audited.freezeAuthority;
  row.processed=await simulate(b,s,'processed','helius');
  row.confirmed=await simulate(b,s,'confirmed','publicnode');
  row.dualSimulationPass=row.processed.ok&&row.confirmed.ok;
  row.status=row.dualSimulationPass?'DUAL_SIM_PASS':'SAFE_SIM_REFUSED';
 }catch(err){row.status='SIGNED_AUDIT_OR_SIM_FAILED';row.error=safe(err)}finally{emit(job.direct?'DIRECT_STREAM_ROW':'CPMM_LIVE_ROW',row);save()}
}
function drain(){
 while(active.size<3&&auditQueue.length){
  const job=auditQueue.shift();
  const promise=auditAndSim(job).finally(()=>{active.delete(promise);drain()});
  active.add(promise);
 }
}
function onSignal(msg){
 const e=msg.signal, row={kind:e.kind,pool:e.pool,slot:e.slot,sourceSignature:e.signature,match:msg.status,streamEpoch:e.epoch,
   requestedOpenTime:e.requestedOpenTime??null,receivedNs:e.receivedNs,status:'UNSIGNED'};
 report.rows.push(row);
 try{
  const age=since(e.receivedNs);check(Number.isFinite(age)&&age>=0&&age<5000,'MONOTONIC_CLOCK_MISMATCH');
  row.detectorToNodeMs=+age.toFixed(3);
  check(msg.status==='EXACT',msg.status);
  row.poolWriteMinusSignalMs=+(Number(BigInt(msg.state.receivedNs)-BigInt(e.receivedNs))/1e6).toFixed(3);
  const st=fromStream(e,msg.state);row.actualOpenTime=st.openTime;
  if(st.openTime>Math.floor(Date.now()/1000)){
   row.status='SCHEDULED_NOT_OPEN';emit('CPMM_LIVE_ROW',row);save();return;
  }
  check(blockhash,'BLOCKHASH_CACHE_MISS');
  const b=hot(st,blockhash);
  row.verifiedAtNs=b.verifiedAtNs.toString();row.signedAtNs=b.signedAtNs.toString();
  row.detectToVerifiedMs=+(Number(b.verifiedAtNs-BigInt(e.receivedNs))/1e6).toFixed(3);
  row.detectToSignedMs=+(Number(b.signedAtNs-BigInt(e.receivedNs))/1e6).toFixed(3);
  row.localSignMs=b.signedMs;row.localVerifiedMs=b.verifiedMs;
  row.packetBytes=b.packet.length;row.quote=b.quoted.toString();row.minimum=b.minimum.toString();row.under15=row.detectToVerifiedMs<15;
  row.status='VERIFIED_PACKET';emit('CPMM_LIVE_TIMING',row);
  auditQueue.push({e,s:st,b,row});drain();
 }catch(err){row.status='UNSIGNED';row.error=safe(err);row.detectToRefusalMs=+since(e.receivedNs).toFixed(3);emit('CPMM_LIVE_ROW',row);save();}
}
async function costPreflight(){
 // Quote-only, no broadcast. The probe has the exact single-signer compute
 // budget, but is not a fresh-pool swap. Each actual candidate is re-quoted.
 const probe=new TransactionMessage({payerKey:OWNER,recentBlockhash:blockhash.hash,instructions:[
 ComputeBudgetProgram.setComputeUnitLimit({units:600000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000}),
 SystemProgram.transfer({fromPubkey:OWNER,toPubkey:OWNER,lamports:0})]}).compileToV0Message();
 const [balance,rent,fee,wallet]=await Promise.all([
  readPair('getBalance',[OWNER.toBase58(),{commitment:'confirmed'}],r=>check(Number.isSafeInteger(r.value)&&r.value>=0,'BALANCE_SCHEMA')),
  readPair('getMinimumBalanceForRentExemption',[165,{commitment:'confirmed'}],r=>check(Number.isSafeInteger(r.value)&&r.value>=0,'RENT_SCHEMA')),
  readPair('getFeeForMessage',[Buffer.from(probe.serialize()).toString('base64'),{commitment:'confirmed'}],r=>check(Number.isSafeInteger(r.value)&&r.value>0,'FEE_SCHEMA')),
  readPair('getMultipleAccounts',[[WSOL.toBase58()],{encoding:'base64',commitment:'confirmed'}],r=>check(r.value?.length===1,'WSOL_SCHEMA'))
 ]);
 const ws=tokenAccount(wallet.value.value[0],WSOL,NATIVE_MINT,OWNER,'WSOL_PREFLIGHT',true);
 const balanceLamports=balance.value.value,rentLamports=rent.value.value,networkFeeLamports=fee.value.value;
 const worstCaseGross=1000000+2*networkFeeLamports+(ws?1:2)*rentLamports,cap=3000000;
 report.fundedPreflight={scope:'CURRENT_NETWORK_QUOTE_ONLY_NOT_EXACT_FRESH_TRADE',wallet:OWNER.toBase58(),balanceLamports,existingWsolAta:!!ws,existingWsolLamports:ws?.amount?.toString()??'0',classicAtaRentLamports:rentLamports,singleSignatureNetworkFeeLamports:networkFeeLamports,principalLamports:1000000,networkFeeBuyAndExitAllowanceLamports:2*networkFeeLamports,maximumAtaRentLamports:(ws?1:2)*rentLamports,estimatedGrossLamports:worstCaseGross,capLamports:cap,capFits:worstCaseGross<=cap,balanceCoversCap:balanceLamports>=cap,broadcastAuthorized:false};
 emit('FUNDED_PREFLIGHT',report.fundedPreflight);save();
}
async function main(){
 fs.mkdirSync(OUT,{recursive:true});
 await Promise.all(Object.keys(endpoints).map(async p=>check(await rpc(p,'getGenesisHash',[])===GENESIS,'WRONG_NETWORK_'+p)));
 await warmConfigs();await refreshHash();epoch=1;await warmLaunch(1);
 if(FRESH_ONLY){try{await costPreflight()}catch(e){report.fundedPreflightError=safe(e);emit('FUNDED_PREFLIGHT_ERROR',safe(e))}}
 auditCutoff=performance.now()+(WATCH_SECONDS+16)*1000;
 const timer=setInterval(()=>{if(!refreshBusy){refreshBusy=true;refreshHash().catch(e=>{report.hashRefreshErrors??=[];report.hashRefreshErrors.push(safe(e))}).finally(()=>refreshBusy=false)}},500);
 let closeCode=null,stderrCount=0;
 try{
  const child=spawn('python',['-u',path.join(ROOT,'qa-home/qa/raydium_stream_direct_feed.py'),'--seconds',String(WATCH_SECONDS)],{
   env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',PYTHONUNBUFFERED:'1',FRESH_ONLY:FRESH_ONLY?'1':'0'},stdio:['ignore','pipe','pipe']});
  child.stderr.on('data',()=>stderrCount++);
  readline.createInterface({input:child.stdout}).on('line',l=>{
   try{
    const m=JSON.parse(l);
    if(m.kind==='SUBSCRIBED'){
     check(since(m.monotonicNs)>=0&&since(m.monotonicNs)<5000,'CLOCK_PROBE_FAILED');
     if(feedSubscribed){configGeneration++;configs.clear();configInvalidations.clear();launchDependencies.clear();void warmLaunch(m.epoch);warmConfigs().catch(e=>{report.configWarmErrors??=[];report.configWarmErrors.push(safe(e))})}
     epoch=m.epoch;feedSubscribed=true;emit('CPMM_LIVE_SUBSCRIBED',{epoch,configCount:configs.size});
    }else if(m.kind==='CONFIG_WRITE'){
     configInvalidations.add(m.account);configs.delete(m.account);
     try{const a=m.state;check(a&&a.epoch===epoch,'CONFIG_EPOCH');const c=decoded(a,CpmmConfigInfoLayout,'AmmConfig');configs.set(m.account,{c,slot:a.slot});configInvalidations.delete(m.account)}catch(err){(report.configWarmErrors??=[]).push(safe(err))}
    }else if(m.kind==='DIRECT_DEP_WRITE'){
     const a=m.state,k=a.account;launchDependencies.delete(k);
     try{storeDependency(k,a,a.stateType==='GlobalConfig'?'config':'platform',a.slot,a.epoch)}catch(err){(report.dependencyErrors??=[]).push(safe(err))}
    }else if(m.kind==='DIRECT_SIGNAL')directSignal(m);
    else if(m.kind==='SIGNAL')onSignal(m);
    else if(m.kind==='ALL_LAUNCH'){allLaunches.push(m.event)}
    else if(m.kind==='MARKET_CONTROL'){(marketControls[m.event.family]??=[]).push(m.event)}
    else if(m.kind==='ALL_RACES'){allRaces=m.races}
    else if(m.kind==='RACE_SUMMARY'){raceSummary=m;report.raceTracker=m;save();emit('CPMM_RACE_FEED',m)}
    else if(m.kind==='FEED_SUMMARY'){feedSummary=m;save();emit('CPMM_LIVE_FEED',m)}
   }catch(e){report.messageErrors??=[];report.messageErrors.push(safe(e))}
  });
  const killer=setTimeout(()=>child.kill('SIGTERM'),(WATCH_SECONDS+6)*1000);
  await new Promise(resolve=>{child.on('error',e=>{report.childError=safe(e);resolve()});child.on('close',code=>{closeCode=code;resolve()})});
  clearTimeout(killer);
  while((active.size||auditQueue.length)&&performance.now()<auditCutoff)await delay(100);
 }finally{clearInterval(timer)}
 report.childExit=closeCode;report.stderrChunks=stderrCount;emit('TOP_TWO_FEED_HEALTH',{childExit:closeCode,stderrChunks:stderrCount,subscribed:feedSubscribed,summary:!!feedSummary});
 const stat=rows=>{const xs=rows.filter(x=>Number.isFinite(x.detectToVerifiedMs)).map(x=>x.detectToVerifiedMs).sort((a,b)=>a-b);
  return {observed:rows.length,matched:rows.filter(x=>x.match==='EXACT').length,scheduled:rows.filter(x=>x.status==='SCHEDULED_NOT_OPEN').length,
   verified:xs.length,under15:rows.filter(x=>x.under15).length,dualSimPassed:rows.filter(x=>x.dualSimulationPass).length,
   under15AndDualSim:rows.filter(x=>x.under15&&x.dualSimulationPass).length,min:xs[0]??null,p50:xs[Math.ceil(xs.length*.5)-1]??null,p95:xs[Math.ceil(xs.length*.95)-1]??null,max:xs.at(-1)??null};};
 const launches=stat(report.rows.filter(x=>x.kind==='LAUNCH')),controls=stat(report.rows.filter(x=>x.kind==='BUY'));
 fs.writeFileSync(path.join(OUT,'top-two-live-controls.json'),JSON.stringify(marketControls));
 report.allLaunches=allLaunches;
 report.races=allRaces.map(r=>{
  const row=[...report.rows,...directRows].find(x=>x.kind==='LAUNCH'&&x.pool===r.launch.pool&&x.sourceSignature===r.launch.signature);
  const t=row?.verifiedAtNs?BigInt(row.verifiedAtNs):null;
  const gap=(b)=>b&&t!==null&&!r.coverageGap?Number(BigInt(b.receiptNs)-t)/1e6:null;
  const firstLead=gap(r.firstObservedBuy),secondLead=gap(r.secondObservedBuy);
  return {...r,firstLeadMs:firstLead,secondLeadMs:secondLead,detectToVerifiedMs:row?.detectToVerifiedMs??null,dualSimulationPass:row?.dualSimulationPass??false,actualRankProven:false}
 });
 for(const race of report.races)emit('TOP_TWO_LIVE_RACE',race);
 const compared=report.races.filter(x=>x.secondLeadMs!==null);
 report.raceSummary={trackedLaunches:report.races.length,processedBuyerObserved:report.races.filter(x=>x.firstObservedBuy).length,secondBuyerObserved:report.races.filter(x=>x.secondObservedBuy).length,packetReadyCompared:compared.length,packetReadyAhead:compared.filter(x=>x.firstLeadMs>0).length,packetReadyAheadOfSecond:compared.filter(x=>x.secondLeadMs>0).length,aheadAndDualSim:compared.filter(x=>x.secondLeadMs>0&&x.dualSimulationPass).length,actualRankProven:false};
 emit('TOP_TWO_RACE_SUMMARY',report.raceSummary);
 const selected=feedSummary?.selected;
 const counted=selected&&selected.LAUNCH+selected.BUY===report.rows.length;
 report.summary={launches,activeBuyControls:controls,countedAllSelected:!!counted,feedCoverage:feedSummary?.counts??null,
  rateLimitResponses:Object.entries(counts).filter(([k])=>k.endsWith('_429')).reduce((a,[,v])=>a+v,0),
  strictFreshPilot:!!(counted&&launches.observed-launches.scheduled>=3&&launches.under15AndDualSim===launches.observed-launches.scheduled&&blocked===0),
  strictReadinessRace:!!(counted&&compared.length>=3&&report.raceSummary.aheadAndDualSim===compared.length&&blocked===0),
  blockedSubmissionAttempts:blocked,broadcasts:0,spentLamports:0,actualBuyerRankProven:false};
 const directSummary={allDirectSelectedCounted:!!feedSummary&&Object.values(feedSummary.selectedDirect??{}).reduce((a,b)=>a+b,0)===directRows.length,launchSdkAvailable:adapters.launchAvailable,launchDependencies:launchDependencies.size,venues:['AMM','LaunchLab'].map(f=>({family:f,launch:stat(directRows.filter(x=>x.family===f&&x.kind==='LAUNCH')),control:stat(directRows.filter(x=>x.family===f&&x.kind==='BUY')),errors:directRows.filter(x=>x.family===f&&x.error).map(x=>x.error)})),cpmmControls:controls,actualRankProven:false,broadcasts:0,spentLamports:0};
 report.directSummary=directSummary;save();emit('DIRECT_STREAM_SUMMARY',directSummary);emit('TOP_TWO_FAST_SUMMARY',report.summary);
 if(blocked||closeCode!==0||!feedSubscribed||!feedSummary)process.exitCode=2;
}
main().catch(e=>{report.fatal=safe(e);save();emit('CPMM_LIVE_FATAL',{error:report.fatal,broadcasts:0,blocked});process.exitCode=2});

'use strict';
// QA only. This times a cache-fed synthetic signal on real on-chain archived
// pools; state acquisition, validation and simulation are separately timed.
// There is no submission path. No signature bytes or secrets leave memory.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {performance}=require('node:perf_hooks'),{createHash}=require('node:crypto');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');
const {BUDGET,check,floorOutput,checkSwap,fresh}=require('./raydium-cpmm-fast-policy.cjs');
const ROOT=process.cwd(), OUT=path.join(ROOT,'results');
check(process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST'&&process.env.JITO_ENABLED==='false','NO_BROADCAST_REQUIRED');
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
const OWNER=signer.publicKey, PROGRAM=new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
const AUTH=getPdaPoolAuthority(PROGRAM).publicKey;
const WSOL=getAssociatedTokenAddressSync(NATIVE_MINT,OWNER,false,TOKEN_PROGRAM_ID);
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
let blocked=0,seq=0;const counts={},attempts=[];
const allow=new Set(['getGenesisHash','getMultipleAccounts','getLatestBlockhash','isBlockhashValid','simulateTransaction','getFeeForMessage']);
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
 if(blockhash&&performance.now()-blockhash.cachedAt<1700)return 0;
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
 const tx=new VersionedTransaction(m);tx.sign([signer]);const signedMs=elapsed(start);
 verifySignedVersionedTransaction(tx);const packet=tx.serialize();check(packet.length<=1232,'PACKET_TOO_LARGE');
 return {tx,packet,signedMs,verifiedMs:elapsed(start),quoted,minimum};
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
const report={kind:'CPMM_CACHE_FED_ARCHIVED_POOL_TEST',sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',noLiveRank:true,broadcasts:0,spentLamports:0,rows:[]};
function save(){report.rpcCounts=counts;report.providerAttempts=attempts;report.blockedSubmissionAttempts=blocked;fs.writeFileSync(path.join(OUT,'cpmm-cached-signing.json'),JSON.stringify(report,null,2))}
function emit(tag,v){console.log(tag+'='+JSON.stringify(v))}
async function main(){
 fs.mkdirSync(OUT,{recursive:true});
 const holdout=process.argv.includes('--holdout');
 const fixture=JSON.parse(fs.readFileSync(path.join(ROOT,'qa-home/qa',holdout?'raydium-cpmm-fast-holdout.json':'raydium_cpmm_race_replay_cases.json'),'utf8')).cases;
 check(holdout?fixture.length>=12&&fixture.length<=30:fixture.length===12,'FIXTURE_COUNT');
 report.holdout=holdout; report.sourceScreenCount=fixture.length;
 const start=performance.now();
 // Verify each provider separately; fail closed for genesis mismatch.
 await Promise.all(Object.keys(endpoints).map(async p=>check(await rpc(p,'getGenesisHash',[])===GENESIS,'WRONG_NETWORK_'+p)));
 const discoveryKeys=holdout?fixture.flatMap(c=>[c.pool,c.solVault]):fixture.map(c=>c.pool);
 const initial=await readPair('getMultipleAccounts',[discoveryKeys,{encoding:'base64',commitment:'confirmed'}],r=>check(r.value?.length===discoveryKeys.length&&Number.isSafeInteger(r.context.slot),'POOL_DISCOVERY_SCHEMA'));
 report.discoveryMs=initial.ms;
 let chosen=fixture.map((c,i)=>({c,raw:initial.value.value[holdout?2*i:i],vault:holdout?initial.value.value[2*i+1]:null}));
 if(holdout){
   report.screen=chosen.map(({c,raw,vault})=>{
     try{
       const m=poolMeta(raw,c),p=m.p;
       const v=tokenAccount(vault,m.inVault,NATIVE_MINT,AUTH,'SCREEN_VAULT');
       const fees=m.baseIn?[p.protocolFeesMintA,p.fundFeesMintA,p.creatorFeesMintA]:[p.protocolFeesMintB,p.fundFeesMintB,p.creatorFeesMintB];
       const reserve=v.amount-fees.reduce((a,b)=>a+BigInt(b.toString()),0n);
       check(reserve>=BUDGET,'SOL_RESERVE_TOO_SMALL');
       check(m.openTime<=Math.floor(Date.now()/1000),'POOL_NOT_OPEN');
       return {pool:c.pool,eligible:true,solReserve:reserve.toString()};
     }catch(e){return {pool:c.pool,eligible:false,error:safe(e)}}
   });
   const keys=new Set(report.screen.filter(x=>x.eligible).slice(0,12).map(x=>x.pool));
   chosen=chosen.filter(x=>keys.has(x.c.pool));
   emit('CPMM_FAST_SCREEN',{screened:report.screen.length,eligible:report.screen.filter(x=>x.eligible).length,selected:chosen.length,rejected:report.screen.filter(x=>!x.eligible).reduce((a,x)=>(a[x.error]=(a[x.error]||0)+1,a),{})});
 }
 for(let i=0;i<chosen.length;i++){
  const {c,raw}=chosen[i], row={pool:c.pool,group:c.group,firstHistoricalBuyerLagSlots:c.firstHistoricalBuyerSlot-c.creationSlot};
  report.rows.push(row);
  try{
   if(performance.now()-start>55000)throw Error('DEADLINE_UNATTEMPTED');
   const m=poolMeta(raw,c);
   const keys=[m.pool,m.p.configId,m.p.vaultA,m.p.vaultB,m.p.mintA,m.p.mintB,m.p.observationId,WSOL,m.userOut].map(k=>k.toBase58());
   const cacheT=performance.now();
   row.blockhashRefreshMs=await refreshHash();
   const state=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'confirmed',minContextSlot:initial.value.context.slot}],r=>{snapshot(r,c,m)},i%2?'publicnode':'helius');
   const s=snapshot(state.value,c,m);row.cachePrepareMs=elapsed(cacheT);row.snapshotRpcMs=state.ms;row.stateProvider=state.provider;row.slot=s.slot;
   row.snapshotAgeAtSignalMs=elapsed(s.cachedAt);row.hashAgeAtSignalMs=elapsed(blockhash.cachedAt);
   const b=hot(s,blockhash);row.signedMs=b.signedMs;row.verifiedPacketMs=b.verifiedMs;row.packetBytes=b.packet.length;row.quote=b.quoted.toString();row.minimum=b.minimum.toString();row.mintAuthority=s.mintAuthority;row.freezeAuthority=s.freezeAuthority;
   row.status='SIGNED';
   row.processed=await simulate(b,s,'processed','helius');
   row.confirmed=await simulate(b,s,'confirmed','publicnode');
   row.status=row.processed.ok&&row.confirmed.ok?'DUAL_SIM_PASS':'SIM_REFUSED';
   row.dualSimulationPass=row.processed.ok&&row.confirmed.ok;
  }catch(e){row.status=row.signedMs===undefined?'CACHE_OR_BUILD_FAILED':'SIGNED_SIM_FAILED';row.error=safe(e);}
  emit('CPMM_FAST_ROW',row);save();await delay(800);
 }
 const rows=report.rows, quant=(a,q)=>a.length?a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*q)-1]:null;
 const stats=a=>({n:a.length,min:quant(a,1/a.length),p50:quant(a,.5),p95:quant(a,.95),max:quant(a,1)});
 const signed=rows.filter(r=>Number.isFinite(r.signedMs)),verified=signed.filter(r=>Number.isFinite(r.verifiedPacketMs)),passed=rows.filter(r=>r.dualSimulationPass);
 report.summary={screened:report.sourceScreenCount,screenEligible:report.screen?.filter(x=>x.eligible).length??null,attempted:rows.length,signed:signed.length,under15:signed.filter(r=>r.signedMs<15).length,verifiedUnder15:verified.filter(r=>r.verifiedPacketMs<15).length,
 dualSimulationPassed:passed.length,signedMs:stats(signed.map(r=>r.signedMs)),verifiedPacketMs:stats(verified.map(r=>r.verifiedPacketMs)),
 cachePrepareMs:stats(rows.filter(r=>Number.isFinite(r.cachePrepareMs)).map(r=>r.cachePrepareMs)),
 qualifiedUnder15:passed.filter(r=>r.verifiedPacketMs<15).length,rateLimitResponses:Object.entries(counts).filter(([k])=>k.endsWith('_429')).reduce((a,[,v])=>a+v,0),
 hotPathGate:signed.length===12&&verified.every(r=>r.verifiedPacketMs<15),strictGate:passed.length===12&&verified.length===12&&verified.every(r=>r.verifiedPacketMs<15)&&blocked===0,
 noLiveRank:true,broadcasts:0,spentLamports:0,blockedSubmissionAttempts:blocked};
 save();emit('CPMM_FAST_SUMMARY',report.summary);
 if(!report.summary.strictGate)process.exitCode=2;
}
main().catch(e=>{report.fatal=safe(e);save();emit('CPMM_FAST_FATAL',{error:report.fatal,blocked,broadcasts:0});process.exitCode=2});

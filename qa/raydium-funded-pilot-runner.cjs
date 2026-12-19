'use strict';
// One-time explicitly approved QA multi-venue Raydium pilot. No production keys or deployment.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {performance}=require('node:perf_hooks'),{createHash}=require('node:crypto');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');

const {BUDGET,check,floorOutput,checkSwap,fresh}=require('./raydium-cpmm-fast-policy.cjs');

const ROOT=process.cwd(), OUT=path.join(ROOT,'results');
const closing=process.env.PAYMENT_AUTHORIZATION==='EXIT_ONLY_50512923954';
check((closing||process.env.PAYMENT_AUTHORIZATION==='EXPLICIT_ONE_SHOT_RAYDIUM')&&process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false','EXPLICIT_APPROVAL_REQUIRED');
check(process.env.GITHUB_EVENT_NAME==='push'&&process.env.GITHUB_RUN_ATTEMPT==='1'&&process.env.GITHUB_REF==='refs/heads/qa/raydium-cpmm-live-signing-2026-12-19','ONE_SHOT_BRANCH_OR_ATTEMPT');
const approval=JSON.parse(fs.readFileSync(path.join(ROOT,'qa-home/qa/funded-pilot-approval.json'),'utf8'));
const {validateApproval,calculateGross,simulationDebit,assertBuyDebit,assertExitDebit,assertEnvelope}=require('./raydium-funded-pilot-guard.cjs');
function checkPermit(){
 if(!closing)return validateApproval(approval,Date.now());
 check(process.env.GITHUB_WORKFLOW_REF==='sdotsmith060/Solbot-V4/.github/workflows/exit-50512923954.yml@refs/heads/qa/raydium-cpmm-live-signing-2026-12-19' &&
  Date.now()<Date.parse('2026-12-19T17:22:50.809Z'),'CLOSE_SCOPE');
}
checkPermit();
check(!process.env.ADMIN_WALLET_PRIVATE_KEY,'ADMIN_KEY_FORBIDDEN');
const helius=new URL(process.env.RPC_URL_2||'');
check(helius.protocol==='https:'&&helius.hostname==='mainnet.helius-rpc.com'&&!helius.username&&!helius.password,'HELIUS_REQUIRED');
const token=process.env.PUBLICNODE_TOKEN||'';
check(/^[a-zA-Z0-9]+$/.test(token),'PUBLICNODE_REQUIRED');
const endpoints={helius:helius.href,publicnode:'https://solana-rpc.publicnode.com/'+token};
// The imported production quote module must never arm production execution.
// Its config needs RPC_URL; the only real send remains the one-shot sender below.
process.env.RPC_URL=helius.href;process.env.DRY_RUN='true';
const req=createRequire(path.join(ROOT,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(ROOT,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,PublicKey,Keypair,VersionedTransaction,TransactionMessage,TransactionInstruction,ComputeBudgetProgram,SystemProgram}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,NATIVE_MINT,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,createSyncNativeInstruction,createCloseAccountInstruction,unpackAccount,unpackMint}=req('@solana/spl-token');
const {CpmmPoolInfoLayout,CpmmConfigInfoLayout,getPdaPoolAuthority,getPdaObservationId,getPdaVault,makeSwapCpmmBaseInInstruction}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js');
const {quoteCpmmExactInput}=require(path.join(ROOT,'bot/src/RaydiumSwap.ts'));
const {verifySignedVersionedTransaction}=require(path.join(ROOT,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
for(const f of [CpmmPoolInfoLayout?.decode,CpmmConfigInfoLayout?.decode,getPdaPoolAuthority,getPdaObservationId,getPdaVault,makeSwapCpmmBaseInInstruction,quoteCpmmExactInput])check(typeof f==='function','PINNED_SDK_API_UNAVAILABLE');
const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
check(key.length===64,'QA_SIGNER_REQUIRED');
const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
check(signer.publicKey.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs','QA_SIGNER_MISMATCH');

const adapters=require('./raydium-funded-direct-adapters.cjs').createAdapters({req,signer,verifySignedVersionedTransaction});
const {ammQuote}=require('./raydium-funded-direct-adapters.cjs');
const raySdk=req('@raydium-io/raydium-sdk-v2');
const OWNER=signer.publicKey, PROGRAM=new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
const AUTH=getPdaPoolAuthority(PROGRAM).publicKey;
const WSOL=getAssociatedTokenAddressSync(NATIVE_MINT,OWNER,false,TOKEN_PROGRAM_ID);
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
let blocked=0,seq=0;const counts={},attempts=[];
const allow=new Set(['getGenesisHash','getMultipleAccounts','getLatestBlockhash','isBlockhashValid','simulateTransaction','getFeeForMessage','getBalance','getMinimumBalanceForRentExemption','getSignatureStatuses','getTransaction']);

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
   preWSOL:ws?.amount??0n,wsExists:!!ws,outExists:!!out,mintAuthority:(m.baseIn?mb:ma).mintAuthority!==null,freezeAuthority:(m.baseIn?mb:ma).freezeAuthority!==null,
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
const {spawn}=require('node:child_process'),readline=require('node:readline'),bs58=req('bs58');
const {writeFileSync,mkdirSync}=fs;
const report={mode:'EXPLICIT_ONE_SHOT_RAYDIUM',approvalId:approval.id,sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',status:'WATCHING',broadcasts:0,rows:[],actualRankProven:false};
const gate={sent:0,finalizedBuy:false},configs=new Map(),launchDependencies=new Map();let epoch=1,subscribed=false,active=false,halt=false,child=null,selected=null,refreshBusy=false;
const emit=(k,v)=>console.log(k+'='+JSON.stringify(v));mkdirSync(OUT,{recursive:true});
const save=()=>{report.broadcasts=gate.sent;report.blockedSubmissionAttempts=blocked;writeFileSync(path.join(OUT,'funded-pilot.json'),JSON.stringify(report,null,2))};
const hr=()=>process.hrtime.bigint(),since=ns=>Number(hr()-BigInt(ns))/1e6;
async function warmConfigs(){
 const keys=JSON.parse(fs.readFileSync(path.join(ROOT,'qa-home/qa/raydium-cpmm-stream-configs.json'),'utf8')).configs;
 const r=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'confirmed'}],x=>check(x.value?.length===keys.length,'CONFIG_SCHEMA'));
 for(let i=0;i<keys.length;i++){try{configs.set(keys[i],{c:decoded(r.value.value[i],CpmmConfigInfoLayout,'AmmConfig'),slot:r.value.context.slot})}catch{}}
 check(configs.size>0,'NO_VALID_CONFIGS');
}
async function warmLaunch(){
 const pools=['8tBNeQtHt2i3UtK2pMJkwxCek3tApL5KsjMzsZBF6APM','9p6qr6oPH6yJrZ2LnPofuNDxFWMqeZPZ9Vjf8k4Yntcm','J1eUJ5zeJSrCnaAPHqkFaEcDxNpysdTscJekTyoA6DMq'];
 try{
  const r=await readPair('getMultipleAccounts',[pools,{encoding:'base64',commitment:'confirmed'}],v=>check(v.value?.length===pools.length,'LAUNCH_SEED_SCHEMA'));
  const m=new Map();for(const a of r.value.value){try{const d=adapters.launchDeps(a);m.set(d.config,'config');m.set(d.platform,'platform')}catch{}}
  if(!m.size)return;const pairs=[...m],x=await readPair('getMultipleAccounts',[pairs.map(z=>z[0]),{encoding:'base64',commitment:'confirmed'}],v=>check(v.value?.length===pairs.length,'LAUNCH_DEPS_SCHEMA'));
  for(let i=0;i<pairs.length;i++)try{launchDependencies.set(pairs[i][0],{value:adapters.launchDependency(x.value.value[i],pairs[i][1]),type:pairs[i][1],epoch,slot:x.value.context.slot})}catch{}
 }catch(err){report.launchWarmError=safe(err)}
}
function fromStream(e,a){
 check(a&&e.kind==='LAUNCH'&&e.vaultProof?.length===2&&a.epoch===e.epoch&&a.epoch===epoch,'STREAM_PROOF');
 check(a.account===e.pool&&a.signature===e.signature&&a.slot===e.slot&&a.bank!=null&&a.bank===e.bank,'SOURCE_BANK');
 const m=poolMeta(a,e),p=m.p,v=new Map(e.vaultProof.map(v=>[v.vault,v]));
 const amt=(vault,mint,dec)=>{const q=v.get(vault.toBase58());check(q&&q.mint===mint.toBase58()&&q.owner===AUTH.toBase58()&&q.program===TOKEN_PROGRAM_ID.toBase58()&&q.decimals===dec&&/^\d+$/.test(q.amount),'VAULT_PROOF');return BigInt(q.amount)};
 const reserve=(amount,...fees)=>new BN(amount.toString()).sub(fees.reduce((n,v)=>n.add(v),new BN(0)));
 const baseReserve=reserve(amt(p.vaultA,p.mintA,p.mintDecimalA),p.protocolFeesMintA,p.fundFeesMintA,p.creatorFeesMintA);
 const quoteReserve=reserve(amt(p.vaultB,p.mintB,p.mintDecimalB),p.protocolFeesMintB,p.fundFeesMintB,p.creatorFeesMintB);
 const cfg=configs.get(p.configId.toBase58());check(cfg&&cfg.slot<=e.slot,'CONFIG_CACHE_MISS');
 check(baseReserve.gtn(0)&&quoteReserve.gtn(0),'EMPTY_RESERVE');
 return {...m,configInfo:cfg.c,baseReserve,quoteReserve,feeOn:p.feeOn,enableCreatorFee:p.enableCreatorFee,slot:e.slot,cachedAt:performance.now()-Math.max(0,since(a.receivedNs))};
}
async function inspect(e,s){
 const p=s.p,keys=[s.pool,p.configId,p.vaultA,p.vaultB,p.mintA,p.mintB,p.observationId,WSOL,s.userOut].map(x=>x.toBase58());
 const res=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'processed',minContextSlot:e.slot}],v=>{check(v.context.slot>=e.slot,'AUDIT_CONTEXT');snapshot(v,e,s)});
 return snapshot(res.value,e,s);
}
function familyOf(e){return e.family||'CPMM'}
function directMeta(e,a){
 const f=familyOf(e),program=adapters.programs[f],raw=account(a,program,'DIRECT_POOL').data;
 if(f==='AMM'){
  const p=adapters.ammState(raw,x=>new PublicKey(x));
  const [authority,bump]=PublicKey.findProgramAddressSync([Buffer.from('amm authority')],program);
  check(p.nonce===BigInt(bump)&&[1n,6n,7n].includes(p.status)&&p.openTime<=BigInt(Math.floor(Date.now()/1000)),'AMM_NOT_TRADABLE');
  return {p,program,authority,mint0:p.baseMint,mint1:p.quoteMint,vault0:p.baseVault,vault1:p.quoteVault,dec0:Number(p.baseDecimals),dec1:Number(p.quoteDecimals),deps:[]};
 }
 check(f==='LaunchLab','UNSUPPORTED_DIRECT_VENUE');const p=adapters.launchPool(a);
 const auth=raySdk.getPdaLaunchpadAuth(program);
 check(p.status===0&&p.migrateType===1&&p.mintProgramFlag===0&&p.mintB.equals(NATIVE_MINT)&&p.bump===auth.nonce,'LAUNCH_NOT_TRADABLE');
 check(raySdk.getPdaLaunchpadPoolId(program,p.mintA,p.mintB).publicKey.toBase58()===e.pool,'LAUNCH_POOL_PDA');
 check(raySdk.getPdaLaunchpadVaultId(program,new PublicKey(e.pool),p.mintA).publicKey.equals(p.vaultA)&&raySdk.getPdaLaunchpadVaultId(program,new PublicKey(e.pool),p.mintB).publicKey.equals(p.vaultB),'LAUNCH_VAULT_PDAS');
 return {p,program,authority:auth.publicKey,mint0:p.mintA,mint1:p.mintB,vault0:p.vaultA,vault1:p.vaultB,dec0:p.mintDecimalsA,dec1:p.mintDecimalsB,deps:[p.configId.toBase58(),p.platformId.toBase58()]};
}
async function currentPool(e){
 const r=await readPair('getMultipleAccounts',[[e.pool],{encoding:'base64',commitment:'processed',minContextSlot:e.slot}],x=>check(x.context.slot>=e.slot&&x.value?.[0],'POOL_CURRENT'));
 return r.value.value[0];
}
async function directSnapshot(e,initial){
 const f=familyOf(e),known=directMeta(e,initial||await currentPool(e));
 const mint=new PublicKey(e.mint),pool=new PublicKey(e.pool),out=getAssociatedTokenAddressSync(mint,OWNER,false,TOKEN_PROGRAM_ID);
 const keys=[e.pool,e.solVault,e.baseVault,NATIVE_MINT.toBase58(),e.mint,WSOL.toBase58(),out.toBase58(),...known.deps];
 const r=await readPair('getMultipleAccounts',[keys,{encoding:'base64',commitment:'processed',minContextSlot:e.slot}],x=>check(x.context.slot>=e.slot&&x.value?.length===keys.length,'DIRECT_SNAPSHOT_CONTEXT'));
 const {context,value:v}=r.value,m=directMeta(e,v[0]);check(JSON.stringify(m.deps)===JSON.stringify(known.deps),'DIRECT_DEPS_CHANGED');
 const solFirst=m.mint0.equals(NATIVE_MINT);check(solFirst!==m.mint1.equals(NATIVE_MINT)&&(solFirst?m.mint1:m.mint0).equals(mint),'DIRECT_MINT_IDENTITY');
 check((solFirst?m.vault0:m.vault1).toBase58()===e.solVault&&(solFirst?m.vault1:m.vault0).toBase58()===e.baseVault,'DIRECT_VAULT_IDENTITY');
 const va=tokenAccount(v[1],new PublicKey(e.solVault),NATIVE_MINT,m.authority,'SOL_VAULT'),vb=tokenAccount(v[2],new PublicKey(e.baseVault),mint,m.authority,'BASE_VAULT');
 const ma=unpackMint(NATIVE_MINT,account(v[3],TOKEN_PROGRAM_ID,'SOL_MINT'),TOKEN_PROGRAM_ID),mb=unpackMint(mint,account(v[4],TOKEN_PROGRAM_ID,'BASE_MINT'),TOKEN_PROGRAM_ID);check(ma.isInitialized&&mb.isInitialized&&ma.decimals===(solFirst?m.dec0:m.dec1)&&mb.decimals===(solFirst?m.dec1:m.dec0),'DIRECT_MINT_LAYOUT');
 const ws=tokenAccount(v[5],WSOL,NATIVE_MINT,OWNER,'WSOL',true),outA=tokenAccount(v[6],out,mint,OWNER,'OUT',true);
 check(!mb.mintAuthority&&!mb.freezeAuthority,'TOKEN_AUTHORITIES_ACTIVE');
 check(vb.amount>0n,'EMPTY_BASE_VAULT');
 const dep=new Map();if(f==='LaunchLab'){
  const config=adapters.launchDependency(v[7],'config'),platform=adapters.launchDependency(v[8],'platform');check(config.mintB.equals(NATIVE_MINT)&&config.curveType===0,'LAUNCH_CURVE_CONFIG');
  const fee=BigInt(config.tradeFeeRate.toString())+BigInt(platform.feeRate.toString())+BigInt(platform.creatorFeeRate.toString());check(fee<=50000n,'LAUNCH_FEE_ABOVE_5_PERCENT');
  dep.set(m.deps[0],{value:config,type:'config',epoch,slot:context.slot});dep.set(m.deps[1],{value:platform,type:'platform',epoch,slot:context.slot});
 }else{check(va.amount>=1000000n,'AMM_SOL_VAULT_EMPTY');check(m.p.feeNumerator*20n<=m.p.feeDenominator&&m.p.feeDenominator>0n,'AMM_FEE_ABOVE_5_PERCENT')}
 const vaultProof=[{vault:e.solVault,mint:NATIVE_MINT.toBase58(),owner:m.authority.toBase58(),program:TOKEN_PROGRAM_ID.toBase58(),decimals:ma.decimals,amount:va.amount.toString()},{vault:e.baseVault,mint:e.mint,owner:m.authority.toBase58(),program:TOKEN_PROGRAM_ID.toBase58(),decimals:mb.decimals,amount:vb.amount.toString()}];
 return {...m,pool,mint,userOut:out,solFirst,solAmount:va.amount,baseAmount:vb.amount,preOut:outA?.amount??0n,preWSOL:ws?.amount??0n,wsExists:!!ws,outExists:!!outA,raw:v[0],dependencies:dep,slot:context.slot,cachedAt:performance.now(),snapshotEvent:{...e,slot:context.slot,vaultProof}};
}
function directExitPacket(e,s,amount,closeOut){
 const f=familyOf(e),p=s.p;check(amount>0n&&amount===s.preOut,'DIRECT_EXIT_EXACT_INVENTORY');
 fresh({stateAgeMs:performance.now()-s.cachedAt,hashAgeMs:performance.now()-blockhash.cachedAt,stateSlot:s.slot,hashSlot:blockhash.slot,nowSeconds:Math.floor(Date.now()/1000),openTime:0});
 let ix,minimum;
 if(f==='AMM'){
  const ra=s.solFirst?s.solAmount-p.basePnl:s.solAmount-p.quotePnl,rb=s.solFirst?s.baseAmount-p.quotePnl:s.baseAmount-p.basePnl;
  minimum=floorOutput(ammQuote(amount,rb,ra,p.feeNumerator,p.feeDenominator));
  const d=Buffer.alloc(17);d[0]=16;d.writeBigUInt64LE(amount,1);d.writeBigUInt64LE(minimum,9);
  ix=new TransactionInstruction({programId:s.program,keys:[TOKEN_PROGRAM_ID,s.pool,s.authority,s.vault0,s.vault1,s.userOut,WSOL,OWNER].map((pubkey,i)=>({pubkey,isSigner:i===7,isWritable:[1,3,4,5,6].includes(i)})),data:d});
 }else{
  check(typeof raySdk.Curve?.sellExactIn==='function'&&typeof raySdk.sellExactInInstruction==='function','LAUNCH_EXIT_API');
  const c=s.dependencies.get(s.deps[0]).value,plat=s.dependencies.get(s.deps[1]).value;
  const q=raySdk.Curve.sellExactIn({poolInfo:p,amountA:new BN(amount.toString()),protocolFeeRate:c.tradeFeeRate,platformFeeRate:plat.feeRate,curveType:c.curveType,shareFeeRate:new BN(0),creatorFeeRate:plat.creatorFeeRate,slot:s.slot});
  check(q?.amountA?.amount&&BigInt(q.amountA.amount.toString())===amount,'LAUNCH_EXIT_INPUT_CLIPPED');
  minimum=floorOutput(BigInt(q.amountB.toString()));check(minimum<=s.solAmount,'LAUNCH_EXIT_VAULT_LIQUIDITY');
  const pc=raySdk.getPdaPlatformVault(s.program,p.platformId,p.mintB).publicKey,cc=raySdk.getPdaCreatorVault(s.program,p.creator,p.mintB).publicKey;
  ix=raySdk.sellExactInInstruction(s.program,OWNER,s.authority,p.configId,p.platformId,s.pool,s.userOut,WSOL,p.vaultA,p.vaultB,p.mintA,p.mintB,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID,pc,cc,new BN(amount.toString()),new BN(minimum.toString()),new BN(0));
  const d=Buffer.from(ix.data),tag=createHash('sha256').update('global:sell_exact_in').digest().subarray(0,8),expected=[OWNER,s.authority,p.configId,p.platformId,s.pool,s.userOut,WSOL,p.vaultA,p.vaultB,p.mintA,p.mintB,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID];
  check(ix.programId.equals(s.program)&&d.length===32&&d.subarray(0,8).equals(tag)&&d.readBigUInt64LE(8)===amount&&d.readBigUInt64LE(16)===minimum&&d.readBigUInt64LE(24)===0n&&expected.every((k,i)=>ix.keys[i].pubkey.equals(k)&&ix.keys[i].isSigner===(i===0))&&ix.keys.at(-2).pubkey.equals(pc)&&ix.keys.at(-1).pubkey.equals(cc),'LAUNCH_EXIT_ENVELOPE');
 }
 const ins=[ComputeBudgetProgram.setComputeUnitLimit({units:600000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000}),ix];if(closeOut)ins.push(createCloseAccountInstruction(s.userOut,OWNER,OWNER,[],TOKEN_PROGRAM_ID));
 const m=new TransactionMessage({payerKey:OWNER,recentBlockhash:blockhash.hash,instructions:ins}).compileToV0Message();check(m.header.numRequiredSignatures===1&&m.staticAccountKeys[0].equals(OWNER),'DIRECT_EXIT_SIGNER');
 const tx=new VersionedTransaction(m);tx.sign([signer]);verifySignedVersionedTransaction(tx);const packet=tx.serialize();check(packet.length<=1232,'DIRECT_EXIT_PACKET_TOO_LARGE');return {tx,packet,minimum};
}
function safePool(s){
 check(!s.mintAuthority&&!s.freezeAuthority,'TOKEN_AUTHORITIES_ACTIVE');
 check((s.baseIn?s.baseReserve:s.quoteReserve).gten(1000000000),'SOL_RESERVE_BELOW_1_SOL');
 check(s.openTime<=Math.floor(Date.now()/1000),'POOL_NOT_OPEN');
 // Pinned CPMM fee denominators are one million. Require <=1% combined trade/creator rate.
 const f=BigInt(s.configInfo.tradeFeeRate.toString())+BigInt((s.configInfo.creatorFeeRate??0).toString());
 check(f<=10000n,'FEE_RATE_ABOVE_1_PERCENT');
}
async function currentCosts(b){
 const [rent,fee,bal]=await Promise.all([
  readPair('getMinimumBalanceForRentExemption',[165,{commitment:'confirmed'}],x=>check(Number.isSafeInteger(x.value),'RENT')),
  readPair('getFeeForMessage',[Buffer.from(b.tx.message.serialize()).toString('base64'),{commitment:'confirmed'}],x=>check(Number.isSafeInteger(x.value)&&x.value>0,'FEE')),
  readPair('getBalance',[OWNER.toBase58(),{commitment:'confirmed'}],x=>check(Number.isSafeInteger(x.value),'BALANCE'))
 ]);
 return {rentLamports:rent.value.value,feeLamports:fee.value.value,balanceLamports:bal.value.value};
}
async function simBoth(b,slot,output,mint,before,fundingSpecs=[]){
 const addresses=[...new Set([output.toBase58(),OWNER.toBase58(),...fundingSpecs.map(x=>x.key.toBase58())])];
 const cfg={encoding:'base64',commitment:'processed',sigVerify:true,replaceRecentBlockhash:false,minContextSlot:slot,accounts:{encoding:'base64',addresses}};
 const sims=await Promise.all(['helius','publicnode'].map(async provider=>{
  const t=performance.now(),r=await rpc(provider,'simulateTransaction',[Buffer.from(b.packet).toString('base64'),cfg]);
  check(r?.context?.slot>=slot&&r.value&&!r.value.err,'SIM_REJECTED_'+provider+'_'+JSON.stringify(r?.value?.err));
  const a=tokenAccount(r.value.accounts?.[0],output,mint,OWNER,'SIM_OUTPUT');
  check(a.amount-before>=b.minimum,'SIM_UNDER_FLOOR_'+provider);
  const payer=r.value.accounts?.[1];check(payer&&payer.owner===SystemProgram.programId.toBase58()&&Number.isSafeInteger(payer.lamports),'SIM_PAYER_STATE');
  const debit=simulationDebit(r.value,payer.lamports,b.tx.message.staticAccountKeys.length);
  const rentAccounts=[],unexpectedFunding=[];
  if(fundingSpecs.length){
   const specs=new Map(fundingSpecs.map(x=>[x.key.toBase58(),x]));
   for(let i=1;i<b.tx.message.staticAccountKeys.length;i++){
    const pre=r.value.preBalances[i],post=r.value.postBalances[i],key=b.tx.message.staticAccountKeys[i].toBase58();
    check([pre,post].every(x=>Number.isSafeInteger(x)&&x>=0),'SIM_FUNDING_SCHEMA');
    if(pre!==0||post===0)continue;
    const spec=specs.get(key);if(!spec){unexpectedFunding.push({key,lamports:post});continue;}
    const raw=r.value.accounts?.[addresses.indexOf(key)];
    const acc=unpackAccount(spec.key,account(raw,TOKEN_PROGRAM_ID,'SIM_RENT_'+spec.role),TOKEN_PROGRAM_ID);
    check(raw.lamports===post&&acc.mint.equals(spec.mint)&&acc.isInitialized&&!acc.isFrozen&&(!spec.owner||acc.owner.equals(spec.owner)),'SIM_RENT_ACCOUNT_IDENTITY');
    const rent=acc.isNative?post-Number(acc.amount):post;
    check(Number.isSafeInteger(rent)&&rent>=0&&(!acc.isNative||BigInt(rent)===acc.rentExemptReserve),'SIM_RENT_ACCOUNT_BALANCE');
    rentAccounts.push({role:spec.role,key,rentLamports:rent,programVault:spec.programVault===true});
   }
  }
  return {provider,slot:r.context.slot,ms:elapsed(t),min:b.minimum.toString(),out:(a.amount-before).toString(),...debit,rentAccounts,unexpectedFunding};
 }));return sims;
}
async function sendOnce(b,kind,approvedPacket,detectedNs){
 // All spending is through this one sender. Mark permit consumed and persist
 // signed signature before the request. Never retry, including HTTP ambiguity.
 checkPermit();if(closing)check(kind==='exit','EXIT_ONLY');check(blocked===0,'BLOCKED_ATTEMPT');
 const packet=Buffer.from(b.tx.serialize());assertEnvelope(gate,kind,packet,approvedPacket);
 const signature=bs58.encode(b.tx.signatures[0]),startNs=hr();
 report[kind]={...report[kind],signature,submissionStartedNs:startNs.toString(),status:'SUBMISSION_ATTEMPTED'};save();emit('PILOT_SEND_JOURNAL',{kind,signature,attempt:gate.sent});
 const id=++seq,body={jsonrpc:'2.0',id,method:'sendTransaction',params:[packet.toString('base64'),{encoding:'base64',skipPreflight:true,maxRetries:3,preflightCommitment:'processed'}]};
 // The exact byte-identical packet has already passed two independent signed simulations.
 let result=null;
 try{
  const bodyText=JSON.stringify(body);
  const dispatchNs=hr();
  if(detectedNs!==undefined)report[kind].detectToSubmitMs=Number(dispatchNs-BigInt(detectedNs))/1e6;
  const r=await rawFetch(endpoints.helius,{method:'POST',headers:{'content-type':'application/json'},body:bodyText,signal:AbortSignal.timeout(3500),redirect:'error'});
  check(r.ok,'SEND_HTTP_'+r.status);const j=await r.json();check(j.id===id&&!j.error&&j.result===signature,'SEND_RESPONSE_MISMATCH');
  result=signature;report[kind].submissionAckMs=+(Number(hr()-startNs)/1e6).toFixed(3);
 }catch(err){report[kind].sendError=safe(err)}
 report[kind].status=result?'RPC_ACKNOWLEDGED':'UNKNOWN_SUBMISSION';save();
 return signature;
}
async function finalized(signature,kind){
 const deadline=performance.now()+65000;
 while(performance.now()<deadline){
  try {
   const r=await rpc('helius','getSignatureStatuses',[[signature],{searchTransactionHistory:true}]);
   const status=r.value?.[0];
   if(status?.confirmationStatus==='finalized'){
    const tx=await rpc('helius','getTransaction',[signature,{commitment:'finalized',encoding:'json',maxSupportedTransactionVersion:0}]);
    check(tx?.meta&&tx?.transaction?.signatures?.[0]===signature,'FINALIZED_RECEIPT');
    const keys=tx.transaction.message.accountKeys,idx=keys.indexOf(OWNER.toBase58());check(idx>=0,'PAYER_RECEIPT');
    const delta=tx.meta.preBalances[idx]-tx.meta.postBalances[idx];check(Number.isSafeInteger(delta),'PAYER_DELTA');
    report[kind]={...report[kind],status:tx.meta.err?'FINALIZED_FAILED':'FINALIZED_SUCCESS',slot:tx.slot,feeLamports:tx.meta.fee,walletDebitLamports:delta,error:tx.meta.err??null};
    writeFileSync(path.join(OUT,kind+'-finalized.json'),JSON.stringify(tx));save();emit('PILOT_FINALIZED',report[kind]);return tx;
   }
  }catch(err){report[kind].receiptError=safe(err)}
  await delay(900);
 }
 report[kind].status='FINALIZATION_UNKNOWN_NO_RETRY';save();return null;
}
function exitPacket(s,amount,closeWs,closeOut){
 check(amount>0n&&amount<=BigInt(s.preOut.toString()),'EXIT_INVENTORY');
 fresh({stateAgeMs:performance.now()-s.cachedAt,hashAgeMs:performance.now()-blockhash.cachedAt,stateSlot:s.slot,hashSlot:blockhash.slot,nowSeconds:Math.floor(Date.now()/1000),openTime:s.openTime});
 const q=quoteCpmmExactInput(s,new BN(amount.toString()),!s.baseIn),minimum=floorOutput(BigInt(q.outputAmount.toString()));
 const ix=makeSwapCpmmBaseInInstruction(PROGRAM,OWNER,AUTH,s.p.configId,s.pool,s.userOut,WSOL,s.outVault,s.inVault,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID,s.mint,NATIVE_MINT,s.p.observationId,new BN(amount.toString()),new BN(minimum.toString()));
 const d=Buffer.from(ix.data);check(d.readBigUInt64LE(8)===amount&&d.readBigUInt64LE(16)===minimum,'EXIT_AMOUNT');
 const ins=[ComputeBudgetProgram.setComputeUnitLimit({units:600000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000}),ix];
 // Keep WSOL open during signed-output simulation, so the exact received value
 // can be independently verified. Close only the acquired token ATA if safely empty.
 if(closeOut)ins.push(createCloseAccountInstruction(s.userOut,OWNER,OWNER,[],TOKEN_PROGRAM_ID));
 const m=new TransactionMessage({payerKey:OWNER,recentBlockhash:blockhash.hash,instructions:ins}).compileToV0Message();
 const tx=new VersionedTransaction(m);tx.sign([signer]);verifySignedVersionedTransaction(tx);const packet=tx.serialize();check(packet.length<=1232,'EXIT_PACKET_SIZE');
 return {tx,packet,minimum,quote:BigInt(q.outputAmount.toString())};
}
async function attempt(e,a,openingRetry=0){
 const family=familyOf(e);
 const row={family,pool:e.pool,mint:e.mint,creationSignature:e.signature,creationSlot:e.slot,status:'PREFLIGHT'};report.rows.push(row);save();
 try{
  let st,b,s;
  check(blockhash,'HASH_MISSING');
  if(family==='CPMM'){
   if(a){try{st=fromStream(e,a);b=hot(st,blockhash);row.stateSource='EXACT_CREATION_WRITE'}catch(err){row.exactRefusal=safe(err)}}
   if(!b){const p=poolMeta(await currentPool(e),e);row.openTime=p.openTime;s=await inspect(e,p);safePool(s);await refreshHash();b=hot(s,blockhash);st=s;row.stateSource='COHERENT_RPC_AFTER_CREATION'}
   row.detectToVerifiedMs=+(Number(b.verifiedAtNs-BigInt(e.receivedNs))/1e6).toFixed(3);
   if(!s)s=await inspect(e,st);safePool(s);
  }else{
   // When a creation write is already superseded, use a fresh raw coherent
   // RPC snapshot rather than discard the actual launch. Keep its original clock.
   if(a){try{b=adapters.build(e,a,blockhash,{epoch,nowNs:hr(),nowSeconds:Math.floor(Date.now()/1000),dependencies:launchDependencies});row.stateSource='EXACT_CREATION_WRITE'}catch(err){row.exactRefusal=safe(err)}}
   s=await directSnapshot(e,a);
   if(!b){await refreshHash();b=adapters.buildSnapshot(s.snapshotEvent,s.raw,blockhash,{epoch,nowSeconds:Math.floor(Date.now()/1000),dependencies:s.dependencies,snapshotSlot:s.slot,stateAgeMs:performance.now()-s.cachedAt});row.stateSource='COHERENT_RPC_AFTER_CREATION'}
   row.detectToVerifiedMs=+(Number(b.verifiedAtNs-BigInt(e.receivedNs))/1e6).toFixed(3);st=s;
  }
  row.openTime=s.openTime;
  check(s.preOut===0n,'PRIOR_TOKEN_INVENTORY');
  const fundingSpecs=[{role:'wallet_wsol',key:WSOL,mint:NATIVE_MINT,owner:OWNER},{role:'wallet_output',key:s.userOut,mint:s.mint,owner:OWNER}];
  if(family==='LaunchLab')fundingSpecs.push({role:'platform_fee_vault',key:raySdk.getPdaPlatformVault(s.program,s.p.platformId,s.p.mintB).publicKey,mint:s.p.mintB,programVault:true},{role:'creator_fee_vault',key:raySdk.getPdaCreatorVault(s.program,s.p.creator,s.p.mintB).publicKey,mint:s.p.mintB,programVault:true});
  const [cost,sims]=await Promise.all([currentCosts(b),simBoth(b,s.slot,s.userOut,s.mint,s.preOut,fundingSpecs)]);
  row.cost=cost;row.simulations=sims;row.minimumOut=b.minimum.toString();save();
  const grossBySimulation=sims.map(sim=>{
   check(sim.unexpectedFunding.length===0,'SIM_UNEXPECTED_ACCOUNT_FUNDING');
   check(sim.rentAccounts.every(x=>x.rentLamports===cost.rentLamports),'SIM_RENT_AMOUNT_MISMATCH');
   const missingAtas=sim.rentAccounts.filter(x=>!x.programVault).length,missingProgramVaults=sim.rentAccounts.filter(x=>x.programVault).length;
   const gross=calculateGross({buyLamports:1000000,feeLamports:cost.feeLamports,rentLamports:cost.rentLamports,missingAtas,missingProgramVaults,family,exitFeeLamports:approval.maxFeePerTxLamports},approval);
   assertBuyDebit(sim,gross,cost.feeLamports,approval);return gross;
  });
  const gross=Math.max(...grossBySimulation);check(cost.balanceLamports>=gross,'INSUFFICIENT_QA_BALANCE');
  row.cost={...cost,grossBySimulation,gross};save();
  check(await rpc('helius','isBlockhashValid',[b.tx.message.recentBlockhash,{commitment:'confirmed'}]).then(x=>x.value===true),'BUY_HASH_INVALID');
  row.auditMs=+since(e.receivedNs).toFixed(3);row.status='APPROVED_EXACT_PACKET';
  report.buy={family,pool:e.pool,mint:e.mint,creationSignature:e.signature,creationSlot:e.slot,detectToVerifiedMs:row.detectToVerifiedMs,detectToSendReadyMs:row.auditMs,plannedGrossLamports:gross};
  check(!halt,'STREAM_STOPPED');selected=e;halt=true;save();emit('PILOT_BUY_READY',row);
  check(!haltBeforeSend(),'WATCH_ENDED');
  const sig=await sendOnce(b,'buy',Buffer.from(b.packet),e.receivedNs);const tx=await finalized(sig,'buy');
  if(!tx||tx.meta.err){report.status='BUY_FAILED_OR_UNKNOWN_STOP';return}
  gate.finalizedBuy=true;
  const s2=family==='CPMM'?await inspect({...e,slot:tx.slot},st):await directSnapshot({...e,slot:tx.slot});if(family==='CPMM')safePool(s2);
  const bought=s2.preOut;check(bought>=b.minimum&&bought>0n,'EXIT_INVENTORY_MISMATCH');
  // Prove the acquired inventory from finalized transaction metadata; do not sell unrelated inventory.
  const ix=tx.transaction.message.accountKeys.indexOf(s.userOut.toBase58());
  const post=tx.meta.postTokenBalances?.find(x=>x.accountIndex===ix&&x.mint===e.mint&&x.owner===OWNER.toBase58());
  const pre=tx.meta.preTokenBalances?.find(x=>x.accountIndex===ix);
  check(post&&BigInt(post.uiTokenAmount.amount)-BigInt(pre?.uiTokenAmount?.amount??'0')===bought,'EXIT_NOT_EXACT_ACQUIRED_INVENTORY');
  blockhash=null;await refreshHash();const exit=family==='CPMM'?exitPacket(s2,bought,!s.wsExists,!s.outExists):directExitPacket(e,s2,bought,!s.outExists);
  const [exitCost,exitSims]=await Promise.all([currentCosts(exit),simBoth(exit,s2.slot,WSOL,NATIVE_MINT,s2.preWSOL)]);
  check(exitCost.feeLamports<=approval.maxFeePerTxLamports&&report.buy.walletDebitLamports+exitCost.feeLamports<=approval.maxGrossLamports,'EXIT_GROSS_CAP');
  check(exitCost.balanceLamports>=exitCost.feeLamports,'EXIT_FEE_BALANCE');
  report.exit={amount:bought.toString(),minimumWsol:exit.minimum.toString(),simulations:exitSims,feeQuoted:exitCost.feeLamports};save();
  for(const sim of exitSims)assertExitDebit(sim,report.buy.walletDebitLamports,exitCost.feeLamports,approval);
  check(await rpc('helius','isBlockhashValid',[exit.tx.message.recentBlockhash,{commitment:'confirmed'}]).then(x=>x.value===true),'EXIT_HASH_INVALID');
  report.exit={amount:bought.toString(),minimumWsol:exit.minimum.toString(),simulations:exitSims,feeQuoted:exitCost.feeLamports};save();
  const exitSig=await sendOnce(exit,'exit',Buffer.from(exit.packet));const exitTx=await finalized(exitSig,'exit');
  report.status=exitTx&&!exitTx.meta.err?'BUY_AND_EXIT_FINALIZED_WSOL':'EXIT_FAILED_OR_UNKNOWN_STOP';
 }catch(err){row.error=safe(err);row.status=gate.sent?'STOPPED_AFTER_SUBMISSION':'CANDIDATE_REFUSED';if(gate.sent)report.status='STOPPED_AFTER_SUBMISSION';}
 finally{save();emit('PILOT_CANDIDATE',row)}
 // A pool may be created before its first tradable bank. Rebuild from current
 // state and retain the original launch clock. Never re-sign after submission.
 if(!gate.sent && !halt && family==='CPMM' && openingRetry<4 && Number.isSafeInteger(row.openTime)){
  const openingError=row.error==='POOL_NOT_OPEN' ||
   (row.error?.startsWith('SIM_REJECTED_') && row.error.includes('"Custom":6000') &&
    Math.abs(Date.now()-row.openTime*1000)<10000);
  if(openingError)enqueue(e,null,Math.max(row.openTime*1000+300,Date.now()+400*(openingRetry+1)),openingRetry+1);
 }
}
// Serialize candidates so at most one packet can consume the buy permit.
let watchEnd=0;
const pending=[];
let task=null;
const haltBeforeSend=()=>Date.now()>=watchEnd;
function enqueue(event,state,readyAt=0,openingRetry=0){
 if(halt||haltBeforeSend()||readyAt>=watchEnd)return;
 pending.push({event,state,readyAt,openingRetry});
 pending.sort((a,b)=>a.readyAt-b.readyAt);
 pump();
}
function pump(){
 if(active||halt||haltBeforeSend()||!pending.length||pending[0].readyAt>Date.now())return;
 active=true;
 const item=pending.shift();
 task=attempt(item.event,item.state,item.openingRetry).finally(()=>{
  active=false;
  if(halt)child.kill();
  else pump();
 });
}
async function main(){
 await Promise.all(Object.keys(endpoints).map(async p=>check(await rpc(p,'getGenesisHash',[])===GENESIS,'WRONG_NETWORK')));
 await Promise.all([warmConfigs(),warmLaunch()]);await refreshHash();validateApproval(approval,Date.now());
 const pre=await readPair('getBalance',[OWNER.toBase58(),{commitment:'confirmed'}],r=>check(Number.isSafeInteger(r.value),'BALANCE_SCHEMA'));
 check(pre.value.value>=approval.maxGrossLamports,'QA_BALANCE_BELOW_CAP');emit('PILOT_WATCH_ARMED',{approvalId:approval.id,wallet:OWNER.toBase58(),cap:approval.maxGrossLamports,maxSends:2,venues:approval.venues});
 watchEnd=Math.min(Date.parse(approval.expiresUtc),Date.now()+approval.watchSeconds*1000);
 child=spawn('python',['-u',path.join(ROOT,'qa-home/qa/raydium_funded_live_feed.py'),'--seconds',String(approval.watchSeconds||300)],{env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',FRESH_ONLY:'1',PYTHONUNBUFFERED:'1'},stdio:['ignore','pipe','inherit']});
 const timer=setInterval(()=>{if(!refreshBusy&&!halt){refreshBusy=true;refreshHash().catch(()=>{}).finally(()=>refreshBusy=false)}},500);
 const lines=readline.createInterface({input:child.stdout});const scheduler=setInterval(pump,100);
 lines.on('line',l=>{try{const m=JSON.parse(l);if(m.kind==='SUBSCRIBED'){if(subscribed){halt=true;report.status='STREAM_EPOCH_GAP_STOP';child.kill();return;}epoch=m.epoch;subscribed=true;}
 else if(m.kind==='DIRECT_DEP_WRITE'){const a=m.state,k=a.account;launchDependencies.delete(k);try{const type=a.stateType==='GlobalConfig'?'config':'platform';launchDependencies.set(k,{value:adapters.launchDependency(a,type),type,slot:a.slot,epoch:a.epoch})}catch{}}
 else if(m.kind==='CONFIG_WRITE'){configs.delete(m.account);try{configs.set(m.account,{c:decoded(m.state,CpmmConfigInfoLayout,'AmmConfig'),slot:m.state.slot})}catch{}}
 else if((m.kind==='SIGNAL'||m.kind==='DIRECT_SIGNAL')&&m.signal.kind==='LAUNCH'&&approval.venues.includes(familyOf(m.signal))&&!halt){enqueue(m.signal,m.status==='EXACT'?m.state:null);}
 else if(m.kind==='ALL_LAUNCH'){emit('PILOT_OBSERVED_LAUNCH',{family:m.event.family,pool:m.event.pool,slot:m.event.slot})}
 else if(m.kind==='LAUNCH_INELIGIBLE'){(report.ineligibleLaunches??=[]).push({family:m.family,pool:m.pool,slot:m.slot,reason:m.reason});save();emit('PILOT_LAUNCH_INELIGIBLE',{family:m.family,pool:m.pool,slot:m.slot,reason:m.reason})}
 else if(m.kind==='FEED_SUMMARY'){report.feedSummary=m;emit('PILOT_FEED_SUMMARY',m);}
 }catch(err){report.streamError=safe(err)}});
 await new Promise(res=>{child.on('close',res);child.on('error',res)});clearInterval(timer);clearInterval(scheduler);watchEnd=0;if(task)await task;
 if(gate.sent===0&&report.status==='WATCHING')report.status='NO_AUTHORIZED_ELIGIBLE_CANDIDATE';
 report.actualRankProven=false;report.selected=selected?{pool:selected.pool,mint:selected.mint,signature:selected.signature,slot:selected.slot,family:familyOf(selected),type:'LAUNCH'}:null;save();emit('PILOT_SUMMARY',{status:report.status,broadcasts:gate.sent,buy:report.buy,exit:report.exit,rows:report.rows.length,actualRankProven:false});
}
async function closePosition(){
 const e={family:'LaunchLab',pool:'HUoXVjnSyL3zboLVLJ2YLWE12ANamepipSPKsXRpAr1G',mint:'BSpYeRzoxEnVXSAeVsHaRpKTqP7XdcWB6xnoNXtBf1ow',slot:483473804};
 const cfg={commitment:'finalized',encoding:'json',maxSupportedTransactionVersion:0};
 check(await rpc('helius','getGenesisHash',[])===GENESIS,'WRONG_NETWORK');
 const [buy,failed]=await Promise.all(['3CPFXffHTo7WTotSK2uRZbQroAmVWCbPd4fTPmVDJpFXoqkfPxTTGYPDx8PXdJTQGoUM6rHgcTrLjcPxiEm2Wkr8','3bUAhxxDcENAMYkfd5J68f6Sc751RAv9tzTqHgSjsPUsxgtRMrTsrnsmLu4Er14bbu6r4fvuVDk1AC2wyRCW1aSB'].map(sig=>rpc('helius','getTransaction',[sig,cfg])));
 check(buy?.meta?.err===null&&failed?.meta?.err&&buy.slot===e.slot&&[buy,failed].every(t=>t.transaction.message.accountKeys[0]===OWNER.toBase58()),'SOURCE_RECEIPTS');
 const originalDebit=buy.meta.preBalances[0]-buy.meta.postBalances[0]+failed.meta.fee;
 const raw=await currentPool(e),info=directMeta(e,raw);
 e.baseVault=info.vault0.toBase58();e.solVault=info.vault1.toBase58();
 const [s]=await Promise.all([directSnapshot(e,raw),refreshHash()]);
 const tokenIndex=buy.transaction.message.accountKeys.indexOf(s.userOut.toBase58());
 const balance=(arr,index,mint)=>BigInt(arr.find(v=>v.accountIndex===index&&v.owner===OWNER.toBase58()&&v.mint===mint)?.uiTokenAmount.amount??0);
 const acquired=balance(buy.meta.postTokenBalances,tokenIndex,e.mint)-balance(buy.meta.preTokenBalances,tokenIndex,e.mint);
 check(acquired===21960272450n&&s.preOut===acquired,'POSITION_CHANGED');
 const packet=directExitPacket(e,s,acquired,true);
 const [cost,sims]=await Promise.all([currentCosts(packet),simBoth(packet,s.slot,WSOL,NATIVE_MINT,s.preWSOL)]);
 for(const sim of sims)assertExitDebit(sim,originalDebit,cost.feeLamports,{maxFeePerTxLamports:35000,maxGrossLamports:4200000});
 check(cost.feeLamports<=35000&&originalDebit+cost.feeLamports<=4200000,'CLOSE_COST');
 // The original buy is proven above. Consume only the single exit permission.
 gate.sent=1;gate.finalizedBuy=true;
 const sig=await sendOnce(packet,'exit',Buffer.from(packet.packet));
 const receipt=await finalized(sig,'exit');
 check(receipt&&receipt.meta.err===null,'EXIT_UNCONFIRMED_OR_FAILED');
 const wi=receipt.transaction.message.accountKeys.indexOf(WSOL.toBase58());
 check(wi>=0,'WSOL_INDEX');
 const proceeds=balance(receipt.meta.postTokenBalances,wi,NATIVE_MINT.toBase58())-balance(receipt.meta.preTokenBalances,wi,NATIVE_MINT.toBase58());
 check(proceeds>=packet.minimum,'RECEIPT_PROCEEDS');
 const tokenSold=receipt.transaction.message.accountKeys.indexOf(s.userOut.toBase58());
 check(balance(receipt.meta.preTokenBalances,tokenSold,e.mint)-balance(receipt.meta.postTokenBalances,tokenSold,e.mint)===acquired,'EXIT_AMOUNT');
 const fees=buy.meta.fee+failed.meta.fee+receipt.meta.fee;
 emit('POSITION_CLOSED',{signature:sig,rawTokens:acquired.toString(),proceedsLamports:proceeds.toString(),feeLamports:fees,netPnlLamports:(proceeds-1000000n-BigInt(fees)).toString(),beforeRent:true});
}
(closing?closePosition():main()).then(()=>{if(!closing&&report.buy?.status!=='FINALIZED_SUCCESS')process.exitCode=1}).catch(e=>{report.status='FATAL_STOP';report.error=safe(e);save();emit('PILOT_FATAL',report.error);child?.kill();process.exitCode=1});

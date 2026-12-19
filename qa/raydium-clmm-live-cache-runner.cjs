'use strict';
// Isolated QA: read-only RPC, original production builders, never execute/send.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const http=require('node:http'),https=require('node:https');
const {performance}=require('node:perf_hooks');
const base=process.cwd(), family=['CLMM'];
if(process.env.PAYMENT_AUTHORIZATION!=='NONE_NO_BROADCAST'||process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false'||process.env.ADMIN_WALLET_PRIVATE_KEY)throw Error('NO_BROADCAST_REQUIRED');
const endpoint=process.env.RPC_URL_2||'',url=new URL(endpoint);
if(url.protocol!=='https:'||url.hostname!=='mainnet.helius-rpc.com'||url.username||url.password)throw Error('PINNED_READ_ONLY_RPC_REQUIRED');
process.env.RPC_URL=endpoint;process.env.RPC_URL_FALLBACK_1='';process.env.RPC_URL_FALLBACK_2='';
const req=createRequire(path.join(base,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(base,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,VersionedTransaction,PublicKey}=req('@solana/web3.js');
const bs58=req('bs58'),SPL='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const {spawn}=require('node:child_process'),readline=require('node:readline'),{createHash}=require('node:crypto');
const {LiveState}=require('./raydium-clmm-state-cache.cjs');
const {PoolInfoLayout}=req('@raydium-io/raydium-sdk-v2');
const {getAssociatedTokenAddressSync,NATIVE_MINT,TOKEN_PROGRAM_ID,unpackAccount}=req('@solana/spl-token');
const PROGRAM='CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK';
const secondary='https://solana-rpc.publicnode.com/'+(process.env.PUBLICNODE_TOKEN||'');
if(!/^[a-zA-Z0-9]+$/.test(process.env.PUBLICNODE_TOKEN||''))throw Error('PUBLICNODE_REQUIRED');
const allow=new Set(['getBalance','getSlot','getAccountInfo','getMultipleAccounts','getTokenAccountsByOwner','getTokenAccountBalance','getLatestBlockhash','isBlockhashValid','getMinimumBalanceForRentExemption','getEpochInfo','getBlockHeight','getFeeForMessage','getGenesisHash','simulateTransaction']);
const accountMethods=new Set(['getAccountInfo','getMultipleAccounts']);let blocked=0,rpcCalls=0,mode='warm',captured=new Map(),keys=new Set(),cache=null,event=null,hash=null,refreshing=false,seq=0;
const deny=()=>{blocked++;throw Error('QA_NO_BROADCAST_GUARD')};
for(const n of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])Connection.prototype[n]=deny;
const rawFetch=globalThis.fetch.bind(globalThis);
const safe=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').replace(/[1-9A-HJ-NP-Za-km-z]{64,}/g,'[REDACTED]').slice(0,200);
const check=(v,m)=>{if(!v)throw Error(m)};
const keyOf=c=>JSON.stringify([c.method,c.params??[]]);
async function direct(endpoint,body,timeout=2400){
 const arr=Array.isArray(body)?body:[body];if(!arr.length||arr.some(c=>!allow.has(c.method))||![url.href,secondary].includes(endpoint))deny();
 rpcCalls++;const r=await rawFetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(timeout),redirect:'error'});
 if(!r.ok)throw Error('HTTP_'+r.status);
 const j=await r.json();return j;
}
async function rpc(method,params,endpoint=url.href,timeout=2400){
 const id=++seq;const j=await direct(endpoint,{jsonrpc:'2.0',id,method,params},timeout);check(j.id===id&&!j.error&&Object.hasOwn(j,'result'),'RPC_'+method+'_'+j.error?.code);return j.result;
}
async function hedged(method,params){try{return await rpc(method,params)}catch(e){return rpc(method,params,secondary)}}
function accountKeys(c){return c.method==='getAccountInfo'?[c.params[0]]:c.params[0]}
async function guardedFetch(input,options={}){
 if(new URL(typeof input==='string'?input:input.url??input.href).href!==url.href)deny();
 const body=JSON.parse(String(options.body)),calls=Array.isArray(body)?body:[body];if(!calls.length||calls.some(c=>!allow.has(c.method)))deny();
 let response;
 if(mode==='hot'){
  check(event&&cache&&hash&&performance.now()-hash.at<3500,'HOT_STATE_OR_HASH_STALE');
  response=calls.map(c=>{
   let result;
   if(accountMethods.has(c.method)){
    const ks=accountKeys(c);const vs=ks.map(k=>cache.read(k,event));result={context:{slot:event.slot},value:c.method==='getAccountInfo'?vs[0]:vs};
   }else if(c.method==='getLatestBlockhash')result=hash.value;
   else if(c.method==='getSlot')result=event.slot;
   else if(c.method==='getEpochInfo'){
    const v=captured.get(keyOf(c));check(v&&Number.isInteger(v.result?.absoluteSlot)&&event.slot-v.result.absoluteSlot<500&&v.result.slotsInEpoch-v.result.slotIndex>500,'EPOCH_STALE');result=v.result;
   }else{
    const v=captured.get(keyOf(c));check(v&&['getTokenAccountsByOwner','getMinimumBalanceForRentExemption','getBalance'].includes(c.method),'UNCACHED_RPC_'+c.method);result=v.result;
   }
   return {jsonrpc:'2.0',id:c.id,result};
  });
  if(!Array.isArray(body))response=response[0];
 }else{
  try{response=await direct(url.href,body)}catch(e){response=await direct(secondary,body)}
  const responses=Array.isArray(response)?response:[response];
  for(const c of calls){const v=responses.find(x=>x.id===c.id);if(!v||v.error||!Object.hasOwn(v,'result'))continue;
   if(accountMethods.has(c.method)){for(const k of accountKeys(c))keys.add(k)}
   else captured.set(keyOf(c),v);
  }
 }
 return new Response(JSON.stringify(response),{status:200,headers:{'content-type':'application/json'}});
}
const conn=new Connection(endpoint,{commitment:'confirmed',fetch:guardedFetch,disableRetryOnRateLimit:true});
const RaydiumSwap=require(path.join(base,'bot/src/RaydiumSwap.ts')).default;
const {verifySignedVersionedTransaction}=require(path.join(base,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
check(key.length===64,'QA_SIGNER_REQUIRED');const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
check(signer.publicKey.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs','QA_SIGNER_MISMATCH');
const swap=new RaydiumSwap(endpoint,bs58.encode(signer.secretKey));swap.connection=conn;
const out=path.join(base,'results');fs.mkdirSync(out,{recursive:true});
const result={sourceCommit:'c3435aa256c3b864a05d5b350d9aba55f1f5fd77',rows:[],seeds:[],launches:[],broadcasts:0,spentLamports:0,actualRankProven:false};
const file=path.join(out,'clmm-live-cache.json'),emit=(t,x)=>console.log(t+'='+JSON.stringify(x));
const elapsed=t=>+(performance.now()-t).toFixed(3),since=n=>+(Number(process.hrtime.bigint()-BigInt(n))/1e6).toFixed(3);
function save(){result.rpcCalls=rpcCalls;result.blockedSubmissionAttempts=blocked;fs.writeFileSync(file,JSON.stringify(result,null,2))}
const poolList=['8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj','42mCNap2Zq7wMEXwb6uC8FdTrj5iBze8bezz6HGxQuC7','H2ZuDrR5rvRuYkaqDXikLy1hmpc2Wqm57U9MyGXb1R1D','AnP2EUiCAGqpQ6sBgE966Y4ZPpHQ1JYHz3zdWQ9QQvHh','CYbD9RaToYMtWKA7QZyoLahnHdWq553Vm62Lh6qWtuxq'];
const seed=new Map(),caches=new Map();
function rawAccount(v){check(v&&v.data?.[1]==='base64'&&!v.executable,'BAD_ACCOUNT');return {data:Buffer.from(v.data[0],'base64'),owner:new PublicKey(v.owner),lamports:v.lamports,executable:false,rentEpoch:v.rentEpoch||0}}
const disc=n=>createHash('sha256').update('global:'+n).digest().subarray(0,8);
function verify(tx,s){
 check(tx instanceof VersionedTransaction&&tx.message.staticAccountKeys[0].equals(signer.publicKey),'ENVELOPE');
 verifySignedVersionedTransaction(tx);check(tx.serialize().length<=1232,'PACKET_SIZE');
 const k=tx.message.staticAccountKeys.map(x=>x.toBase58());check(k.includes(s.pool)&&k.includes(s.out),'POOL_OR_OUTPUT_NOT_STATIC');
 const ix=tx.message.compiledInstructions.filter(i=>k[i.programIdIndex]===PROGRAM);
 check(ix.length===1,'CLMM_IX_COUNT');const d=Buffer.from(ix[0].data);
 check(d.length>=41&&(d.subarray(0,8).equals(disc('swap_v2'))||d.subarray(0,8).equals(disc('swap')))&&d.readBigUInt64LE(8)===1000000n&&d.readBigUInt64LE(16)>0n&&d[40]===1,'EXACT_INPUT_IX');
 return d.readBigUInt64LE(16);
}
async function build(s){return swap.buildTx('buy',0.001,s.mint,{id:s.pool},'CLMM',0.01)}
async function refreshHash(){
 if(refreshing)return;refreshing=true;
 try{const h=await hedged('getLatestBlockhash',[{commitment:'confirmed'}]);const v=await hedged('isBlockhashValid',[h.value.blockhash,{commitment:'confirmed'}]);check(v.value===true,'HASH_INVALID');hash={value:h,at:performance.now()}}
 catch(e){result.hashError=safe(e)}finally{refreshing=false}
}
async function discover(){
 const graph=path.join(out,'clmm-discovery-graph.json');fs.writeFileSync(graph,JSON.stringify({keys:[],pools:[]}));
 const env={PATH:process.env.PATH,PUBLICNODE_TOKEN:process.env.PUBLICNODE_TOKEN,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',PYTHONUNBUFFERED:'1'};
 const c=spawn('python3',[path.join(__dirname,'raydium_clmm_live_cache_feed.py'),'--seconds','10','--graph',graph],{env,stdio:['ignore','pipe','inherit']});
 const found=new Map();readline.createInterface({input:c.stdout}).on('line',line=>{try{const v=JSON.parse(line);if(v.kind==='DISCOVER')found.set(v.pool,(found.get(v.pool)||0)+1)}catch{}});
 await new Promise((res,rej)=>{c.once('close',res);c.once('error',rej)});
 const ranked=[...found].sort((a,b)=>b[1]-a[1]);emit('CLMM_DISCOVERY',{pools:ranked.length,top:ranked.slice(0,8)});return ranked.map(x=>x[0]);
}
async function prepare(){
 const active=await discover(),allKeys=new Set();
 const sdk=await swap.getSDK();await sdk.account.fetchWalletTokenAccounts();await conn.getAccountInfo(signer.publicKey);const commonKeys=new Set(keys);
 for(const pool of [...new Set([...active.slice(0,6),...poolList])]){
  keys=new Set(commonKeys);
  try{
   const id=new PublicKey(pool),a=await conn.getAccountInfo(id);check(a?.owner.toBase58()===PROGRAM,'POOL_OWNER');
   const p=PoolInfoLayout.decode(a.data),mints=[p.mintA,p.mintB];check(mints.some(m=>m.equals(NATIVE_MINT)),'NOT_SOL');
   const mint=mints.find(m=>!m.equals(NATIVE_MINT));const ai=await conn.getMultipleAccountsInfo(mints);check(ai.every(x=>x?.owner.equals(TOKEN_PROGRAM_ID)),'NON_CLASSIC_SPL');
   const s={pool,mint:mint.toBase58(),out:getAssociatedTokenAddressSync(mint,signer.publicKey).toBase58(),solVault:(p.mintA.equals(NATIVE_MINT)?p.vaultA:p.vaultB).toBase58(),baseVault:(p.mintA.equals(NATIVE_MINT)?p.vaultB:p.vaultA).toBase58()};
   await conn.getAccountInfo(new PublicKey(s.out));const tx=await build(s);verify(tx,s);s.keys=[...keys];for(const k of keys)allKeys.add(k);seed.set(pool,s);caches.set(pool,new LiveState(s.keys));result.seeds.push({pool,mint:s.mint,prepared:true});emit('CLMM_SEED',{pool,prepared:true,keys:keys.size});
  }catch(e){result.seeds.push({pool,prepared:false,error:safe(e)});emit('CLMM_SEED',result.seeds.at(-1))}
  if(allKeys.size>75||seed.size>=4)break;
 }
 keys=allKeys;check(seed.size>0&&keys.size<=100,'NO_BOUNDED_SEED_GRAPH');await refreshHash();
}
let baselinePromise=null,working=false,child=null,feedSummary=null,done=false;const pending=new Map(),sims=new Set();let selected=0,eligibleCount=0;
const gateCounts={};let gateSamples=0;
function exact(k,e,c){const a=c.writes.get(k);return a&&a.signature===e.signature&&a.slot===e.slot&&a.bank!=null&&a.bank===e.bank}
function matches(e,c){return !!e.vaultProof&&e.bank!=null&&[e.pool,e.solVault,e.baseVault].every(k=>c.keys.has(k)&&exact(k,e,c))}
function noteGate(e,c){
 const missing=[['pool',e.pool],['solVault',e.solVault],['baseVault',e.baseVault]].map(([name,k])=>{
  const a=c?.writes.get(k);return {name,subscribed:c?.keys.has(k),listedWritable:e.writable.includes(k),exists:!!a,slotMatch:a?.slot===e.slot,signatureMatch:a?.signature===e.signature,bankMatch:a?.bank===e.bank,bankPresent:a?.bank!=null}
 });
 const reason=!c?.baseline?'BASELINE_MISSING':!e.vaultProof?'VAULT_PROOF_MISSING':e.bank==null?'TX_BANK_MISSING':missing.filter(x=>!x.subscribed||!x.slotMatch||!x.signatureMatch||!x.bankMatch||!x.bankPresent).map(x=>x.name).join('+')||'OTHER';
 gateCounts[reason]=(gateCounts[reason]||0)+1;
 if(gateSamples++<8)emit('CLMM_GATE_REFUSAL',{pool:e.pool,reason,slot:e.slot,missing,requiredGraphWrites:e.writable.length,exactGraphWrites:e.writable.filter(k=>c&&exact(k,e,c)).length,receivedMs:since(e.receivedNs)});
}
function record(r){result.rows.push(r);save();emit('CLMM_LIVE_ROW',r)}
async function simulate(tx,e,s,min,pre){
 const cfg={encoding:'base64',commitment:'processed',sigVerify:true,replaceRecentBlockhash:false,minContextSlot:e.slot,accounts:{encoding:'base64',addresses:[s.out]}};
 const packet=Buffer.from(tx.serialize()).toString('base64');
 return Promise.all([url.href,secondary].map(async (endpoint,i)=>{
  try{const r=await rpc('simulateTransaction',[packet,cfg],endpoint);
   check(r.context.slot>=e.slot,'SIM_CONTEXT');
   if(r.value.err)return {provider:i?'publicnode':'helius',ok:false,error:r.value.err};
   const out=unpackAccount(new PublicKey(s.out),rawAccount(r.value.accounts?.[0]),TOKEN_PROGRAM_ID);
   check(out.owner.equals(signer.publicKey)&&out.mint.toBase58()===s.mint&&out.amount-pre>=min,'SIM_OUTPUT_UNDER_FLOOR');
   return {provider:i?'publicnode':'helius',ok:true,slot:r.context.slot,output:(out.amount-pre).toString()};
  }catch(err){return {provider:i?'publicnode':'helius',ok:false,error:safe(err)}}
 }));
}
async function processEvent(e){
 const s=seed.get(e.pool),r={pool:e.pool,signature:e.signature,slot:e.slot,source:'LIVE_ACTIVE_POOL_CONTROL',status:'REFUSED'};
 try{
  check(s&&s.mint===e.mint&&s.solVault===e.solVault&&s.baseVault===e.baseVault,'POOL_IDENTITY');
  const t=performance.now();mode='hot';event=e;cache=caches.get(e.pool);
  // Require exact streamed SPL vaults to equal transaction post-balances.
  for(const v of e.vaultProof){const a=unpackAccount(new PublicKey(v.vault),rawAccount(cache.read(v.vault,e)),TOKEN_PROGRAM_ID);check(a.mint.toBase58()===v.mint&&a.owner.toBase58()===v.owner&&a.amount===BigInt(v.amount),'VAULT_PROOF_MISMATCH')}
  const prev=cache.read(s.out,e),pre=prev?unpackAccount(new PublicKey(s.out),rawAccount(prev),TOKEN_PROGRAM_ID).amount:0n;
  const oldH=http.request,oldS=https.request,oldHG=http.get,oldSG=https.get,oldF=globalThis.fetch,miss=()=>{throw Error('UNCACHED_EXTERNAL_NETWORK')};
  let tx,min;
  try{http.request=https.request=http.get=https.get=miss;globalThis.fetch=async()=>miss();tx=await build(s);min=verify(tx,s);check(tx.message.recentBlockhash===hash.value.value.blockhash,'HASH_NOT_REFRESHED');r.detectToVerifiedMs=since(e.receivedNs);r.localBuildMs=elapsed(t);r.minimumOut=min.toString();r.status='SIGNED';}
  finally{http.request=oldH;https.request=oldS;http.get=oldHG;https.get=oldSG;globalThis.fetch=oldF}
  mode='warm';event=null;
  const task=simulate(tx,e,s,min,pre).then(v=>{r.simulations=v;r.status=v.every(x=>x.ok)?'DUAL_SIM_PASS':'SIM_REFUSED';record(r)});sims.add(task);task.finally(()=>sims.delete(task));return;
 }catch(err){r.error=safe(err);record(r)}finally{mode='warm';event=null}
}
function pump(){
 if(working||done||selected>=20||sims.size>=3)return;
 for(const [k,e] of pending){
  if(since(e.receivedNs)>90){pending.delete(k);result.expired=(result.expired||0)+1;noteGate(e,caches.get(e.pool));continue}
  const c=caches.get(e.pool);if(!c?.baseline)continue;
  if(e.slot<=c.baseline.slot){pending.delete(k);continue}
  if(!matches(e,c))continue;
  pending.delete(k);selected++;working=true;processEvent(e).finally(()=>{working=false;pump()});break;
 }
}
async function main(){
 await prepare();const graph=path.join(out,'clmm-graph.json');fs.writeFileSync(graph,JSON.stringify({keys:[...keys],pools:[...seed.keys()]}));
 const env={PATH:process.env.PATH,PUBLICNODE_TOKEN:process.env.PUBLICNODE_TOKEN,PAYMENT_AUTHORIZATION:'NONE_NO_BROADCAST',PYTHONUNBUFFERED:'1'};
 child=spawn('python3',[path.join(__dirname,'raydium_clmm_live_cache_feed.py'),'--seconds','55','--graph',graph],{env,stdio:['ignore','pipe','inherit']});
 const lines=readline.createInterface({input:child.stdout});let lastHash=performance.now();
 const timer=setInterval(()=>{pump();if(!working&&performance.now()-lastHash>1800){lastHash=performance.now();refreshHash()}},10);
 lines.on('line',line=>{try{const v=JSON.parse(line);
  if(v.kind==='STARTED'&&!baselinePromise){
   baselinePromise=Promise.allSettled([...seed.values()].map(async s=>{
    for(let i=0;i<3;i++){try{
     const params=[s.keys,{encoding:'base64',commitment:'processed',minContextSlot:v.slot}];
     const r=await Promise.any([rpc('getMultipleAccounts',params,url.href,4800),rpc('getMultipleAccounts',params,secondary,4800)]);
     caches.get(s.pool).seed(r.context.slot,r.value);emit('CLMM_BASELINE',{pool:s.pool,slot:r.context.slot,keys:s.keys.length});return;
    }catch(e){if(i===2)emit('CLMM_BASELINE_ERROR',{pool:s.pool,error:safe(e)});else await new Promise(r=>setTimeout(r,250*(i+1)))}}
   }));
  }
  else if(v.kind==='WRITE'){for(const c of caches.values())c.write(v.state);pump()}
  else if(v.kind==='SIGNAL'){eligibleCount++;const e=v.event;const c=caches.get(e.pool);if(c){e.writable=[...new Set([...e.writable.filter(k=>c.keys.has(k)),e.pool,e.solVault,e.baseVault])];if(pending.size<150)pending.set(e.pool+':'+e.signature,e);pump()}}
  else if(v.kind==='LAUNCH'){result.launches.push(v.event);emit('CLMM_LAUNCH',v.event)}
  else if(v.kind==='SUMMARY'){feedSummary=v.counts;emit('CLMM_FEED',v.counts)}
  else if(v.kind==='SUBSCRIBED')emit('CLMM_SUBSCRIBED',v);
 }catch(err){result.feedError=safe(err)}});
 await new Promise((res,rej)=>{child.once('error',rej);child.once('close',res)});done=true;clearInterval(timer);await baselinePromise;while(working)await new Promise(r=>setTimeout(r,10));await Promise.allSettled([...sims]);
 const good=result.rows.filter(r=>r.status==='DUAL_SIM_PASS'),signed=result.rows.filter(r=>Number.isFinite(r.detectToVerifiedMs));result.summary={seedPools:seed.size,baselines:[...caches.values()].filter(c=>c.baseline).length,subscribedAccounts:keys.size,eligibleCount,attempted:selected,verified:signed.length,dualPass:good.length,under15DualPass:good.filter(r=>r.detectToVerifiedMs<15).length,latencies:good.map(r=>r.detectToVerifiedMs),freshLaunches:result.launches.length,feedSummary,gateCounts,expired:result.expired||0,blocked,broadcasts:0,spentLamports:0,actualRankProven:false};save();emit('CLMM_LIVE_SUMMARY',result.summary)
}
main().then(()=>process.exit(blocked?1:0)).catch(e=>{result.error=safe(e);save();emit('CLMM_FATAL',safe(e));child?.kill();process.exit(1)});

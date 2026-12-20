'use strict';
// Consume only the original pilot's unspent fresh-pool sniper authorization.
// No source copy trade, no follower transaction and no replacement buy.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createRequire}=require('node:module');
const root=process.cwd(),bot=path.join(root,'bot'),out=path.join(root,'results');
const req=createRequire(path.join(bot,'src/package.json'));
process.env.TS_NODE_PROJECT=path.join(bot,'src/tsconfig.json');req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,VersionedTransaction}=req('@solana/web3.js');
const {watchNewCpmmPools}=require(path.join(bot,'src/automation/watchers.ts'));
const {executeSniperCycle}=require(path.join(bot,'src/automation/sniperExecution.ts'));
const {executeApprovedUnifiedSpotPlan}=require(path.join(bot,'src/unifiedSpotRouter.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const FOLLOWER='8ubgLCrpnAWEkkXCq83uw5syJdNBctxweqxN9Q2EhTap';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PRIOR=['55MnD8gja7bBQXXuDyA2h4rA44TcWWtM4mFcZJ7PQApjTnScvNMmMzg4kdi5PGaqpJv1A4aD4Kv4JAvDjW9ja6hv',
 '2SbhBAMhay3wgHcE33kaUL1jib4eqXyTW565htDWG5WXkS1AfP3R8kkYqcCgdETygyGuygMe36MPBWLSwMXPmyKJ',
 '4dgY1WwohWtZgxrECpDCaGbYTw63B23c1JWkmDty3JRFjJfT7HqLnKzHqnKu6GqtAZMa2qZnfxdrUsSS7j7tG35Q',
 '345ytVUGDucdyzcPP83KEECe99M3kQKZtw48AEGiCuxQUatdwNxLxdq6rCCPYpAyLxKpXHovaHn4qusvFh1rgTUS',
 '2ckn7kZpysMjkw5XbyNdnPGQ2inyoSZALLWCLfrLqZFiuwkEckt76a9QJZSguAKnfAiB8FyN7JiPkQVD6EAxPo2U'];
const CAP=30000000n,PRIOR_RESERVED=19000000n,SNIPER_RESERVED=10000000n;
const assert=(yes,code)=>{if(!yes)throw Error(code)};
function record(name,value){fs.mkdirSync(out,{recursive:true,mode:0o700});
 const clean=JSON.stringify(value);console.log(name+'='+clean);
 fs.writeFileSync(path.join(out,name+'.json'),clean+'\n',{mode:0o600});}
function timeout(p,ms,code){let timer;return Promise.race([p,new Promise((_,reject)=>{
 timer=setTimeout(()=>reject(Error(code)),ms)})]).finally(()=>clearTimeout(timer));}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});
 void promise.catch(()=>{});return {promise,resolve,reject};}
assert(process.env.SNIPER_ONE_SHOT_AUTH==='UNSPENT_0_03_SOL_PILOT'&&
 process.env.GITHUB_REF==='refs/heads/qa/copy-sniper-receipt-diagnostic'&&
 process.env.GITHUB_EVENT_NAME==='push'&&process.env.GITHUB_RUN_ATTEMPT==='1'&&
 process.env.DRY_RUN==='false'&&process.env.AUTOMATION_LIVE_ENABLED==='true'&&
 process.env.JITO_ENABLED==='false'&&process.env.PLATFORM_FEE_WALLET===PAYEE&&
 !process.env.ADMIN_WALLET_PRIVATE_KEY,'SNIPER_ONE_SHOT_GUARD');
assert(PRIOR_RESERVED+SNIPER_RESERVED<=CAP,'COMBINED_CAP_PRECHECK');
const rpc=new URL(process.env.RPC_URL||'');
assert(rpc.protocol==='https:'&&rpc.hostname==='mainnet.helius-rpc.com','HELIUS_MAINNET_REQUIRED');
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
assert(raw.length===64,'TEST_SIGNER_MISSING');
const signer=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
delete process.env.SOLBOT_TEST_KEYPAIR_B64;
assert(signer.publicKey.toBase58()===OWNER,'SNIPER_SIGNER_WRONG');
const seed=crypto.createHash('sha256').update(Buffer.from(signer.secretKey))
 .update('solana-launch-tools-copy-pilot-v1').digest().subarray(0,32);
const follower=Keypair.fromSeed(seed);seed.fill(0);
assert(follower.publicKey.toBase58()===FOLLOWER,'FOLLOWER_CHANGED');
const conn=new Connection(process.env.RPC_URL,'confirmed');
let newReserved=0n;
const originalSend=Connection.prototype.sendRawTransaction;
Connection.prototype.sendRawTransaction=async function(packet,options){
 // Every signed packet on this runner, including platform-fee transfers, is
 // simulated against the current wallet state before its sole broadcast.
 const tx=VersionedTransaction.deserialize(Buffer.from(packet));
 assert(tx.message.staticAccountKeys[0]?.toBase58()===OWNER&&
   tx.signatures[0]?.some(x=>x!==0),'UNEXPECTED_SIGNED_PAYER_NO_SEND');
 const before=BigInt(await this.getBalance(signer.publicKey,'confirmed'));
 const proof=await this.simulateTransaction(tx,{commitment:'confirmed',
   sigVerify:true,replaceRecentBlockhash:false,
   accounts:{encoding:'base64',addresses:[OWNER]}});
 const after=proof.value.accounts?.[0]?.lamports;
 assert(proof.value.err===null&&Number.isSafeInteger(after)&&after>=0,
   'SIGNED_PACKET_BUDGET_SIMULATION_UNAVAILABLE_NO_SEND');
 // Reserve an extra 50k for a possible failed execution fee; never release
 // a reservation if transport outcome becomes unknown.
 const debit=before>BigInt(after)?before-BigInt(after):0n;
 const guarded=debit+50000n;
 assert(PRIOR_RESERVED+newReserved+guarded<=CAP,
   'COMBINED_GROSS_OUTFLOW_CAP_NO_SEND');
 newReserved+=guarded;
 record('signed-packet-budget-'+newReserved,{signature:req('bs58').encode(
   Buffer.from(tx.signatures[0])),projectedDebitLamports:debit.toString(),
   reservedNewLamports:newReserved.toString(),combinedCeilingLamports:CAP.toString()});
 return originalSend.call(this,packet,options);
};
const journal=path.join(process.env.HOME||'/home/runner',
 '.solbot-sniper-one-shot-'+process.env.GITHUB_RUN_ID);
for(const [env,sub] of Object.entries({AUTOMATION_JOURNAL_DIR:'automation',
 JUPITER_SPOT_PERSISTENT_JOURNAL_DIR:'spot',SPOT_TRADE_FEE_JOURNAL_DIR:'fees',
 CUSTODY_JOURNAL_DIR:'custody',TRADE_JOURNAL_DIR:'trades'})){
 process.env[env]=path.join(journal,sub);fs.mkdirSync(process.env[env],{recursive:true,mode:0o700});}
async function holdings(pubkey){const rows=await conn.getParsedTokenAccountsByOwner(pubkey,
 {mint:new PublicKey(USDC)},'finalized');return rows.value.reduce((a,x)=>
 a+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);}
async function main(){
 const [statuses,before,followerBefore,usdc]=await Promise.all([
  conn.getSignatureStatuses(PRIOR,{searchTransactionHistory:true}),
  conn.getBalance(signer.publicKey,'finalized'),
  conn.getBalance(follower.publicKey,'finalized'),holdings(signer.publicKey)]);
 assert(statuses.value.length===PRIOR.length&&statuses.value.every(x=>
  x?.confirmationStatus==='finalized'&&x.err===null)&&
  BigInt(before)>16000000n&&followerBefore===17100000&&usdc===0n,
  'PRIOR_PILOT_RECONCILIATION_CHANGED_NO_SEND');
 record('sniper-start',{owner:OWNER,follower:FOLLOWER,sourceBalance:before,
  priorReservedLamports:PRIOR_RESERVED.toString(),
  sniperReservedLamports:SNIPER_RESERVED.toString(),capLamports:CAP.toString()});
 const detected=deferred(),completed=deferred();let selected=false,refused=0;
 const watcher=watchNewCpmmPools(conn,async signal=>{
  if(selected)return;selected=true;detected.resolve({pool:signal.pool,mint:signal.mint});
  record('fresh-cpmm-verified',{pool:signal.pool,mint:signal.mint,
   creationSignature:signal.creationSignature,slot:signal.observedSlot});
  try{
   const result=await executeSniperCycle(signal,{owner:OWNER,
    sessionId:'sniper-original-pilot-'+process.env.GITHUB_RUN_ID,
    ownerConsent:true,approvedFeeBps:50,buyLamports:'1000000',holdMs:180000,
    expiresAt:Date.now()+20*60*1000},signer,conn,{
     execute:async(plan,owner,connection,approval)=>{
      assert(plan.kind==='direct-fallback'&&plan.selectedVenue==='raydium-cpmm'&&
       plan.request.owner===OWNER&&
       (plan.request.direction==='sell'||plan.request.inputAmountBaseUnits==='1000000')&&
       plan.direct.slippageFraction<=0.09,
       'SNIPER_DIRECT_PLAN_OUTSIDE_AUTHORIZATION');
      return executeApprovedUnifiedSpotPlan(plan,owner,connection,approval);
     }});
   record('sniper-cycle-finalized',{pool:signal.pool,mint:signal.mint,
    buySignature:result.buySignature,exitSignature:result.exitSignature});
   completed.resolve(result);
  }catch(error){completed.reject(error);}
 },error=>{refused++;if(refused<=8)record('pool-refused-'+refused,
  {reason:String(error?.message||error).replace(/https?:\/\/\S+/g,'[RPC]').slice(0,160)})});
 try{
  await timeout(detected.promise,540000,'NO_QUALIFYING_FRESH_CPMM_POOL_NO_SEND');
  await timeout(completed.promise,260000,'SNIPER_OUTCOME_UNKNOWN_NO_REPLACEMENT');
 }finally{await watcher.stop();}
 const after=await conn.getBalance(signer.publicKey,'finalized');
 const nativeDebit=BigInt(before)>BigInt(after)?BigInt(before)-BigInt(after):0n;
 assert(nativeDebit<=SNIPER_RESERVED&&PRIOR_RESERVED+nativeDebit<=CAP,
  'SNIPER_COMBINED_CAP_EXCEEDED_STOP');
 assert(await conn.getBalance(follower.publicKey,'finalized')===followerBefore,
  'SNIPER_FOLLOWER_CHANGED');
 record('sniper-pilot-pass',{sourceBalanceBefore:before,sourceBalanceAfter:after,
  netNativeDebitLamports:nativeDebit.toString(),
  combinedReservedLamports:(PRIOR_RESERVED+SNIPER_RESERVED).toString(),
  followerLamports:followerBefore});
}
main().catch(async error=>{
 console.error('SNIPER_PILOT_STOP='+String(error?.message||error)
  .replace(/https?:\/\/\S+/g,'[RPC]').slice(0,220));
 try{const txs=await conn.getSignaturesForAddress(signer.publicKey,{limit:12},'finalized');
  record('sniper-reconciliation',{transactions:txs.map(x=>({signature:x.signature,
   slot:x.slot,err:x.err}))});}catch{}
 process.exitCode=1;
});

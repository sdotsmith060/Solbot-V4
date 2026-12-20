'use strict';
// One authorized mainnet pilot. This file lives only on the S. Smith QA branch.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {createRequire}=require('node:module');
const root=process.cwd(),repo=path.join(root,'bot'),out=path.join(root,'results');
const SOURCE='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const SOURCE_COMMIT='0d80980ead01179b1feb803d0ad00c058ee58ffe';
const CAP=30_000_000n,BUY=1_000_000n;
const PRIOR_FUNDING='3aDPKBMnVyExrXVPtRCREgBKZEGZ4WkAj8LkwuXytKJWKoYStaAxcdsjTLWTu6q7Z4TSA3Jce6kJLqkEKSEyMCsp';
function assert(ok,code){if(!ok)throw Error(code)}
function redact(e){return String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[RPC]')
  .replace(/[1-9A-HJ-NP-Za-km-z]{60,}/g,'[REDACTED]').slice(0,140)}
function record(name,value){
  fs.mkdirSync(out,{recursive:true,mode:0o700});
  const file=path.join(out,name+'.json');
  fs.writeFileSync(file,JSON.stringify(value,null,2),{mode:0o600});
  console.log(name+'='+JSON.stringify(value));
}
assert(process.env.PAYMENT_AUTHORIZATION==='EXPLICIT_AUTOMATION_0_03_SOL'&&
  process.env.GITHUB_REF==='refs/heads/qa/copy-sniper-funded-pilot-2026-12-20'&&
  process.env.GITHUB_RUN_ATTEMPT==='1'&&process.env.GITHUB_EVENT_NAME==='push'&&
  process.env.DRY_RUN==='false'&&process.env.AUTOMATION_LIVE_ENABLED==='true'&&
  process.env.JITO_ENABLED==='false','PILOT_AUTHORIZATION_OR_ONE_SHOT_GUARD');
const approval=JSON.parse(fs.readFileSync(path.join(root,
  'qa-home/qa/automation-funded-approval.json'),'utf8'));
assert(approval.capLamports===30_000_000&&approval.buyLamports===1_000_000&&
  approval.featureCommit===SOURCE_COMMIT&&approval.oneCopyRoundTrip===true&&
  approval.oneFreshCpmmRoundTrip===true&&
  Number.isSafeInteger(approval.expiresAt)&&approval.expiresAt>Date.now()&&
  approval.expiresAt<Date.now()+60*60*1000,
  'PILOT_APPROVAL_EXPIRED_OR_CHANGED');
assert(execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim()===SOURCE_COMMIT,
  'PILOT_SOURCE_COMMIT_CHANGED');
const rpc=new URL(process.env.RPC_URL||'');
assert(rpc.protocol==='https:'&&rpc.hostname==='mainnet.helius-rpc.com',
  'PILOT_REQUIRES_HELIUS_MAINNET');
assert(process.env.PLATFORM_FEE_WALLET===PAYEE,'PILOT_FEE_PAYEE_CHANGED');
assert(!process.env.ADMIN_WALLET_PRIVATE_KEY,'PRODUCTION_SIGNER_FORBIDDEN');
const r=createRequire(path.join(repo,'src/package.json'));
process.env.TS_NODE_PROJECT=path.join(repo,'src/tsconfig.json');
r('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,SystemProgram,Transaction}=r('@solana/web3.js');
const {getAssociatedTokenAddressSync,NATIVE_MINT}=r('@solana/spl-token');
const {watchWalletSwaps,watchNewCpmmPools}=require(path.join(repo,'src/automation/watchers.ts'));
const {executeCopySignal}=require(path.join(repo,'src/automation/copyExecution.ts'));
const {executeSniperCycle}=require(path.join(repo,'src/automation/sniperExecution.ts'));
const {readCopyInventory}=require(path.join(repo,'src/automation/signalJournal.ts'));
const {prepareUnifiedSpotPlan,executeApprovedUnifiedSpotPlan}=
  require(path.join(repo,'src/unifiedSpotRouter.ts'));
const journal=path.join(process.env.RUNNER_TEMP||'/home/runner','automation-one-shot-'+process.env.GITHUB_RUN_ID);
for(const [key,sub] of Object.entries({
  AUTOMATION_JOURNAL_DIR:'automation',
  JUPITER_SPOT_PERSISTENT_JOURNAL_DIR:'spot',
  SPOT_TRADE_FEE_JOURNAL_DIR:'fees',
  CUSTODY_JOURNAL_DIR:'custody',TRADE_JOURNAL_DIR:'trades',
})){
  // The one-shot runner cannot be restarted or retried; use fsynced local journals.
  process.env[key]=path.join(journal,sub);
  fs.mkdirSync(process.env[key],{recursive:true,mode:0o700});
}
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
assert(raw.length===64,'PILOT_SIGNER_MISSING');
const source=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
delete process.env.SOLBOT_TEST_KEYPAIR_B64;
assert(source.publicKey.toBase58()===SOURCE,'PILOT_SIGNER_MISMATCH');
const seed=crypto.createHash('sha256').update(Buffer.from(source.secretKey))
  .update('solana-launch-tools-copy-pilot-v1').digest().subarray(0,32);
const follower=Keypair.fromSeed(seed);seed.fill(0);
assert(follower.publicKey.toBase58()!==SOURCE,'PILOT_FOLLOWER_IDENTITY');
const conn=new Connection(process.env.RPC_URL,'confirmed');
let reserved=0n;
function reserve(name,amount){
  assert(amount>0n&&reserved+amount<=CAP,'PILOT_COMBINED_OUTFLOW_CAP');
  reserved+=amount;record('reserve-'+name,{reservedLamports:reserved.toString(),
    ceilingLamports:CAP.toString()});
}
async function balance(key){return BigInt(await conn.getBalance(key,'finalized'))}
async function checkedSourceBalance(start){
  const current=await balance(source.publicKey);
  assert(start-current<=CAP,'PILOT_SOURCE_WALLET_OUTFLOW_CAP');
  return current;
}
async function boundedDebit(before,key,ceiling,code){
  const after=await balance(key),debit=before>after?before-after:0n;
  assert(debit<=ceiling,code);
  record('debit-'+code.toLowerCase(),{wallet:key.toBase58(),
    debitLamports:debit.toString(),ceilingLamports:ceiling.toString()});
}
function timeout(p,ms,code){let timer;
  return Promise.race([p,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error(code)),ms);
  })]).finally(()=>clearTimeout(timer));
}
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});
  return {promise,resolve,reject}}
async function checkedSpot(request,owner,connection,approval){
  assert(request.owner===owner.publicKey.toBase58()&&request.tokenMint===USDC&&
    (request.direction==='sell'||request.inputAmountBaseUnits===BUY.toString()),
    'PILOT_SPOT_REQUEST_CHANGED');
  const plan=await prepareUnifiedSpotPlan(request,connection);
  assert(plan.kind==='executable-quote'&&
    BigInt(plan.estimatedNetworkFeeLamports)<=300_000n&&
    (request.direction==='sell'||
      BigInt(plan.estimatedPlatformFeeLamports)<=5_000n),
    'PILOT_EXECUTABLE_SPOT_QUOTE_REQUIRED');
  const settled=await executeApprovedUnifiedSpotPlan(plan,owner,connection,approval);
  return {plan,...settled};
}
function spot(direction,owner,input,sessionId){
  return checkedSpot({owner:owner.publicKey.toBase58(),tokenMint:USDC,
    direction,inputAmountBaseUnits:input,tokenDecimals:6},owner,conn,
    {approvedFeeBps:50,sessionId});
}
async function main(){
  const start=await balance(source.publicKey);
  assert(start>=30_000_000n,'PILOT_SOURCE_BALANCE_TOO_LOW');
  const oldFollower=await balance(follower.publicKey);
  assert(oldFollower===0n,'PILOT_FOLLOWER_NOT_FRESH');
  const oldStatus=await conn.getSignatureStatuses([PRIOR_FUNDING],
    {searchTransactionHistory:true});
  assert(oldStatus.value[0]===null,'PILOT_PRIOR_FUNDING_OUTCOME_CHANGED');
  const sourceUsdc=getAssociatedTokenAddressSync(new PublicKey(USDC),source.publicKey);
  const sourceWsol=getAssociatedTokenAddressSync(NATIVE_MINT,source.publicKey);
  const [usdcAccount,wsolAccount]=await Promise.all([
    conn.getAccountInfo(sourceUsdc,'finalized'),
    conn.getAccountInfo(sourceWsol,'finalized'),
  ]);
  assert(usdcAccount&&wsolAccount,'PILOT_SOURCE_TOKEN_ACCOUNTS_NOT_READY');
  const existingUsdc=await conn.getParsedTokenAccountsByOwner(source.publicKey,
    {mint:new PublicKey(USDC)},'finalized');
  assert(existingUsdc.value.reduce((a,x)=>a+BigInt(
    x.account.data.parsed.info.tokenAmount.amount),0n)===0n,
    'PILOT_SOURCE_EXISTING_USDC_INVENTORY');
  record('pilot-start',{source:SOURCE,follower:follower.publicKey.toBase58(),
    initialSourceLamports:start.toString(),combinedCapLamports:CAP.toString(),
    featureCommit:SOURCE_COMMIT,noRetry:true});

  reserve('follower-funding',17_200_000n);
  const latest=await conn.getLatestBlockhashAndContext('confirmed');
  const currentHeight=await conn.getBlockHeight('confirmed');
  assert(latest.value.lastValidBlockHeight-currentHeight>=100,
    'PILOT_FUNDING_BLOCKHASH_TOO_OLD_NO_SEND');
  const funding=new Transaction({feePayer:source.publicKey,
    recentBlockhash:latest.value.blockhash})
    .add(SystemProgram.transfer({fromPubkey:source.publicKey,
      toPubkey:follower.publicKey,lamports:17_100_000}));
  funding.sign(source);
  const fundingFee=await conn.getFeeForMessage(funding.compileMessage(),'confirmed');
  assert(fundingFee.value!==null&&fundingFee.value<=100_000,
    'PILOT_FUNDING_FEE_TOO_HIGH');
  const fundingSig=r('bs58').encode(funding.signature);
  const fundingPacket=funding.serialize();
  record('follower-funding-prepared',{signature:fundingSig,
    lamports:17_100_000});
  // Repropagate only these identical signed bytes. No replacement signature,
  // changed amount, or second transfer is allowed after a timeout.
  let landed=false;
  for(let i=0;i<75;i++){
    const status=await conn.getSignatureStatuses([fundingSig],
      {searchTransactionHistory:true});
    const state=status.value[0];
    if(state?.err)throw Error('PILOT_FUNDING_ONCHAIN_FAILED');
    if(state?.confirmationStatus==='finalized'){landed=true;break}
    if(await conn.getBlockHeight('confirmed')>latest.value.lastValidBlockHeight)
      break;
    if(!state&&i%3===0){
      try{
        const submitted=await timeout(conn.sendRawTransaction(fundingPacket,{
          skipPreflight:false,maxRetries:4}),6000,'PILOT_FUNDING_SEND_TIMEOUT');
        assert(submitted===fundingSig,'PILOT_FUNDING_SIGNATURE_CHANGED');
      }catch(e){record('follower-funding-transport-'+i,{reason:redact(e)})}
    }
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert(landed,'PILOT_FUNDING_OUTCOME_UNKNOWN_NO_REPLACEMENT');
  assert(await balance(follower.publicKey)>=17_100_000n,'PILOT_FOLLOWER_UNFUNDED');
  await boundedDebit(start,source.publicKey,17_200_000n,'FOLLOWER_FUNDING');
  await checkedSourceBalance(start);

  let buy=deferred(),sell=deferred();
  // A callback can reject while a source transaction is still settling.
  void buy.promise.catch(()=>{});void sell.promise.catch(()=>{});
  const auth={owner:follower.publicKey.toBase58(),source:SOURCE,
    sessionId:'copy-pilot-'+process.env.GITHUB_RUN_ID,ownerConsent:true,
    approvedFeeBps:50,maxBuyLamports:BUY.toString(),
    maxTotalPrincipalLamports:BUY.toString(),maxBuys:1,
    expiresAt:Date.now()+20*60*1000};
  const watcher=watchWalletSwaps(conn,SOURCE,async signal=>{
    if(signal.mint!==USDC)return;
    try{
      const result=await executeCopySignal(signal,auth,follower,conn,
        {execute:checkedSpot});
      record('copy-'+signal.direction,{sourceSignature:signal.signature,
        followerSignature:result.signature,feeSignature:result.feeSignature,
        mint:signal.mint,slot:signal.slot});
      (signal.direction==='buy'?buy:sell).resolve(result);
    }catch(e){(signal.direction==='buy'?buy:sell).reject(e)}
  },e=>{record('copy-signal-refused',{reason:redact(e)})});
  try{
    // Wait for a real slot event so the source buy cannot precede subscription.
    const ready=deferred();const slot=conn.onSlotChange(()=>ready.resolve());
    try{await timeout(ready.promise,20000,'PILOT_COPY_WS_UNAVAILABLE');
      await new Promise(resolve=>setTimeout(resolve,1000))}
    finally{await conn.removeSlotChangeListener(slot)}
    const sourceBeforeBuy=await balance(source.publicKey);
    const followerBeforeBuy=await balance(follower.publicKey);
    reserve('source-buy',1_600_000n);
    reserve('follower-buy',5_500_000n);
    const sourceBuy=await spot('buy',source,BUY.toString(),
      'copy-source-pilot-'+process.env.GITHUB_RUN_ID);
    assert(sourceBuy.receipt.direction==='buy'&&
      BigInt(sourceBuy.receipt.tokenDeltaBaseUnits)>0n,'PILOT_SOURCE_BUY_UNVERIFIED');
    record('source-buy',{signature:sourceBuy.receipt.signature,
      tokenUnits:sourceBuy.receipt.tokenDeltaBaseUnits,
      feeSignature:sourceBuy.platformFee.signature});
    await timeout(buy.promise,120000,'PILOT_FOLLOWER_BUY_NOT_FINALIZED');
    await boundedDebit(sourceBeforeBuy,source.publicKey,1_600_000n,'SOURCE_BUY');
    await boundedDebit(followerBeforeBuy,follower.publicKey,5_500_000n,'FOLLOWER_BUY');
    await checkedSourceBalance(start);
    reserve('source-sell',200_000n);
    reserve('follower-sell',200_000n);
    const sourceBeforeSell=await balance(source.publicKey);
    const followerBeforeSell=await balance(follower.publicKey);
    const sourceSell=await spot('sell',source,
      sourceBuy.receipt.tokenDeltaBaseUnits,
      'copy-source-pilot-'+process.env.GITHUB_RUN_ID);
    record('source-sell',{signature:sourceSell.receipt.signature,
      feeSignature:sourceSell.platformFee.signature});
    await timeout(sell.promise,120000,'PILOT_FOLLOWER_SELL_NOT_FINALIZED');
    await boundedDebit(sourceBeforeSell,source.publicKey,200_000n,'SOURCE_SELL');
    await boundedDebit(followerBeforeSell,follower.publicKey,200_000n,'FOLLOWER_SELL');
    assert(readCopyInventory(auth.owner,auth.sessionId,USDC)===0n,
      'PILOT_FOLLOWER_SESSION_TOKEN_REMAINS');
    await checkedSourceBalance(start);
    record('copy-pilot-pass',{sourceBuy:sourceBuy.receipt.signature,
      sourceSell:sourceSell.receipt.signature,
      followerBuy:(await buy.promise).signature,
      followerSell:(await sell.promise).signature,
      combinedReservedLamports:reserved.toString()});
  }finally{await watcher.stop()}

  reserve('sniper-buy-exit',4_200_000n);
  const sourceBeforeSniper=await balance(source.publicKey);
  const detected=deferred(),attempt=deferred();
  void attempt.promise.catch(()=>{});
  let selected=false,refused=0;
  const sniper=watchNewCpmmPools(conn,async signal=>{
    if(selected)return;selected=true;detected.resolve(signal.pool);
    try{
      const result=await executeSniperCycle(signal,{
        owner:SOURCE,sessionId:'sniper-pilot-'+process.env.GITHUB_RUN_ID,
        ownerConsent:true,approvedFeeBps:50,buyLamports:BUY.toString(),
        holdMs:180000,expiresAt:Date.now()+20*60*1000},source,conn,{
          execute:async(plan,signer,connection,approval)=>{
            assert(plan.kind==='direct-fallback'&&
              plan.selectedVenue==='raydium-cpmm'&&
              plan.request.owner===SOURCE&&
              (plan.request.direction==='sell'||
                plan.request.inputAmountBaseUnits===BUY.toString())&&
              plan.direct.slippageFraction<=0.09,
              'PILOT_SNIPER_PLAN_CHANGED');
            return executeApprovedUnifiedSpotPlan(plan,signer,connection,approval);
          },
        });
      record('sniper-pilot-pass',{pool:signal.pool,mint:signal.mint,
        creationSignature:signal.creationSignature,
        buySignature:result.buySignature,exitSignature:result.exitSignature});
      attempt.resolve(result);
    }catch(e){attempt.reject(e)}
  },e=>{refused++;
    if(refused<=10)record('sniper-refused-'+refused,{reason:redact(e)})});
  try{
    await timeout(detected.promise,540000,'PILOT_NO_QUALIFYING_FRESH_CPMM_POOL');
    await timeout(attempt.promise,240000,'PILOT_SNIPER_EXIT_OUTCOME_UNKNOWN');
  }
  finally{await sniper.stop()}
  await boundedDebit(sourceBeforeSniper,source.publicKey,4_200_000n,'SNIPER_CYCLE');
  const finalBalance=await checkedSourceBalance(start);
  record('pilot-final',{reservedLamports:reserved.toString(),
    sourceBalanceLamports:finalBalance.toString(),
    sourceNetOutflowLamports:(start-finalBalance).toString(),
    followerBalanceLamports:(await balance(follower.publicKey)).toString(),
    allNewTransactionsWithinCap:true});
}
main().catch(async e=>{
  console.error('PILOT_STOP='+redact(e));
  try{
    const [leader,followerTx]=await Promise.all([
      conn.getSignaturesForAddress(source.publicKey,{limit:20},'finalized'),
      conn.getSignaturesForAddress(follower.publicKey,{limit:20},'finalized'),
    ]);
    record('pilot-failure-reconciliation',{sourceTransactions:leader.map(x=>({
      signature:x.signature,slot:x.slot,err:x.err})),
      followerTransactions:followerTx.map(x=>({
        signature:x.signature,slot:x.slot,err:x.err})),
      reservedLamports:reserved.toString(),failure:redact(e)});
  }catch{console.error('PILOT_READONLY_RECONCILIATION_UNAVAILABLE')}
  process.exitCode=1;
});

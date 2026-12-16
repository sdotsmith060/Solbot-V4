'use strict';
// One-shot funded PumpSwap acceptance. Only the user's Test-environment
// wallet, existing production pool builder and official PumpSwap SDK.
// No auto-creation retry or unattended funding/volume loops.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const r=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
r('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,SystemProgram,TransactionMessage,VersionedTransaction}=r('@solana/web3.js');
const {
 MINT_SIZE,createInitializeMintInstruction,createAssociatedTokenAccountIdempotentInstruction,
 createMintToInstruction,getAssociatedTokenAddressSync,
 getAccount,NATIVE_MINT,TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,createCloseAccountInstruction
}=r('@solana/spl-token');
const {OnlinePumpAmmSdk,PUMP_AMM_SDK}=r('@pump-fun/pump-swap-sdk');
const BN=r('bn.js'),bs58=r('bs58');
const {buildVerifiedPumpSwapDirectPool}=require(
 path.join(process.cwd(),'bot/src/launch/verifiedPumpSwapPoolBuilder.ts'));
const {submitVerifiedDirectPoolOnly}=require(
 path.join(process.cwd(),'bot/src/launch/verifiedDirectCpmmSettlement.ts'));
const {verifyFinalizedAtomicLaunchFee}=require(
 path.join(process.cwd(),'bot/lib/launch-atomic-fee-receipt.ts'));
const {verifySignedVersionedTransaction}=require(
 path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {prepareTradeJournal,markTradeJournal}=require(
 path.join(process.cwd(),'bot/src/tradeJournal.ts'));
let OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
let PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const FEE=45_000_000,LIQUIDITY=1_000_000,BUY=1_000_000;
const dir='/tmp/pumpswap-oneprocess-proof';
fs.mkdirSync(dir,{recursive:true,mode:0o700});
process.env.TRADE_JOURNAL_DIR=path.join(dir,'trade-journal');
const session='pumpswap-acceptance-'+String(process.env.GITHUB_RUN_ID||'manual');
const err=(reason)=>{throw Error(reason)};
const chk=(bool,msg)=>{if(!bool)err(msg)};
const log=(k,data)=>{console.log(k+'='+JSON.stringify(data));
 fs.writeFileSync(path.join(dir,k.toLowerCase()+'.json'),JSON.stringify(data,null,2),{mode:0o600});};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function final(conn,sig){
 for(let i=0;i<100;i++){const v=(await conn.getSignatureStatus(sig,{searchTransactionHistory:true})).value;
  if(v?.err)err('ORIGINAL_TRANSACTION_FAILED_'+sig+'_'+JSON.stringify(v.err));
  if(v?.confirmationStatus==='finalized')return v;
  await pause(900);
 }err('ORIGINAL_TRANSACTION_OUTCOME_UNKNOWN_'+sig);
}
async function submit(conn,owner,ixs,name,extraSigners=[]){
 const {blockhash}=await conn.getLatestBlockhash('confirmed');
 const tx=new VersionedTransaction(new TransactionMessage({
  payerKey:owner.publicKey,recentBlockhash:blockhash,instructions:ixs
 }).compileToV0Message());
 tx.sign([owner,...extraSigners]);
 verifySignedVersionedTransaction(tx);
 chk(tx.serialize().length<=1232,'SIGNED_PACKET_TOO_LARGE_'+name);
 const sim=await conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'});
 chk(!sim.value.err,'SIGNED_SIMULATION_REJECTED_'+name+'_'+JSON.stringify(sim.value.err));
 const sig=bs58.encode(Buffer.from(tx.signatures[0]));
 prepareTradeJournal(tx,sig,'swap',session);
 try{const result=await conn.sendRawTransaction(tx.serialize(),{
   skipPreflight:true,maxRetries:15,preflightCommitment:'confirmed'});
  chk(result===sig,'RPC_RETURNED_DIFFERENT_ORIGINAL_SIGNATURE_'+name);
  markTradeJournal(sig,'submitted',session,name+' original accepted');
 }catch(e){markTradeJournal(sig,'unknown',session,'Ambiguous delivery; no replacement');throw e;}
 const receipt=await final(conn,sig);
 markTradeJournal(sig,'confirmed',session,name+' original finalized',receipt.slot);
 log('PUMPSWAP_'+name.toUpperCase()+'_PASS',{signature:sig,slot:receipt.slot});
 return sig;
}
async function main(){
 const local=process.env.PUMPSWAP_LOCAL_VALIDATION==='true';
 chk(process.env.DRY_RUN==='false','ONLY_SIGNED_TRANSACTIONS_TESTED');
 if(local){
  chk(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(process.env.LOCAL_RPC_URL||''),
   'PUMPSWAP_LOCAL_LOOPBACK_ONLY');
  chk(!process.env.SOLBOT_TEST_KEYPAIR_B64,'LOCAL_MODE_REJECTS_REAL_WALLET_SECRET');
  chk(process.env.JITO_ENABLED==='false','LOCAL_MODE_NO_JITO');
 }else{
  chk(process.env.PUMPSWAP_MAINNET_AUTHORIZATION==='ONE_PUMPSWAP_POOL_AND_RECOVERY','NOT_AUTHORIZED');
 }
 let owner;
 if(local){
  owner=Keypair.generate();
  OWNER=owner.publicKey.toBase58();
  PAYEE=Keypair.generate().publicKey.toBase58();
 }else{
  const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  chk(bytes.length===64,'TEST_ENV_SECRET_MISSING');
  owner=Keypair.fromSecretKey(new Uint8Array(bytes));
  bytes.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  chk(owner.publicKey.toBase58()===OWNER,'TEST_ENV_WALLET_MISMATCH');
 }
 const conn=new Connection(local?process.env.LOCAL_RPC_URL:
  (process.env.RPC_URL||'https://api.mainnet-beta.solana.com'),'confirmed');
 if(local)await final(conn,await conn.requestAirdrop(owner.publicKey,2_000_000_000));
 const start=await conn.getBalance(owner.publicKey,'confirmed');
 const rentMint=await conn.getMinimumBalanceForRentExemption(82,'confirmed');
 const rentAta=await conn.getMinimumBalanceForRentExemption(165,'confirmed');
 const rentPool=await conn.getMinimumBalanceForRentExemption(211,'confirmed');
 const rentSystem=await conn.getMinimumBalanceForRentExemption(0,'confirmed');
 const necessary=FEE+LIQUIDITY+BUY+rentMint+rentPool+5*rentAta+rentSystem+100000;
 log('PUMPSWAP_PREBROADCAST_BUDGET',{wallet:OWNER,balanceLamports:start,
  necessaryLamports:necessary,launchFeeLamports:FEE,liquidityLamports:LIQUIDITY,
  buyLamports:BUY,mintRentLamports:rentMint,tokenAccountRentLamports:rentAta,
  estimatedPoolRentLamports:rentPool,canProceed:start>=necessary});
 chk(start>=necessary,'PUMPSWAP_UNDERFUNDED_NO_POOL_OR_MINT_CREATED');
 // Keep original signed mint creation and owner-ATA funding as explicit,
 // locally pre-simulated, journaled transactions. No legacy duplicate RPC
 // preflight, no fresh signing after an uncertain original send.
 const mintSigner=Keypair.generate();
 const mint=mintSigner.publicKey;
 const mintSig=await submit(conn,owner,[
  SystemProgram.createAccount({
   fromPubkey:owner.publicKey,newAccountPubkey:mint,
   lamports:rentMint,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID
  }),
  createInitializeMintInstruction(mint,6,owner.publicKey,null)
 ],'mint_create',[mintSigner]);
 log('PUMPSWAP_MINT_CREATED',{mint:mint.toBase58(),signature:mintSig});
 const baseAta=getAssociatedTokenAddressSync(mint,owner.publicKey,false,TOKEN_PROGRAM_ID);
 await submit(conn,owner,[
  createAssociatedTokenAccountIdempotentInstruction(
   owner.publicKey,baseAta,owner.publicKey,mint,TOKEN_PROGRAM_ID),
  createMintToInstruction(mint,baseAta,owner.publicKey,100_000_000_000n)
 ],'mint_funding');
 const created=await buildVerifiedPumpSwapDirectPool({
  connection:conn,owner,baseMint:mint,baseUnits:20_000_000_000n,
  solLamports:BigInt(LIQUIDITY),poolIndex:0,
  fee:{recipient:new PublicKey(PAYEE),lamports:FEE}
 });
 const sim=await conn.simulateTransaction(created.transaction,{
  sigVerify:true,commitment:'confirmed'});
 chk(!sim.value.err,'CREATION_CANNOT_SIMULATE_NO_POOL_BROADCAST_'+JSON.stringify(sim.value.err));
 const outcome=await submitVerifiedDirectPoolOnly(
  created.transaction,conn,session,60000,'simulate-before-relay');
 chk(outcome.status==='landed','PUMPSWAP_CREATION_ORIGINAL_OUTCOME_UNPROVEN_NO_RETRY');
 const pool=created.poolId;
 const feeProof=await verifyFinalizedAtomicLaunchFee(conn,outcome.signatures[0],OWNER,PAYEE,FEE);
 chk(feeProof.proven,'PUMPSWAP_ATOMIC_FEE_NOT_PROVEN');
 log('PUMPSWAP_POOL_CREATE_PASS',{mint:mint.toBase58(),pool:pool.toBase58(),
  signature:outcome.signatures[0],feeLamports:FEE});
 const online=new OnlinePumpAmmSdk(conn);
 const beforeBuy=(await getAccount(conn,baseAta,'finalized')).amount;
 const stateBuy=await online.swapSolanaState(pool,owner.publicKey);
 const buys=await PUMP_AMM_SDK.buyQuoteInput(stateBuy,new BN(BUY.toString()),5);
 const buyIxs=Array.isArray(buys)?buys:buys?.instructions;
 chk(Array.isArray(buyIxs)&&buyIxs.length>0,'PUMP_BUY_INSTRUCTIONS_MISSING');
 await submit(conn,owner,buyIxs,'buy');
 const afterBuy=(await getAccount(conn,baseAta,'finalized')).amount;
 const acquired=afterBuy-beforeBuy;
 chk(acquired>0n,'PUMPSWAP_BUY_NOT_RECEIVED');
 const stateSell=await online.swapSolanaState(pool,owner.publicKey);
 const sells=await PUMP_AMM_SDK.sellBaseInput(stateSell,new BN(acquired.toString()),5);
 const sellIxs=Array.isArray(sells)?sells:sells?.instructions;
 chk(Array.isArray(sellIxs)&&sellIxs.length>0,'PUMP_SELL_INSTRUCTIONS_MISSING');
 await submit(conn,owner,sellIxs,'sell');
 const afterSell=(await getAccount(conn,baseAta,'finalized')).amount;
 chk(afterSell===beforeBuy,'PUMP_SWAP_BOUGHT_TOKENS_NOT_FULLY_SOLD');
 const liquidityState=await online.liquiditySolanaState(pool,owner.publicKey);
 const lpMint=liquidityState.pool.lpMint;
 const lpAta=getAssociatedTokenAddressSync(lpMint,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);
 const lp=(await getAccount(conn,lpAta,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 chk(lp>0n,'PUMP_LP_OWNER_TOKENS_MISSING');
 const quoteAta=getAssociatedTokenAddressSync(NATIVE_MINT,owner.publicKey);
 const nativeBeforeWithdraw=await conn.getBalance(owner.publicKey,'finalized');
 const quoteInfoBefore=await conn.getAccountInfo(quoteAta,'finalized');
 const qBefore=quoteInfoBefore?(await getAccount(conn,quoteAta,'finalized')).amount:0n;
 const withdrew=await PUMP_AMM_SDK.withdrawInstructions(
  liquidityState,new BN(lp.toString()),1);
 const withdrawIxs=Array.isArray(withdrew)?withdrew:withdrew?.instructions;
 chk(Array.isArray(withdrawIxs)&&withdrawIxs.length>0,'PUMP_LP_WITHDRAW_MISSING');
 await submit(conn,owner,withdrawIxs,'liquidity_withdrawal');
 const lpInfoAfter=await conn.getAccountInfo(lpAta,'finalized');
 const lpAfter=lpInfoAfter?(await getAccount(conn,lpAta,'finalized',TOKEN_2022_PROGRAM_ID)).amount:0n;
 chk(lpAfter===0n,
  'PUMP_LP_NOT_FULLY_BURNT');
 const quoteInfo=await conn.getAccountInfo(quoteAta,'finalized');
 const qAfter=quoteInfo?(await getAccount(conn,quoteAta,'finalized')).amount:0n;
 chk(qAfter>qBefore||
   (await conn.getBalance(owner.publicKey,'finalized'))>nativeBeforeWithdraw,
  'PUMP_LIQUIDITY_SOL_NOT_RECOVERED');
 if(quoteInfo){
  await submit(conn,owner,[
   createCloseAccountInstruction(quoteAta,owner.publicKey,owner.publicKey,[],TOKEN_PROGRAM_ID)
  ],'native_sol_unwrap');
 }
 const fin=await conn.getBalance(owner.publicKey,'finalized');
 log('PUMPSWAP_REAL_MAINNET_FULL_PIPELINE_PASS',{
  pool:pool.toBase58(),mint:mint.toBase58(),originalPoolSignature:outcome.signatures[0],
  fullBuyAndSell:true,purchasedBaseUnits:acquired.toString(),
  lpRecovered:lp.toString(),lpRemaining:'0',liquidityQuoteReturnedLamports:(qAfter-qBefore).toString(),
  nativeSOLReturnedDirectly:qAfter<=qBefore,
  walletBalanceStartLamports:start,walletBalanceFinalLamports:fin,
  netWalletSpendLamports:start-fin,platformFeeLamports:FEE,onePoolOnly:true,
  actualMainnetSubmission:!local
 });
}
main().catch(e=>{console.error('PUMPSWAP_ONE_TIME_MAINNET_ERROR='+
 String(e.stack||e).slice(0,3000));process.exitCode=1;});

'use strict';
// REAL one-shot Pump.fun CreateV2 + Jito FIRST purchase + direct sell using
// the same production builders, Jito sender and funded Test wallet.
// Requires manual workflow approval and >= production required budget.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_2022_PROGRAM_ID,getAssociatedTokenAddressSync,getAccount}=req('@solana/spl-token');
const {PUMP_PROGRAM_ID,bondingCurvePda}=req('@pump-fun/pump-sdk');
const BN=req('bn.js'),bs58=req('bs58');
const {buildPumpFunCreateV2AndCreatorBuyBundleWithAtomicFee}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedBondingCurveBuilders.ts'));
const {verifySignedPumpCreatorBundle}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedPumpCreatorBundle.ts'));
const {verifySignedVersionedTransaction}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {calculatePumpLaunchBudget}=
 require(path.join(process.cwd(),'bot/src/launch/pumpLaunchBudget.ts'));
const {buildDirectPumpCurveTransaction}=
 require(path.join(process.cwd(),'bot/src/pumpCurveDirect.ts'));
const {sendJitoBundle}=
 require(path.join(process.cwd(),'bot/src/jito.ts'));
const {prepareTradeJournal,markTradeJournal}=
 require(path.join(process.cwd(),'bot/src/tradeJournal.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const FEE=45_000_000,FIRST_BUY=1_000_000,JITO_TIP=100_000;
const SESSION='pumpfun-real-'+String(process.env.GITHUB_RUN_ID);
const OUT=process.env.PUMPFUN_RECEIPTS||'/tmp/pumpfun-jito-mainnet-proof';
const check=(p,m)=>{if(!p)throw Error(m)};
const echo=(k,data)=>console.log(k+'='+JSON.stringify(data));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
fs.mkdirSync(OUT,{recursive:true,mode:0o700});
process.env.TRADE_JOURNAL_DIR=path.join(OUT,'journal');
function receipt(name,data){
 fs.writeFileSync(path.join(OUT,name+'.json'),JSON.stringify(data,null,2),{mode:0o600});
 echo(name.toUpperCase(),data);
}
async function finalized(conn,sig){
 for(let attempts=0;attempts<100;attempts++){
  const {value}=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  if(value?.err)throw Error('FINALIZED_TRANSACTION_FAILED_'+JSON.stringify(value.err));
  if(value?.confirmationStatus==='finalized')return value;
  await pause(1000);
 }
 throw Error('SIGNATURE_OUTCOME_UNKNOWN_NEVER_REBROADCAST_'+sig);
}
async function main(){
 check(process.env.DRY_RUN==='false','FUNDED_TEST_DISABLED');
 check(process.env.PUMPFUN_MAINNET_AUTHORIZATION==='ONE_FUNDED_PUMP_JITO_LAUNCH','LIVE_AUTHORIZATION_REQUIRED');
 const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 check(raw.length===64,'MISSING_TEST_ENVIRONMENT_WALLET_SECRET');
 const owner=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 check(owner.publicKey.toBase58()===OWNER,'WRONG_FUNDED_WALLET');
 const connection=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const starting=await connection.getBalance(owner.publicKey,'confirmed');
 const budget=calculatePumpLaunchBudget({devBuySol:FIRST_BUY/1e9,snipeCount:0,jitoTipLamports:JITO_TIP});
 echo('PUMPFUN_STARTING_BALANCE_AND_BUDGET',{
  balanceLamports:starting,requiredLamports:budget.requiredLamports,
  feeLamports:FEE,firstBuyLamports:FIRST_BUY,tipLamports:JITO_TIP
 });
 check(budget.platformFeeLamports===FEE,'PRODUCTION_PLATFORM_FEE_CHANGED');
 check(starting>=budget.requiredLamports,
  'NOT_ENOUGH_SOL_FOR_REAL_PUMPFUN_JITO_LAUNCH_NO_BROADCAST');
 const mint=Keypair.generate();
 const fee={recipient:new PublicKey(PAYEE),lamports:FEE};
 const metadata={
  name:'Solbot Pump Jito Technical Test',symbol:'SBJT',
  uri:'https://raw.githubusercontent.com/sdotsmith060/Solbot-V4/main/qa/pumpfun-mainnet-test-metadata.json'
 };
 const built=await buildPumpFunCreateV2AndCreatorBuyBundleWithAtomicFee({
  owner,mint,connection,metadata,creatorBuyLamports:FIRST_BUY,fee
 });
 const create=built.transaction,buy=built.creatorBuyTransaction;
 verifySignedVersionedTransaction(create);
 verifySignedVersionedTransaction(buy);
 verifySignedPumpCreatorBundle([create,buy],owner.publicKey,{
  venue:'pumpfun-creator-buy',mint:mint.publicKey,platformFee:fee
 });
 const mintAddress=mint.publicKey.toBase58(),curve=bondingCurvePda(mint.publicKey).toBase58();
 receipt('pumpfun-prepared-create',{
  mint:mintAddress,curve,creatorBuyLamports:FIRST_BUY,feeLamports:FEE,
  createSignature:bs58.encode(Buffer.from(create.signatures[0])),
  buySignature:bs58.encode(Buffer.from(buy.signatures[0])),
  createBytes:create.serialize().length,buyBytes:buy.serialize().length
 });
 // Live Jito submission exactly once. An ambiguous result MUST NOT trigger
 // fallback RPC sends or a fresh mint; only reconcile original signatures.
 const bundle=await sendJitoBundle(
  [create,buy],connection,owner,JITO_TIP,SESSION,{
   venue:'pumpfun-creator-buy',mint:mint.publicKey,platformFee:fee
  });
 receipt('pumpfun-original-jito-response',{
  bundleId:bundle.bundleId,status:bundle.status,
  createSignature:bs58.encode(Buffer.from(create.signatures[0])),
  firstBuySignature:bs58.encode(Buffer.from(buy.signatures[0])),
  mint:mintAddress,curve
 });
 check(bundle.status==='landed','PUMPFUN_ORIGINAL_JITO_BUNDLE_UNRESOLVED_DO_NOT_RECREATE');
 const [mintInfo,curveInfo]=await Promise.all([
  connection.getAccountInfo(mint.publicKey,'finalized'),
  connection.getAccountInfo(bondingCurvePda(mint.publicKey),'finalized')
 ]);
 check(mintInfo?.owner.equals(TOKEN_2022_PROGRAM_ID)&&
   curveInfo?.owner.equals(PUMP_PROGRAM_ID),'ONCHAIN_PUMP_CREATE_V2_NOT_PROVEN');
 const ata=getAssociatedTokenAddressSync(mint.publicKey,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);
 const tokens=(await getAccount(connection,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 check(tokens>0n,'FIRST_JITO_CREATOR_PURCHASE_NOT_RECEIVED');
 const afterCreate=await connection.getBalance(owner.publicKey,'finalized');
 receipt('pumpfun-real-create-and-first-buy-confirmed',{
  mint:mintAddress,curve,bundleId:bundle.bundleId,createSignature:bundle.signatures[0],
  buySignature:bundle.signatures[1],creatorTokens:tokens.toString(),
  startingBalanceLamports:starting,afterCreationBalanceLamports:afterCreate,
  spentLamports:starting-afterCreate
 });
 // Sell creator tokens on the real Pump bonding curve using the existing
 // first-party verified direct swap builder. No additional wallets or loops.
 try{
  const mintDecimals=mintInfo.data[44];
  check(mintDecimals>=0&&mintDecimals<=9,'PUMPFUN_MINT_DECIMALS_UNEXPECTED');
  const amount=Number(tokens)/Math.pow(10,mintDecimals);
  check(Number.isFinite(amount)&&amount>0,'PUMPFUN_SELL_AMOUNT_INVALID');
  const sell=await buildDirectPumpCurveTransaction(connection,{
   direction:'sell',amount,mint:mintAddress,user:owner.publicKey,
   slippageFraction:0.05,priorityFeeSol:0
  });
  sell.sign([owner]);
  verifySignedVersionedTransaction(sell);
  const signature=bs58.encode(Buffer.from(sell.signatures[0]));
  const sim=await connection.simulateTransaction(sell,{sigVerify:true,commitment:'confirmed'});
  check(!sim.value.err,'PUMPFUN_SELL_SIGNATURE_SIMULATION_ERROR_'+JSON.stringify(sim.value.err));
  prepareTradeJournal(sell,signature,'swap',SESSION);
  let acknowledged;
  try{
   acknowledged=await connection.sendRawTransaction(sell.serialize(),{
    skipPreflight:true,preflightCommitment:'confirmed',maxRetries:20
   });
  }catch(e){
   markTradeJournal(signature,'unknown',SESSION,'Sell delivery ambiguous; reconcile original signature');
   throw e;
  }
  check(acknowledged===signature,'PUMPFUN_SELL_RPC_SIGNATURE_MISMATCH');
  markTradeJournal(signature,'submitted',SESSION,'Original signed Pump curve sell accepted by RPC');
  const terminal=await finalized(connection,signature);
  markTradeJournal(signature,'confirmed',SESSION,'Original sell finalized',terminal.slot);
  const finalBalance=await connection.getBalance(owner.publicKey,'finalized');
  const tokenRemaining=(await getAccount(connection,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
  receipt('pumpfun-real-sell-confirmed',{
   signature,slot:terminal.slot,originalTokens:tokens.toString(),
   remainingTokens:tokenRemaining.toString(),finalSolBalanceLamports:finalBalance
  });
 }catch(e){
  console.error('PUMPFUN_SELL_FOLLOWUP_NOT_PROVEN='+String(e.stack||e).slice(0,900));
  process.exitCode=2;
 }
}
main().catch(e=>{
 console.error('PUMPFUN_JITO_ONE_SHOT_MAINNET_ERROR='+String(e.stack||e).slice(0,1900));
 process.exitCode=1;
});

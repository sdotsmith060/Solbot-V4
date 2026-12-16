'use strict';
// Live Pump.fun account reads and exact source-built, fully signed Jito
// CreateV2 + first buy envelope. NO broadcast, NO writes, NO fund movement.
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {bondingCurvePda}=req('@pump-fun/pump-sdk');
const {buildPumpFunCreateV2AndCreatorBuyBundleWithAtomicFee}=
  require(path.join(process.cwd(),'bot/src/launch/verifiedBondingCurveBuilders.ts'));
const {verifySignedVersionedTransaction}=
  require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {verifySignedPumpCreatorBundle}=
  require(path.join(process.cwd(),'bot/src/launch/verifiedPumpCreatorBundle.ts'));
const {calculatePumpLaunchBudget}=
  require(path.join(process.cwd(),'bot/src/launch/pumpLaunchBudget.ts'));
const {launchPlatformFeeLamports}=
  require(path.join(process.cwd(),'bot/src/launch/launchPricing.ts'));
const ACCOUNT='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const FEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const FIRST_BUY=1_000_000, TIP=100_000;
function out(key,record){console.log(key+'='+JSON.stringify(record));}
function check(x,why){if(!x)throw Error(why);}
async function main(){
 check(process.env.DRY_RUN==='true','NO_SPEND_DRY_RUN_REQUIRED');
 const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 check(raw.length===64,'TEST_ENV_SECRET_MISSING_OR_INVALID');
 const owner=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 check(owner.publicKey.toBase58()===ACCOUNT,'TEST_SECRET_WALLET_MISMATCH');
 const conn=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const [lamports,blockhash]=await Promise.all([
   conn.getBalance(owner.publicKey,'confirmed'),
   conn.getLatestBlockhash('confirmed')
 ]);
 const budget=calculatePumpLaunchBudget({
   devBuySol:FIRST_BUY/1e9,snipeCount:0,jitoTipLamports:TIP
 });
 check(launchPlatformFeeLamports('pumpfun')===45_000_000,'PRODUCTION_LAUNCH_FEE_CHANGED');
 check(budget.platformFeeLamports===45_000_000,'BAD_BUDGET_FEE');
 out('PUMPFUN_ACTUAL_FUNDS_REQUIRED',{wallet:ACCOUNT,
   balanceLamports:lamports,requiredLamports:budget.requiredLamports,
   shortfallLamports:Math.max(0,budget.requiredLamports-lamports),
   platformFeeLamports:budget.platformFeeLamports,
   creatorBuyLamports:budget.devBuyLamports,
   jitoTipLamports:budget.jitoTipLamports,
   rentAndGasReserveLamports:budget.estimatedRentAndGasReserveLamports,
   sufficient:lamports>=budget.requiredLamports,
   noBroadcast:true,observedBlockhash:blockhash.blockhash});
 const mint=Keypair.generate();
 const metadata={
  name:'Solbot Pump Jito Technical Test',symbol:'SBJT',
  uri:'https://raw.githubusercontent.com/sdotsmith060/Solbot-V4/main/qa/launchlab-mainnet-test-metadata.json'
 };
 const built=await buildPumpFunCreateV2AndCreatorBuyBundleWithAtomicFee({
  owner,mint,connection:conn,metadata,creatorBuyLamports:FIRST_BUY,
  fee:{recipient:new PublicKey(FEE),lamports:45_000_000}
 });
 const txs=[built.transaction,built.creatorBuyTransaction];
 txs.forEach(tx=>verifySignedVersionedTransaction(tx));
 verifySignedPumpCreatorBundle(txs,owner.publicKey,{
  venue:'pumpfun-creator-buy',mint:mint.publicKey,
  platformFee:{recipient:new PublicKey(FEE),lamports:45_000_000}
 });
 check(txs[0].message.recentBlockhash===txs[1].message.recentBlockhash,
  'PUMP_BUNDLE_BLOCKHASH_MISMATCH');
 out('PUMPFUN_REAL_SDK_JITO_CREATE_BUY_PREPARED',{
  wallet:ACCOUNT,mint:mint.publicKey.toBase58(),curve:bondingCurvePda(mint.publicKey).toBase58(),
  firstBuyLamports:FIRST_BUY,
  expectedTokenUnits:built.creatorTokenUnits.toString(),
  createBytes:txs[0].serialize().length,buyBytes:txs[1].serialize().length,
  sameBlockhash:true,atomicPlatformFeeLamports:built.feeAmountLamports,
  fullySignedEd25519:true,readOnly:true,noBroadcast:true
 });
 if(lamports<budget.requiredLamports){
  console.log('PUMPFUN_MAINNET_BROADCAST_NOT_AUTHORIZED_UNDER_BUDGET_NO_SOL_SPENT');
 }else {
  console.log('PUMPFUN_FUNDS_SUFFICIENT_PREPARED_FOR_MANUAL_FUNDED_RUN_NO_BROADCAST');
 }
}
main().catch(e=>{console.error('PUMPFUN_NO_SPEND_PREFLIGHT_ERROR='+
 String(e.stack||e).slice(0,1700));process.exitCode=1;});

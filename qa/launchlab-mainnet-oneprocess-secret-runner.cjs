'use strict';
// One-process LIVE Solana mainnet acceptance; the wallet is only supplied as a
// protected GitHub Actions secret (never committed, echoed, or uploaded).
const path=require('path'),fs=require('fs'),{createRequire}=require('module');
const expected='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const payee='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const feeLamports=45000000,buyLamports=1000000;
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,NATIVE_MINT,getAssociatedTokenAddressSync,getAccount}=req('@solana/spl-token');
const {Raydium,TxVersion,LAUNCHPAD_PROGRAM,PlatformConfig}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js'),bs58=req('bs58');
const {buildLaunchLabInitializeV2WithAtomicFee}=require(path.join(process.cwd(),
 'bot/src/launch/verifiedBondingCurveBuilders.ts'));
const {launchPlatformFeeLamports}=require(path.join(process.cwd(),
 'bot/src/launch/launchPricing.ts'));
const {verifySignedVersionedTransaction}=require(path.join(process.cwd(),
 'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {submitVerifiedDirectPoolOnly}=require(path.join(process.cwd(),
 'bot/src/launch/verifiedDirectCpmmSettlement.ts'));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const check=(condition,message)=>{if(!condition)throw Error(message)};
const report=(tag,obj)=>console.log(tag+'='+JSON.stringify(obj));
const output=process.env.LAUNCHLAB_QA_RECEIPTS||'/tmp/solbot-launchlab-evidence';
fs.mkdirSync(output,{recursive:true,mode:0o700});
process.env.TRADE_JOURNAL_DIR=path.join(output,'trade-journal');
async function finalized(conn,signature){
 for(let i=0;i<90;i++){
  const value=(await conn.getSignatureStatus(signature,{searchTransactionHistory:true})).value;
  if(value?.err)throw Error('MAINNET_TRANSACTION_REJECTED_'+JSON.stringify(value.err));
  if(value?.confirmationStatus==='finalized')return value;
  await sleep(900);
 }
 throw Error('MAINNET_FINALIZATION_UNKNOWN_DO_NOT_REPEAT_'+signature);
}
async function execute(){
 check(process.env.DRY_RUN==='false','LIVE_LAUNCH_NOT_ENABLED');
 check(process.env.LAUNCHLAB_REAL_AUTHORIZED==='MINIMUM_MAINNET_LAUNCH','MANUAL_AUTHORIZATION_REQUIRED');
 check(launchPlatformFeeLamports('launchlab')===feeLamports,'PLATFORM_FEE_POLICY_CHANGED');
 const encoded=process.env.SOLBOT_TEST_KEYPAIR_B64||'';
 check(encoded.length>=80&&encoded.length<=200,'TEST_KEYPAIR_GITHUB_SECRET_NOT_CONFIGURED');
 const raw=Buffer.from(encoded,'base64');
 check(raw.length===64,'TEST_KEYPAIR_EXPECTED_64_BYTES');
 const owner=Keypair.fromSecretKey(new Uint8Array(raw));
 raw.fill(0);
 check(owner.publicKey.toBase58()===expected,'SECRET_DOES_NOT_MATCH_FUNDED_WALLET');
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 const conn=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const before=await conn.getBalance(owner.publicKey,'confirmed');
 report('READ_ONLY_MAINNET_PREFLIGHT',{wallet:expected,balanceLamports:before,
  platformFeeLamports:feeLamports,creatorBuyLamports:buyLamports});
 check(before>=86000000,'WALLET_BALANCE_TOO_LOW_ABORT_BEFORE_SIGN');
 const mint=Keypair.generate();
 const metadata={
  name:'Solbot LaunchLab Technical Test',symbol:'SBLT',
  uri:'https://raw.githubusercontent.com/sdotsmith060/Solbot-V4/main/qa/launchlab-mainnet-test-metadata.json'
 };
 let built,sim;
 for(let attempt=0;attempt<2;attempt++){
  built=await buildLaunchLabInitializeV2WithAtomicFee({
   owner,mint,connection:conn,metadata,decimals:6,
   fee:{recipient:new PublicKey(payee),lamports:feeLamports},
   creatorBuyLamports:buyLamports
  });
  verifySignedVersionedTransaction(built.transaction);
  check(built.transaction.serialize().length<=1232,'LAUNCH_PACKET_TOO_LARGE');
  sim=await conn.simulateTransaction(built.transaction,{
   sigVerify:true,commitment:'confirmed'
  });
  if(sim.value.err===null)break;
  if(!JSON.stringify(sim.value.err).includes('BlockhashNotFound'))break;
 }
 check(!sim.value.err,'SIGNED_CREATE_SIMULATION_REJECTED_NO_SPEND_'+JSON.stringify(sim.value.err));
 const createSig=bs58.encode(Buffer.from(built.transaction.signatures[0]));
 const pool=built.poolId.toBase58(),token=mint.publicKey.toBase58();
 report('LAUNCHLAB_SIGNED_PREBROADCAST',{signature:createSig,pool,mint:token});
 const checkBalance=await conn.getBalance(owner.publicKey,'confirmed');
 check(checkBalance>=86000000,'WALLET_BALANCE_CHANGED_BEFORE_BROADCAST');
 // Production sender writes original signed signature to trade journal before
 // any network mutation; only that exact signed byte sequence can be sent.
 const outcome=await submitVerifiedDirectPoolOnly(
  built.transaction,conn,'launchlab-real-'+String(process.env.GITHUB_RUN_ID),90000,
  'simulate-before-relay');
 check(outcome.status==='landed','CREATE_OUTCOME_UNRESOLVED_DO_NOT_RECREATE');
 const [mintAccount,poolAccount]=await Promise.all([
  conn.getAccountInfo(mint.publicKey,'finalized'),
  conn.getAccountInfo(built.poolId,'finalized')
 ]);
 check(mintAccount?.owner.equals(TOKEN_PROGRAM_ID)&&
  poolAccount?.owner.equals(LAUNCHPAD_PROGRAM),'ONCHAIN_MINT_OR_POOL_MISMATCH');
 const ata=getAssociatedTokenAddressSync(mint.publicKey,owner.publicKey);
 const creatorTokens=(await getAccount(conn,ata,'finalized')).amount;
 check(creatorTokens>0n,'CREATOR_FIRST_BUY_TOKENS_MISSING');
 const afterCreate=await conn.getBalance(owner.publicKey,'finalized');
 const created={signature:createSig,mint:token,pool,creatorTokens:creatorTokens.toString(),
  beforeLamports:before,afterCreateLamports:afterCreate,
  spentLamports:before-afterCreate,platformFeeLamports:feeLamports,
  firstBuyLamports:buyLamports};
 fs.writeFileSync(path.join(output,'create-confirmed.json'),JSON.stringify(created,null,2));
 report('REAL_MAINNET_LAUNCHLAB_CREATE_AND_FIRST_BUY_PASS',created);
 // One genuine creator sell on the resulting bonding curve. No second launch
 // or funding wallet; if the follow-up fails, creation is not repeated.
 try{
  const sdk=await Raydium.load({owner,connection:conn,cluster:'mainnet',
   disableFeatureCheck:true,disableLoadToken:true,blockhashCommitment:'confirmed'});
  const poolInfo=await sdk.launchpad.getRpcPoolInfo({poolId:built.poolId});
  const acc=await conn.getAccountInfo(poolInfo.platformId,'confirmed');
  check(acc?.owner.equals(LAUNCHPAD_PROGRAM),'PLATFORM_ACCOUNT_NOT_LAUNCHLAB');
  const platform=PlatformConfig.decode(acc.data);
  const wrapped=await sdk.launchpad.sellToken({
   programId:LAUNCHPAD_PROGRAM,mintA:mint.publicKey,
   mintAProgram:TOKEN_PROGRAM_ID,mintB:NATIVE_MINT,
   poolInfo,configInfo:poolInfo.configInfo,
   platformFeeRate:platform.feeRate,txVersion:TxVersion.V0,
   slippage:new BN(100),sellAmount:new BN(creatorTokens.toString())
  });
  const tx=wrapped.transaction;
  tx.sign([owner]);
  const sig=bs58.encode(Buffer.from(tx.signatures[0]));
  report('MAINNET_SIGNED_SELL',{signature:sig});
  const simulation=await conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'});
  check(!simulation.value.err,'SELL_SIMULATION_REJECTED_NO_SPEND_'+JSON.stringify(simulation.value.err));
  const acknowledgement=await conn.sendRawTransaction(tx.serialize(),{
   skipPreflight:true,preflightCommitment:'confirmed',maxRetries:20
  });
  check(acknowledgement===sig,'SELL_SIGNATURE_ACK_MISMATCH');
  const receipt=await finalized(conn,sig);
  const finalBalance=await conn.getBalance(owner.publicKey,'finalized');
  const proof={sellSignature:sig,slot:receipt.slot,
   creatorTokensSold:creatorTokens.toString(),finalWalletSolLamports:finalBalance};
  fs.writeFileSync(path.join(output,'sell-confirmed.json'),JSON.stringify(proof,null,2));
  report('REAL_MAINNET_LAUNCHLAB_SELL_PASS',proof);
 }catch(error){
  console.error('MAINNET_FOLLOWUP_SELL_NOT_PROVEN='+String(error.message||error).slice(0,300));
  process.exitCode=2;
 }
}
execute().catch(error=>{
 console.error('MAINNET_LAUNCHLAB_ACCEPTANCE_FAILURE='+String(error.stack||error).slice(0,1500));
 process.exitCode=1;
});

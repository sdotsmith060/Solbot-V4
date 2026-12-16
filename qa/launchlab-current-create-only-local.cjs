'use strict';
// Genuine current LaunchLab InitializeV2 CREATE ONLY, against mainnet program cloned locally.
// No creator buy, no Jito, no mainnet SOL.
const path=require('node:path'),{createRequire}=require('node:module');
const root=process.cwd(),req=createRequire(path.join(root,'src/package.json'));
const {Connection,Keypair,PublicKey,LAMPORTS_PER_SOL}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync}=req('@solana/spl-token');
const bs58=req('bs58');
if(process.env.LOCAL_RPC_URL!=='http://127.0.0.1:8899'||
 process.env.DRY_RUN!=='false'||process.env.JITO_ENABLED!=='false'||
 process.env.SOLBOT_TEST_KEYPAIR_B64)throw Error('LAUNCHLAB_CREATE_ONLY_LOCAL_BPF_ONLY');
const conn=new Connection(process.env.LOCAL_RPC_URL,'confirmed');
process.env.NODE_ENV='test';
process.env.TS_NODE_PROJECT=path.join(root,'src/tsconfig.json');
req('ts-node/register/transpile-only');
const {buildLaunchLabInitializeV2WithAtomicFee,VERIFIED_LAUNCHLAB_MAINNET_PROGRAM}=require(path.join(root,'src/launch/verifiedBondingCurveBuilders.ts'));
const {verifySignedVersionedTransaction}=require(path.join(root,'src/launch/verifiedJitoLaunchEnvelope.ts'));
const {verifyFinalizedAtomicLaunchFee}=require(path.join(root,'lib/launch-atomic-fee-receipt.ts'));
const {launchPlatformFeeLamports}=require(path.join(root,'src/launch/launchPricing.ts'));
const assert=(c,m)=>{if(!c)throw Error(m)};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function finalized(sig){
 for(let i=0;i<120;i++){
  const v=(await conn.getSignatureStatus(sig,{searchTransactionHistory:true})).value;
  if(v?.err)throw Error('CREATE_ONLY_REAL_BPF_FAILED_'+JSON.stringify(v.err));
  if(v?.confirmationStatus==='finalized')return v;
  await pause(500);
 }
 throw Error('CREATE_ONLY_LAUNCHLAB_FINALITY_TIMEOUT_'+sig);
}
async function main(){
 const owner=Keypair.generate(),mint=Keypair.generate(),payee=Keypair.generate();
 await finalized(await conn.requestAirdrop(owner.publicKey,1*LAMPORTS_PER_SOL));
 const configId='6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX';
 const config=await conn.getAccountInfo(new PublicKey(configId),'confirmed');
 assert(config?.owner.toBase58()===VERIFIED_LAUNCHLAB_MAINNET_PROGRAM,'NOT_MAINNET_CURVE_CONFIG');
 const amount=launchPlatformFeeLamports('launchlab');
 assert(amount===45000000,'LAUNCHLAB_PLATFORM_FEE_REGRESSION');
 const built=await buildLaunchLabInitializeV2WithAtomicFee({
  owner,mint,connection:conn,metadata:{
   name:'Creation Only Local Acceptance',symbol:'COLA',
   uri:'https://example.org/create-only-acceptance.json'
  },
  fee:{recipient:payee.publicKey,lamports:amount},
  creatorBuyLamports:0,decimals:6
 });
 verifySignedVersionedTransaction(built.transaction);
 const simulation=await conn.simulateTransaction(built.transaction,{
  sigVerify:true,commitment:'confirmed'});
 assert(!simulation.value.err,'CREATE_ONLY_SIGNED_SIMULATION_REJECTED_'+
  JSON.stringify({err:simulation.value.err,logs:simulation.value.logs?.slice(-15)}));
 const signed=bs58.encode(Buffer.from(built.transaction.signatures[0]));
 const returned=await conn.sendRawTransaction(built.transaction.serialize(),{
  skipPreflight:false,preflightCommitment:'confirmed',maxRetries:12
 });
 assert(returned===signed,'CREATE_ONLY_ORIGINAL_SIGNATURE_MISMATCH');
 const r=await finalized(signed);
 const [mintInfo,poolInfo,balance]=await Promise.all([
  conn.getAccountInfo(mint.publicKey,'finalized'),
  conn.getAccountInfo(built.poolId,'finalized'),
  conn.getBalance(payee.publicKey,'finalized')
 ]);
 assert(mintInfo?.owner.equals(TOKEN_PROGRAM_ID),'CREATE_ONLY_MINT_MISSING');
 assert(poolInfo?.owner.toBase58()===VERIFIED_LAUNCHLAB_MAINNET_PROGRAM,
  'CREATE_ONLY_CURVE_NOT_CREATED');
 assert(balance===amount,'CREATE_ONLY_PLATFORM_FEE_NOT_RECEIVED');
 const fee=await verifyFinalizedAtomicLaunchFee(conn,signed,
  owner.publicKey.toBase58(),payee.publicKey.toBase58(),amount);
 assert(fee.proven,'CREATE_ONLY_ATOMIC_FEE_NOT_PROVEN');
 const creatorAta=getAssociatedTokenAddressSync(mint.publicKey,owner.publicKey);
 const ata=await conn.getAccountInfo(creatorAta,'finalized');
 const creatorTokenAmount=ata
  ?BigInt((await conn.getTokenAccountBalance(creatorAta,'finalized')).value.amount):0n;
 assert(creatorTokenAmount===0n,'CREATE_ONLY_UNEXPECTED_CREATOR_BUY');
 console.log('LAUNCHLAB_REAL_BPF_CREATE_ONLY_NO_PURCHASE_PASS='+JSON.stringify({
  signature:signed,slot:r.slot,mint:mint.publicKey.toBase58(),
  pool:built.poolId.toBase58(),platformFeeLamports:amount,
  creatorPurchaseLamports:0,creatorTokens:creatorTokenAmount.toString(),
  atomicFeeProven:true,mainnetSolSpent:0
 }));
}
main().catch(e=>{console.error('LAUNCHLAB_CREATE_ONLY_REAL_BPF_ERROR='+
 String(e?.stack||e).slice(0,3500));process.exitCode=1});

'use strict';
// Test-env owner signs an actual current Jupiter Build/Jito-compatible mainnet
// BUY transaction and SIMULATES it. It never reserves, journals or broadcasts.
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {prepareUnifiedSpotPlan}=require(path.join(process.cwd(),'bot/src/unifiedSpotRouter.ts'));
const {signForwardJitoBuild}=require(path.join(process.cwd(),'bot/src/spotForwardAdapters.ts'));
const {verifySignedVersionedTransaction}=require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const EXPECTED='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const expectIt=(condition,message)=>{if(!condition)throw Error(message)};
async function main(){
 expectIt(process.env.DRY_RUN==='true'&&process.env.JITO_ENABLED==='false',
  'SIMULATION_ONLY_SIGNER');
 expectIt(process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST',
  'THIS_WORKFLOW_CANNOT_SEND_FUNDS');
 const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 expectIt(bytes.length===64,'TEST_ENV_SECRET_MISSING');
 const owner=Keypair.fromSecretKey(new Uint8Array(bytes));
 bytes.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 expectIt(owner.publicKey.toBase58()===EXPECTED,'UNKNOWN_OWNER');
 const conn=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const amount='1000000';
 const p=await prepareUnifiedSpotPlan({
  owner:EXPECTED,direction:'buy',tokenMint:USDC,
  inputAmountBaseUnits:amount,tokenDecimals:9
 },conn,{},'jito');
 expectIt(p.kind==='jito-build','UNIFIED_JITO_MUST_BE_METIS_BUILDER');
 expectIt(p.selectedVenue==='jupiter-build','WRONG_VENUE');
 expectIt(p.tipLamports<=100000,'JITO_TIP_EXCEEDS_READ_ONLY_LIMIT');
 const signed=await signForwardJitoBuild(p.candidate,owner,conn);
 verifySignedVersionedTransaction(signed.transaction);
 expectIt(signed.transaction.serialize().length<=1232,'SIGNED_PACKET_OVERSIZE');
 const before=await conn.getBalance(owner.publicKey,'confirmed');
 console.log('UNIFIED_JITO_BUILD_SIGNED_REAL_MAINNET_SIMULATION_PASS='+JSON.stringify({
  owner:EXPECTED,direction:'buy',inputMint:'So11111111111111111111111111111111111111112',
  outputMint:USDC,inputLamports:amount,selectedVenue:'jupiter-build',router:'metis',
  originalSignature:signed.signature,signedPacketBytes:signed.transaction.serialize().length,
  expectedUsdcBaseUnits:p.estimatedOutputBaseUnits,tipLamports:p.tipLamports,
  ownerBalanceLamports:before,
  zeroBroadcast:true,jitoBundleNotBroadcast:true,mainnetSolSpent:0
 }));
}
main().catch(e=>{
 console.error('UNIFIED_JITO_BUILD_SIGNED_SIMULATION_REJECTED='+String(e.stack||e).slice(0,1300));
 process.exitCode=1;
});

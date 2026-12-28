'use strict';
// Mainnet signed simulation only: NO pool created, NO signed raw bytes exposed.
// Loads the real Solana Launch Tools CPMM builder and the GitHub Test wallet,
// never uses any send/submit/relay API. Read-only eligibility before signer use.
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {getMint,getExtensionTypes,TOKEN_2022_PROGRAM_ID}=req('@solana/spl-token');
const {buildVerifiedCpmmPoolOnly,assertRaydiumCpmmMintCompatibility}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedCpmmPoolBuilder.ts'));
const {verifySignedVersionedTransaction}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {launchPlatformFeeLamports}=
 require(path.join(process.cwd(),'bot/src/launch/launchPricing.ts'));
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const payee='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
if(process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false')
  throw Error('TOKEN22_SIM_STRICT_NO_BROADCAST_REQUIRED');
if(!process.env.RPC_URL||new URL(process.env.RPC_URL).protocol!=='https:')
  throw Error('TOKEN22_MAINNET_RPC_REQUIRED');
const conn=new Connection(process.env.RPC_URL,'confirmed');
const check=(ok,label)=>{if(!ok)throw Error(label)};
function emit(label,details){console.log(label+'='+JSON.stringify(details))}
async function main(){
 const gen=await conn.getGenesisHash();
 check(gen==='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d','NOT_REAL_SOLANA_MAINNET');
 const holdings=(await conn.getParsedTokenAccountsByOwner(new PublicKey(owner),
  {programId:TOKEN_2022_PROGRAM_ID},'confirmed')).value;
 const eligible=[];
 for(const row of holdings){
   const token=row.account.data?.parsed?.info;
   if(!token?.mint||BigInt(token.tokenAmount?.amount||'0')<1000000n)continue;
   try{
     const mint=new PublicKey(token.mint);
     const meta=await getMint(conn,mint,'confirmed',TOKEN_2022_PROGRAM_ID);
     const ext=getExtensionTypes(meta.tlvData);
     assertRaydiumCpmmMintCompatibility(TOKEN_2022_PROGRAM_ID,meta.decimals,meta.decimals,ext);
     eligible.push({address:mint,decimals:meta.decimals,
       amount:BigInt(token.tokenAmount.amount),extensionNames:ext.map(e=>String(e))});
   }catch(err){
     emit('SLT_TOKEN22_SIGNED_SIM_SKIP_UNSUPPORTED_MINT',
      {mint:token.mint,reason:String(err?.message||err).slice(0,160)});
   }
 }
 emit('SLT_TOKEN22_SIGNED_SIM_ELIGIBILITY',{
  candidateCount:eligible.length,holdingsCount:holdings.length,mainnetHash:gen,
  noPoolCreated:true,noBroadcast:true
 });
 if(eligible.length===0){
  console.log('SLT_TOKEN22_SIGNED_SIM_NO_ELIGIBLE_FUNDED_EXISTING_MINT');
  return; // A no-spend readiness finding; do not create a new mainnet mint.
 }
 const candidate=eligible[0];
 const encoded=process.env.SOLBOT_TEST_KEYPAIR_B64||'';
 const raw=Buffer.from(encoded,'base64');
 if(raw.length!==64)throw Error('GITHUB_TEST_SIGNER_NOT_AVAILABLE');
 const signer=Keypair.fromSecretKey(new Uint8Array(raw));
 raw.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 check(signer.publicKey.toBase58()===owner,'TEST_SIGNER_PUBLIC_ADDRESS_MISMATCH');
 const liquidityToken=candidate.amount/10000n;
 check(liquidityToken>1000n,'TEST_MINT_BALANCE_TOO_SMALL_FOR_SIMULATION');
 const platformFee=launchPlatformFeeLamports('raydium-cpmm');
 const balance=await conn.getBalance(signer.publicKey,'confirmed');
 const txPlan=await buildVerifiedCpmmPoolOnly({
  connection:conn,owner:signer,mint:candidate.address,mintDecimals:candidate.decimals,
  tokenUnits:liquidityToken,solLamports:10000000n,
  fee:{recipient:new PublicKey(payee),lamports:platformFee},
 });
 verifySignedVersionedTransaction(txPlan.transaction);
 check(txPlan.mintProgramId.equals(TOKEN_2022_PROGRAM_ID),'BUILDER_TOKEN_PROGRAM_WRONG');
 check(txPlan.feeRecipient===payee&&txPlan.feeAmountLamports===platformFee,
  'BUILDER_ATOMIC_FEE_INCORRECT');
 const packet=txPlan.transaction.serialize();
 check(packet.length<=1232,'BUILDER_EXCEEDS_PACKET_LIMIT');
 emit('SLT_TOKEN22_MAINNET_SIGNED_BUILD_PROOF_NO_SEND',{
  mint:candidate.address.toBase58(),tokenDecimals:candidate.decimals,
  poolIdThatWasNotCreated:txPlan.poolId.toBase58(),
  liquidityTokenRaw:liquidityToken.toString(),liquiditySolLamports:'10000000',
  userWalletBalance:balance,platformFee,protocolFee:txPlan.protocolFeeLamports.toString(),
  feeRecipient:txPlan.feeRecipient,requiredSignatures:txPlan.transaction.signatures.length,
  packetBytes:packet.length,token2022Program:txPlan.mintProgramId.toBase58(),
  noPoolCreation:true,noBroadcast:true
 });
 // A signed RPC simulation *never* submits this transaction. With the
 // existing wallet under the ~0.24 SOL protocol/service fee floor, an
 // insufficient-funds simulation is expected. Capture reason, not secrets.
 const simulated=await conn.simulateTransaction(txPlan.transaction,{
  sigVerify:true,commitment:'confirmed'
 });
 emit('SLT_TOKEN22_MAINNET_SIGNED_SIMULATION_RESULT_NO_SEND',{
  err:simulated.value.err,
  unitsConsumed:simulated.value.unitsConsumed??null,
  recentProgramLogs:(simulated.value.logs||[]).slice(-24),
  walletBelowMandatoryPoolFees:balance<Number(txPlan.protocolFeeLamports)+platformFee,
  noPoolCreation:true,noBroadcast:true
 });
 console.log('SLT_TOKEN22_SIGNED_MAINNET_SIMULATION_ATTEMPT_COMPLETED_WITHOUT_BROADCAST');
}
main().catch(e=>{console.error('SLT_TOKEN22_SIGNED_MAINNET_SIMULATION_BLOCKED='+String(e.stack||e).slice(0,1200));process.exitCode=1});

'use strict';
const localRpc=new URL(process.env.LOCAL_RPC_URL||'http://0.0.0.0:0');
if(localRpc.protocol!=='http:'||!['localhost','127.0.0.1'].includes(localRpc.hostname)||!localRpc.port)
 throw Error('CPMM_QA_LOCAL_ENDPOINT_ONLY');
process.env.RPC_URL=process.env.LOCAL_RPC_URL;
// Actual mainnet Raydium CPMM BPF clone, locally executed.
// Production pool-only builder, atomic platform fee and direct CPMM swaps.
// All SOL comes from local validator airdrop to freshly generated keypairs.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,LAMPORTS_PER_SOL}=req('@solana/web3.js');
const {getAccount,getMint,getExtensionTypes,ExtensionType,getAssociatedTokenAddressSync,TOKEN_2022_PROGRAM_ID}=req('@solana/spl-token');
const bs58=req('bs58');
const {Raydium,TxVersion,Percent,CREATE_CPMM_POOL_PROGRAM,CREATE_CPMM_POOL_FEE_ACC}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js');
const {buildVerifiedCpmmPoolOnly}=require(path.join(process.cwd(),'bot/src/launch/verifiedCpmmPoolBuilder.ts'));
const {buildToken2022MintWithMetadata,verifyToken2022MintMetadata}=require(path.join(process.cwd(),'bot/src/launch/token2022Metadata.ts'));
const {submitVerifiedCpmmPoolOnly}=require(path.join(process.cwd(),'bot/src/launch/verifiedDirectCpmmSettlement.ts'));
const {verifySignedVersionedTransaction}=require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const {launchPlatformFeeLamports}=require(path.join(process.cwd(),'bot/src/launch/launchPricing.ts'));
const RaydiumSwap=require(path.join(process.cwd(),'bot/src/RaydiumSwap.ts')).default;
const {verifyFinalizedAtomicLaunchFee}=require(path.join(process.cwd(),'bot/lib/launch-atomic-fee-receipt.ts'));
const url=process.env.LOCAL_RPC_URL;
if(!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url||'') ||
 process.env.JITO_ENABLED!=='false' || process.env.DRY_RUN!=='false' ||
 process.env.SOLBOT_TEST_KEYPAIR_B64)throw Error('CPMM_REAL_VALIDATOR_LOCAL_ONLY');
const conn=new Connection(url,'confirmed'),admin=Keypair.generate(),payee=Keypair.generate();
const session='slt-token22-fee-real-bpf-'+String(process.env.GITHUB_RUN_ID||'manual');
const fail=(m)=>{throw Error(m);};
const chk=(b,m)=>{if(!b)fail(m);};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function finalized(sig){
 for(let i=0;i<100;i++){const s=(await conn.getSignatureStatus(sig,{searchTransactionHistory:true})).value;
  if(s?.err)throw Error('CPMM_ONCHAIN_TX_FAILED_'+JSON.stringify(s.err));
  if(s?.confirmationStatus==='finalized')return s;
  await pause(400);
 }throw Error('CPMM_REAL_LOCAL_FINALITY_TIMEOUT_'+sig);
}
function emit(k,obj){console.log(k+'='+JSON.stringify(obj));}
async function main(){
 process.env.RPC_URL=url;
 process.env.TRADE_JOURNAL_DIR='/tmp/cpmm-local-bpf/trade-journal';
 const mintSupply=100_000_000_000n,liquidityTokens=20_000_000_000n;
 const liquiditySol=100_000_000n,platformFee=launchPlatformFeeLamports('raydium-cpmm');
 chk(platformFee===90_000_000,'CPMM_PLATFORM_FEE_CHANGED');
 await finalized(await conn.requestAirdrop(admin.publicKey,3*LAMPORTS_PER_SOL));
 const startLamports=await conn.getBalance(admin.publicKey,'finalized');
 // Create the actual production-format Token-2022 mint, metadata pointer,
 // on-mint metadata, admin Token-2022 ATA and initial supply on local BPF.
 const mintSigner=Keypair.generate();
 const metadata={name:'SLT Token-2022 FEE BPF QA',symbol:'SLT22FEE',
   uri:'https://gateway.pinata.cloud/ipfs/bafkreif7jegtdgenkxvv4xbkk4o35ivy2rqvwuxpa6wqhkupvng6pi3aoi'};
 const minted=await buildToken2022MintWithMetadata(
   admin,mintSigner,conn,100_000,6,metadata,
   {basisPoints:25,maximumFeeBaseUnits:'10000'}
 );
 const mint=mintSigner.publicKey,ata=minted.ownerTokenAccount;
 const mintedSig=await conn.sendRawTransaction(minted.transaction.serialize(),{
   skipPreflight:false,preflightCommitment:'confirmed',maxRetries:10,
 });
 await finalized(mintedSig);
 await verifyToken2022MintMetadata(conn,mint,admin.publicKey,metadata,mintSupply);
 const actualMint=await getMint(conn,mint,'confirmed',TOKEN_2022_PROGRAM_ID);
 chk(getExtensionTypes(actualMint.tlvData).includes(ExtensionType.TransferFeeConfig),
   'TOKEN22_TRANSFER_FEE_EXTENSION_NOT_ON_MINT');
 chk((await conn.getAccountInfo(mint,'finalized')).owner.equals(TOKEN_2022_PROGRAM_ID),
   'TOKEN22_MINT_ONCHAIN_OWNER_WRONG');
 emit('TOKEN22_REAL_BPF_TRANSFERFEE_MINT_PASS',{
   mint:mint.toBase58(),mintSignature:mintedSig,
   tokenProgram:TOKEN_2022_PROGRAM_ID.toBase58(),owner:admin.publicKey.toBase58(),
   initialTokens:mintSupply.toString()
 });
 const built=await buildVerifiedCpmmPoolOnly({
  connection:conn,owner:admin,mint,mintDecimals:6,
  tokenUnits:liquidityTokens,solLamports:liquiditySol,
  fee:{recipient:payee.publicKey,lamports:platformFee}
 });
 chk(built.mintProgramId.equals(TOKEN_2022_PROGRAM_ID),'CPMM_TOKEN22_PROGRAM_NOT_SELECTED');
 chk(built.protocolFeeLamports===150_000_000n,'CPMM_MAINNET_PROTOCOL_FEE_NOT_0_15');
 chk(built.protocolFeeReceiver.equals(CREATE_CPMM_POOL_FEE_ACC),'CPMM_WRONG_FEE_RECEIVER');
 verifySignedVersionedTransaction(built.transaction);
 const sim=await conn.simulateTransaction(built.transaction,{sigVerify:true,commitment:'confirmed'});
 chk(!sim.value.err,'CPMM_PREBROADCAST_SIMULATION_FAILED_'+JSON.stringify({
  error:sim.value.err,logs:sim.value.logs?.slice(-14)}));
 emit('CPMM_REAL_BPF_SIGNED_CREATE_READY',{
  mint:mint.toBase58(),pool:built.poolId.toBase58(),lpMint:built.lpMint.toBase58(),
  protocolFeeLamports:built.protocolFeeLamports.toString(),platformFeeLamports:platformFee,
  packetBytes:built.transaction.serialize().length
 });
 const outcome=await submitVerifiedCpmmPoolOnly(
  built.transaction,conn,session,90000,'simulate-before-relay');
 chk(outcome.status==='landed','CPMM_ORIGINAL_POOL_OUTCOME_NOT_LANDED_NO_RECREATE');
 const poolInfo=await conn.getAccountInfo(built.poolId,'finalized');
 chk(poolInfo?.owner.equals(CREATE_CPMM_POOL_PROGRAM),'CPMM_REAL_PROGRAM_NOT_EXECUTED');
 const feeReceipt=await verifyFinalizedAtomicLaunchFee(
  conn,outcome.signatures[0],admin.publicKey.toBase58(),payee.publicKey.toBase58(),platformFee);
 chk(feeReceipt.proven,'CPMM_ATOMIC_FEE_NOT_PROVEN');
 chk((await conn.getBalance(payee.publicKey,'finalized'))===platformFee,
  'CPMM_PLATFORM_FEE_BALANCE_MISMATCH');
 emit('CPMM_REAL_BPF_POOL_CREATE_AND_FEE_PASS',{
  pool:built.poolId.toBase58(),mint:mint.toBase58(),lpMint:built.lpMint.toBase58(),
  signature:outcome.signatures[0],protocolFeeLamports:built.protocolFeeLamports.toString(),
  platformFeeLamports:platformFee,slot:(await finalized(outcome.signatures[0])).slot
 });
 const swap=new RaydiumSwap(url,bs58.encode(admin.secretKey));
 swap.connection=conn;
 const beforeBuy=(await getAccount(conn,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 const pool={id:built.poolId.toBase58(),type:'CPMM'};
 const buyTx=await swap.buildTx('buy',0.001,mint.toBase58(),pool,'CPMM',0.05);
 verifySignedVersionedTransaction(buyTx);
 const buySig=await conn.sendRawTransaction(buyTx.serialize(),{
  skipPreflight:false,preflightCommitment:'confirmed',maxRetries:10});
 await finalized(buySig);
 const afterBuy=(await getAccount(conn,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 chk(afterBuy>beforeBuy,'CPMM_FIRST_BUY_NOT_RECEIVED');
 emit('CPMM_REAL_BPF_BUY_PASS',{
  signature:buySig,purchasedUnits:(afterBuy-beforeBuy).toString()
 });
 const acquired=Number(afterBuy-beforeBuy)/1e6;
 const sellTx=await swap.buildTx('sell',acquired,mint.toBase58(),pool,'CPMM',0.05);
 verifySignedVersionedTransaction(sellTx);
 const sellSig=await conn.sendRawTransaction(sellTx.serialize(),{
  skipPreflight:false,preflightCommitment:'confirmed',maxRetries:10});
 await finalized(sellSig);
 const afterSell=(await getAccount(conn,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 chk(afterSell===beforeBuy,'CPMM_FIRST_BUY_TOKENS_NOT_FULLY_SOLD');
 // Creator redeems the actual LP tokens minted by Raydium's CPMM BPF.
 // The installed official SDK builds the withdraw, no synthetic receipts.
 const lpMintInfo=await conn.getAccountInfo(built.lpMint,'finalized');
 chk(!!lpMintInfo,'CPMM_CREATED_LP_MINT_MISSING');
 const lpTokenProgram=lpMintInfo.owner;
 const lpAta=getAssociatedTokenAddressSync(built.lpMint,admin.publicKey,false,lpTokenProgram);
 const lpAccount=await conn.getAccountInfo(lpAta,'finalized');
 chk(!!lpAccount,'CPMM_CREATOR_LP_ACCOUNT_NOT_CREATED');
 const lpBalance=(await getAccount(conn,lpAta,'finalized',lpTokenProgram)).amount;
 chk(lpBalance>0n,'CPMM_CREATOR_HAS_NO_REDEEMABLE_LP');
 const beforeTokens=(await getAccount(conn,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 const beforeNative=await conn.getBalance(admin.publicKey,'finalized');
 const raydium=await Raydium.load({
   owner:admin,connection:conn,cluster:'mainnet',disableFeatureCheck:true,
   disableLoadToken:true,blockhashCommitment:'confirmed'
 });
 await raydium.account.fetchWalletTokenAccounts({forceUpdate:true});
 const lpPool=await raydium.cpmm.getPoolInfoFromRpc(built.poolId.toBase58());
 const planned=await raydium.cpmm.withdrawLiquidity({
   poolInfo:lpPool.poolInfo,poolKeys:lpPool.poolKeys,
   lpAmount:new BN(lpBalance.toString()),slippage:new Percent(1,100),
   txVersion:TxVersion.V0,closeWsol:true,
   computeBudgetConfig:{units:500000,microLamports:50000}
 });
 const withdrawal=planned.transaction;
 chk(!!withdrawal?.serialize,'CPMM_LP_WITHDRAW_SDK_NO_SIGNED_TRANSACTION');
 withdrawal.sign([admin,...(planned.signers||[])]);
 verifySignedVersionedTransaction(withdrawal);
 const lpSim=await conn.simulateTransaction(withdrawal,{
   sigVerify:true,commitment:'confirmed'
 });
 chk(!lpSim.value.err,'CPMM_LP_WITHDRAW_REAL_BPF_SIM_FAILED_'+JSON.stringify({
  error:lpSim.value.err,logs:lpSim.value.logs?.slice(-14)
 }));
 const withdrawalSig=await conn.sendRawTransaction(withdrawal.serialize(),{
   skipPreflight:false,preflightCommitment:'confirmed',maxRetries:10
 });
 const lpReceipt=await finalized(withdrawalSig);
 const afterLpInfo=await conn.getAccountInfo(lpAta,'finalized');
 const remainingLp=afterLpInfo?
   (await getAccount(conn,lpAta,'finalized',lpTokenProgram)).amount:0n;
 const afterTokens=(await getAccount(conn,ata,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 const afterNative=await conn.getBalance(admin.publicKey,'finalized');
 chk(remainingLp===0n,'CPMM_LP_WALLET_BALANCE_NOT_ZERO');
 chk(afterTokens>beforeTokens,'CPMM_LP_BASE_ASSET_NOT_RECOVERED');
 chk(afterNative>beforeNative,'CPMM_LP_NATIVE_SOL_NOT_RETURNED');
 emit('CPMM_REAL_BPF_FULL_LP_WITHDRAWAL_PASS',{
  pool:built.poolId.toBase58(),lpMint:built.lpMint.toBase58(),
  signature:withdrawalSig,slot:lpReceipt.slot,
  lpBurnedUnits:lpBalance.toString(),remainingLpUnits:remainingLp.toString(),
  baseReturnedUnits:(afterTokens-beforeTokens).toString(),
  nativeBalanceIncreaseLamports:afterNative-beforeNative,
  mainnetSolSpent:0
 });
 const finish=await conn.getBalance(admin.publicKey,'finalized');
 emit('TOKEN22_TRANSFERFEE_CPMM_REAL_BPF_FULL_LOCAL_PASS',{
  pool:built.poolId.toBase58(),mint:mint.toBase58(),
  poolSignature:outcome.signatures[0],buySignature:buySig,sellSignature:sellSig,
  boughtSoldBaseUnits:(afterBuy-beforeBuy).toString(),
  initialLamports:startLamports,endingLamports:finish,
  platformFeeLamports:platformFee,protocolFeeLamports:built.protocolFeeLamports.toString(),
  poolRealBpfExecuted:true,poolReceiptFinalized:true,twoSwapsFinalized:true,
  lpWithdrawSignature:withdrawalSig,allCreatorLpRecovered:true,
  mainnetSolSpent:0,transferFeeBps:25,maxTransferFeeRaw:'10000',tokenProgram:TOKEN_2022_PROGRAM_ID.toBase58()
 });
}
main().catch(e=>{console.error('TOKEN22_TRANSFERFEE_CPMM_REAL_LOCAL_BPF_FAILURE='+String(e.stack||e).slice(0,2200));process.exitCode=1;});

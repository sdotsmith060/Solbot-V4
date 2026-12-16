'use strict';
// Full LOCAL-only PumpSwap LP recovery using actual mainnet PumpSwap BPF clone.
// No real wallet secrets, no mainnet submissions or artificial receipts.
const path=require('node:path'),{createRequire}=require('node:module');
const r=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
r('ts-node/register/transpile-only');
const {Connection,Keypair,TransactionMessage,VersionedTransaction}=r('@solana/web3.js');
const {
 createMint,createAssociatedTokenAccount,mintTo,getAssociatedTokenAddressSync,
 getAccount,NATIVE_MINT,TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,createCloseAccountInstruction
}=r('@solana/spl-token');
const {OnlinePumpAmmSdk,PUMP_AMM_SDK}=r('@pump-fun/pump-swap-sdk');
const BN=r('bn.js');
const {buildVerifiedPumpSwapDirectPool}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedPumpSwapPoolBuilder.ts'));
const {verifySignedVersionedTransaction}=
 require(path.join(process.cwd(),'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
const connUrl=process.env.LOCAL_RPC_URL;
assert(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(connUrl||''),'LOCAL_RPC_ONLY');
assert(process.env.JITO_ENABLED==='false','JITO_BROADCAST_MUST_BE_DISABLED');
assert(!process.env.SOLBOT_TEST_KEYPAIR_B64,'REAL_WALLET_NOT_ALLOWED');
const conn=new Connection(connUrl,'confirmed');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function finalized(sig){for(let i=0;i<130;i++){
 const v=(await conn.getSignatureStatus(sig,{searchTransactionHistory:true})).value;
 if(v?.err)throw Error('LOCAL_TX_FAILED_'+sig+'_'+JSON.stringify(v.err));
 if(v?.confirmationStatus==='finalized')return v;
 await pause(500);
}throw Error('LOCAL_FINALITY_TIMEOUT_'+sig);}
async function signSubmit(owner,instructions){
 const {blockhash}=await conn.getLatestBlockhash('confirmed');
 const tx=new VersionedTransaction(new TransactionMessage({
  payerKey:owner.publicKey,recentBlockhash:blockhash,
  instructions
 }).compileToV0Message());
 tx.sign([owner]);
 verifySignedVersionedTransaction(tx);
 const sim=await conn.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'});
 assert(!sim.value.err,'LOCAL_SIGNED_SIMULATION_FAILED_'+JSON.stringify(sim.value.err));
 const sig=await conn.sendRawTransaction(tx.serialize(),{
  skipPreflight:false,preflightCommitment:'confirmed',maxRetries:8});
 await finalized(sig);return sig;
}
async function main(){
 const owner=Keypair.generate(),payee=Keypair.generate();
 await finalized(await conn.requestAirdrop(owner.publicKey,2_000_000_000));
 const mint=await createMint(conn,owner,owner.publicKey,null,6);
 console.log('PUMPSWAP_STAGE_MINT_READY='+mint.toBase58());
 const ata=await createAssociatedTokenAccount(conn,owner,mint,owner.publicKey);
 await mintTo(conn,owner,mint,ata,owner,100_000_000_000n);
 const balanceBeforePool=await conn.getBalance(owner.publicKey,'finalized');
 const created=await buildVerifiedPumpSwapDirectPool({
  connection:conn,owner,baseMint:mint,baseUnits:20_000_000_000n,
  solLamports:1_000_000n,poolIndex:0,
  fee:{recipient:payee.publicKey,lamports:45_000_000}
 });
 verifySignedVersionedTransaction(created.transaction);
 const sim=await conn.simulateTransaction(created.transaction,{
  sigVerify:true,commitment:'confirmed'});
 assert(!sim.value.err,'LOCAL_PUMPSWAP_POOL_PREBROADCAST_FAILED_'+JSON.stringify(sim.value.err));
 console.log('PUMPSWAP_STAGE_SIGNED_POOL_READY='+created.poolId.toBase58());
 const poolSig=await conn.sendRawTransaction(created.transaction.serialize(),{
  skipPreflight:false,preflightCommitment:'confirmed',maxRetries:8});
 await finalized(poolSig);
 console.log('PUMPSWAP_STAGE_POOL_LANDED='+poolSig);
 assert((await conn.getBalance(payee.publicKey,'finalized'))===45_000_000,
  'LOCAL_ATOMIC_LAUNCH_FEE_NOT_PAID');
 const balanceAfterCreate=await conn.getBalance(owner.publicKey,'finalized');
 const pool=created.poolId;
 const online=new OnlinePumpAmmSdk(conn);
 const state=await online.liquiditySolanaState(pool,owner.publicKey);
 const lpMint=state.pool.lpMint;
 assert(lpMint?.toBase58,'LOCAL_LP_MINT_MISSING');
 const lpAta=getAssociatedTokenAddressSync(lpMint,owner.publicKey,false,TOKEN_2022_PROGRAM_ID);
 console.log('PUMPSWAP_STAGE_LP_ATA='+lpAta.toBase58());
 const lpMintAccount=await conn.getAccountInfo(lpMint,'finalized');
 const lpTokenAccount=await conn.getAccountInfo(lpAta,'finalized');
 const ownerTokenAccounts=await conn.getParsedTokenAccountsByOwner(owner.publicKey,{
  programId:TOKEN_PROGRAM_ID},'finalized');
 console.log('PUMPSWAP_STAGE_LP_DISCOVERY='+JSON.stringify({
  lpMint:lpMint.toBase58(),lpMintOwner:lpMintAccount?.owner?.toBase58(),
  expectedAtaExists:!!lpTokenAccount,
  creator:state.pool?.creator?.toBase58?.(),
  ownerTokenAccounts:ownerTokenAccounts.value.map(x=>({
   address:x.pubkey.toBase58(),
   mint:x.account.data.parsed.info.mint,
   amount:x.account.data.parsed.info.tokenAmount.amount
  }))
 }));
 const lpBefore=(await getAccount(conn,lpAta,'finalized',TOKEN_2022_PROGRAM_ID)).amount;
 console.log('PUMPSWAP_STAGE_LP_BALANCE='+lpBefore.toString());
 assert(lpBefore>0n,'LOCAL_CREATOR_LP_UNAVAILABLE');
 const baseAta=getAssociatedTokenAddressSync(mint,owner.publicKey);
 const wsolAta=getAssociatedTokenAddressSync(NATIVE_MINT,owner.publicKey);
 const baseBefore=(await getAccount(conn,baseAta,'finalized')).amount;
 const wsolBeforeInfo=await conn.getAccountInfo(wsolAta,'finalized');
 const wsolBefore=wsolBeforeInfo?(await getAccount(conn,wsolAta,'finalized')).amount:0n;
 console.log('PUMPSWAP_STAGE_WSOL_ATA_BEFORE='+Boolean(wsolBeforeInfo));
 const nativeBefore=await conn.getBalance(owner.publicKey,'finalized');
 const raw=await PUMP_AMM_SDK.withdrawInstructions(
  state,new BN(lpBefore.toString()),1);
 const ixs=Array.isArray(raw)?raw:raw?.instructions;
 assert(Array.isArray(ixs)&&ixs.length>0,'LOCAL_LP_SDK_INSTRUCTIONS_MISSING');
 const withdrawSig=await signSubmit(owner,ixs);
 console.log('PUMPSWAP_STAGE_WITHDRAW_LANDED='+withdrawSig);
 const lpAfterInfo=await conn.getAccountInfo(lpAta,'finalized');
 const lpAfter=lpAfterInfo?(await getAccount(conn,lpAta,'finalized',TOKEN_2022_PROGRAM_ID)).amount:0n;
 console.log('PUMPSWAP_STAGE_LP_AFTER='+lpAfter.toString());
 const baseAfter=(await getAccount(conn,baseAta,'finalized')).amount;
 const wsolInfo=await conn.getAccountInfo(wsolAta,'finalized');
 const wsolAfter=wsolInfo?(await getAccount(conn,wsolAta,'finalized')).amount:0n;
 const nativeAfter=await conn.getBalance(owner.publicKey,'finalized');
 assert(lpAfter===0n,'LOCAL_LP_NOT_FULLY_BURNT');
 assert(baseAfter>baseBefore,'LOCAL_BASE_NOT_RECOVERED');
 assert(wsolAfter>wsolBefore||nativeAfter>nativeBefore,
  'LOCAL_QUOTE_LIQUIDITY_NOT_RECOVERED');
 let unwrapSignature=null;
 if(wsolInfo){
  unwrapSignature=await signSubmit(owner,[
   createCloseAccountInstruction(wsolAta,owner.publicKey,owner.publicKey,[],TOKEN_PROGRAM_ID)
  ]);
  assert(await conn.getAccountInfo(wsolAta,'finalized')===null,
   'LOCAL_WSOL_UNWRAP_FAILED');
 }
 const lastBalance=await conn.getBalance(owner.publicKey,'finalized');
 console.log('PUMPSWAP_LOCAL_MINIMAL_POOL_AND_LP_RECOVERY_PASS='+JSON.stringify({
  pool:pool.toBase58(),mint:mint.toBase58(),
  poolSignature:poolSig,withdrawSignature:withdrawSig,unwrapSignature,
  quoteSeedLamports:1_000_000,feeLamports:45_000_000,
  lpBurnt:lpBefore.toString(),lpRemaining:lpAfter.toString(),
  baseRecovered:(baseAfter-baseBefore).toString(),
  wrappedSolRecovered:(wsolAfter-wsolBefore).toString(),
  nativeBeforePool:balanceBeforePool,nativeAfterCreate:balanceAfterCreate,
  nativeFinal:lastBalance,netNativeLoss:balanceBeforePool-lastBalance,
  rentAndNetworkPlusFeeNonRefunded:balanceBeforePool-lastBalance,
  allTransactionsLocal:true,mainnetTransactions:0
 }));
}
main().catch(e=>{console.error('PUMPSWAP_MINIMAL_LP_RECOVERY_FAILURE='+
 String(e?.stack||e).slice(0,3200));process.exitCode=1;});

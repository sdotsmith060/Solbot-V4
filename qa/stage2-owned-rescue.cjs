'use strict';
// Optional explicit QA rescue. Only the four deterministic wallets generated
// from the EXISTING funded test signer can be drained, and ONLY back to that
// same signer. No customer key, arbitrary recipient or fee-wallet transfer.
const q=require('./stage2-owned-recovery-common.cjs');
const {root,req,ensure,owner,generated,imported,Transaction,SystemProgram,
 connection,record,balance,finalized}=q;
ensure(process.env.STAGE2_RESCUE_APPROVED==='RETURN_EXISTING_TEST_FUNDS_TO_SOURCE_ONLY',
 'STAGE2_EXPLICIT_QA_RESCUE_AUTHORIZATION_REQUIRED');
const {submitCustodyTransfer}=require(require('node:path').join(root,'src/custodySettlement.ts'));
(async()=>{
 const found=[];
 for(const [label,wallet] of [...Object.entries(generated),['imported',imported]]){
  const value=await balance(wallet);
  const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID}=req('@solana/spl-token');
  for(const programId of [TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID]){
   const accounts=await connection.getTokenAccountsByOwner(wallet.publicKey,{programId},'finalized');
   ensure(accounts.value.length===0,'RESCUE_WALLET_HAS_TOKEN_ACCOUNTS_REFUSE_'+label);
  }
  if(value<=0){found.push({label,balanceLamports:0,tx:null});continue}
  const template=new Transaction().add(SystemProgram.transfer({
   fromPubkey:wallet.publicKey,toPubkey:owner.publicKey,lamports:1
  }));
  template.feePayer=wallet.publicKey;
  template.recentBlockhash=(await connection.getLatestBlockhash('confirmed')).blockhash;
  const networkFee=(await connection.getFeeForMessage(template.compileMessage(),'confirmed')).value;
  ensure(Number.isSafeInteger(networkFee)&&networkFee>=0,
   'RESCUE_NETWORK_FEE_UNAVAILABLE_'+label);
  if(value<=networkFee){found.push({label,balanceLamports:value,belowFee:true});continue}
  const tx=new Transaction().add(SystemProgram.transfer({
   fromPubkey:wallet.publicKey,toPubkey:owner.publicKey,
   lamports:value-networkFee
  }));
  const signature=await submitCustodyTransfer(connection,tx,wallet,[],{
   sessionId:'stage2_qa_owner_rescue',purpose:'qa_return_'+label,timeoutMs:70000
  });
  await finalized(signature);
  ensure(await balance(wallet)===0,'RESCUE_WALLET_BALANCE_NOT_ZERO_'+label);
  found.push({label,signature,returnLamports:value-networkFee,finalBalanceLamports:0});
 }
 record('STAGE2_FUNDED_QA_ONLY_SOURCE_WALLET_RESCUE_PASS',{
  originalFunder:owner.publicKey.toBase58(),checkedWallets:found.length,
  destinationsOnlyOriginalFunder:true,results:found,
  ownerFinalLamports:await balance(owner)
 });
})().catch(e=>{
 console.error('STAGE2_TEST_FUNDS_RESCUE_STOP='+String(e.stack||e).slice(0,1450));
 process.exitCode=1;
});

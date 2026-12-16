'use strict';
// Execute only with manual GitHub workflow_dispatch and explicit QA approval.
const q=require('./stage2-owned-recovery-common.cjs');
const {fs,path,root,req,ensure,owner,generated,imported,base,SID,USER,
 Transaction,SystemProgram,connection,record,balance,finalized,callRoute,bs58}=q;
const phase=process.argv[2];
ensure(['prepare-existing','recover','replay-and-return'].includes(phase),'UNSUPPORTED_STAGE2_PHASE');
const FUND=1500000,keys=Object.values(generated),all=[...keys,imported];
const ORIGINAL_FUND='5fVWQJ8jhXCdgbmECZbaqAe6RpFKuLNeTvj56YY8G5weJ6LuZWiBzFEwhZPmsL2BN44ETtVgY6ASkvF1jFxt7Jjb';
const RECOVERY_PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
ensure(process.env.PLATFORM_RECOVERY_PAYEE_WALLET===RECOVERY_PAYEE &&
 process.env.PLATFORM_FEE_WALLET===RECOVERY_PAYEE,'STAGE2_PAYEE_CONFIGURATION_MISMATCH');
const fundedFile=path.join(base,'stage2-funded.json');
const {submitCustodyTransfer}=require(path.join(root,'src/custodySettlement.ts'));
const {backupWalletsVerified,readRecoveryFile}=require(path.join(root,'lib/wallet-recovery.ts'));
const {createTemporaryLease,readTemporaryLease}=require(path.join(root,'lib/temporary-session-lease.ts'));
const {issueTemporaryCustodyAuthorization}=require(path.join(root,'lib/temporary-custody-authorization.ts'));
const {readCustodyIntent}=require(path.join(root,'lib/residual-custody-ledger.ts'));
const {listCustodyJournal}=require(path.join(root,'src/custodyJournal.ts'));
async function prepareExisting(){
 ensure(process.env.STAGE2_QA_APPROVED==='RECOVER_EXISTING_FUNDED_WALLETS_TO_PAYEE',
  'STAGE2_EXISTING_FUNDED_RECOVERY_NOT_APPROVED');
 ensure(!fs.existsSync(fundedFile),'STAGE2_EXISTING_WALLETS_REPLAY_CONFLICT');
 // This test does NOT fund again. First prove that the original 0.006 SOL
 // transfer was finalized and NO later wallet transaction has occurred.
 const tx=await finalized(ORIGINAL_FUND);
 ensure(tx.transaction.message.accountKeys.some(a=>
   a.pubkey.toBase58()===owner.publicKey.toBase58()&&a.signer),
   'STAGE2_ORIGINAL_FUNDER_MISMATCH');
 const originalMoves=tx.transaction.message.instructions.filter(i=>
   i.program==='system'&&i.parsed?.type==='transfer'&&
   i.parsed.info.source===owner.publicKey.toBase58()&&
   Number(i.parsed.info.lamports)===FUND);
 ensure(originalMoves.length===4 &&
   all.every(key=>originalMoves.some(i=>i.parsed.info.destination===key.publicKey.toBase58())),
   'STAGE2_ORIGINAL_FOUR_WALLET_FUNDING_NOT_VERIFIED');
 for(const key of all){
   const [current,history,classic,token22]=await Promise.all([
     balance(key),connection.getSignaturesForAddress(key.publicKey,{limit:1},'finalized'),
     connection.getTokenAccountsByOwner(key.publicKey,
       {programId:req('@solana/spl-token').TOKEN_PROGRAM_ID},'finalized'),
     connection.getTokenAccountsByOwner(key.publicKey,
       {programId:req('@solana/spl-token').TOKEN_2022_PROGRAM_ID},'finalized')
   ]);
   ensure(current===FUND && history[0]?.signature===ORIGINAL_FUND,
     'STAGE2_EXISTING_WALLET_ACTIVITY_CHANGED_STOP_'+key.publicKey.toBase58());
   ensure(classic.value.length===0&&token22.value.length===0,
     'STAGE2_EXISTING_QA_WALLET_CONTAINS_TOKEN_ACCOUNTS_STOP');
 }
 fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
 fs.mkdirSync(process.env.RECOVERY_DIR,{recursive:true,mode:0o700});
 const lease=createTemporaryLease(SID,process.env.SESSION_DIR,Date.now()-13*3600000);
 const consent=issueTemporaryCustodyAuthorization(true,new Date(lease.createdAt));
 ensure(consent.payeeAddress===RECOVERY_PAYEE,
   'STAGE2_AUTHORIZED_DESTINATION_IS_NOT_5B');
 const rows=[
  {key:generated.admin,role:'admin'},
  {key:generated.trading,role:'trading'},
  {key:generated.holder,role:'trading'},
  {key:imported,role:'trading'}
 ].map(({key,role})=>({
  sessionId:SID,userId:USER,lap:0,role,
  publicKey:key.publicKey.toBase58(),privateKey:bs58.encode(key.secretKey),
  tokenAddress:'',createdAt:lease.createdAt
 }));
 backupWalletsVerified(rows);
 const recovered=readRecoveryFile(USER);
 ensure(recovered.length===4&&rows.every(a=>recovered.some(b=>
  a.publicKey===b.publicKey&&a.privateKey===b.privateKey)),
  'STAGE2_ENCRYPTED_SIGNER_BACKUP_FAILED');
 const session={
  userId:USER,status:'completed',rotation:{stage:'complete'},
  admin:{address:generated.admin.publicKey.toBase58(),keyOrigin:'server_generated'},
  wallets:[{address:generated.trading.publicKey.toBase58(),keyOrigin:'server_generated'},
    {address:imported.publicKey.toBase58(),keyOrigin:'imported'}],
  holderWallets:[{address:generated.holder.publicKey.toBase58(),keyOrigin:'server_generated'}],
  archivedWallets:[],temporaryRecoveryConsent:consent
 };
 fs.writeFileSync(path.join(process.env.SESSION_DIR,SID+'_session.json'),
   JSON.stringify(session)+'\n',{flag:'wx',mode:0o600});
 fs.writeFileSync(fundedFile,JSON.stringify({
  sessionId:SID,owner:owner.publicKey.toBase58(),
  generated:keys.map(k=>k.publicKey.toBase58()),
  imported:imported.publicKey.toBase58(),
  originalFundingSignature:ORIGINAL_FUND,
  recoveryDestination:RECOVERY_PAYEE,fundAmount:FUND,
  leaseExpiresAt:lease.expiresAt
 })+'\n',{flag:'wx',mode:0o600});
 record('STAGE2_EXISTING_FUNDS_READY_NO_NEW_FUNDING',{
  originalFundingSignature:ORIGINAL_FUND,existingTestSolLamports:4*FUND,
  generatedLamports:3*FUND,importedLamports:FUND,
  recoveryDestination:RECOVERY_PAYEE,readOnlyPreparation:true,
  ageOfIsolatedTestLeaseHours:13
 });
}
function requireState(){
 ensure(fs.existsSync(fundedFile),'STAGE2_FUNDING_FILE_NOT_PERSISTED');
 const s=JSON.parse(fs.readFileSync(fundedFile,'utf8'));
 ensure(s.sessionId===SID&&s.owner===owner.publicKey.toBase58()&&
  s.generated.join(',')===keys.map(x=>x.publicKey.toBase58()).join(',')&&
  s.originalFundingSignature===ORIGINAL_FUND&&s.recoveryDestination===RECOVERY_PAYEE,
  'STAGE2_PERSISTED_WALLET_INVENTORY_MISMATCH');
 return s;
}
async function runSweep(){
 requireState();
 for(const key of all)ensure(await balance(key)===FUND,
  'STAGE2_WALLET_BALANCE_CHANGED_BEFORE_RECOVERY');
 const before=await connection.getBalance(new (req('@solana/web3.js').PublicKey)(RECOVERY_PAYEE),'finalized');
 const {POST:expire}=require(path.join(root,'app/api/internal/session-expiry/route.ts'));
 const expired=await expire(callRoute('/api/internal/session-expiry'));
 const a=await expired.json();
 ensure(expired.status===200&&a.expired===1&&a.transfers===0,
  'STAGE2_PRODUCTION_EXPIRY_ROUTE_FAILED_'+JSON.stringify(a).slice(0,500));
 ensure(readTemporaryLease(SID,process.env.SESSION_DIR)?.expiredAt,
  'STAGE2_LEASE_EXPIRY_NOT_PERSISTED');
 const {POST:sweep}=require(path.join(root,'app/api/internal/auto-sweep/route.ts'));
 const response=await sweep(callRoute('/api/internal/auto-sweep'));
 const result=await response.json();
 record('STAGE2_REAL_AUTO_SWEEP_ROUTE_RESPONSE',result);
 ensure(response.status===200&&result.ok&&result.data?.walletsSwept===3&&
  result.data.walletsFailed===0,
  'STAGE2_PRODUCTION_AUTO_SWEEP_INCOMPLETE');
 for(const key of keys)ensure(await balance(key)===0,
  'STAGE2_GENERATED_WALLET_NOT_FULLY_DRAINED');
 ensure(await balance(imported)===FUND,
  'STAGE2_IMPORTED_WALLET_WRONGLY_SWEPT');
 const receipts=[];
 let total=0;
 for(const [role,key] of Object.entries(generated)){
  const receipt=readCustodyIntent(SID,key.publicKey.toBase58());
  ensure(receipt?.state==='confirmed'&&receipt.signature,
   'STAGE2_GENERATED_WALLET_RECOVERY_RECEIPT_MISSING_'+role);
  const onchain=await finalized(receipt.signature);
  const idx=onchain.transaction.message.accountKeys.findIndex(x=>
   x.pubkey.toBase58()===RECOVERY_PAYEE);
  const from=onchain.transaction.message.accountKeys.findIndex(x=>
   x.pubkey.toBase58()===key.publicKey.toBase58());
  ensure(idx>=0&&from>=0&&
   onchain.transaction.message.instructions.length===1&&
   onchain.transaction.message.instructions[0].program==='system'&&
   onchain.transaction.message.instructions[0].parsed?.type==='transfer'&&
   onchain.transaction.message.instructions[0].parsed.info.destination===RECOVERY_PAYEE&&
   onchain.transaction.message.instructions[0].parsed.info.source===key.publicKey.toBase58(),
   'STAGE2_ONCHAIN_RECOVERY_SOURCE_DESTINATION_MISMATCH_'+role);
  const delta=onchain.meta.postBalances[idx]-onchain.meta.preBalances[idx];
  ensure(delta>0&&delta===FUND-onchain.meta.fee&&
   onchain.meta.preBalances[from]===FUND,
   'STAGE2_RECOVERY_TRANSFER_NOT_CREDITED_TO_PAYEE_'+role);
  ensure(listCustodyJournal(SID).some(x=>x.signature===receipt.signature&&x.state==='confirmed'),
   'STAGE2_JOURNAL_DID_NOT_CONFIRM_RECEIPT_'+role);
  receipts.push({role,source:key.publicKey.toBase58(),recipient:RECOVERY_PAYEE,signature:receipt.signature,
   amountLamports:delta,slot:onchain.slot});
  total+=delta;
 }
 ensure((await connection.getBalance(new (req('@solana/web3.js').PublicKey)(RECOVERY_PAYEE),'finalized'))-before===total,
  'STAGE2_TOTAL_PAYEE_CREDIT_DOES_NOT_MATCH_RECOVERY_TRANSFERS');
 record('STAGE2_REAL_SOL_AUTOMATIC_RECOVERY_PASS',{
  generatedRecovered:3,importedUntouched:true,
  collectedByActualScheduler:true,sourceBalancesZero:true,
  totalRecoveredToPayeeLamports:total,recoveryRecipient:RECOVERY_PAYEE,proof:receipts,
  qaClock:'13-hour-aged isolated test session; not actual 13-hour wait'
 });
}
async function replayAndReturn(){
 requireState();
 const before=await connection.getBalance(new (req('@solana/web3.js').PublicKey)(RECOVERY_PAYEE),'finalized');
 for(const key of keys)ensure(await balance(key)===0,
  'STAGE2_RECOVERED_WALLET_REFUNDED_INCORRECTLY');
 ensure(await balance(imported)===FUND,
  'STAGE2_IMPORTED_WALLET_CHANGED_BEFORE_REPLAY');
 const {POST:sweep}=require(path.join(root,'app/api/internal/auto-sweep/route.ts'));
 const response=await sweep(callRoute('/api/internal/auto-sweep'));
 const result=await response.json();
 ensure(response.status===200&&result.ok&&
  result.data?.walletsSwept===0&&result.data.txCount===0&&
  result.data.walletsFailed===0,'STAGE2_RESTART_DUPLICATE_SWEEP_DETECTED');
 ensure(await connection.getBalance(new (req('@solana/web3.js').PublicKey)(RECOVERY_PAYEE),'finalized')===before,
  'STAGE2_RESTART_CHANGED_PAYEE_BALANCE');
 // This is an explicit QA-only return from a test-imported key under the
 // same funded source signer; it is not triggered by automatic recovery.
 const refund=new Transaction().add(SystemProgram.transfer({
  fromPubkey:imported.publicKey,toPubkey:owner.publicKey,lamports:FUND-5000
 }));
 const refundSignature=await submitCustodyTransfer(connection,refund,imported,[],{
  sessionId:SID,purpose:'return_owned_imported_test_funds',timeoutMs:65000
 });
 await finalized(refundSignature);
 ensure(await balance(imported)===0,
  'STAGE2_TEST_IMPORTED_REFUND_NOT_FINALIZED');
 record('STAGE2_REAL_SOL_RECOVERY_COMPLETE_PASS',{
  mainnet:true,generatedWalletsRecovered:3,importedWalletNeverAutoSwept:true,
  noDuplicatePaymentsAfterIndependentNodeRestart:true,
  ownerWallet:owner.publicKey.toBase58(),
  importedTestFundsRefundSignature:refundSignature,
  generatedFinalBalances:await Promise.all(keys.map(k=>balance(k))),
  importedFinalBalance:await balance(imported),
  ownerFinalLamports:await balance(owner),
  recoveryDestinationWasPlatformPayee:true,
  recoveryPayee:RECOVERY_PAYEE,
  payeeFinalLamports:await connection.getBalance(new (req('@solana/web3.js').PublicKey)(RECOVERY_PAYEE),'finalized'),
  production12hEligibilityUsedWithAgedTestFixture:true,
  fullRenderDiskAndHostedCronPendingStage3:true
 });
}
(async()=>{
 if(phase==='prepare-existing')await prepareExisting();
 else if(phase==='recover')await runSweep();
 else await replayAndReturn();
})().catch(e=>{
 console.error('STAGE2_STOP_DO_NOT_RETRY_FUNDING_BLINDLY='+String(e?.stack||e).slice(0,1500));
 console.error('STAGE2_PUBLIC_RECOVERY_ADDRESSES='+JSON.stringify({
  owner:owner.publicKey.toBase58(),generated:Object.values(generated).map(k=>k.publicKey.toBase58()),
  imported:imported.publicKey.toBase58()
 }));
 process.exitCode=1;
});

'use strict';
// Execute only with manual GitHub workflow_dispatch and explicit QA approval.
const q=require('./stage2-owned-recovery-common.cjs');
const {fs,path,root,req,ensure,owner,generated,imported,base,SID,USER,
 Transaction,SystemProgram,connection,record,balance,finalized,callRoute,bs58}=q;
const phase=process.argv[2];
ensure(['fund','recover','replay-and-return'].includes(phase),'UNSUPPORTED_STAGE2_PHASE');
const FUND=1500000,keys=Object.values(generated),all=[...keys,imported];
const fundedFile=path.join(base,'stage2-funded.json');
const {submitCustodyTransfer}=require(path.join(root,'src/custodySettlement.ts'));
const {backupWalletsVerified,readRecoveryFile}=require(path.join(root,'lib/wallet-recovery.ts'));
const {createTemporaryLease,readTemporaryLease}=require(path.join(root,'lib/temporary-session-lease.ts'));
const {issueTemporaryCustodyAuthorization}=require(path.join(root,'lib/temporary-custody-authorization.ts'));
const {readCustodyIntent}=require(path.join(root,'lib/residual-custody-ledger.ts'));
const {listCustodyJournal}=require(path.join(root,'src/custodyJournal.ts'));
async function fund(){
 ensure(!fs.existsSync(fundedFile),'STAGE2_PREVIOUS_RUN_FOUND_NO_REFUNDING');
 ensure(await balance(owner)>=100000000,'STAGE2_OWNER_RESERVE_TOO_SMALL');
 const latest=await connection.getSignaturesForAddress(owner.publicKey,{limit:1},'finalized');
 ensure(latest[0]?.signature==='2wRkLanuNfBQsaXURw18gjLV3H7jA1HU7rvGRoc3FCxEkD4M4yRQHZjrnyDWj2yLZZNvpDnE3hKB6ENGmW6Np2kP',
  'STAGE2_TEST_SIGNER_ACTIVITY_CHANGED_ABORT');
 for(const k of all){
  ensure((await balance(k))===0,'STAGE2_DERIVED_WALLET_ALREADY_FUNDED');
  const accts=await connection.getTokenAccountsByOwner(k.publicKey,
   {programId:req('@solana/spl-token').TOKEN_PROGRAM_ID},'finalized');
  ensure(accts.value.length===0,'STAGE2_DERIVED_WALLET_ALREADY_HAS_ASSETS');
 }
 fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
 fs.mkdirSync(process.env.RECOVERY_DIR,{recursive:true,mode:0o700});
 // An isolated QA session with 13-hour-old timestamp tests exactly the same
 // production eligibility gate without claiming 13 real hours elapsed.
 const lease=createTemporaryLease(SID,process.env.SESSION_DIR,Date.now()-13*3600000);
 const consent=issueTemporaryCustodyAuthorization(true,new Date(lease.createdAt));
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
  'STAGE2_VERIFIED_ENCRYPTED_BACKUP_FAILED');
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
  sessionId:SID,owner:owner.publicKey.toBase58(),generated:keys.map(x=>x.publicKey.toBase58()),
  imported:imported.publicKey.toBase58(),fundAmount:FUND,
  leaseExpiresAt:lease.expiresAt
 })+'\n',{flag:'wx',mode:0o600});
 const transaction=new Transaction();
 for(const key of all)transaction.add(SystemProgram.transfer({
  fromPubkey:owner.publicKey,toPubkey:key.publicKey,lamports:FUND
 }));
 const sig=await submitCustodyTransfer(connection,transaction,owner,[],{
  sessionId:SID,purpose:'fund_qa_four_owned_wallets',timeoutMs:65000
 });
 const chain=await finalized(sig);
 for(const key of all)ensure(await balance(key)===FUND,
  'STAGE2_OWNER_FUNDING_NOT_RECEIVED_BY_TEST_WALLET');
 record('STAGE2_REAL_MAINNET_TEST_WALLETS_FUNDED',{
  signature:sig,slot:chain.slot,testSigner:owner.publicKey.toBase58(),
  generated:keys.map(x=>x.publicKey.toBase58()),imported:imported.publicKey.toBase58(),
  fundEachLamports:FUND,ageFixtureHours:13,temporaryConsentVerified:true
 });
}
function requireState(){
 ensure(fs.existsSync(fundedFile),'STAGE2_FUNDING_FILE_NOT_PERSISTED');
 const s=JSON.parse(fs.readFileSync(fundedFile,'utf8'));
 ensure(s.sessionId===SID&&s.owner===owner.publicKey.toBase58()&&
  s.generated.join(',')===keys.map(x=>x.publicKey.toBase58()).join(','),
  'STAGE2_PERSISTED_WALLET_INVENTORY_MISMATCH');
 return s;
}
async function runSweep(){
 requireState();
 for(const key of all)ensure(await balance(key)===FUND,
  'STAGE2_WALLET_BALANCE_CHANGED_BEFORE_RECOVERY');
 const before=await balance(owner);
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
   x.pubkey.toBase58()===owner.publicKey.toBase58());
  const delta=onchain.meta.postBalances[idx]-onchain.meta.preBalances[idx];
  ensure(delta>0&&delta===FUND-onchain.meta.fee,
   'STAGE2_RECOVERY_TRANSFER_NOT_CREDITED_TO_OWNER_'+role);
  ensure(listCustodyJournal(SID).some(x=>x.signature===receipt.signature&&x.state==='confirmed'),
   'STAGE2_JOURNAL_DID_NOT_CONFIRM_RECEIPT_'+role);
  receipts.push({role,source:key.publicKey.toBase58(),signature:receipt.signature,
   amountLamports:delta,slot:onchain.slot});
  total+=delta;
 }
 ensure((await balance(owner))-before===total,
  'STAGE2_TOTAL_OWNER_RECEIVED_DOES_NOT_MATCH_RECOVERY_TRANSFERS');
 record('STAGE2_REAL_SOL_AUTOMATIC_RECOVERY_PASS',{
  generatedRecovered:3,importedUntouched:true,
  collectedByActualScheduler:true,sourceBalancesZero:true,
  totalReturnedLamports:total,proof:receipts,
  qaClock:'13-hour-aged isolated test session; not actual 13-hour wait'
 });
}
async function replayAndReturn(){
 requireState();
 const before=await balance(owner);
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
 ensure(await balance(owner)===before,
  'STAGE2_RESTART_CHANGED_OWNER_BALANCE');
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
  recoveryDestinationWasOriginalOwner:true,
  production12hEligibilityUsedWithAgedTestFixture:true,
  fullRenderDiskAndHostedCronPendingStage3:true
 });
}
(async()=>{
 if(phase==='fund')await fund();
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

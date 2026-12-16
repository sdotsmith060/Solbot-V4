'use strict';
// One-time mainnet funded acceptance of ACTUAL production Auto Top-Up + unified spot router.
// New one-time deterministic wallet derived from the existing GitHub test signer.
// No automatic replay: any prior signature on the generated wallet halts all spending.
const fs=require('node:fs');
const path=require('node:path');
const {createHmac}=require('node:crypto');
const {createRequire}=require('node:module');
const root=path.join(process.cwd(),'bot');
const req=createRequire(path.join(root,'src/package.json'));
const work=path.join(path.resolve(process.env.GITHUB_WORKSPACE||process.cwd()),'solbot-autotopup-funded-'+(process.env.GITHUB_RUN_ID||'manual'));
const evidence='/tmp/solbot-auto-top-up-mainnet-evidence';
fs.mkdirSync(work,{recursive:true,mode:0o700});
fs.mkdirSync(evidence,{recursive:true,mode:0o700});
process.env.TS_NODE_PROJECT=path.join(root,'src/tsconfig.json');
process.env.SESSION_DIR=path.join(work,'sessions');
process.env.BOT_SESSION_ID='autotopup-mainnet-qa-20261216-v2';
process.env.CUSTODY_JOURNAL_DIR=path.join(work,'custody');
process.env.TRADE_JOURNAL_DIR=path.join(work,'trades');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(work,'spot-fees');
process.env.LAP_TRADE_FEE_JOURNAL_DIR=path.join(work,'lap-fees');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(work,'jupiter');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,Transaction,SystemProgram}=req('@solana/web3.js');
const {createCloseAccountInstruction}=req('@solana/spl-token');
const bs58=req('bs58');
const WalletWithNumber=require(path.join(root,'src/wallet.ts')).default;
const {distributeSol}=require(path.join(root,'src/utility.ts'));
const {submitCustodyTransfer}=require(path.join(root,'src/custodySettlement.ts'));
const {listCustodyJournal}=require(path.join(root,'src/custodyJournal.ts'));
const {getLapBuyBudgetSol,maxLapBuyLamports}=require(path.join(root,'src/lapFeeBalance.ts'));
const {maybeTopUpForBuy,setAutoTopUpEventCallback}=require(path.join(root,'src/autoTopUp.ts'));
const {getAutoTopUpView,setAutoTopUpSettings}=require(path.join(root,'lib/auto-top-up-state.ts'));
const {runAuthorizedOneShotSpotTrade}=require(path.join(root,'src/authorizedSpotCli.ts'));
const {swapConfig}=require(path.join(root,'src/swapConfig.ts'));
const MASTER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
let CHILD; // Populated only after the deterministic signer derivation is verified.
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LABEL='SolbotV4 AutoTopUp funded QA 2026-12-16 wallet #2';
const SESSION=process.env.BOT_SESSION_ID;
const INITIAL_GROSS=21300000; // 0.0213 SOL; child receives 0.0209805 after 1.5%.
const BUY_LAMPORTS=1000000; // 0.001 SOL, once before refill
const check=(v,m)=>{if(!v)throw Error(m)};
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const clean=x=>String(x?.message||x).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,500);
function record(tag,data){
  console.log(tag+'='+JSON.stringify(data));
  fs.writeFileSync(path.join(evidence,tag.toLowerCase()+'.json'),JSON.stringify(data,null,2),{mode:0o600});
}
async function finalTx(conn,signature){
  check(typeof signature==='string'&&signature.length>60,'MISSING_ONCHAIN_SIGNATURE');
  for(let i=0;i<12;i++){
    const tx=await conn.getParsedTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
    if(tx){check(tx.meta?.err===null,'ONCHAIN_EXECUTION_FAILED_'+signature);return tx}
    await pause(500);
  }
  throw Error('FINALIZED_ONCHAIN_RECEIPT_NOT_FOUND_'+signature);
}
async function tokenUnits(conn,owner){
  const rows=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(USDC)},'finalized');
  return rows.value.reduce((n,row)=>n+BigInt(row.account.data.parsed.info.tokenAmount.amount),0n);
}
function decimalUsdc(n){return (n/1000000n).toString()+'.'+(n%1000000n).toString().padStart(6,'0')}
function keyIndex(tx,address){return tx.transaction.message.accountKeys.findIndex(x=>x.pubkey.toBase58()===address)}
async function verifiedTransfer(conn,signature,from,to,expected){
  const tx=await finalTx(conn,signature);
  check(tx.transaction.message.instructions.length===1,'NOT_SINGLE_NATIVE_SOL_TRANSFER');
  const ix=tx.transaction.message.instructions[0];
  check(ix.program==='system'&&ix.parsed?.type==='transfer','NOT_SYSTEM_TRANSFER');
  const d=ix.parsed.info,lamports=Number(d.lamports);
  check(d.source===from&&d.destination===to,'TRANSFER_FROM_TO_CHANGED');
  if(expected!==undefined)check(lamports===expected,'TRANSFER_VALUE_NOT_EXPECTED');
  const i=keyIndex(tx,to);
  check(i>=0&&tx.meta.postBalances[i]-tx.meta.preBalances[i]===lamports,
    'ONCHAIN_RECIPIENT_CREDIT_NOT_MATCHED');
  return {signature,slot:tx.slot,from,to,lamports};
}
async function feeProof(conn,receipt,from,direction,expected){
  const fee=receipt?.platformFee;
  check(fee?.signature&&fee?.rateBps===50&&fee?.recipient===PAYEE,
    'TRADE_PLATFORM_FEE_RECEIPT_INVALID_'+direction);
  const value=Number(fee.feeLamports);
  check(Number.isSafeInteger(value)&&value>0&&value<20000,'TRADE_FEE_OUTSIDE_LIMIT');
  if(expected!==undefined)check(value===expected,'BUY_NOT_CHARGED_EXACT_0_5_PERCENT');
  return verifiedTransfer(conn,fee.signature,from,PAYEE,value);
}
async function swapProof(conn,receipt,from,direction){
  check(receipt?.signature&&receipt?.slot,'SWAP_NO_FINALIZED_RECEIPT');
  const tx=await finalTx(conn,receipt.signature);
  check(tx.slot===receipt.slot,'SWAP_SLOT_DIFFERENT_FROM_RECEIPT');
  const i=keyIndex(tx,from);
  check(i>=0&&tx.transaction.message.accountKeys[i].signer,'SWAP_CHILD_WALLET_DID_NOT_SIGN');
  const fee=await feeProof(conn,receipt,from,direction,direction==='buy'?5000:undefined);
  return {direction,signature:receipt.signature,slot:tx.slot,
    venue:receipt.venue||'unified-spot',router:receipt.router||null,fee};
}
function getPurpose(purpose){
  const rows=listCustodyJournal(SESSION).filter(r=>r.purpose===purpose);
  check(rows.length===1&&rows[0].signature,'MISSING_OR_DUPLICATE_CUSTODY_'+purpose);
  return rows[0].signature;
}
function approve(direction,amount){
  return async q=>{
    check(q.direction===direction&&q.amount===amount,'TRADE_QUOTE_CHANGED');
    check(q.platformFeeBps===50&&q.platformFeeRecipient===PAYEE,'TRADE_QUOTE_FEE_POLICY_CHANGED');
    check(q.submissionTransport==='standard'&&q.executableQuoteAvailable===true,
      'TRADE_REQUIRES_EXECUTABLE_STANDARD_ROUTE');
    check(['jupiter-build','jupiter-order','raydium-direct'].includes(q.selectedVenue),
      'UNAPPROVED_TRADING_VENUE');
    const network=BigInt(q.estimatedRouteFeeLamports),fee=BigInt(q.estimatedPlatformFeeLamports);
    check(network>=0n&&network<=250000n&&fee>0n&&fee<20000n,
      'TRADE_QUOTE_FEES_EXCEED_TEST_BUDGET');
    if(direction==='buy')check(fee===5000n,'BUY_QUOTE_NOT_50_BPS');
    else check(BigInt(q.estimatedOutputBaseUnits)>=750000n,
      'SELL_QUOTE_UNDER_APPROVED_SOL_RECOVERY_FLOOR');
    record('AUTO_TOP_UP_'+direction.toUpperCase()+'_APPROVED_QUOTE',{
      direction,amount,venue:q.selectedVenue,router:q.selectedRouter,
      predictedOut:q.estimatedOutputBaseUnits,platformFeeLamports:fee.toString(),
      networkFeeLamports:network.toString()
    });
    return true;
  };
}
async function closeEmptyUsdc(conn,child){
  const rows=await conn.getParsedTokenAccountsByOwner(child.publicKey,
    {mint:new PublicKey(USDC)},'finalized');
  if(!rows.value.length)return {closed:0};
  const t=new Transaction();
  for(const x of rows.value){
    check(x.account.data.parsed.info.tokenAmount.amount==='0','USDC_NOT_ZERO_REFUSE_TO_CLOSE');
    t.add(createCloseAccountInstruction(x.pubkey,child.publicKey,child.publicKey));
  }
  const sig=await submitCustodyTransfer(conn,t,child,[],{
    sessionId:SESSION,purpose:'autotopup_close_empty_usdc',timeoutMs:60000});
  await finalTx(conn,sig);
  check((await conn.getParsedTokenAccountsByOwner(child.publicKey,
    {mint:new PublicKey(USDC)},'finalized')).value.length===0,'USDC_RENT_NOT_RETURNED');
  return {closed:rows.value.length,signature:sig};
}
async function returnSol(conn,child,admin){
  check(await tokenUnits(conn,child.publicKey)===0n,'USDC_REMAINS_REFUSE_SOL_SWEEP');
  const balance=await conn.getBalance(child.publicKey,'finalized');
  check(balance>50000,'CHILD_HAS_NO_RECOVERABLE_SOL');
  const amount=balance-5000;
  const t=new Transaction().add(SystemProgram.transfer({
    fromPubkey:child.publicKey,toPubkey:admin.publicKey,lamports:amount}));
  const signature=await submitCustodyTransfer(conn,t,child,[],{
    sessionId:SESSION,purpose:'autotopup_return_sol_to_admin',timeoutMs:60000});
  await verifiedTransfer(conn,signature,child.publicKey.toBase58(),MASTER,amount);
  check(await conn.getBalance(child.publicKey,'finalized')===0,'CHILD_SOL_NOT_ZERO_AFTER_RETURN');
  return {signature,amount,remainingChildLamports:0};
}
async function main(){
  check(process.env.AUTO_TOP_UP_FUNDED_MAINNET_AUTHORIZED==='ONE_REAL_FUNDED_AUTO_TOP_UP_ROUND_TRIP',
    'EXPLICIT_FUNDED_AUTO_TOP_UP_AUTHORIZATION_REQUIRED');
  check(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false',
    'ACTUAL_MAINNET_NON_JITO_TEST_MODE_REQUIRED');
  check(swapConfig.PLATFORM_FEE_BPS===150&&swapConfig.PLATFORM_FEE_WALLET===PAYEE,
    'EXISTING_DISTRIBUTION_FEE_MUST_BE_150_BPS_TO_PAYEE');
  const url=process.env.RPC_URL||'';
  check(url&&new URL(url).hostname==='mainnet.helius-rpc.com',
    'EXISTING_HELIUS_RPC_URL_2_REQUIRED');
  const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  check(raw.length===64,'EXISTING_GITHUB_TEST_KEYPAIR_SECRET_MISSING');
  const admin=Keypair.fromSecretKey(new Uint8Array(raw));
  const seed=createHmac('sha256',raw).update(LABEL).digest();
  const child=Keypair.fromSeed(seed);
  const repeatedSeed=createHmac('sha256',raw).update(LABEL).digest();
  check(child.publicKey.equals(Keypair.fromSeed(repeatedSeed).publicKey),
    'FUNDED_QA_CHILD_DERIVATION_NOT_DETERMINISTIC');
  seed.fill(0);repeatedSeed.fill(0);raw.fill(0);
  delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  CHILD=child.publicKey.toBase58();
  check(admin.publicKey.toBase58()===MASTER&&CHILD!==MASTER&&CHILD!==PAYEE,
    'FUNDED_QA_SIGNER_OR_CHILD_IDENTITY_MISMATCH');
  const conn=new Connection(url,{commitment:'confirmed'});
  const [adminBefore,childBefore,history,usdcBefore,payeeBefore]=await Promise.all([
    conn.getBalance(admin.publicKey,'finalized'),conn.getBalance(child.publicKey,'finalized'),
    conn.getSignaturesForAddress(child.publicKey,{limit:1},'finalized'),
    tokenUnits(conn,child.publicKey),conn.getBalance(new PublicKey(PAYEE),'finalized')
  ]);
  check(adminBefore>=80000000,'ADMIN_RESERVE_BELOW_REAL_TEST_MINIMUM');
  check(childBefore===0&&history.length===0&&usdcBefore===0n,
    'FUNDED_QA_CHILD_WAS_ALREADY_USED_ABORT_NO_REPLAY');
  check(!fs.existsSync(path.join(process.env.SESSION_DIR,SESSION+'_auto_topup_ledger.json')),
    'PRIOR_AUTO_TOP_UP_LEDGER_EXISTS');
  fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(process.env.SESSION_DIR,SESSION+'_session.json'),
    JSON.stringify({solToDistribute:0.0305,wallets:[{publicKey:CHILD}]},{},2),{mode:0o600});
  const settings=setAutoTopUpSettings(SESSION,{enabled:true,maxSessionSol:0.05});
  const notifications=[];
  setAutoTopUpEventCallback(ev=>notifications.push(ev));
  // Before ANY funded transfer, exercise the actual live fee-ledger budget.
  // Its production directory validation must reject /tmp (never bypass it).
  const journalDir=process.env.LAP_TRADE_FEE_JOURNAL_DIR;
  check(path.isAbsolute(journalDir)&&!journalDir.includes('..')&&
    !journalDir.startsWith('/tmp/')&&!journalDir.startsWith('/var/tmp/'),
    'PREFLIGHT_LAP_JOURNAL_NOT_IN_WORKSPACE');
  const unfundedBudget=await getLapBuyBudgetSol(conn,child.publicKey,SESSION);
  check(unfundedBudget===0&&fs.statSync(journalDir).isDirectory(),
    'PREFLIGHT_LAP_JOURNAL_OR_EMPTY_WALLET_BUDGET_FAILED');
  check(typeof runAuthorizedOneShotSpotTrade==='function'&&
    typeof maybeTopUpForBuy==='function'&&typeof distributeSol==='function'&&
    typeof submitCustodyTransfer==='function','PREFLIGHT_PRODUCTION_FUNCTION_MISSING');
  const expectedNet=INITIAL_GROSS-Math.floor(INITIAL_GROSS*150/10000);
  const targetSol=getAutoTopUpView(SESSION).targetWalletSol;
  const refillFloor=Math.max(0.00002,Math.max(0,targetSol-0.016)*0.3);
  const initialBudgetUpper=Number(maxLapBuyLamports(BigInt(expectedNet)))/1e9;
  // A real buy cannot leave MORE than this budget: network costs only reduce it.
  const afterBuyBudgetUpper=Number(maxLapBuyLamports(
    BigInt(expectedNet-BUY_LAMPORTS-5000)))/1e9;
  check(initialBudgetUpper>=refillFloor&&initialBudgetUpper>0.001&&
    afterBuyBudgetUpper<refillFloor,
    'PREFLIGHT_BUY_WILL_NOT_CROSS_AUTO_TOP_UP_THRESHOLD');
  record('AUTO_TOP_UP_PREFLIGHT_VERIFIED',{
    admin:MASTER,child:CHILD,payee:PAYEE,
    freshWallet:true,priorSignatures:history.length,startingSolLamports:childBefore,
    startingUsdcUnits:usdcBefore.toString(),unfundedBudgetSol:unfundedBudget,
    initialNetFundingLamports:expectedNet,initialBudgetUpperSol:initialBudgetUpper,
    afterBuyBudgetUpperSol:afterBuyBudgetUpper,refillFloorSol:refillFloor,
    productionJournalInitialized:true,productionAutoTopUpLoaded:true,
    unifiedSpotRouterLoaded:true,readOnly:true
  });
  if(process.env.AUTO_TOP_UP_PREFLIGHT_ONLY==='true')return;
  const signerPath=path.join(work,'child-signer.json');
  fs.writeFileSync(signerPath,JSON.stringify(Array.from(child.secretKey)),{mode:0o600});
  const publicStart={admin:MASTER,child:CHILD,payee:PAYEE,
    adminStartingLamports:adminBefore,payeeStartingLamports:payeeBefore,
    childStartingLamports:childBefore,usdcStartingUnits:usdcBefore.toString(),
    initialGrossFundingLamports:INITIAL_GROSS,plannedBuyLamports:BUY_LAMPORTS,
    topUpMaxSessionSol:settings.maxSessionSol,source:'production pinned autoTopUp.ts'};
  record('AUTO_TOP_UP_MAINNET_START',publicStart);
  try{
    const adminWallet=WalletWithNumber.fromPrivateKey(bs58.encode(admin.secretKey),0);
    const childWallet=WalletWithNumber.fromPrivateKey(bs58.encode(child.secretKey),1);
    const initial=await distributeSol(adminWallet,[childWallet],INITIAL_GROSS/1e9,conn,{
      exactTotalLamports:INITIAL_GROSS,requireUnfunded:true,
      maxConcurrency:1,purpose:'autotopup_qa_initial'
    });
    check(initial.recipientSignatures?.length===1,'INITIAL_DISTRIBUTION_NOT_CONFIRMED');
    const childAmount=INITIAL_GROSS-Math.floor(INITIAL_GROSS*150/10000);
    const initialDeposit=await verifiedTransfer(conn,
      getPurpose('autotopup_qa_initial'),MASTER,CHILD,childAmount);
    const initialFee=await verifiedTransfer(conn,
      getPurpose('autotopup_qa_initial_fee'),MASTER,PAYEE,INITIAL_GROSS-childAmount);
    check(await conn.getBalance(child.publicKey,'finalized')===childAmount,
      'CHILD_INITIAL_NET_DEPOSIT_NOT_EQUAL_TO_ONCHAIN_BALANCE');
    record('AUTO_TOP_UP_INITIAL_FUNDING_VERIFIED',{initialDeposit,initialFee});

    const firstBudget=await getLapBuyBudgetSol(conn,child.publicKey,SESSION);
    const topUpTarget=getAutoTopUpView(SESSION).targetWalletSol;
    const floor=Math.max(0.00002,Math.max(0,topUpTarget-0.016)*0.3);
    check(firstBudget>=floor&&firstBudget>0.001,'WALLET_DID_NOT_START_ABOVE_REFILL_FLOOR');
    const beforeTopUp=await maybeTopUpForBuy({
      sessionId:SESSION,connection:conn,adminPrivateKey:bs58.encode(admin.secretKey),
      walletKeypair:child,walletNumber:1,buyBudgetSol:firstBudget,canFund:()=>true
    });
    check(beforeTopUp===firstBudget&&getAutoTopUpView(SESSION).fundedSol===0,
      'TOP_UP_OCCURRED_BEFORE_THE_FIRST_TRADE');
    const buy=await runAuthorizedOneShotSpotTrade({
      walletFile:signerPath,tokenMint:USDC,direction:'buy',amount:'0.001',
      delivery:'standard',approve:approve('buy','0.001')
    });
    const verifiedBuy=await swapProof(conn,buy,CHILD,'buy');
    const acquired=await tokenUnits(conn,child.publicKey);
    check(acquired>0n&&acquired<500000n,'REAL_BUY_DID_NOT_ACQUIRE_EXPECTED_USDC');
    const lowBudget=await getLapBuyBudgetSol(conn,child.publicKey,SESSION);
    check(lowBudget<floor,'REAL_BUY_DID_NOT_REDUCE_BUDGET_BELOW_AUTO_REFILL_FLOOR');
    const lowBalance=await conn.getBalance(child.publicKey,'finalized');
    record('AUTO_TOP_UP_LOW_WALLET_AFTER_REAL_BUY',{
      verifiedBuy,usdcUnits:acquired.toString(),firstBudgetSol:firstBudget,
      budgetAfterBuySol:lowBudget,refillTriggerBudgetSol:floor,
      walletAfterBuyLamports:lowBalance
    });
    // Production trading loop calls this same worker-owned method at the
    // next buy boundary: it must make the actual on-chain refill.
    const newBudget=await maybeTopUpForBuy({
      sessionId:SESSION,connection:conn,adminPrivateKey:bs58.encode(admin.secretKey),
      walletKeypair:child,walletNumber:1,buyBudgetSol:lowBudget,canFund:()=>true
    });
    const view=getAutoTopUpView(SESSION);
    check(newBudget>lowBudget&&view.fundedSol>=0.002&&
      view.unresolvedCount===0&&notifications.some(x=>x.kind==='refilled'),
      'ACTUAL_PRODUCTION_AUTO_TOP_UP_DID_NOT_COMPLETE');
    const refillRecipient=listCustodyJournal(SESSION).filter(x=>
      x.purpose?.startsWith('autotopup_')&&
      x.purpose!=='autotopup_qa_initial'&&!x.purpose.endsWith('_fee'));
    check(refillRecipient.length===1,'NOT_EXACTLY_ONE_PRODUCTION_REFILL');
    const purpose=refillRecipient[0].purpose;
    const refillDeposit=await verifiedTransfer(conn,
      refillRecipient[0].signature,MASTER,CHILD);
    const refillFee=await verifiedTransfer(conn,getPurpose(purpose+'_fee'),MASTER,PAYEE);
    const gross=refillDeposit.lamports+refillFee.lamports;
    check(refillFee.lamports===Math.floor(gross*150/10000),
      'REFILL_DID_NOT_CHARGE_EXISTING_1_5_PERCENT_DISTRIBUTION_FEE');
    check(Math.abs(view.fundedSol*1e9-refillDeposit.lamports)<2,
      'AUTO_TOP_UP_LEDGER_DOES_NOT_MATCH_ONCHAIN_CREDIT');
    check(await conn.getBalance(child.publicKey,'finalized')>=
      lowBalance+refillDeposit.lamports,
      'REFILL_NOT_CREDITED_TO_WALLET');
    record('AUTO_TOP_UP_REAL_REFILL_VERIFIED',{
      refillDeposit,refillFee,ledger:view,notifications,
      budgetBeforeSol:lowBudget,budgetAfterSol:newBudget
    });
    const sellAmount=decimalUsdc(acquired);
    const sell=await runAuthorizedOneShotSpotTrade({
      walletFile:signerPath,tokenMint:USDC,direction:'sell',amount:sellAmount,
      delivery:'standard',approve:approve('sell',sellAmount)
    });
    const verifiedSell=await swapProof(conn,sell,CHILD,'sell');
    check(await tokenUnits(conn,child.publicKey)===0n,
      'REAL_SELL_LEFT_USDC_AND_WALLET_CANNOT_BE_SWEPT');
    const rent=await closeEmptyUsdc(conn,child);
    const recovery=await returnSol(conn,child,admin);
    const [adminFinal,payeeFinal,childFinal,usdcFinal]=await Promise.all([
      conn.getBalance(admin.publicKey,'finalized'),
      conn.getBalance(new PublicKey(PAYEE),'finalized'),
      conn.getBalance(child.publicKey,'finalized'),tokenUnits(conn,child.publicKey)
    ]);
    const fees=[initialFee,refillFee,verifiedBuy.fee,verifiedSell.fee];
    const feeTotal=fees.reduce((n,f)=>n+f.lamports,0);
    check(payeeFinal-payeeBefore===feeTotal,
      'PAYEE_FINAL_BALANCE_NOT_EQUAL_TO_ALL_FOUR_VERIFIED_FEES');
    check(childFinal===0&&usdcFinal===0n,'GENERATED_WALLET_NOT_COMPLETELY_RECOVERED');
    record('AUTO_TOP_UP_REAL_MAINNET_FUND_BUY_REFILL_SELL_FEES_RETURN_PASS',{
      verifiedMainnet:true,admin:MASTER,child:CHILD,payee:PAYEE,
      fundedTransaction:initialDeposit,verifiedBuy,
      topUpTransaction:refillDeposit,verifiedSell,
      initialDistributionFee:initialFee,topUpDistributionFee:refillFee,
      buyFee:verifiedBuy.fee,sellFee:verifiedSell.fee,
      rentRecovery:rent,solRecovery:recovery,
      feeTotalLamports:feeTotal,payeeBeforeLamports:payeeBefore,
      payeeAfterLamports:payeeFinal,adminBeforeLamports:adminBefore,
      adminAfterLamports:adminFinal,childAfterLamports:childFinal,
      usdcAfterUnits:usdcFinal.toString(),replenishedByProductionAutoTopUp:true
    });
  }catch(error){
    let status={child:CHILD,admin:MASTER,reason:clean(error),noBlindReplay:true};
    try{
      status.childLamports=await conn.getBalance(child.publicKey,'finalized');
      status.childUsdcUnits=(await tokenUnits(conn,child.publicKey)).toString();
      status.custodySignatures=listCustodyJournal(SESSION).map(x=>({
        purpose:x.purpose,signature:x.signature,state:x.state
      }));
      // Only return SOL if no tokens remain. Otherwise preserve on-chain
      // balances for an explicitly reviewed recovery; never sell blindly.
      if(status.childUsdcUnits==='0'&&status.childLamports>50000){
        const rent=await closeEmptyUsdc(conn,child);
        status.rentRecovery=rent;
        status.recovery=await returnSol(conn,child,admin);
      }
    }catch(recoveryError){status.recoveryError=clean(recoveryError)}
    record('AUTO_TOP_UP_REAL_MAINNET_STOP_RECONCILE_NOT_REPLAY',status);
    throw error;
  }finally{
    try{fs.unlinkSync(signerPath)}catch{}
  }
}
main().catch(error=>{
  console.error('AUTO_TOP_UP_REAL_MAINNET_FAILED_NO_AUTOMATIC_REPLAY='+clean(error));
  process.exitCode=1;
});

'use strict';
// One real-funded Stage 1 QA: 2 distinct wallets, genuine Jupiter Build/Jito
// grouped BUY + SELL, genuine direct Raydium CPMM and AMM V4 signed BUY + SELL,
// per-transaction 50bps platform fee and actual wallet balance receipt.
// No pool creation; existing verified SOL/USDC pools only. One funded run.
// The wallets are deterministically recoverable from the GitHub Test signer:
// no temporary unbacked secrets and no signer material in logs.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const crypto=require('node:crypto'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,SystemProgram,Transaction}=req('@solana/web3.js');
const {executeApprovedUnifiedJitoBuyBundle,executeApprovedUnifiedJitoSellBundle,
  executeApprovedUnifiedSpotPlan}=require(path.join(process.cwd(),'bot/src/unifiedSpotRouter.ts'));
const {quoteSpotTradeFee}=require(path.join(process.cwd(),'bot/src/spotTradeFeePolicy.ts'));
const {approvedDirectSlippageFraction}=require(path.join(process.cwd(),'bot/src/authorizedDirectFallback.ts'));
const {submitCustodyTransfer}=require(path.join(process.cwd(),'bot/src/custodySettlement.ts'));
const {createCloseAccountInstruction}=req('@solana/spl-token');
const MASTER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL='So11111111111111111111111111111111111111112';
const PREVIOUS_FINAL_FEE='3ZyFUbFg4K8RRvnDpRQ9b1Hj2Wyk8fpXXq9Nfa1FB6AKjxnkYLfeb6ap9eoHcJFKw8WAsyHbYTgXpC32z4d2TzTz';
const CPMM_PROGRAM='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const AMM_PROGRAM='675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const CPMM_POOL='47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4';
const AMM_POOL='58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const START_BUY_LAMPORTS='1000000';
const CHILD_FUND_LAMPORTS=40000000;
const SESSION='stage1-real-mainnet-2026-12-16-two-wallet';
const root=path.join(os.homedir(),'.stage1-real-mainnet-verified');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(root,'spot');
process.env.TRADE_JOURNAL_DIR=path.join(root,'trade');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(root,'fees');
process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody');
const proof='/tmp/stage1-real-mainnet';
fs.mkdirSync(proof,{recursive:true,mode:0o700});
const check=(v,msg)=>{if(!v)throw Error(msg)};
function save(name,v){
  console.log(name+'='+JSON.stringify(v));
  fs.writeFileSync(path.join(proof,name.toLowerCase()+'.json'),
    JSON.stringify(v,null,2),{mode:0o600});
}
async function tokens(conn,owner){
  const rows=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(USDC)},'finalized');
  return rows.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
}
function decimal(units){
  return (units/1000000n).toString()+'.'+(units%1000000n).toString().padStart(6,'0');
}
async function tx(conn,signature){
  const r=await conn.getParsedTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
  check(r&&r.meta?.err===null&&r.transaction.signatures[0]===signature,
    'FINALIZED_SIGNATURE_NOT_VERIFIED_'+signature);
  return r;
}
async function feeProof(conn,owner,platformFee){
  check(platformFee?.signature&&platformFee.recipient===PAYEE&&
    platformFee.rateBps===50,'PLATFORM_FEE_POLICY_OR_SIGNATURE_WRONG');
  const val=Number(platformFee.feeLamports);
  check(Number.isSafeInteger(val)&&val>0&&val<=25000,
    'UNEXPECTED_PLATFORM_FEE_SIZE');
  const receipt=await tx(conn,platformFee.signature);
  const ix=receipt.transaction.message.instructions;
  check(ix.length===1&&ix[0].program==='system'&&
    ix[0].parsed?.type==='transfer','FEE_NOT_SYSTEM_TRANSFER');
  const info=ix[0].parsed.info;
  check(info.source===owner&&info.destination===PAYEE&&
    Number(info.lamports)===val,'FEE_RECIPIENT_OR_AMOUNT_WRONG');
  const index=receipt.transaction.message.accountKeys.findIndex(x=>x.pubkey.toBase58()===PAYEE);
  check(index>=0&&receipt.meta.postBalances[index]-receipt.meta.preBalances[index]===val,
    'PAYEE_LEDGER_NOT_CREDITED');
  return {signature:platformFee.signature,slot:receipt.slot,
    payee:PAYEE,lamports:val,
    before:receipt.meta.preBalances[index],after:receipt.meta.postBalances[index]};
}
async function tradeProof(conn,owner,receipt,platformFee,venue){
  check(receipt?.signature&&receipt?.slot,'SWAP_MISSING_SIGNATURE');
  const t=await tx(conn,receipt.signature);
  check(t.slot===receipt.slot,'SWAP_SLOT_MISMATCH');
  check(t.transaction.message.accountKeys.some(x=>x.pubkey.toBase58()===owner&&x.signer),
    'SWAP_WALLET_DID_NOT_SIGN');
  return {wallet:owner,venue,direction:receipt.direction,signature:receipt.signature,
    slot:t.slot,platformFee:await feeProof(conn,owner,platformFee)};
}
async function livePoolInfo(conn,poolId,programId){
  const info=await conn.getAccountInfo(new PublicKey(poolId),'finalized');
  check(info?.owner.toBase58()===programId,'RAYDIUM_POOL_PROGRAM_ONCHAIN_MISMATCH_'+poolId);
  for(const [mint1,mint2] of [[USDC,WSOL],[WSOL,USDC]]){
    const url=new URL('https://api-v3.raydium.io/pools/info/mint');
    Object.entries({mint1,mint2,poolType:'all',poolSortField:'liquidity',
      sortType:'desc',pageSize:'100',page:'1'}).forEach(([k,v])=>url.searchParams.set(k,v));
    const response=await fetch(url,{signal:AbortSignal.timeout(12000)});
    check(response.ok,'RAYDIUM_API_UNAVAILABLE');
    const json=await response.json();
    const pools=Array.isArray(json.data?.data)?json.data.data:[];
    const found=pools.find(p=>p.id===poolId&&p.programId===programId&&
      new Set([p.mintA?.address,p.mintB?.address]).size===2&&
      [USDC,WSOL].includes(p.mintA.address)&&[USDC,WSOL].includes(p.mintB.address));
    if(found)return found;
  }
  throw Error('RAYDIUM_VERIFIED_ONCHAIN_POOL_NOT_IN_OFFICIAL_API_'+poolId);
}
async function fundChildren(conn,master,children){
  const before=await conn.getBalance(master.publicKey,'finalized');
  check(before>=125000000,'ADMIN_RESERVE_UNDER_REAL_MAINNET_BUDGET');
  for(const child of children){
    check(await conn.getBalance(child.publicKey,'finalized')===0,
      'QA_CHILD_ALREADY_FUNDED_STOP_NO_REPLAY_'+child.publicKey.toBase58());
    check(await tokens(conn,child.publicKey)===0n,
      'QA_CHILD_ALREADY_HAS_TOKENS_STOP_NO_REPLAY');
  }
  const latest=await conn.getSignaturesForAddress(master.publicKey,{limit:1},'finalized');
  check(latest[0]?.signature===PREVIOUS_FINAL_FEE,
    'ADMIN_WALLET_HAS_NEWER_ACTIVITY_STOP');
  const transfer=new Transaction();
  for(const child of children)transfer.add(SystemProgram.transfer({
    fromPubkey:master.publicKey,toPubkey:child.publicKey,lamports:CHILD_FUND_LAMPORTS}));
  const sig=await submitCustodyTransfer(conn,transfer,master,[],{
    sessionId:SESSION,purpose:'fund_exactly_2_generated_stage1_wallets',timeoutMs:60000});
  const confirmed=await tx(conn,sig);
  check(confirmed.transaction.message.instructions.length===2,'FUNDING_TX_SHAPE_WRONG');
  for(const child of children){
    check(await conn.getBalance(child.publicKey,'finalized')===CHILD_FUND_LAMPORTS,
      'CHILD_DID_NOT_RECEIVE_EXACT_FUNDING_'+child.publicKey.toBase58());
  }
  save('STAGE1_FUNDED_TWO_WALLETS_MAINNET',{signature:sig,slot:confirmed.slot,
    children:children.map(w=>w.publicKey.toBase58()),
    fundedLamportsEach:CHILD_FUND_LAMPORTS,from:MASTER});
}
async function direct(conn,wallet,market,poolId,program,kind){
  const signed=[];
  const info=await livePoolInfo(conn,poolId,program);
  const venue=kind==='CPMM'?'raydium-cpmm':'raydium-amm';
  const pool={poolId,poolInfo:info,poolType:kind==='CPMM'?'CPMM':'AMM'};
  const slippageFraction=approvedDirectSlippageFraction(venue,USDC);
  async function once(direction,units){
    const request={owner:wallet.publicKey.toBase58(),tokenMint:USDC,
      direction,inputAmountBaseUnits:units,tokenDecimals:6};
    const checkedAt=Date.now();
    const plan={kind:'direct-fallback',request,direct:{
      ...request,checkedAt,pool,venue,slippageFraction
    },selectedVenue:venue,comparedVenues:0,checkedAt,
      estimatedOutputBaseUnits:null,estimatedNetworkFeeLamports:null,
      estimatedPlatformFeeLamports:direction==='buy'?
        quoteSpotTradeFee('buy',units).feeLamports:null};
    const result=await executeApprovedUnifiedSpotPlan(
      plan,wallet,conn,{approvedFeeBps:50,sessionId:SESSION,settlementMode:'immediate'});
    const p=await tradeProof(conn,request.owner,result.receipt,result.platformFee,venue);
    signed.push(p);
    save('STAGE1_'+kind+'_'+direction.toUpperCase()+'_MAINNET_PASS',p);
  }
  check(await tokens(conn,wallet.publicKey)===0n,'PREVIOUS_USDC_REMAINS_BEFORE_DIRECT_TEST');
  await once('buy',START_BUY_LAMPORTS);
  const remaining=await tokens(conn,wallet.publicKey);
  check(remaining>0n&&remaining<200000n,'DIRECT_BUY_USDC_NOT_AVAILABLE');
  await once('sell',remaining.toString());
  check(await tokens(conn,wallet.publicKey)===0n,'DIRECT_SELL_LEFT_TOKENS');
  return signed;
}
async function closeUsdcRentAccounts(conn,child){
  const rows=await conn.getParsedTokenAccountsByOwner(child.publicKey,
    {mint:new PublicKey(USDC)},'finalized');
  if(!rows.value.length)return {closedAccounts:0};
  const transaction=new Transaction();
  for(const row of rows.value){
    check(row.account.data.parsed.info.tokenAmount.amount==='0',
      'NONZERO_TOKEN_ACCOUNT_REFUSE_CLOSE');
    transaction.add(createCloseAccountInstruction(
      row.pubkey,child.publicKey,child.publicKey));
  }
  const sig=await submitCustodyTransfer(conn,transaction,child,[],{
    sessionId:SESSION,purpose:'close_empty_usdc_accounts_'+child.publicKey.toBase58().slice(0,12),
    timeoutMs:60000});
  await tx(conn,sig);
  const remaining=await conn.getParsedTokenAccountsByOwner(child.publicKey,
    {mint:new PublicKey(USDC)},'finalized');
  check(remaining.value.length===0,'USDC_RENT_ACCOUNT_CLOSE_NOT_FINALIZED');
  return {closedAccounts:rows.value.length,signature:sig};
}
async function sweepChild(conn,child,master){
  const held=await tokens(conn,child.publicKey);
  check(held===0n,'CHILD_STILL_HAS_USDC_REFUSE_SOL_RECOVERY_'+child.publicKey.toBase58());
  const balance=await conn.getBalance(child.publicKey,'finalized');
  check(balance>50000,'CHILD_SOL_BALANCE_UNAVAILABLE_FOR_RETURN');
  // The sole system transfer uses one payer signature (5,000 lamports).
  // Sweep the remaining full SOL balance after this exact network fee.
  const value=balance-5000;
  const returnTx=new Transaction().add(SystemProgram.transfer({
    fromPubkey:child.publicKey,toPubkey:master.publicKey,lamports:value}));
  const signature=await submitCustodyTransfer(conn,returnTx,child,[],{
    sessionId:SESSION,purpose:'return_remaining_sol_'+child.publicKey.toBase58().slice(0,12),
    timeoutMs:60000});
  await tx(conn,signature);
  const remaining=await conn.getBalance(child.publicKey,'finalized');
  check(remaining===0,'CHILD_WALLET_SOL_NOT_FULLY_RECOVERED');
  return {wallet:child.publicKey.toBase58(),signature,returnedLamports:value,
    balanceAfterLamports:remaining};
}
async function main(){
  check(process.env.STAGE1_REAL_MAINNET_AUTHORIZED==='RUN_ALL_REAL_SOL_JITO_RAYDIUM_TWO_WALLETS',
    'EXPLICIT_STAGE1_FUNDED_MAINNET_AUTHORIZATION_REQUIRED');
  check(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='true',
    'NOT_FUNDED_LIVE_JITO_MODE');
  const url=process.env.RPC_URL||'';
  check(url&&new URL(url).hostname==='mainnet.helius-rpc.com',
    'EXPECTED_HELIUS_MAINNET');
  const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  check(raw.length===64,'QA_FUNDING_SECRET_NOT_AVAILABLE');
  const master=Keypair.fromSecretKey(new Uint8Array(raw));
  check(master.publicKey.toBase58()===MASTER,'UNEXPECTED_ADMIN_SIGNER');
  // Static labels: rerunning the job cannot silently create a fresh set of
  // funded wallets. Wallets remain recoverable from the same owner signer.
  const children=['wallet-A','wallet-B'].map(name=>Keypair.fromSeed(
    crypto.createHash('sha256')
      .update('solbot-stage1-verified-wallet-2026-12-16-').update(name)
      .update(raw).digest()));
  raw.fill(0);
  delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  check(children[0].publicKey.toBase58()!==children[1].publicKey.toBase58(),
    'CHILD_IDENTITY_COLLISION');
  const conn=new Connection(url,{commitment:'confirmed'});
  const payeeBefore=await conn.getBalance(new PublicKey(PAYEE),'finalized');
  const reports=[];
  try{
    await fundChildren(conn,master,children);
    const legs=children.map(signer=>({signer,request:{
      owner:signer.publicKey.toBase58(),tokenMint:USDC,
      direction:'buy',inputAmountBaseUnits:START_BUY_LAMPORTS,tokenDecimals:9
    }}));
    const policy={approvedFeeBps:50,sessionId:SESSION,settlementMode:'immediate'};
    const buys=await executeApprovedUnifiedJitoBuyBundle(legs,conn,master,policy);
    check(buys?.bundleId&&buys.trades.length===2,
      'JITO_TWO_BUYS_NOT_BOTH_FINALIZED');
    for(const x of buys.trades){
      const p=await tradeProof(conn,x.owner,x.receipt,x.platformFee,'jito-build');
      reports.push(p);save('STAGE1_JITO_BUY_MAINNET_PASS',p);
    }
    const sells=[];
    for(const signer of children){
      const held=await tokens(conn,signer.publicKey);
      check(held>0n&&held<200000n,'JITO_BUY_NO_USDC_FOR_'+signer.publicKey.toBase58());
      sells.push({signer,request:{
        owner:signer.publicKey.toBase58(),tokenMint:USDC,
        direction:'sell',inputAmountBaseUnits:held.toString(),tokenDecimals:6
      }});
    }
    const sales=await executeApprovedUnifiedJitoSellBundle(sells,conn,master,policy);
    check(sales?.bundleId&&sales.trades.length===2,
      'JITO_TWO_SELLS_NOT_BOTH_FINALIZED');
    for(const x of sales.trades){
      const p=await tradeProof(conn,x.owner,x.receipt,x.platformFee,'jito-build');
      reports.push(p);save('STAGE1_JITO_SELL_MAINNET_PASS',p);
    }
    for(const c of children)check(await tokens(conn,c.publicKey)===0n,
      'JITO_GROUP_DID_NOT_SELL_ALL_USDC');
    save('STAGE1_REAL_JITO_BUNDLED_TWO_WALLET_ROUNDTRIPS_PASS',{
      buyBundle:buys.bundleId,sellBundle:sales.bundleId,
      walletCount:2,verifiedSwaps:reports.length,trades:reports});
    // Same current-source unified fee settlement, direct Raydium adapter.
    // Pool selection is pinned intentionally to measure BOTH real venues.
    reports.push(...await direct(conn,children[0],null,CPMM_POOL,CPMM_PROGRAM,'CPMM'));
    reports.push(...await direct(conn,children[1],null,AMM_POOL,AMM_PROGRAM,'AMM_V4'));
    const returns=[];
    for(const child of children){
      const rentRecovery=await closeUsdcRentAccounts(conn,child);
      const solRecovery=await sweepChild(conn,child,master);
      returns.push({...solRecovery,rentRecovery});
    }
    const payeeAfter=await conn.getBalance(new PublicKey(PAYEE),'finalized');
    const expected=reports.reduce((sum,t)=>sum+BigInt(t.platformFee.lamports),0n);
    check(BigInt(payeeAfter-payeeBefore)===expected,
      'TOTAL_PAYEE_ONCHAIN_BALANCE_NOT_EQUAL_TO_EIGHT_FINALIZED_FEES');
    check(reports.length===8,'STAGE1_NOT_ALL_EIGHT_REAL_MAINNET_SWAPS_COMPLETE');
    save('STAGE1_ALL_REAL_SOL_MAINNET_JITO_CPMM_AMMV4_TWO_WALLET_PASS',{
      walletCount:2,actualMainnet:true,jitoBundles:2,
      totalVerifiedMainnetSwaps:reports.length,
      directRaydiumCpmmBuySell:true,directRaydiumAmmV4BuySell:true,
      recoveredWallets:returns,
      payeeBeforeLamports:payeeBefore,payeeAfterLamports:payeeAfter,
      exactPlatformFeeCreditedLamports:expected.toString(),
      adminFinalLamports:await conn.getBalance(master.publicKey,'finalized'),
      trades:reports
    });
  }catch(error){
    // Do not retry any transaction with unknown finality or broadcast status.
    // Child keys can be reconstructed from the protected owner wallet secret.
    const walletBalances=await Promise.all(children.map(async c=>{
      try{return{wallet:c.publicKey.toBase58(),
        solLamports:await conn.getBalance(c.publicKey,'finalized'),
        usdcUnits:(await tokens(conn,c.publicKey)).toString()}}
      catch{return{wallet:c.publicKey.toBase58(),balanceUnavailable:true}}
    }));
    save('STAGE1_REAL_MAINNET_STOP_WITH_RECOVERABLE_WALLETS',{
      owner:MASTER,children:walletBalances,
      reason:String(error?.message||error).slice(0,500),noBlindRetry:true
    });
    throw error;
  }
}
main().catch(e=>{
  console.error('STAGE1_REAL_MAINNET_FAILURE_NO_AUTOMATIC_REPLAY='+
    String(e.stack||e).slice(0,1800));
  process.exitCode=1;
});

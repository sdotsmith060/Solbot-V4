'use strict';
// Two explicitly authorized 0.001 SOL -> USDC -> SOL mainnet round trips.
// Uses only the production unified spot CLI, and confirms every fee really
// increased the configured payee address's on-chain SOL balance.
// No blind retries. A changed starting transaction means an old run may have
// reached mainnet; stop and reconcile before any second attempt.
const fs=require('node:fs');
const path=require('node:path');
const {createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {runAuthorizedOneShotSpotTrade}=require(
  path.join(process.cwd(),'bot/src/authorizedSpotCli.ts'));
const {quoteSpotTradeFee}=require(
  path.join(process.cwd(),'bot/src/spotTradeFeePolicy.ts'));

const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LAST_VERIFIED_WALLET_TX='3JyNk2i3NNM7LKE7tM5SQJSDFRi4CCzxWqtGRMAJ9HfjvNEVzBSoJqw7SKvE5oy3ujw4ycnRNjDYvBLT6gUyxkSL';
const BUY_LAMPORTS=1000000n;
const qa='/tmp/unified-spot-two-lap-mainnet';
fs.mkdirSync(qa,{recursive:true,mode:0o700});
const home=process.env.HOME||'/home/runner';
const journal=path.join(home,'.solbot-funded-two-lap-2026-12-16');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(journal,'spot');
process.env.TRADE_JOURNAL_DIR=path.join(journal,'trades');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(journal,'fees');
process.env.CUSTODY_JOURNAL_DIR=path.join(journal,'custody');
const assert=(x,m)=>{if(!x)throw Error(m)};
const record=(name,data)=>{
  const encoded=JSON.stringify(data);
  console.log(name+'='+encoded);
  fs.writeFileSync(path.join(qa,name.toLowerCase()+'.json'),
    JSON.stringify(data,null,2),{mode:0o600});
};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function usdcUnitsToDecimal(units){
  return (units/1000000n).toString()+'.'+(units%1000000n).toString().padStart(6,'0');
}
async function getTokenUnits(conn,owner){
  const rows=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(USDC)},'finalized');
  return rows.value.reduce((sum,item)=>sum+BigInt(item.account.data.parsed.info.tokenAmount.amount),0n);
}
async function finalizedTx(conn,signature){
  for(let i=0;i<5;i++){
    const tx=await conn.getParsedTransaction(signature,{
      commitment:'finalized',maxSupportedTransactionVersion:0
    });
    if(tx)return tx;
    await sleep(700);
  }
  throw Error('FINALIZED_TRANSACTION_NOT_FOUND_'+signature);
}
function walletIndex(tx,address){
  return tx.transaction.message.accountKeys.findIndex(x=>x.pubkey.toBase58()===address);
}
async function verifySwap(conn,receipt,direction){
  assert(receipt?.signature&&receipt?.slot,'SWAP_MISSING_FINALIZED_RECEIPT_'+direction);
  const tx=await finalizedTx(conn,receipt.signature);
  assert(tx.meta?.err===null&&tx.transaction.signatures[0]===receipt.signature&&
    tx.slot===receipt.slot,'SWAP_CHAIN_SIGNATURE_OR_FINALITY_MISMATCH_'+direction);
  const payer=walletIndex(tx,OWNER);
  assert(payer>=0&&tx.transaction.message.accountKeys[payer].signer,
    'SWAP_SIGNING_WALLET_NOT_FOUND_'+direction);
  return {signature:receipt.signature,slot:tx.slot,venue:receipt.venue,
    router:receipt.router,networkFeeLamports:tx.meta.fee};
}
async function verifyFee(conn,receipt,direction){
  assert(receipt?.platformFee?.signature,'FEE_SIGNATURE_MISSING_'+direction);
  assert(receipt.platformFee.rateBps===50&&receipt.platformFee.recipient===PAYEE,
    'FEE_NOT_50BPS_OR_WRONG_DESTINATION_'+direction);
  const amt=Number(receipt.platformFee.feeLamports);
  assert(Number.isSafeInteger(amt)&&amt>0&&amt<=20000,
    'FEE_EXCEEDS_LAP_LIMIT_'+direction);
  if(direction==='buy')assert(amt===Number(quoteSpotTradeFee('buy','1000000').feeLamports),
    'BUY_FEE_NOT_EXACT_50BPS');
  const tx=await finalizedTx(conn,receipt.platformFee.signature);
  assert(tx.meta?.err===null&&tx.transaction.signatures[0]===receipt.platformFee.signature,
    'FEE_NOT_FINALIZED_'+direction);
  const ixs=tx.transaction.message.instructions;
  assert(ixs.length===1&&ixs[0].program==='system'&&'parsed' in ixs[0]&&
    ixs[0].parsed?.type==='transfer','FEE_NOT_SINGLE_NATIVE_SOL_TRANSFER_'+direction);
  const info=ixs[0].parsed.info;
  assert(info.source===OWNER&&info.destination===PAYEE&&Number(info.lamports)===amt,
    'FEE_ONCHAIN_DESTINATION_OR_AMOUNT_WRONG_'+direction);
  const receiverIndex=walletIndex(tx,PAYEE);
  assert(receiverIndex>=0,'PAYEE_MISSING_FROM_FEE_TX');
  const actual=tx.meta.postBalances[receiverIndex]-tx.meta.preBalances[receiverIndex];
  assert(actual===amt,'PAYEE_ONCHAIN_BALANCE_NOT_INCREASED_BY_FEE_'+direction);
  return {signature:receipt.platformFee.signature,feeLamports:amt,
    payeeBeforeLamports:tx.meta.preBalances[receiverIndex],
    payeeAfterLamports:tx.meta.postBalances[receiverIndex],creditedLamports:actual,slot:tx.slot};
}
function approve(lap,direction,amount){
  return async q=>{
    assert(q.direction===direction&&q.amount===amount,
      'LAP_'+lap+'_QUOTE_DIRECTION_OR_AMOUNT_CHANGED');
    assert(q.platformFeeBps===50&&q.platformFeeRecipient===PAYEE,
      'LAP_'+lap+'_WRONG_FEE_DESTINATION_OR_RATE');
    assert(q.submissionTransport==='standard'&&q.executableQuoteAvailable===true,
      'LAP_'+lap+'_UNAPPROVED_TRANSPORT_OR_UNPRICED_ROUTE');
    assert(['jupiter-build','jupiter-order','raydium-direct'].includes(q.selectedVenue),
      'LAP_'+lap+'_UNAPPROVED_ROUTER');
    const platformFee=BigInt(q.estimatedPlatformFeeLamports);
    const networkFee=BigInt(q.estimatedRouteFeeLamports);
    assert(platformFee>0n&&platformFee<=20000n&&networkFee>=0n&&networkFee<=200000n,
      'LAP_'+lap+'_FEE_LIMIT_EXCEEDED');
    if(direction==='buy'){
      assert(platformFee===5000n,'LAP_'+lap+'_BUY_FEE_INCORRECT');
    }else{
      assert(BigInt(q.estimatedOutputBaseUnits)>=850000n,
        'LAP_'+lap+'_SELL_QUOTE_BELOW_APPROVED_SOL_FLOOR');
    }
    record('TWO_LAP_'+lap+'_'+direction.toUpperCase()+'_QUOTE',{
      lap,direction,amount,venue:q.selectedVenue,router:q.selectedRouter,
      estimatedOutputBaseUnits:q.estimatedOutputBaseUnits,
      estimatedRouteFeeLamports:q.estimatedRouteFeeLamports,
      estimatedPlatformFeeLamports:q.estimatedPlatformFeeLamports,
      payee:q.platformFeeRecipient
    });
    return true;
  };
}
async function main(){
  assert(process.env.UNIFIED_SPOT_MAINNET_AUTHORIZED==='TWO_0_001_SOL_ROUND_TRIPS',
    'EXPLICIT_FUNDED_TWO_LAP_AUTHORIZATION_REQUIRED');
  assert(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false',
    'FUNDED_TEST_DELIVERY_MODE_MISMATCH');
  const endpoint=process.env.RPC_URL||'';
  assert(endpoint&&new URL(endpoint).hostname==='mainnet.helius-rpc.com',
    'HELIUS_MAINNET_RPC_URL_2_REQUIRED');
  const key=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  assert(key.length===64,'FUNDED_TEST_WALLET_SECRET_MISSING');
  const signer=Keypair.fromSecretKey(new Uint8Array(key));key.fill(0);
  delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  assert(signer.publicKey.toBase58()===OWNER,'UNEXPECTED_FUNDED_TEST_SIGNER');
  const conn=new Connection(endpoint,{commitment:'confirmed'});
  const [history,initialToken,initialSol,initialPayee]=await Promise.all([
    conn.getSignaturesForAddress(signer.publicKey,{limit:1},'finalized'),
    getTokenUnits(conn,signer.publicKey),
    conn.getBalance(signer.publicKey,'finalized'),
    conn.getBalance(new PublicKey(PAYEE),'finalized')
  ]);
  // Fixed checkpoint makes rerunning the same workflow after any attempted
  // broadcast fail-closed, even when GitHub gives us a new ephemeral runner.
  assert(history[0]?.signature===LAST_VERIFIED_WALLET_TX,
    'WALLET_ACTIVITY_SINCE_LAST_VERIFIED_TRADE_ABORT_NO_REPLAY');
  assert(initialToken===0n,'EXISTING_USDC_MUST_BE_RECOVERED_BEFORE_NEW_BUYS');
  assert(initialSol>=50000000,'FUNDED_TEST_INSUFFICIENT_SOL_RESERVE');
  record('TWO_LAP_STARTING_STATE',{
    wallet:OWNER,payee:PAYEE,initialWalletLamports:initialSol,
    initialPayeeLamports:initialPayee,initialUsdcUnits:initialToken.toString(),
    buyLamportsPerLap:BUY_LAMPORTS.toString(),lapsAuthorized:2,
    previousLastWalletSignature:history[0].signature
  });
  const signerFile=path.join(qa,'signer.json');
  fs.writeFileSync(signerFile,JSON.stringify(Array.from(signer.secretKey)),{mode:0o600});
  try{
    const laps=[];
    for(let lap=1;lap<=2;lap++){
      const before=await getTokenUnits(conn,signer.publicKey);
      assert(before===0n,'LAP_'+lap+'_PREVIOUS_USDC_NOT_SETTLED');
      const buy=await runAuthorizedOneShotSpotTrade({
        walletFile:signerFile,tokenMint:USDC,direction:'buy',
        amount:'0.001',delivery:'standard',approve:approve(lap,'buy','0.001')
      });
      const buySwap=await verifySwap(conn,buy,'buy');
      const buyFee=await verifyFee(conn,buy,'buy');
      const now=await getTokenUnits(conn,signer.publicKey);
      assert(now>0n&&now<500000n,
        'LAP_'+lap+'_INVALID_USDC_ACQUIRED_OR_MISMATCH');
      record('TWO_LAP_'+lap+'_BUY_VERIFIED',{lap,swap:buySwap,fee:buyFee,
        acquiredUsdcUnits:now.toString()});
      const amount=usdcUnitsToDecimal(now);
      const sell=await runAuthorizedOneShotSpotTrade({
        walletFile:signerFile,tokenMint:USDC,direction:'sell',
        amount,delivery:'standard',approve:approve(lap,'sell',amount)
      });
      const sellSwap=await verifySwap(conn,sell,'sell');
      const sellFee=await verifyFee(conn,sell,'sell');
      const remaining=await getTokenUnits(conn,signer.publicKey);
      assert(remaining===0n,'LAP_'+lap+'_USDC_NOT_FULLY_SOLD');
      const result={lap,usdcUnitsTraded:now.toString(),buy:buySwap,buyFee,
        sell:sellSwap,sellFee,finalUsdcUnits:'0',
        walletSolAfterLamports:await conn.getBalance(signer.publicKey,'finalized')};
      laps.push(result);
      record('TWO_LAP_'+lap+'_ROUND_TRIP_PASS',result);
    }
    const [finalSol,finalToken,finalPayee]=await Promise.all([
      conn.getBalance(signer.publicKey,'finalized'),
      getTokenUnits(conn,signer.publicKey),
      conn.getBalance(new PublicKey(PAYEE),'finalized')
    ]);
    assert(finalToken===0n,'FINAL_USDC_INVENTORY_NOT_ZERO');
    const feeTotal=laps.reduce((sum,l)=>sum+
      BigInt(l.buyFee.creditedLamports)+BigInt(l.sellFee.creditedLamports),0n);
    assert(feeTotal>=19000n&&feeTotal<=40000n,
      'FOUR_VERIFIED_PLATFORM_FEE_TOTAL_OUTSIDE_EXPECTED_BOUND');
    record('TWO_LAP_REAL_MAINNET_ALL_FOUR_TRADES_AND_FEES_PASS',{
      wallet:OWNER,payee:PAYEE,completedLaps:2,
      allFourSwapsFinalized:true,allFourPlatformFeeTransfersFinalized:true,
      allFourPayeeCreditsVerified:true,
      buyLamportsPerLap:BUY_LAMPORTS.toString(),
      initialWalletLamports:initialSol,finalWalletLamports:finalSol,
      initialPayeeLamports:initialPayee,finalPayeeLamports:finalPayee,
      payeeNetChangeLamports:finalPayee-initialPayee,
      creditedByFourFeeTransactionsLamports:feeTotal.toString(),
      finalUsdcUnits:finalToken.toString(),laps
    });
  }finally{try{fs.unlinkSync(signerFile)}catch{}}
}
main().catch(e=>{
  console.error('TWO_LAP_REAL_MAINNET_STOP_NO_BLIND_RETRY='+String(e.stack||e).slice(0,1700));
  process.exitCode=1;
});

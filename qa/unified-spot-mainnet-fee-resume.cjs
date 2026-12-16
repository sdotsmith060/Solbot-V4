'use strict';
// Recover only the already-finalized 2026-12-16 0.001 SOL -> USDC trade.
// No replacement BUY is constructed. Pay its exact unpaid 0.5% fee at most
// once (checking existing finalized on-chain transfers), then SELL all 55840
// purchased USDC through the production unified router and verify its fee.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,Transaction,SystemProgram}=req('@solana/web3.js');
const {runAuthorizedOneShotSpotTrade}=require(path.join(process.cwd(),'bot/src/authorizedSpotCli.ts'));
const {submitCustodyTransfer}=require(path.join(process.cwd(),'bot/src/custodySettlement.ts'));
const {quoteSpotTradeFee}=require(path.join(process.cwd(),'bot/src/spotTradeFeePolicy.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ORIGINAL_BUY='2h889awr3pdKUBSKDcZXP1FbC9T1JL5647vurzrvchHDE4DRDSWSnuUQbm2sqaSPsDTLwctqFAY9CEt1qQw7ZsEg';
const FAILED_FEE='4C4cnxVDtEdb2pfu7Mu1f4HpSsPKq8c9jHgrYBpY5eDrdpQHbX1DUp3Npg3XBVsPUV9ucq1qoKj15wdzK6vvHKFb';
const BUY_SLOT=482078292;
const EXPIRED_FEE_BLOCKHEIGHT=460081019;
const BOUGHT_USDC=55840n;
const qa='/tmp/unified-spot-real-one-shot';
fs.mkdirSync(qa,{recursive:true,mode:0o700});
const journalRoot=path.join(process.env.HOME||'/home/runner','.solbot-funded-spot-acceptance');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(journalRoot,'spot-journal');
process.env.TRADE_JOURNAL_DIR=path.join(journalRoot,'trade-journal');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(journalRoot,'fee-journal');
process.env.CUSTODY_JOURNAL_DIR=path.join(journalRoot,'custody-journal');
const assert=(yes,msg)=>{if(!yes)throw Error(msg)};
function record(name,data){
 const clean=JSON.stringify(data);
 console.log(name+'='+clean);
 fs.writeFileSync(path.join(qa,name.toLowerCase()+'.json'),JSON.stringify(data,null,2),{mode:0o600});
}
async function tokenUnits(c,pubkey){
 const accounts=await c.getParsedTokenAccountsByOwner(pubkey,{mint:new PublicKey(USDC)},'finalized');
 return accounts.value.reduce((a,b)=>a+BigInt(b.account.data.parsed.info.tokenAmount.amount),0n);
}
async function verifyNativeFee(c,sig,amount,minSlot){
 const tx=await c.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
 if(!tx||tx.meta?.err!==null||tx.slot<minSlot||tx.transaction.signatures[0]!==sig)return false;
 const msg=tx.transaction.message,ixs=msg.instructions;
 if(msg.accountKeys[0].pubkey.toBase58()!==OWNER||!msg.accountKeys[0].signer||ixs.length!==1)return false;
 const ix=ixs[0];if(!('parsed' in ix)||ix.program!=='system'||ix.parsed?.type!=='transfer')return false;
 const info=ix.parsed.info;
 return info.source===OWNER&&info.destination===PAYEE&&
   String(info.lamports)===String(amount);
}
async function findExistingOriginalBuyFee(c,amount){
 const recent=await c.getSignaturesForAddress(new PublicKey(OWNER),{limit:80},'finalized');
 const candidates=recent.filter(x=>x.slot>BUY_SLOT&&!x.err&&x.signature!==ORIGINAL_BUY);
 const matched=[];
 for(const entry of candidates){
  if(await verifyNativeFee(c,entry.signature,amount,BUY_SLOT))matched.push(entry.signature);
 }
 assert(matched.length<=1,'AMBIGUOUS_MULTIPLE_POST_BUY_PLATFORM_FEES_NO_NEW_PAYMENT');
 return matched[0]||null;
}
function approveSell(expected){
 return async q=>{
  assert(q.direction==='sell'&&q.amount===expected,'UNEXPECTED_SELL_INTENT');
  assert(q.platformFeeBps===50&&q.platformFeeRecipient===PAYEE,'WRONG_SELL_FEE');
  assert(q.submissionTransport==='standard'&&q.executableQuoteAvailable===true,
    'SELL_MUST_USE_VERIFIED_STANDARD_QUOTE');
  assert(['jupiter-order','jupiter-build','raydium-direct'].includes(q.selectedVenue),
    'UNAPPROVED_SELL_VENUE');
  assert(BigInt(q.estimatedPlatformFeeLamports)<=25000n,'SELL_FEE_ABOVE_BOUND');
  assert(BigInt(q.estimatedRouteFeeLamports)<=200000n,'SELL_NETWORK_FEE_ABOVE_BOUND');
  record('UNIFIED_SPOT_RECOVERY_SELL_APPROVED',{
   venue:q.selectedVenue,router:q.selectedRouter,amount:expected,
   estimatedOutputBaseUnits:q.estimatedOutputBaseUnits,
   estimatedPlatformFeeLamports:q.estimatedPlatformFeeLamports
  });
  return true;
 };
}
async function main(){
 assert(process.env.UNIFIED_SPOT_MAINNET_AUTHORIZED==='RECOVER_FINALIZED_BUY_FEE_AND_SELL',
  'EXPLICIT_ONE_TIME_RECOVERY_AUTHORIZATION_REQUIRED');
 assert(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false',
  'RECOVERY_DELIVERY_MODE_INVALID');
 const keybuf=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 assert(keybuf.length===64,'TEST_WALLET_NOT_AVAILABLE');
 const signer=Keypair.fromSecretKey(new Uint8Array(keybuf));keybuf.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 assert(signer.publicKey.toBase58()===OWNER,'RECOVERY_WALLET_MISMATCH');
 const signerFile=path.join(qa,'signer.json');
 fs.writeFileSync(signerFile,JSON.stringify(Array.from(signer.secretKey)),{mode:0o600});
 try{
  const c=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
  const [statuses,blockHeight,holdings,balanceBefore]=await Promise.all([
   c.getSignatureStatuses([ORIGINAL_BUY,FAILED_FEE],{searchTransactionHistory:true}),
   c.getBlockHeight('finalized'),tokenUnits(c,signer.publicKey),
   c.getBalance(signer.publicKey,'finalized')
  ]);
  assert(statuses.value[0]?.confirmationStatus==='finalized'&&
         statuses.value[0].err===null&&statuses.value[0].slot===BUY_SLOT,
         'ORIGINAL_BUY_NOT_FINALIZED_AS_EXPECTED');
  assert(statuses.value[1]===null&&blockHeight>EXPIRED_FEE_BLOCKHEIGHT,
         'ORIGINAL_FEE_NOT_PROVEN_EXPIRED_AND_UNLANDED');
  assert(holdings===BOUGHT_USDC,'ORIGINAL_USDC_HOLDINGS_CHANGED_ABORT_NO_NEW_BUY');
  assert(balanceBefore>=18000000,'INSUFFICIENT_RESERVE_TO_SELL_AND_SETTLE_FEES');
  const buyFee=quoteSpotTradeFee('buy','1000000').feeLamports;
  assert(buyFee==='5000','ORIGINAL_50_BPS_FEE_NOT_EXACT');
  record('UNIFIED_SPOT_RECOVERY_ORIGINAL_BUY_VERIFIED',{
    signature:ORIGINAL_BUY,slot:BUY_SLOT,usdcUnits:holdings.toString(),
    feeLamports:buyFee,failedFeeSignature:FAILED_FEE,walletLamports:balanceBefore
  });
  let feeSig=await findExistingOriginalBuyFee(c,buyFee);
  if(feeSig){
   record('UNIFIED_SPOT_RECOVERY_EXISTING_FEE_REUSED',{signature:feeSig,feeLamports:buyFee});
  }else{
   const tx=new Transaction().add(SystemProgram.transfer({
     fromPubkey:signer.publicKey,toPubkey:new PublicKey(PAYEE),
     lamports:Number(buyFee)
   }));
   const purpose='spotfee_'+crypto.createHash('sha256').update(ORIGINAL_BUY).digest('hex').slice(0,32);
   feeSig=await submitCustodyTransfer(c,tx,signer,[],{
     sessionId:'authorized',purpose,timeoutMs:60000
   });
   assert(await verifyNativeFee(c,feeSig,buyFee,BUY_SLOT),
     'ORIGINAL_BUY_RECOVERY_FEE_RECEIPT_NOT_VERIFIED');
   record('UNIFIED_SPOT_RECOVERY_ORIGINAL_BUY_FEE_PASS',{signature:feeSig,feeLamports:buyFee});
  }
  assert(await tokenUnits(c,signer.publicKey)===BOUGHT_USDC,
    'USDC_CHANGED_BETWEEN_FEE_AND_SELL');
  const sold=await runAuthorizedOneShotSpotTrade({
    walletFile:signerFile,tokenMint:USDC,direction:'sell',amount:'0.055840',
    delivery:'standard',approve:approveSell('0.055840')
  });
  assert(sold?.signature&&sold?.platformFee?.signature,'SELL_AND_50_BPS_FEE_NOT_BOTH_FINALIZED');
  assert(await tokenUnits(c,signer.publicKey)===0n,'BOUGHT_USDC_REMAINS_UNSOLD');
  assert(await verifyNativeFee(c,sold.platformFee.signature,
    sold.platformFee.feeLamports,BUY_SLOT),'SELL_PLATFORM_FEE_RECEIPT_INVALID');
  record('UNIFIED_SPOT_REAL_MAINNET_ROUND_TRIP_PASS',{
   wallet:OWNER,buySignature:ORIGINAL_BUY,sellSignature:sold.signature,
   recoveredBuyPlatformFeeSignature:feeSig,
   sellPlatformFeeSignature:sold.platformFee.signature,
   buyFeeLamports:buyFee,sellFeeLamports:sold.platformFee.feeLamports,
   purchasedUsdcUnits:BOUGHT_USDC.toString(),finalUsdcUnits:'0',
   initialSolLamports:balanceBefore,finalSolLamports:await c.getBalance(signer.publicKey,'finalized'),
   resumedExistingFinalizedBuy:true,extraBuyTransactions:0
  });
 }finally{try{fs.unlinkSync(signerFile)}catch{}}
}
main().catch(e=>{console.error('UNIFIED_SPOT_RECOVERY_ERROR='+String(e.stack||e).slice(0,1600));process.exitCode=1;});

'use strict';
// Exactly one authorized current-bot unified router SOL→USDC→SOL QA.
// No creator pools. One signed trade per direction, original signature logs,
// bound to known wallet, mint, 0.001 SOL, 50-bps fee and approved payee.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {runAuthorizedOneShotSpotTrade}=require(
 path.join(process.cwd(),'bot/src/authorizedSpotCli.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const ONE_MILLION=1000000n;
const qa='/tmp/unified-spot-real-one-shot';
fs.mkdirSync(qa,{recursive:true,mode:0o700});
// Keep live journals outside /tmp; the production fee collector rejects temporary paths.
const journalRoot=path.join(process.env.HOME||'/home/runner','.solbot-funded-spot-acceptance');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(journalRoot,'spot-journal');
process.env.TRADE_JOURNAL_DIR=path.join(journalRoot,'trade-journal');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(journalRoot,'fee-journal');
process.env.CUSTODY_JOURNAL_DIR=path.join(journalRoot,'custody-journal');
const assert=(x,m)=>{if(!x)throw Error(m)};
const record=(k,data)=>{
 console.log(k+'='+JSON.stringify(data));
 fs.writeFileSync(path.join(qa,k.toLowerCase()+'.json'),JSON.stringify(data,null,2),{mode:0o600});
};
async function getUnits(conn,owner){
 const accounts=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(USDC)},'finalized');
 return accounts.value.reduce((a,b)=>a+BigInt(b.account.data.parsed.info.tokenAmount.amount),0n);
}
function unitsToDecimal(units){
 return (units/ONE_MILLION).toString()+'.'+(units%ONE_MILLION).toString().padStart(6,'0');
}
function allowQuote(direction,amount){
 return async q=>{
  assert(q.direction===direction&&q.amount===amount,'WRONG_QUOTE_DIRECTION_OR_SIZE');
  assert(q.platformFeeBps===50,'UNEXPECTED_PLATFORM_FEE');
  assert(q.platformFeeRecipient===PAYEE,'UNEXPECTED_FEE_DESTINATION');
  assert(q.submissionTransport==='standard','UNREQUESTED_JITO_SPEND');
  assert(q.executableQuoteAvailable===true,'UNPRICED_DIRECT_ROUTE_NOT_AUTHORIZED');
  assert(['jupiter-order','jupiter-build','raydium-direct'].includes(q.selectedVenue),
   'UNEXPECTED_SPOT_VENUE');
  const f=BigInt(q.estimatedPlatformFeeLamports);
  assert(f>=0n&&f<=25000n,'TRADE_PLATFORM_FEE_ABOVE_BOUND');
  const n=BigInt(q.estimatedRouteFeeLamports);
  assert(n>=0n&&n<=200000n,'TRADE_NETWORK_FEE_ABOVE_BOUND');
  record('UNIFIED_SPOT_APPROVED_'+direction.toUpperCase(),{
   venue:q.selectedVenue,router:q.selectedRouter,direction,
   amount,estimatedOutputBaseUnits:q.estimatedOutputBaseUnits,
   estimatedNetworkFeeLamports:q.estimatedRouteFeeLamports,
   estimatedPlatformFeeLamports:q.estimatedPlatformFeeLamports,
   feeRecipient:q.platformFeeRecipient
  });
  return true;
 };
}
async function main(){
 assert(process.env.UNIFIED_SPOT_MAINNET_AUTHORIZED==='ONE_MINIMUM_SIZE_BUY_SELL',
  'FUNDED_SPOT_NOT_AUTHORIZED');
 assert(process.env.DRY_RUN==='false','FUNDED_SPOT_DISABLED');
 assert(!process.env.JITO_ENABLED||process.env.JITO_ENABLED==='false',
  'JITO_TIP_NOT_APPROVED');
 const buf=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 assert(buf.length===64,'TEST_ENV_WALLET_SECRET_UNAVAILABLE');
 const owner=Keypair.fromSecretKey(new Uint8Array(buf));buf.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 assert(owner.publicKey.toBase58()===OWNER,'QA_WALLET_MISMATCH');
 const file=path.join(qa,'signer.json');
 fs.writeFileSync(file,JSON.stringify(Array.from(owner.secretKey)),{mode:0o600});
 try{
  const connection=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
  const [balanceBefore,tokenBefore]=await Promise.all([
   connection.getBalance(owner.publicKey,'finalized'),getUnits(connection,owner.publicKey)
  ]);
  assert(balanceBefore>=24000000,'MINIMUM_0_024_SOL_WALLET_RESERVE_REQUIRED');
  record('UNIFIED_SPOT_STARTING_ONCHAIN',{
   wallet:OWNER,balanceLamports:balanceBefore,existingUsdcUnits:tokenBefore.toString(),
   buyLamports:1000000
  });
  const bought=await runAuthorizedOneShotSpotTrade({
   walletFile:file,tokenMint:USDC,direction:'buy',amount:'0.001',
   delivery:'standard',approve:allowQuote('buy','0.001')
  });
  assert(bought?.signature,'UNIFIED_SPOT_BUY_NO_FINALIZED_RECEIPT');
  record('UNIFIED_SPOT_MAINNET_BUY_PASS',{
   signature:bought.signature,slot:bought.slot,
   venue:bought.venue,router:bought.router,
   platformFeeSignature:bought.platformFee?.signature,
   platformFeeLamports:bought.platformFee?.feeLamports
  });
  const tokenAfterBuy=await getUnits(connection,owner.publicKey);
  const acquired=tokenAfterBuy-tokenBefore;
  assert(acquired>0n,'NO_USDC_RECEIVED_AFTER_FIRST_TRADE');
  const selling=unitsToDecimal(acquired);
  record('UNIFIED_SPOT_SELL_INTENT',{usdcUnits:acquired.toString(),amount:selling});
  const sold=await runAuthorizedOneShotSpotTrade({
   walletFile:file,tokenMint:USDC,direction:'sell',amount:selling,
   delivery:'standard',approve:allowQuote('sell',selling)
  });
  assert(sold?.signature,'UNIFIED_SPOT_SELL_NO_FINALIZED_RECEIPT');
  const [balanceFinal,tokenAfterSell]=await Promise.all([
   connection.getBalance(owner.publicKey,'finalized'),getUnits(connection,owner.publicKey)
  ]);
  assert(tokenAfterSell<=tokenBefore,'PURCHASED_USDC_STILL_HELD_AFTER_SALE');
  record('UNIFIED_SPOT_REAL_MAINNET_ROUND_TRIP_PASS',{
   wallet:OWNER,buySignature:bought.signature,sellSignature:sold.signature,
   buyVenue:bought.venue,sellVenue:sold.venue,
   usdcUnitsBoughtAndSold:acquired.toString(),
   initialUsdcUnits:tokenBefore.toString(),finalUsdcUnits:tokenAfterSell.toString(),
   balanceBeforeLamports:balanceBefore,balanceAfterLamports:balanceFinal,
   netSpendLamports:balanceBefore-balanceFinal,
   buyPlatformFeeSignature:bought.platformFee?.signature,
   sellPlatformFeeSignature:sold.platformFee?.signature,
   originalTransactionsExactlyOnce:true
  });
 }finally{
  try{fs.unlinkSync(file)}catch{}
 }
}
main().catch(e=>{
 console.error('UNIFIED_SPOT_REAL_ONE_SHOT_ERROR='+String(e.stack||e).slice(0,1800));
 process.exitCode=1;
});

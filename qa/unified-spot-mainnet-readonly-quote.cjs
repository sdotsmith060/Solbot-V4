'use strict';
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,PublicKey}=req('@solana/web3.js');
const {prepareUnifiedSpotPlan}=require(path.join(process.cwd(),'bot/src/unifiedSpotRouter.ts'));
const wallet='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const usdc='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
(async()=>{
if(process.env.DRY_RUN!=='true')throw Error('SPOT_ROUTE_PREFLIGHT_NO_BROADCAST');
if(process.env.SOLBOT_TEST_KEYPAIR_B64)throw Error('SPOT_ROUTE_NO_SIGNER_ALLOWED');
const conn=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
const [balance,token,usdcAccounts]=await Promise.all([
 conn.getBalance(new PublicKey(wallet),'confirmed'),
 conn.getParsedAccountInfo(new PublicKey(usdc),'confirmed'),
 conn.getParsedTokenAccountsByOwner(new PublicKey(wallet),{mint:new PublicKey(usdc)},'confirmed')
]);
const usdcUnits=usdcAccounts.value.reduce((total,item)=>{
 const raw=item.account.data.parsed.info.tokenAmount.amount;
 return total+BigInt(raw);
},0n);
if(!token.value||!('parsed' in token.value.data)||token.value.data.parsed.info.decimals!==6)
 throw Error('USDC_MAINNET_MINT_NOT_VERIFIED');
console.log('UNIFIED_SPOT_MAINNET_READONLY_WALLET='+JSON.stringify({
 wallet,balanceLamports:balance,tokenMint:usdc,tokenDecimals:6,
 nativeInputLamports:1_000_000,usdcBalanceUnits:usdcUnits.toString(),noBroadcast:true
}));
const intents=[
 {direction:'buy',input:'1000000',decimals:9,delivery:'standard'},
 {direction:'sell',input:'50000',decimals:6,delivery:'standard'},
 {direction:'buy',input:'1000000',decimals:9,delivery:'jito'},
 {direction:'sell',input:'50000',decimals:6,delivery:'jito'}
];
for(const i of intents){
 if(i.direction==='sell'&&usdcUnits<BigInt(i.input)){
  console.log('UNIFIED_SPOT_UNFUNDED_SELL_PREFLIGHT_SKIP='+JSON.stringify({
   direction:i.direction,delivery:i.delivery,usdcBalanceUnits:usdcUnits.toString(),
   requestedSellUnits:i.input,reason:'SELL_REQUIRES_REAL_OWNER_TOKEN_INVENTORY',
   noBroadcast:true
  }));
  continue;
 }
 try{
  const p=await prepareUnifiedSpotPlan({
    owner:wallet,direction:i.direction,tokenMint:usdc,
    inputAmountBaseUnits:i.input,tokenDecimals:i.decimals
  },conn,{},i.delivery);
  let details={direction:i.direction,delivery:i.delivery,kind:p.kind,
   routeAvailable:true,observedAtMs:p.checkedAt,noBroadcast:true};
  if(p.kind==='executable-quote')details={
   ...details,venue:p.forward.selection.venue,
   router:p.forward.selection.router,executableQuote:true,
   estimatedOutputBaseUnits:p.estimatedOutputBaseUnits,
   estimatedNetworkFeeLamports:p.estimatedNetworkFeeLamports,
   estimatedPlatformFeeLamports:p.estimatedPlatformFeeLamports,
   comparedVenues:p.comparedVenues
  };
  else if(p.kind==='jito-build')details={
   ...details,venue:p.selectedVenue,router:'metis',jitoTipLamports:p.tipLamports,
   estimatedOutputBaseUnits:p.estimatedOutputBaseUnits,
   estimatedNetworkFeeLamports:p.estimatedNetworkFeeLamports,
   estimatedPlatformFeeLamports:p.estimatedPlatformFeeLamports,
   executableQuote:true
  };
  else if(p.kind==='direct-fallback')details={
   ...details,venue:p.direct.venue,poolId:p.direct.pool.poolId,
   executableQuote:false,
   estimatedPlatformFeeLamports:p.estimatedPlatformFeeLamports
  };
  console.log('UNIFIED_SPOT_LIVE_READONLY_ROUTE_AVAILABLE='+JSON.stringify(details));
 }catch(e){
  console.log('UNIFIED_SPOT_LIVE_READONLY_ROUTE_ERROR='+JSON.stringify({
   direction:i.direction,delivery:i.delivery,
   error:String(e.stack||e).slice(0,1100),noBroadcast:true
  }));
  if(i.delivery==='standard')process.exitCode=1;
 }
}
})().catch(e=>{console.error('UNIFIED_SPOT_ROUTE_PREFLIGHT_FAILED='+String(e.stack||e).slice(0,1300));process.exitCode=1});

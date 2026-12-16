'use strict';
/** Production-source AMM V4 wallet quote using live mainnet RPC. No signing or tx. */
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,PublicKey}=req('@solana/web3.js');
const {quoteAmmV4WalletBudget}=require(path.join(process.cwd(),'bot/src/launch/ammV4PoolCostQuote.ts'));
const wallet='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const sol=n=>Number(n)/1e9;
async function main(){
 const connection=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const configurations=[
  {label:'technical_minimum',liquiditySol:0.001,buyerCount:1,buyerSol:0.001,separateTransferLamports:1000},
  {label:'small_buffered_test',liquiditySol:0.01,buyerCount:1,buyerSol:0.001,separateTransferLamports:100000}
 ];
 for (const input of configurations){
  const q=await quoteAmmV4WalletBudget(connection,new PublicKey(wallet),input);
  const serialized=Object.fromEntries(Object.entries(q).map(([k,v])=>[k,typeof v==='bigint'?v.toString():v]));
  console.log('AMMV4_LIVE_MAINNET_QUOTE='+JSON.stringify({
    label:input.label,input,
    requiredSol:sol(q.requiredLamports),
    currentBalanceSol:sol(q.availableLamports),
    additionalSolNeeded:sol(q.requiredLamports>q.availableLamports?q.requiredLamports-q.availableLamports:0n),
    breakdownLamports:serialized,noBroadcast:true
  }));
 }
}
main().catch(e=>{console.error('AMMV4_COST_PREFLIGHT_FAILED='+(e.stack||e).slice(0,1500));process.exitCode=1;});

'use strict';
const path=require('node:path'),{createRequire}=require('node:module');
const bot=path.join(process.cwd(),'bot'),req=createRequire(path.join(bot,'src/package.json'));
process.env.TS_NODE_PROJECT=path.join(bot,'src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection}=req('@solana/web3.js');
const {classifyCopySignal,planCopyIntent}=require(path.join(bot,'src/automation/copySignal.ts'));
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const pairs=[
 ['buy','2SbhBAMhay3wgHcE33kaUL1jib4eqXyTW565htDWG5WXkS1AfP3R8kkYqcCgdETygyGuygMe36MPBWLSwMXPmyKJ'],
 ['sell','345ytVUGDucdyzcPP83KEECe99M3kQKZtw48AEGiCuxQUatdwNxLxdq6rCCPYpAyLxKpXHovaHn4qusvFh1rgTUS']];
(async()=>{
 const conn=new Connection(process.env.RPC_URL,'confirmed');
 for(const [direction,signature] of pairs){
  const tx=await conn.getParsedTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
  if(!tx?.blockTime||tx.meta?.err||tx.transaction.signatures[0]!==signature)throw Error('ORIGINAL_TX_UNAVAILABLE');
  const when=tx.blockTime*1000+1000;
  const signal=classifyCopySignal(tx,owner,when);
  if(!signal||signal.direction!==direction||signal.mint!==mint)throw Error('REAL_SIGNAL_NOT_CLASSIFIED_'+direction);
  const planned=planCopyIntent(signal,60326n,{maxBuyLamports:1000000n,maxSignalAgeMs:15000},when+500);
  if(planned.direction!==direction||planned.mint!==mint||
    direction==='buy'&&planned.inputAmountBaseUnits!=='1000000'||
    direction==='sell'&&planned.inputAmountBaseUnits!=='60326')
   throw Error('REAL_SIGNAL_PLAN_INVALID_'+direction);
  console.log('REAL_COPY_SIGNAL_REPLAY_PASS='+JSON.stringify({direction,signature,slot:signal.slot,
   sourceSolDeltaLamports:signal.sourceSolDeltaLamports,
   sourceInputLamports:signal.sourceInputLamports||null,
   tokenDelta:signal.sourceTokenDelta,plannedInput:planned.inputAmountBaseUnits}));
 }
})().catch(e=>{console.error('REAL_COPY_SIGNAL_REPLAY_STOP='+String(e.message||e).slice(0,180));process.exitCode=1});

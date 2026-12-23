import {warmPumpState} from '../src/pump-route.mjs';
import {mintInfo} from '../src/rpc-cache.mjs';
import {PublicKey} from '@solana/web3.js';
import {Connection} from '@solana/web3.js';
import {buildPumpOrder as oldBuild} from '../src/pump-route-old.mjs';
import {buildPumpOrder as newBuild} from '../src/pump-route.mjs';
import {authorizeSwap} from '../src/authorize.mjs';
import {WSOL} from '../src/config.mjs';
import {performance} from 'node:perf_hooks';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs',mint='5rU7dA3R5vZJ2gvpBzJdBrAxfNNQYa9FvMELzqcupump',pool='6cX7JLENjpFAFUvBfzzFtMxrrqmjTEipvtmKvTRTurvD';
const params={owner,inputMint:WSOL,outputMint:mint,amount:'1000000',slippageBps:3000,pool};
async function measure(build){
 const c=new Connection(process.env.RPC_URL,'confirmed');
 let warmMs=0;if(build===newBuild){const w=performance.now();await warmPumpState(c,mint,owner,pool);warmMs=performance.now()-w}
 const t=performance.now();
 if(build===newBuild)void mintInfo(c,new PublicKey(mint)).catch(()=>{});
 const order=await build(c,params,50000),b=performance.now();
 await authorizeSwap(c,order,{owner,inputMint:WSOL,outputMint:mint,amount:params.amount,slippageBps:3000,staticNative:true,directPool:pool,directKind:'pump',maxOverheadLamports:'3000000'});
 return {warmMs:+warmMs.toFixed(1),buildMs:+(b-t).toFixed(1),validationMs:+(performance.now()-b).toFixed(1),totalMs:+(performance.now()-t).toFixed(1)};
}
const samples=[];
for(let i=0;i<5;i++){
 try{let old,newer;if(i%2){newer=await measure(newBuild);old=await measure(oldBuild)}else{old=await measure(oldBuild);newer=await measure(newBuild)}samples.push({old,newer})}
 catch(e){console.log('SAMPLE_ERROR='+e.name)}
}
console.log('PREP_COMPARE='+JSON.stringify({samples,broadcasts:0,scope:'real RPC build and static validation; no signing or submission'}));process.exit(0);

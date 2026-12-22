import {Connection,PublicKey} from '@solana/web3.js';
import {canonicalPumpPoolPda,OnlinePumpAmmSdk} from '@pump-fun/pump-swap-sdk';
import {performance} from 'node:perf_hooks';
import {pumpState,clearPumpStates} from '../src/pump-state-cache.mjs';
import {WSOL} from '../src/config.mjs';
const c=new Connection(process.env.RPC_URL,'confirmed');
const owner=new PublicKey('DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs');
const sig='5erqsrt5WLU7yZrCfrvJvNvsxJZBsQv26TP54M9WqYyq8V9TAzehEyBP98GTCwtGBjXgskBqgHztE9oiorEkojg9';
const tx=await c.getParsedTransaction(sig,{maxSupportedTransactionVersion:0});
const mint=tx?.meta?.postTokenBalances?.find(b=>b.owner===owner.toBase58()&&b.mint!==WSOL)?.mint;
if(!mint)throw Error('Historical buy mint unavailable');
const pool=canonicalPumpPoolPda(new PublicKey(mint),new PublicKey(WSOL));
const ms=async f=>{let t=performance.now();await f();return +(performance.now()-t).toFixed(3)};
const samples=[];
try{
 for(let i=0;i<5;i++){
  const cold=await ms(()=>new OnlinePumpAmmSdk(c).swapSolanaState(pool,owner));
  const prewarm=await ms(()=>pumpState(c,pool,owner));
  const warm=await ms(()=>pumpState(c,pool,owner));
  samples.push({cold,prewarm,warm});clearPumpStates(c);
 }
 console.log('WARM_BENCH='+JSON.stringify({mint,pool:pool.toBase58(),samples,broadcasts:0,scope:'RPC state retrieval; warm immediate cache hit, excludes prewarm cost'}));
}finally{clearPumpStates(c)}

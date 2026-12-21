import {Connection,PublicKey} from '@solana/web3.js';
import {performance} from 'node:perf_hooks';
import {PUMPSWAP} from '../src/config.mjs';
import {fetchRawReceipt,fetchCopyReceipt} from '../src/rpc-receipt.mjs';
import {classifyWalletSwap} from '../src/copy.mjs';
const rpc=process.env.RPC_URL,c=new Connection(rpc,'confirmed'),samples=[];
const wait=n=>new Promise(r=>setTimeout(r,n)),clock=()=>performance.now();
async function baseline(sig){for(let n=0;n<4;n++){const tx=await fetchRawReceipt(rpc,sig);if(tx)return tx;await wait(250*(n+1))}return null}
for(const s of await c.getSignaturesForAddress(new PublicKey(PUMPSWAP),{limit:30},'confirmed')){
 if(s.err||samples.length>=10)continue;
 await wait(500);
 try{
  let t=clock();const tx=await fetchRawReceipt(rpc,s.signature);if(!tx)continue;
  const source=tx.transaction.message.accountKeys[0],signal=classifyWalletSwap(tx,source,tx.blockTime*1000+1000,120000);
  if(!signal)continue;
  const a=clock();await baseline(s.signature);const b=clock();await fetchCopyReceipt(rpc,s.signature);const d=clock();
  samples.push({baselineMs:+(b-a).toFixed(1),candidateMs:+(d-b).toFixed(1)});
 }catch{}
}
const percentile=(key,p)=>{const x=samples.map(s=>s[key]).sort((a,b)=>a-b);return x.length?x[Math.min(x.length-1,Math.floor(x.length*p))]:null};
console.log('COPY_BENCH='+JSON.stringify({samples:samples.length,baselineP50:percentile('baselineMs',.5),baselineP95:percentile('baselineMs',.95),candidateP50:percentile('candidateMs',.5),candidateP95:percentile('candidateMs',.95),detail:samples,broadcasts:0,limitation:'confirmed historical receipt reads; excludes landing and feed arrival'}));

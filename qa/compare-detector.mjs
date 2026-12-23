import {Connection,PublicKey} from '@solana/web3.js';
import {PUMPSWAP} from '../src/config.mjs';
import {fetchCopyReceipt} from '../src/rpc-receipt.mjs';
import {performance} from 'node:perf_hooks';
const url=process.env.RPC_URL,c=new Connection(url,'confirmed'),samples=[];
async function compare(sig,kind){
 const measure=async options=>{const t=performance.now();const r=await fetchCopyReceipt(url,sig,options).catch(()=>null);return {ms:+(performance.now()-t).toFixed(1),ok:!!r}};
 const oldOpt={},newOpt={hedgeMs:0,retryDelays:[15,30,60],requestTimeoutMs:1200};
 let old,newer;if(samples.length%2){newer=await measure(newOpt);old=await measure(oldOpt)}else{old=await measure(oldOpt);newer=await measure(newOpt)}
 samples.push({sig,kind,old,newer});
}
let busy=false;
const sub=c.onLogs(new PublicKey(PUMPSWAP),async log=>{
 if(log.err||busy||samples.length>=5||!log.logs?.some(x=>/Instruction: CreatePool\b/i.test(x)))return;
 busy=true;try{await compare(log.signature,'live-create-pool')}finally{busy=false}
},'confirmed');
await new Promise(r=>setTimeout(r,60000));await c.removeOnLogsListener(sub);
while(busy)await new Promise(r=>setTimeout(r,100));
if(!samples.length){
 const sigs=await c.getSignaturesForAddress(new PublicKey(PUMPSWAP),{limit:12},'confirmed');
 for(const s of sigs.filter(x=>!x.err).slice(0,5))await compare(s.signature,'historical-receipt');
}
console.log('DETECT_COMPARE='+JSON.stringify({samples,broadcasts:0}));process.exit(0);

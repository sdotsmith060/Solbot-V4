import {Connection,PublicKey} from '@solana/web3.js';
import {performance} from 'node:perf_hooks';
import {PUMP,PUMPSWAP,CPMM,LAUNCHLAB,WSOL} from '../src/config.mjs';
import {DBC,DAMM2,DAMM1,AMMV4,CLMM,ORCA,DLMM} from '../src/venues.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
import {classifyWalletSwap} from '../src/copy.mjs';
import {canonicalPumpPool} from '../src/detectors.mjs';
import {buildPumpOrder} from '../src/pump-route.mjs';
import {buildPumpCurveOrder} from '../src/pump-curve-route.mjs';
import {buildRaydiumOrder} from '../src/raydium-route.mjs';
import {buildAmmv4Order} from '../src/ammv4-route.mjs';
import {buildMeteoraOrder} from '../src/meteora-route.mjs';
import {buildDlmmOrder} from '../src/dlmm-route.mjs';
import {authorizeSwap} from '../src/authorize.mjs';
const rpc=process.env.RPC_URL;if(!rpc)throw Error('RPC missing');
const c=new Connection(rpc,'confirmed'),owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const sleep=n=>new Promise(r=>setTimeout(r,n)),now=()=>performance.now();
const targets=[
 ['curve',PUMP,buildPumpCurveOrder],['pumpswap',PUMPSWAP,buildPumpOrder],
 ['cpmm',CPMM,buildRaydiumOrder],['ammv4',AMMV4,buildAmmv4Order],
 ['dbc',DBC,(c,p,f)=>buildMeteoraOrder(c,'dbc',p,f)],
 ['damm2',DAMM2,(c,p,f)=>buildMeteoraOrder(c,'damm2',p,f)],['dlmm',DLMM,buildDlmmOrder],
 ['launchlab',LAUNCHLAB],['clmm',CLMM],['damm1',DAMM1],['orca',ORCA]
];
const out=[];
for(const [kind,program,builder] of targets){
 let result={kind,attempts:[],errors:{}};const err=e=>{let k=String(e.message||e).replace(/https?:\/\/\S+/g,'[redacted]').slice(0,85);result.errors[k]=(result.errors[k]||0)+1};
 try{
  let t=now();const sigs=await c.getSignaturesForAddress(new PublicKey(program),{limit:30},'confirmed');result.discoveryMs=+(now()-t).toFixed(1);
  const seen=new Set();
  for(const sig of sigs){
   if(sig.err||result.attempts.length>=3)continue;
   await sleep(250);
   try{
    const tx=await fetchRawReceipt(rpc,sig.signature);const source=tx?.transaction?.message?.accountKeys?.[0];
    if(!source||!tx.blockTime)continue;
    const s=classifyWalletSwap(tx,source,tx.blockTime*1000+1000,120000);
    if(!s||s.direction!=='buy'||seen.has(s.mint))continue;
    if(builder&&s.nativeVenue!==kind)continue;
    if(!builder&&!s.venues?.some(v=>v.toLowerCase().includes(({launchlab:'launchlab',clmm:'clmm',damm1:'damm v1',orca:'orca'})[kind])))continue;
    seen.add(s.mint);
    const pool=kind==='pumpswap'?canonicalPumpPool(s.mint).pool:kind==='curve'?undefined:s.pool;
    const p={inputMint:WSOL,outputMint:s.mint,amount:'100000',owner,slippageBps:1500,pool};
    if(!builder){result.attempts.push({mint:s.mint,source:sig.signature,state:'venue-found-no-native-builder'});continue}
    t=now();const order=await builder(c,p,50000);const built=now();
    const directKind=kind==='cpmm'?'raydium':kind==='pumpswap'?'pump':kind;
    await authorizeSwap(c,order,{...p,directPool:order.pool,directKind,directAccounts:order.directAccounts,maxOverheadLamports:'5000000'});
    result.attempts.push({mint:s.mint,pool:order.pool,source:sig.signature,buildMs:+(built-t).toFixed(1),authorizedMs:+(now()-built).toFixed(1),totalMs:+(now()-t).toFixed(1),state:'unsigned-simulation-pass'});
   }catch(e){err(e)}
  }
 }catch(e){err(e)}
 out.push(result);console.log('VENUE_BENCH='+JSON.stringify(result));
}
console.log('BENCH_DONE='+JSON.stringify({venues:out.length,passed:out.filter(x=>x.attempts.some(a=>a.state==='unsigned-simulation-pass')).map(x=>x.kind),broadcasts:0}));

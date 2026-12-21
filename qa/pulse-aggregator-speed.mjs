import {Connection,PublicKey} from '@solana/web3.js';
import {performance} from 'node:perf_hooks';
import {PUMP,PUMPSWAP,CPMM,LAUNCHLAB,WSOL} from '../src/config.mjs';
import {DBC,DAMM1,DAMM2,AMMV4,CLMM,ORCA,DLMM} from '../src/venues.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
const rpc=process.env.RPC_URL,c=new Connection(rpc,'confirmed'),owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const delay=n=>new Promise(r=>setTimeout(r,n)),now=()=>performance.now();
const targets=[['Pump.fun',PUMP],['PumpSwap',PUMPSWAP],['Raydium CPMM',CPMM],['Raydium AMM V4',AMMV4],['Raydium CLMM',CLMM],['Raydium Launchlab',LAUNCHLAB],['Meteora DBC',DBC],['Meteora DAMM V1',DAMM1],['Meteora DAMM V2',DAMM2],['Meteora DLMM',DLMM],['Orca V2',ORCA]];
for(const [label,program] of targets){
 let result={label,quotes:[],errors:{}};const fail=e=>{const k=String(e.message||e).replace(/https?:\/\/\S+/g,'[redacted]').slice(0,90);result.errors[k]=(result.errors[k]||0)+1};
 try{
  const sigs=await c.getSignaturesForAddress(new PublicKey(program),{limit:20},'confirmed'),mints=new Set();
  for(const s of sigs){
   if(s.err||result.quotes.length>=2||mints.size>=4)continue;
   await delay(500);
   try{
    const tx=await fetchRawReceipt(rpc,s.signature);if(!tx?.meta||tx.meta.err)continue;
    const rows=[...(tx.meta.preTokenBalances||[]),...(tx.meta.postTokenBalances||[])];
    for(const mint of new Set(rows.map(x=>x.mint).filter(x=>x&&x!==WSOL))){
     if(mints.has(mint)||mints.size>=4)continue;mints.add(mint);
     const u=new URL('https://api.jup.ag/swap/v2/build');
     for(const [k,v] of Object.entries({inputMint:WSOL,outputMint:mint,amount:'100000',taker:owner,slippageBps:'1500',transactionVersion:'0',mode:'fast',dexes:label}))u.searchParams.set(k,v);
     await delay(1600);const t=now(),r=await fetch(u,{signal:AbortSignal.timeout(12000)}),b=await r.json();
     if(!r.ok||!b.routePlan?.length||b.routePlan.some(x=>x.swapInfo?.label!==label)||!b.swapInstruction)throw Error('No exact build '+r.status+' '+String(b.errorCode||b.error||''));
     result.quotes.push({mint,ms:+(now()-t).toFixed(1),out:b.outAmount,route:label});
    }
   }catch(e){fail(e)}
  }
 }catch(e){fail(e)}
 console.log('AGG_BENCH='+JSON.stringify(result));
}
for(const router of ['metis','jupiterz','dflow','okx']){
 let result={router,quotes:[]};for(const [a,b,n] of [[WSOL,'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','1000000'],['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',WSOL,'100000']]){
  try{
   const u=new URL('https://api.jup.ag/swap/v2/order');
   for(const [k,v] of Object.entries({inputMint:a,outputMint:b,amount:n,taker:owner,maxSupportedTransactionVersion:'0',excludeRouters:['metis','jupiterz','dflow','okx'].filter(x=>x!==router).join(',')}))u.searchParams.set(k,v);
   const t=now(),r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();
   result.quotes.push({direction:a===WSOL?'buy':'sell',ms:+(now()-t).toFixed(1),router:j.router,executable:!!j.transaction,errorCode:j.errorCode??null,http:r.status});
  }catch(e){result.quotes.push({error:String(e.message).slice(0,80)})}
 }
 console.log('ROUTER_BENCH='+JSON.stringify(result));
}

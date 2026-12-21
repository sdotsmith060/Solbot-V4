import {extractSignals} from '../src/detectors.mjs';
import {Connection,PublicKey} from '@solana/web3.js';
import {LAUNCHLAB,WSOL} from '../src/config.mjs';
import {isSwapInstruction} from '../src/venues.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
import bs58 from 'bs58';
const conn=new Connection(process.env.RPC_URL,'confirmed'),owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const delay=ms=>new Promise(r=>setTimeout(r,ms)),seen=new Set(),errors={};let scanned=0,swaps=0,migration=0;
const sigs=await conn.getSignaturesForAddress(new PublicKey(LAUNCHLAB),{limit:100},'confirmed');
for(const h of sigs){if(h.err)continue;await delay(400);try{
 const tx=await fetchRawReceipt(process.env.RPC_URL,h.signature);if(!tx?.meta||tx.meta.err)continue;scanned++;const signals=extractSignals(tx).filter(s=>s.kind==='migration'&&s.venue==='launchlab');if(signals.length)console.log('PULSE_LAUNCH_MIGRATION='+JSON.stringify(signals));
 const keys=[...tx.transaction.message.accountKeys,...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])];
 const ixs=[...tx.transaction.message.instructions,...(tx.meta.innerInstructions||[]).flatMap(x=>x.instructions||[])];
 const ix=ixs.filter(i=>keys[i.programIdIndex]===LAUNCHLAB);
 if(!ix.some(i=>isSwapInstruction(LAUNCHLAB,bs58.decode(i.data)))){migration++;continue}swaps++;
 for(const mint of new Set([...(tx.meta.preTokenBalances||[]),...(tx.meta.postTokenBalances||[])].map(x=>x.mint).filter(m=>m!==WSOL))){
  if(seen.has(mint))continue;seen.add(mint);
  try{const u=new URL('https://api.jup.ag/swap/v2/build');for(const [k,v] of Object.entries({inputMint:WSOL,outputMint:mint,amount:'100000',taker:owner,slippageBps:'1500',transactionVersion:'0',mode:'fast',dexes:'Raydium Launchlab'}))u.searchParams.set(k,v);
   const res=await fetch(u);const b=await res.json();if(!res.ok||!b.routePlan?.length||b.routePlan.some(x=>x.swapInfo?.label!=='Raydium Launchlab'))throw Error('No exact venue quote '+res.status+' '+(b.errorCode||b.error||''));
   console.log('PULSE_LAUNCH_CANDIDATE='+JSON.stringify({mint,signature:h.signature,out:b.outAmount,route:b.routePlan.map(x=>x.swapInfo.label)}));
  }catch(e){let k=e.message.slice(0,80);errors[k]=(errors[k]||0)+1}
 }
}catch(e){let k=e.message.slice(0,80);errors[k]=(errors[k]||0)+1}}
console.log('PULSE_LAUNCH_SCAN='+JSON.stringify({scanned,swaps,other:migration,mints:seen.size,errors}));

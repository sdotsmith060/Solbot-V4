'use strict';
const {createHash}=require('node:crypto');
const {BUDGET}=require('./publicnode-fixed-input-policy.cjs');
const PUMP='6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',SOL='So11111111111111111111111111111111111111112',CREATE=createHash('sha256').update('global:create_v2').digest().subarray(0,8);
const ALPH='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decode58(s){if(typeof s!=='string'||s.length>65536)throw Error('BASE58');let n=0n;for(const c of s){const v=ALPH.indexOf(c);if(v<0)throw Error('BASE58');n=n*58n+BigInt(v)}let h=n.toString(16);if(h.length%2)h='0'+h;return Buffer.concat([Buffer.alloc(s.match(/^1*/)[0].length),n===0n?Buffer.alloc(0):Buffer.from(h,'hex')])}
function launchProof(e,tx){
 try{
  if(e.kind!=='launch'||tx.slot!==e.slot||tx.meta?.err!==null||!tx.transaction?.signatures?.includes(e.signature))return false;
  const m=tx.transaction.message,keys=[...m.accountKeys,...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])];
  const ixs=[...m.instructions,...(tx.meta.innerInstructions||[]).flatMap(x=>x.instructions||[])];
  return ixs.some(i=>{const a=i.accounts;if(keys[i.programIdIndex]!==PUMP||!Array.isArray(a)||a.length<16||!decode58(i.data).subarray(0,8).equals(CREATE))return false;return keys[a[0]]===e.mint&&keys[a[2]]===e.curve&&keys[a[5]]===e.wallet&&keys[a[7]]==='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'&&(a.length===16||keys[a[16]]===SOL)});
 }catch{return false}
}
const ceil=(a,b)=>(a+b-1n)/b;
function priority(rate,units=400000n){rate=BigInt(rate);if(rate<0n)throw Error('BAD_PRIORITY');return ceil(rate*units,1000000n)}
function floor(q){q=BigInt(q);if(q<=0n)throw Error('BAD_QUOTE');return ceil(q*9900n,10000n)}
function model({proceeds,entryFee,exitFee,entryPriority,exitPriority,rent=0n}){
 const p=BigInt(proceeds),ef=BigInt(entryFee),xf=BigInt(exitFee),ep=BigInt(entryPriority),xp=BigInt(exitPriority),rr=BigInt(rent);
 if([p,ef,xf,ep,xp,rr].some(x=>x<0n))throw Error('NEGATIVE_COST');
 // Application fee is explicitly a 0.5%-each-leg modeled assumption.
 const appEntry=ceil(BUDGET*50n,10000n),appExit=ceil(p*50n,10000n);
 const network=ef+xf+ep+xp,net=p-BUDGET-network-appEntry-appExit;
 return {proceeds:p.toString(),networkFees:network.toString(),applicationFees:(appEntry+appExit).toString(),net:net.toString(),cashNet:(net-rr).toString(),rentLocked:rr.toString()};
}
function summarize(rows,expected=50){
 const unique=new Set(rows.map(r=>r.event?.mint)).size,verified=rows.filter(r=>r.source?.ok&&r.source?.launchVerified).length;
 const entered=rows.filter(r=>r.source?.ok&&r.source?.launchVerified&&r.optimized?.status==='SIMULATION_PASS'&&r.optimized?.paper?.entryAccepted);
 const valued=entered.filter(r=>r.optimized.paper.mark?.status==='SHADOW_QUOTE'&&r.optimized.paper.mark?.model);
 const vals=valued.map(r=>BigInt(r.optimized.paper.mark.model.net));
 const sum=vals.reduce((a,b)=>a+b,0n),cash=valued.reduce((a,r)=>a+BigInt(r.optimized.paper.mark.model.cashNet),0n);
 const wins=vals.filter(x=>x>0n).length,losses=vals.filter(x=>x<0n).length;
 const missing=entered.length-valued.length,unverified=rows.length-verified;
 // Missing exit valuations are not silently dropped. Charge a conservative
 // full-budget loss in a stress total, which is not an estimate of realized P&L.
 const missingLoss=entered.filter(r=>!valued.includes(r)).reduce((a,r)=>{const p=r.optimized.paper,e=p.entryCosts;return a+BUDGET+5000n+BigInt(e?.base??5000)+BigInt(e?.priority??0)+5000n},0n);
 let equity=0n,peak=0n,drawdown=0n;for(const r of rows){if(!entered.includes(r))continue;const v=r.optimized.paper.mark?.model?.net;equity+=v==null?-BUDGET:BigInt(v);if(equity>peak)peak=equity;if(peak-equity>drawdown)drawdown=peak-equity}
 return {expected,observed:rows.length,unique,verified,unverified,entryPass:entered.length,entryMiss:verified-entered.length,exitValued:valued.length,exitUnpriced:missing,wins,losses,breakEven:vals.length-wins-losses,netValuedLamports:sum.toString(),cashNetValuedLamports:cash.toString(),conservativeMissingExitNetLamports:(sum-missingLoss).toString(),drawdownInSampleOrderLamports:drawdown.toString(),complete:rows.length===expected&&unique===expected&&verified===expected,allEntriesValued:missing===0,positivePaperSample:rows.length===expected&&unique===expected&&verified===expected&&missing===0&&valued.length>0&&sum>0n,realizedProfitProven:false};
}
module.exports={launchProof,priority,floor,model,summarize};

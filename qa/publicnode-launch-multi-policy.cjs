'use strict';
const {summarize}=require('./publicnode-launch-paper-policy.cjs');
const HORIZONS=Object.freeze([5,10,15,30,60,120]);
function summarizeMulti(rows,limit=50){
 const horizons={};
 for(const seconds of HORIZONS){
   const copy=rows.map(r=>{
     const p=r.optimized?.paper;
     return p?{...r,optimized:{...r.optimized,paper:{...p,mark:p.marks?.[String(seconds)]}}}:r;
   });
   horizons[String(seconds)]=summarize(copy,limit);
 }
 const accepted=rows.filter(r=>r.source?.ok&&r.source?.launchVerified&&r.optimized?.status==='SIMULATION_PASS'&&r.optimized?.paper?.entryAccepted);
 const withAll=accepted.filter(r=>HORIZONS.every(s=>r.optimized.paper.marks?.[String(s)]?.status==='SHADOW_QUOTE'&&r.optimized.paper.marks[String(s)].model));
 const paired={};for(const sec of HORIZONS){const v=withAll.map(r=>BigInt(r.optimized.paper.marks[String(sec)].model.net));paired[String(sec)]={n:v.length,wins:v.filter(x=>x>0n).length,losses:v.filter(x=>x<0n).length,netLamports:v.reduce((a,b)=>a+b,0n).toString()};}
 const first=accepted.filter(r=>r.buyerObservation?.beforeFirstSigning!=null);
 const buyStats={observedEntries:first.length,zeroObservedBeforeSigning:first.filter(r=>r.buyerObservation.beforeFirstSigning===0).length,oneOrFewerObservedBeforeSigning:first.filter(r=>r.buyerObservation.beforeFirstSigning<=1).length,zeroObservedBeforeEntrySimulation:first.filter(r=>r.buyerObservation.beforeEntrySimulation===0).length,oneOrFewerObservedBeforeEntrySimulation:first.filter(r=>r.buyerObservation.beforeEntrySimulation<=1).length,sameLaunchTransactionBuy:first.filter(r=>r.buyerObservation.sameLaunchBuy).length,observedCurvePaths:accepted.filter(r=>r.trajectory?.count>0).length,note:'Counts only processed Pump buy transactions actually observed by this feed; no hypothetical transaction was broadcast and no actual inclusion rank is established. Same creation-transaction buys are counted separately.'};
 return {horizons,pairedCompleteCases:withAll.length,paired,horizonCoverageComplete:HORIZONS.every(s=>horizons[String(s)].allEntriesValued),buyerObservation:buyStats,complete:horizons['15'].complete,observed:horizons['15'].observed,verified:horizons['15'].verified,entryPass:accepted.length,entryMiss:horizons['15'].entryMiss,realizedProfitProven:false};
}
module.exports={HORIZONS,summarizeMulti};

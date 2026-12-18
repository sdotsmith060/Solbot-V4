'use strict';
const {floor,model}=require('./publicnode-launch-paper-policy.cjs');
const {BUDGET}=require('./publicnode-fixed-input-policy.cjs');
const RULE=Object.freeze({stopLamports:-200000n,targetLamports:250000n,gateMs:5000,hardDeadlineMs:15000,reactionMs:250,decisionPriorityLamports:20000n,baseFee:5000n,gateWindowMs:2500,gateQuoteMaxAgeMs:1500});
function scenarios(q,rent=0n){
 const p=floor(q);
 const base=model({proceeds:p,entryFee:RULE.baseFee,exitFee:RULE.baseFee,entryPriority:0,exitPriority:0,rent});
 const stress=model({proceeds:p,entryFee:RULE.baseFee,exitFee:RULE.baseFee,entryPriority:0,exitPriority:RULE.decisionPriorityLamports,rent});
 return {base,stress};
}
function threshold(q){
 const n=BigInt(scenarios(q).stress.net);
 return n<=RULE.stopLamports?'loss_trigger':n>=RULE.targetLamports?'profit_trigger':null;
}
function gate({quote,quoteAgeMs,buyCount,sellCount}){
 const eligible=quote!=null&&Number.isFinite(quoteAgeMs)&&quoteAgeMs>=0&&quoteAgeMs<=RULE.gateQuoteMaxAgeMs&&BigInt(scenarios(quote).stress.net)>0n&&buyCount>sellCount;
 return eligible?'extend':'time_exit_5s';
}
function summarizeAdaptive(rows,expected=50){
 const verified=rows.filter(r=>r.source?.ok&&r.source?.launchVerified),unique=new Set(rows.map(r=>r.event?.mint)).size;
 const accepted=verified.filter(r=>r.optimized?.status==='SIMULATION_PASS'&&r.optimized?.paper?.entryAccepted);
 const marks=(r,k)=>k==='adaptive'?r.optimized.paper.adaptive?.mark:r.optimized.paper.marks?.[k];
 function tally(group,k,feeMode){
  const valued=group.filter(r=>marks(r,k)?.status==='SHADOW_QUOTE'&&marks(r,k)?.[feeMode]);
  const net=valued.map(r=>BigInt(marks(r,k)[feeMode].net));
  const total=net.reduce((a,b)=>a+b,0n),missing=group.length-valued.length;
  return {entered:group.length,valued:valued.length,missing,wins:net.filter(x=>x>0n).length,losses:net.filter(x=>x<0n).length,netLamports:total.toString(),unpricedFullBudgetLossScenarioLamports:(total-BUDGET*BigInt(missing)).toString(),complete:missing===0,positivePaperSample:verified.length===expected&&rows.length===expected&&unique===expected&&group.length>0&&missing===0&&total>0n};
 }
 const out={},paired={};for(const f of ['baseModel','stressModel','model']){
  out[f]={};const common=accepted.filter(r=>['5','15','adaptive'].every(k=>marks(r,k)?.status==='SHADOW_QUOTE'&&marks(r,k)?.[f]));
  paired[f]={n:common.length,results:{}};
  for(const k of ['5','15','adaptive']){out[f][k]=tally(accepted,k,f);paired[f].results[k]=tally(common,k,f);paired[f].results[k].positivePaperSample=false;}
 }
 const reasons={};for(const r of accepted){const why=r.optimized.paper.adaptive?.decision?.reason||'NO_DECISION';reasons[why]=(reasons[why]||0)+1;}
 return {observed:rows.length,unique,verified:verified.length,entryPass:accepted.length,entryMiss:verified.length-accepted.length,complete:rows.length===expected&&verified.length===expected&&unique===expected,results:out,paired,decisionReasons:reasons,realizedProfitProven:false};
}
module.exports={RULE,scenarios,threshold,gate,summarizeAdaptive};

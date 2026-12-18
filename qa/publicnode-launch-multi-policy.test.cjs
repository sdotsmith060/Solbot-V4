const assert=require('node:assert/strict'),{HORIZONS,summarizeMulti}=require('./publicnode-launch-multi-policy.cjs');
const fake=(mint,missing)=>({event:{mint},source:{ok:true,launchVerified:true},optimized:{status:'SIMULATION_PASS',paper:{entryAccepted:true,marks:Object.fromEntries(HORIZONS.filter(s=>s!==missing).map(s=>[s,{status:'SHADOW_QUOTE',model:{net:'100',cashNet:'100'}}]))}},buyerObservation:{beforeFirstSigning:0,beforeEntrySimulation:2}});
const s=summarizeMulti([fake('A',null),fake('B',120)],2);
assert.equal(s.entryPass,2);assert.equal(s.pairedCompleteCases,1);assert.equal(s.horizons['120'].exitUnpriced,1);assert.equal(s.horizons['120'].positivePaperSample,false);assert.equal(s.horizons['5'].netValuedLamports,'200');assert.equal(s.paired['5'].netLamports,'100');assert.equal(s.realizedProfitProven,false);
console.log('PASS paired and full-sample horizon accounting, unpriced exits cannot pass profitability');

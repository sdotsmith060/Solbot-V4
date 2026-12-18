'use strict';
const assert=require('node:assert/strict');
const {outcome,evaluate}=require('./publicnode-fixed-input-stream-acceptance.cjs');
const {TAG,BUDGET,floorOutput}=require('./publicnode-fixed-input-policy.cjs');
const b={tag:TAG,budgetLamports:BUDGET.toString(),referenceOutput:'1000000',minimumOutput:floorOutput('1000000').toString()};
const sim={ok:true,outputVerified:true,slot:100,receivedTokens:'1000000'};
const r={event:{kind:'launch',signature:'a',curve:'c',slot:100},source:{ok:true,mintProofVerified:true},optimized:{path:'stream',snapshotValidated:true,mintDescriptorAudited:true,idempotentAtaVerified:true,bounds:b,arrivalToSignedMs:7,status:'SIMULATION_PASS',initialStatus:'SIMULATION_PASS',processedSimulation:sim,confirmedSimulation:sim}};
assert.ok(outcome(r).executable);
for(const corrupt of [x=>x.optimized.bounds.budgetLamports='1000001',x=>x.optimized.bounds.minimumOutput='1',x=>x.optimized.processedSimulation.receivedTokens='1',x=>x.optimized.confirmedSimulation.outputVerified=false,x=>x.source.mintProofVerified=false]){const v=structuredClone(r);corrupt(v);assert.equal(outcome(v).executable,false)}
const price=structuredClone(r),err={ok:false,slot:100,error:{InstructionError:[2,{Custom:6042}]},anchorErrors:[{number:6042,code:'BuySlippageBelowMinTokensOut'}]};
Object.assign(price.optimized,{status:'SIMULATION_REJECTED',initialStatus:'SIMULATION_REJECTED',processedSimulation:err,confirmedSimulation:err,recovery:{status:'SAFE_PRICE_REFUSAL',error:'FIXED_PRICE_CAP_EXCEEDED',originalBounds:b,auditSlot:100,freshQuoteOutput:'980000'}});
assert.ok(outcome(price).price);assert.equal(outcome(price).executable,false);
const drift=structuredClone(price);drift.optimized.recovery.freshQuoteOutput='1000000';assert.equal(outcome(drift).price,false);
const s=structuredClone(r);s.optimized={path:'rpc_fallback',snapshotValidated:true,status:'OUTSIDE_V3_SCOPE',error:'FIXED_V3_CASHBACK_UNSUPPORTED'};assert.ok(outcome(s).scope);assert.equal(outcome(s).executable,false);
const buy=structuredClone(r);buy.event.kind='buy';buy.event.signature='b';const cfg={limit:1,collector:{completed:true},collectorExitCode:0,balanceBefore:1,balanceAfter:1,broadcasts:0};
assert.ok(evaluate([r,buy],cfg).combinedPassed);
const mixed=structuredClone(price);mixed.event.kind='buy';mixed.event.signature='b';let g=evaluate([r,mixed],cfg);assert.ok(g.eligibleExecutionPassed);assert.equal(g.executionPassed,false);assert.equal(g.executable,1);
const missing=evaluate([r],cfg);assert.equal(missing.eligibleExecutionPassed,false);assert.equal(missing.eligible,2);
console.log('PASS exact budget and verified simulated output; protected refusal and outside-scope never count as fills; missing events remain in strict and eligible gates');

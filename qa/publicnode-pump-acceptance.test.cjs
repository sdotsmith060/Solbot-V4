'use strict';
const assert=require('node:assert/strict');
const {evaluate,outcome,createWorkPool}=require('./publicnode-pump-acceptance.cjs');
const opts={limit:50,collector:{completed:true},collectorExitCode:0,balanceBefore:12000000,balanceAfter:12000000,broadcasts:0};
function sample(i){
 return {event:{signature:'sig'+i,curve:'c'+i,slot:100+i,kind:i<50?'launch':'buy'},source:{ok:true,mintProofVerified:true},optimized:{path:'stream',snapshotValidated:true,mintDescriptorAudited:true,idempotentAtaVerified:true,arrivalToSignedMs:7,initialStatus:'SIMULATION_PASS',status:'SIMULATION_PASS',processedSimulation:{ok:true,slot:100+i},confirmedSimulation:{ok:true,slot:100+i}}};
}
const rows=()=>Array.from({length:100},(_,i)=>sample(i));
const bounds={tag:'66063d1201daebea',tokens:'1000000',cap:'1009998'};
function recover(x,ms=40){
 const o=x.optimized;o.initialStatus='SIMULATION_REJECTED';o.processedSimulation.ok=false;
 o.recovery={status:'SIMULATION_PASS',originalBounds:bounds,recoveredBounds:{...bounds},signedAtMs:ms,processedSimulation:{ok:true,slot:x.event.slot},confirmedSimulation:{ok:true,slot:x.event.slot}};
}
function refuse(x){
 const o=x.optimized;o.initialStatus=o.status='SIMULATION_REJECTED';o.processedSimulation.ok=false;
 o.recovery={status:'SAFE_PRICE_REFUSAL',error:'RECOVERY_PRICE_CAP_EXCEEDED',originalBounds:bounds,freshQuoteLamports:'1041344',auditSlot:x.event.slot};
}
(async()=>{
 let a=rows();assert.ok(evaluate(a,opts).combinedPassed);console.log('PASS all 100 on-time verified simulations');
 a=rows();recover(a[0]);assert.equal(evaluate(a,opts).recoveredPass,1);assert.ok(evaluate(a,opts).combinedPassed);console.log('PASS identical-bound recovery counted at recovered signing time');
 a=rows();recover(a[0],100);recover(a[1],120);assert.ok(evaluate(a,opts).executionPassed);assert.ok(evaluate(a,opts).initialSpeedPassed);assert.equal(evaluate(a,opts).executableUnder50,98);assert.equal(evaluate(a,opts).combinedPassed,false);console.log('PASS late recoveries cannot masquerade as fast executions');
 a=rows();refuse(a[0]);refuse(a[1]);let r=evaluate(a,opts);assert.equal(r.safePriceRefusal,2);assert.equal(r.technical,100);assert.equal(r.executable,98);assert.ok(r.technicalPassed);assert.equal(r.combinedPassed,false);console.log('PASS genuine price refusals never counted as executions');
 a=rows();refuse(a[0]);a[0].optimized.confirmedSimulation.slot=null;assert.equal(outcome(a[0]).price,false);console.log('PASS missing RPC evidence is not relabeled as economic refusal');
 a=rows();refuse(a[0]);a[0].optimized.recovery.freshQuoteLamports='1009998';assert.equal(outcome(a[0]).price,false);console.log('PASS refusal requires actual quote strictly above cap');
 a=rows();recover(a[0]);a[0].optimized.recovery.recoveredBounds.cap='1010000';assert.equal(outcome(a[0]).executable,false);console.log('PASS changed cap cannot count as recovery');
 a=rows();a[0].source.mintProofVerified=false;assert.equal(evaluate(a,opts).executionPassed,false);console.log('PASS source proof remains mandatory');
 a=rows();a[99]=a[0];assert.equal(evaluate(a,opts).combinedPassed,false);assert.equal(evaluate(rows().slice(1),opts).combinedPassed,false);console.log('PASS duplicate and missing samples fail');
 assert.equal(evaluate(rows(),{...opts,balanceAfter:11999999}).combinedPassed,false);assert.equal(evaluate(rows(),{...opts,broadcasts:1}).combinedPassed,false);console.log('PASS no-broadcast and unchanged-balance gate');
 a=rows();a[0].optimized.arrivalToSignedMs=NaN;assert.equal(evaluate(a,opts).initialSpeedPassed,false);console.log('PASS absent signing measurement fails rather than being omitted');
 const pool=createWorkPool(2);let finish,second=false,errors=0;
 assert.ok(pool.start(()=>new Promise(r=>{finish=r}),()=>errors++));
 assert.ok(pool.start(async()=>{second=true},()=>errors++));
 assert.equal(pool.start(()=>assert.fail('overflow work must not run'),()=>errors++),false);
 await new Promise(r=>setImmediate(r));assert.ok(second);assert.equal(pool.active,1);
 finish();await pool.drain();assert.equal(pool.active,0);assert.equal(errors,0);console.log('PASS next signal starts despite blocked earlier confirmation, explicit bounded overflow');
 assert.ok(pool.start(async()=>{throw Error('sim failure')},()=>errors++));await pool.drain();assert.equal(errors,1);assert.equal(pool.active,0);console.log('PASS failed task frees capacity and drain completes');
})().catch(e=>{console.error(e);process.exitCode=1});
// A new-state fast path does not count without independent confirmation.
const latest=sample(0);latest.optimized.streamStateKind='same_bank_latest';
assert.equal(outcome(latest).verified,false);
latest.source.newerStateVerified=true;assert.equal(outcome(latest).verified,true);
latest.source.mintProofVerified=false;assert.equal(outcome(latest).verified,false);
console.log('PASS newer write proof is mandatory in addition to original mint proof');

const fixedInput=sample(0);fixedInput.optimized.initialQuotedTokens='10001';
fixedInput.optimized.signedBudget={tag:'38fc74089edfc95f',cap:'1000000',tokens:'9901',kind:'fixed_input'};
fixedInput.optimized.budgetIntent={...fixedInput.optimized.signedBudget};
assert.equal(outcome(fixedInput,true).verified,true);
assert.equal(outcome(sample(0),true).verified,false);
fixedInput.optimized.signedBudget.tokens='9900';assert.equal(outcome(fixedInput,true).verified,false);
fixedInput.optimized.signedBudget.tokens='9901';fixedInput.optimized.signedBudget.cap='1000001';assert.equal(outcome(fixedInput,true).verified,false);
console.log('PASS fixed-budget gate requires exact compiled spend and ceil-rounded original output floor');

'use strict';
const assert=require('node:assert/strict'),{dualSimulation}=require('./publicnode-fixed-input-dual-simulation.cjs');
const lag={ok:false,slot:null,attempts:[{status:'rejected',reason:'MIN_CONTEXT_SLOT'}]},p={ok:true,slot:806},reject={ok:false,slot:806,error:{InstructionError:[2,{Custom:6042}]}};
async function run(responses,slot=805){
 const target={},calls=[];
 await dualSimulation({target,slot,confirmation:Promise.resolve({ok:true,ms:10}),now:()=>12,simulate:async(commitment,minSlot,tag,delays)=>{calls.push({commitment,minSlot,tag,delays});const r=responses[tag];assert.ok(r,tag);return r;}});
 return {target,calls};
}
(async()=>{
 let x=await run({processed:p,confirmed:p});
 assert.equal(x.calls[1].minSlot,806);assert.equal(x.calls.length,2);
 x=await run({processed:p,confirmed:lag,confirmed_context_retry:p});
 assert.equal(x.calls[2].minSlot,806);assert.equal(x.target.confirmedSimulation,p);assert.equal(x.target.confirmedSimulationBeforeRetry,lag);
 x=await run({processed:p,confirmed:reject});assert.equal(x.calls.length,2);assert.equal(x.target.confirmedSimulation,reject);
 x=await run({processed:p,confirmed:lag,confirmed_context_retry:reject});assert.equal(x.target.confirmedSimulation,reject);assert.equal(x.calls.length,3);
 x=await run({processed:lag,confirmed:p,processed_after_confirmed:p});assert.equal(x.calls[2].minSlot,806);assert.equal(x.target.processedSimulation,p);
 x=await run({processed:p,confirmed:{...lag,attempts:[{status:'rejected',reason:'TIMEOUT'}]}});assert.equal(x.calls.length,2);
 x=await run({processed:lag,confirmed:lag});assert.equal(x.calls.length,2);
 console.log('PASS regression: confirmed slot alignment, bounded context-only retry, preserve valid rejections and original packet');
})().catch(e=>{console.error(e);process.exitCode=1});

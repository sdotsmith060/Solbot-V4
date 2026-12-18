'use strict';
// Observe a fixed signed packet at both commitments. Align the confirmed read
// to the processed result slot established BEFORE querying confirmed.
// Never replace a valid program rejection. Only retry exhausted context lag.
const {retryMissingProcessed}=require('./publicnode-processed-retry.cjs');
const contextLag=x=>x?.slot===null&&Array.isArray(x.attempts)&&x.attempts.length>0&&x.attempts.every(a=>a.status==='rejected'&&a.reason==='MIN_CONTEXT_SLOT');
async function dualSimulation({target,slot,confirmation,simulate,now}){
 const processed=simulate('processed',slot,'processed').then(x=>{target.processedSimulation=x;target.arrivalToProcessedSimulationMs=now();});
 const confirmed=confirmation.then(async c=>{
   target.confirmationWaitMs=c.ms;
   if(!c.ok)return;
   await processed;
   const floor=Math.max(slot,target.processedSimulation?.slot??0);
   target.confirmedMinContextSlot=floor;
   target.confirmedSimulation=await simulate('confirmed',floor,'confirmed');
   target.arrivalToConfirmedSimulationMs=now();
   // One bounded retry only if both providers exhausted MIN_CONTEXT_SLOT.
   // A valid rejection (at any in-context slot) is retained unchanged.
   if(Number.isSafeInteger(target.processedSimulation?.slot)&&contextLag(target.confirmedSimulation)){
     target.confirmedSimulationBeforeRetry=target.confirmedSimulation;
     const r=await simulate('confirmed',floor,'confirmed_context_retry',[150,350,650]);
     target.confirmedSimulationRetry=r;
     if(Number.isSafeInteger(r?.slot)&&r.slot>=floor)target.confirmedSimulation=r;
     target.arrivalToConfirmedSimulationMs=now();
   }
 });
 await Promise.all([processed,confirmed]);
 const floor=Math.max(slot,target.confirmedSimulation?.slot??0);
 await retryMissingProcessed(target,floor,()=>simulate('processed',floor,'processed_after_confirmed',[]));
 if(target.processedSimulationRetry)target.arrivalToProcessedSimulationMs=now();
}
module.exports={dualSimulation,contextLag};

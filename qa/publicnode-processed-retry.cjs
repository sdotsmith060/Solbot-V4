'use strict';
// QA transport recovery only. Never retry an in-context program rejection.
// The caller reuses the original signed packet, commitment and minContextSlot.
async function retryMissingProcessed(target,minSlot,retry){
  const p=target.processedSimulation,c=target.confirmedSimulation;
  if(!p||p.slot!==null||!Number.isSafeInteger(c?.slot)||c.slot<minSlot||
    !Array.isArray(p.attempts)||p.attempts.length===0||
    !p.attempts.every(a=>a.status==='rejected'&&a.reason==='MIN_CONTEXT_SLOT'))return false;
  target.processedSimulationBeforeRetry=p;
  const r=await retry();
  target.processedSimulationRetry=r;
  if(Number.isSafeInteger(r?.slot)&&r.slot>=minSlot)target.processedSimulation=r;
  return true;
}
module.exports={retryMissingProcessed};

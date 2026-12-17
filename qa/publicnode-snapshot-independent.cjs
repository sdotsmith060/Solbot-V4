'use strict';
// QA only: independent provider retry loops, one coherent validated winner.
const DEFAULT_DELAYS=[25,75,150];
async function acquireSnapshot({providers,read,validate,attempts=[],hedgeMs=12,retryDelays=DEFAULT_DELAYS,attemptTimeoutMs=1250,clock=()=>performance.now()}){
  if(!Array.isArray(providers)||providers.length!==2||new Set(providers).size!==2)throw Error('TWO_PROVIDERS_REQUIRED');
  if(!Number.isFinite(hedgeMs)||hedgeMs<0||!Array.isArray(retryDelays)||retryDelays.length>3||retryDelays.some(x=>!Number.isFinite(x)||x<0)||!Number.isFinite(attemptTimeoutMs)||attemptTimeoutMs<=0)throw Error('INVALID_RETRY_POLICY');
  return new Promise((resolve,reject)=>{
    let settled=false,lastError=Error('SNAPSHOT_UNAVAILABLE');
    const states=providers.map(provider=>({provider,started:false,exhausted:false,timer:null,active:null}));
    function clear(state){clearTimeout(state.timer);state.timer=null;}
    function finish(state,active,status,reason){
      clearTimeout(active.timeout);state.active=null;
      active.entry.status=status;active.entry.elapsedMs=+(clock()-active.entry.startedMs).toFixed(3);
      if(reason)active.entry.reason=reason;
    }
    function win(state,active,value){
      finish(state,active,'accepted');active.entry.slot=value.context.slot;settled=true;
      for(const s of states){clear(s);if(s.active){const other=s.active;finish(s,other,'cancelled_after_winner');other.controller.abort();}}
      resolve({provider:state.provider,value});
    }
    function failed(state,active,error,timeout=false){
      if(settled||state.active!==active)return;
      lastError=error;finish(state,active,'rejected',String(error?.message||'READ_FAILED'));
      if(timeout)active.controller.abort();
      if(state===states[0]&&!states[1].started)startBackup();
      if(active.round<retryDelays.length){state.timer=setTimeout(()=>begin(state,active.round+1),retryDelays[active.round]);}
      else {state.exhausted=true;if(states.every(s=>s.exhausted)){settled=true;reject(lastError);}}
    }
    function begin(state,round){
      if(settled)return;clear(state);state.started=true;
      const controller=new AbortController();
      const entry={provider:state.provider,round,startedMs:+clock().toFixed(3),status:'pending'};
      attempts.push(entry);const active={controller,entry,round,timeout:null};state.active=active;
      active.timeout=setTimeout(()=>failed(state,active,Error('SNAPSHOT_READ_TIMEOUT'),true),attemptTimeoutMs);
      Promise.resolve().then(()=>{if(!settled&&state.active===active)return read(state.provider,controller.signal);}).then(value=>{
        if(settled||state.active!==active)return;validate(value);win(state,active,value);
      }).catch(error=>failed(state,active,error));
    }
    function startBackup(){if(!settled&&!states[1].started)begin(states[1],0);}
    begin(states[0],0);states[1].timer=setTimeout(startBackup,hedgeMs);
  });
}
module.exports={acquireSnapshot};

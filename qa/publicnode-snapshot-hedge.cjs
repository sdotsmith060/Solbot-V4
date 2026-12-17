'use strict';
// QA-only bounded hedged read. Never send a transaction or merge accounts
// from providers. Each read must independently pass validate().
const DEFAULT_DELAYS=[25,75,150];

async function acquireSnapshot({providers,read,validate,attempts=[],hedgeMs=12,retryDelays=DEFAULT_DELAYS,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),clock=()=>performance.now()}){
  if(!Array.isArray(providers)||providers.length!==2||new Set(providers).size!==2)throw Error('TWO_PROVIDERS_REQUIRED');
  if(!Number.isFinite(hedgeMs)||hedgeMs<0||retryDelays.length>3||retryDelays.some(x=>!Number.isFinite(x)||x<0))throw Error('INVALID_RETRY_POLICY');
  let lastError=Error('SNAPSHOT_UNAVAILABLE');
  for(let round=0;round<=retryDelays.length;round++){
    const winner=await new Promise(resolve=>{
      let settled=false,secondaryStarted=false,finished=0,timer=null;
      const controllers=new Map();
      const begin=(provider)=>{
        const ctl=new AbortController();
        controllers.set(provider,ctl);
        const entry={provider,round,startedMs:+clock().toFixed(3),status:'pending'};
        attempts.push(entry);
        Promise.resolve().then(()=>read(provider,ctl.signal)).then(value=>{
          if(settled)return;
          validate(value);
          entry.status='accepted';entry.slot=value.context.slot;entry.elapsedMs=+(clock()-entry.startedMs).toFixed(3);
          settled=true;clearTimeout(timer);
          for(const [p,c] of controllers){
            if(p===provider)continue;
            const other=attempts.find(a=>a.round===round&&a.provider===p&&a.status==='pending');
            if(other){other.status='cancelled_after_winner';other.elapsedMs=+(clock()-other.startedMs).toFixed(3);}
            c.abort();
          }
          resolve({provider,value});
        }).catch(err=>{
          if(settled)return;
          entry.status='rejected';entry.reason=String(err?.message||'READ_FAILED');
          entry.elapsedMs=+(clock()-entry.startedMs).toFixed(3);
          lastError=err;finished++;
          if(!secondaryStarted)startSecondary();
          if(finished===2){settled=true;clearTimeout(timer);resolve(null);}
        });
      };
      function startSecondary(){
        if(settled||secondaryStarted)return;
        secondaryStarted=true;clearTimeout(timer);begin(providers[1]);
      }
      begin(providers[0]);timer=setTimeout(startSecondary,hedgeMs);
    });
    if(winner)return winner;
    if(round<retryDelays.length)await sleep(retryDelays[round]);
  }
  throw lastError;
}
module.exports={acquireSnapshot};

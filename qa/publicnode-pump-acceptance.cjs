'use strict';
// QA-only acceptance: signed latency, executable latency and economic refusals
// are distinct, and missing samples are never dropped from the denominator.
function dist(values) {
  const a=values.filter(v=>Number.isFinite(v)&&v>=0).sort((x,y)=>x-y);
  if(!a.length)return null;
  const q=p=>a[Math.ceil(a.length*p)-1];
  return {n:a.length,min:a[0],p50:q(.5),p95:q(.95),p99:q(.99),max:a.at(-1)};
}
const {minOutput,SPEND,EXACT}=require('./publicnode-pump-fixed-budget.cjs');
const timely=(v,ms)=>Number.isFinite(v)&&v>=0&&v<ms;
function outcome(row,requireFixedInput=false){
  const o=row.optimized||{}, source=row.source||{};
  const signed=timely(o.arrivalToSignedMs,Infinity);
  let fixedIntentVerified=!requireFixedInput;
  if(requireFixedInput){
    try{const b=o.signedBudget,expected=o.budgetIntent;
      fixedIntentVerified=b?.kind==='fixed_input'&&b.tag===EXACT&&BigInt(b.cap)===SPEND&&BigInt(b.tokens)===minOutput(o.initialQuotedTokens)&&b.tag===expected?.tag&&b.cap===expected?.cap&&b.tokens===expected?.tokens;
    }catch{fixedIntentVerified=false}
  }
  const verified=signed&&fixedIntentVerified&&source.ok===true&&o.snapshotValidated===true&&(
    o.path==='rpc_fallback'||(o.path==='stream'&&source.mintProofVerified===true&&o.mintDescriptorAudited===true&&o.idempotentAtaVerified===true&&(o.streamStateKind!=='same_bank_latest'||source.newerStateVerified===true)));
  const first=verified&&o.status==='SIMULATION_PASS'&&o.initialStatus==='SIMULATION_PASS'&&o.processedSimulation?.ok===true&&o.confirmedSimulation?.ok===true;
  const r=o.recovery;
  const bounds=r?.originalBounds, after=r?.recoveredBounds;
  const fixed=bounds&&after&&bounds.tag===after.tag&&bounds.tokens===after.tokens&&bounds.cap===after.cap;
  const recovered=verified&&o.status==='SIMULATION_PASS'&&o.initialStatus!=='SIMULATION_PASS'&&r?.status==='SIMULATION_PASS'&&fixed&&r.processedSimulation?.ok===true&&r.confirmedSimulation?.ok===true&&timely(r.signedAtMs,Infinity)&&r.signedAtMs>=o.arrivalToSignedMs;
  let price=false;
  if(verified&&!first&&!recovered&&r?.status==='SAFE_PRICE_REFUSAL'&&r.error==='RECOVERY_PRICE_CAP_EXCEEDED'&&o.processedSimulation?.slot!=null&&o.confirmedSimulation?.slot!=null&&bounds){
    try{price=BigInt(bounds.cap)>0n&&BigInt(bounds.tokens)>0n&&BigInt(r.freshQuoteLamports)>BigInt(bounds.cap)&&(!requireFixedInput||(bounds.kind==='fixed_input'&&BigInt(r.freshQuoteTokens)<BigInt(bounds.tokens)))&&Number.isSafeInteger(r.auditSlot)&&r.auditSlot>=row.event.slot}catch{}
  }
  const executable=Boolean(first||recovered);
  return {signed,verified,first:Boolean(first),recovered:Boolean(recovered),executable,price,technical:Boolean(executable||price),initialMs:signed?o.arrivalToSignedMs:null,executableMs:first?o.arrivalToSignedMs:recovered?r.signedAtMs:null};
}
function evaluate(rows,{limit=50,collector,collectorExitCode,balanceBefore,balanceAfter,broadcasts,requireFixedInput=false}={}){
  const all=rows.map(row=>({row,...outcome(row,requireFixedInput)}));
  const count=2*limit,required=Math.ceil(count*.99);
  const unique=new Set(rows.map(r=>JSON.stringify([r.event.signature,r.event.curve,r.event.slot]))).size;
  const reports={};
  for(const kind of ['launch','buy']){
    const a=all.filter(x=>x.row.event.kind===kind);
    const n=k=>a.filter(x=>x[k]).length;
    reports[kind]={observed:a.length,signed:n('signed'),verified:n('verified'),firstBothPass:n('first'),recoveredPass:n('recovered'),executionPass:n('executable'),safePriceRefusal:n('price'),technicalPass:n('technical'),
      initialSigningMs:dist(a.map(x=>x.initialMs)),executableSigningMs:dist(a.map(x=>x.executableMs)),
      initialUnder15:a.filter(x=>timely(x.initialMs,15)).length,initialUnder50:a.filter(x=>timely(x.initialMs,50)).length,
      executableUnder15:a.filter(x=>timely(x.executableMs,15)).length,executableUnder50:a.filter(x=>timely(x.executableMs,50)).length};
  }
  const complete=collectorExitCode===0&&collector?.completed===true&&rows.length===count&&unique===count&&Object.values(reports).every(r=>r.observed===limit);
  const safe=Number.isSafeInteger(balanceBefore)&&balanceBefore>=0&&balanceBefore===balanceAfter&&broadcasts===0;
  const verified=all.filter(x=>x.verified).length, executable=all.filter(x=>x.executable).length,technical=all.filter(x=>x.technical).length;
  const everyInitialMedian=Object.values(reports).every(r=>r.initialUnder15>=Math.ceil(limit/2));
  const everyExecutableMedian=Object.values(reports).every(r=>r.executableUnder15>=Math.ceil(limit/2));
  const initialUnder50=all.filter(x=>timely(x.initialMs,50)).length,executableUnder50=all.filter(x=>timely(x.executableMs,50)).length;
  const initialSpeedPassed=complete&&all.every(x=>x.signed)&&everyInitialMedian&&initialUnder50>=required;
  const technicalPassed=complete&&safe&&verified===count&&technical>=required;
  const executionPassed=complete&&safe&&verified===count&&executable>=required;
  const combinedPassed=executionPassed&&initialSpeedPassed&&everyExecutableMedian&&executableUnder50>=required;
  return {observed:rows.length,unique,required,complete,safe,verified,technical,executable,firstPass:all.filter(x=>x.first).length,recoveredPass:all.filter(x=>x.recovered).length,safePriceRefusal:all.filter(x=>x.price).length,
    initialUnder50,executableUnder50,initialSpeedPassed,technicalPassed,executionPassed,combinedPassed,reports,
    failures:all.filter(x=>!x.executable).map(({row,price,technical})=>({kind:row.event.kind,signature:row.event.signature,price,technical,status:row.optimized?.status,error:row.optimized?.error||row.error||row.skip,initialOutcomes:row.optimized?.initialOutcomes,recovery:row.optimized?.recovery?.status,recoveryError:row.optimized?.recovery?.error}))};
}
// Bounded work without putting new signals behind prior confirmation/simulation.
// Overflow is an explicit failed sample; the caller still counts it.
function createWorkPool(max){
  if(!Number.isInteger(max)||max<1)throw Error('INVALID_POOL_SIZE');
  const pending=new Set();
  return {
    start(work,onError){
      if(pending.size>=max)return false;
      const task=Promise.resolve().then(work).catch(onError).finally(()=>pending.delete(task));
      pending.add(task);return true;
    },
    async drain(){while(pending.size)await Promise.allSettled([...pending]);},
    get active(){return pending.size;}
  };
}
module.exports={dist,outcome,evaluate,createWorkPool};

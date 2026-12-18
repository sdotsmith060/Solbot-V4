'use strict';
const {dist,createWorkPool}=require('./publicnode-pump-acceptance.cjs');
const {BUDGET,TAG,floorOutput}=require('./publicnode-fixed-input-policy.cjs');
const timely=(v,ms)=>Number.isFinite(v)&&v>=0&&v<ms;
const outside=new Set(['FIXED_V3_CASHBACK_UNSUPPORTED','FIXED_NON_SOL_CURVE','FIXED_CURVE_COMPLETE','FIXED_MIGRATION_BOUNDARY_EXCLUDED']);
function validBounds(b){try{return b.tag===TAG&&BigInt(b.budgetLamports)===BUDGET&&BigInt(b.minimumOutput)===floorOutput(b.referenceOutput)}catch{return false}}
function simPass(s,b){try{return s.ok===true&&s.outputVerified===true&&Number.isSafeInteger(s.slot)&&BigInt(s.receivedTokens)>=BigInt(b.minimumOutput)}catch{return false}}
function priceError(s){return s?.ok===false&&Number.isSafeInteger(s.slot)&&s.error?.InstructionError?.[1]?.Custom===6042&&s.anchorErrors?.some(x=>x.number===6042&&String(x.code).toLowerCase()==='buyslippagebelowmintokensout')}
function boundsEqual(a,b){return validBounds(a)&&validBounds(b)&&a.tag===b.tag&&a.budgetLamports===b.budgetLamports&&a.referenceOutput===b.referenceOutput&&a.minimumOutput===b.minimumOutput}
function outcome(row){
 const o=row.optimized||{},s=row.source||{},b=o.bounds,r=o.recovery;
 const signed=timely(o.arrivalToSignedMs,Infinity);
 const sourceAudit=s.ok===true&&o.snapshotValidated===true&&(o.path==='rpc_fallback'||(o.path==='stream'&&s.mintProofVerified===true&&o.mintDescriptorAudited===true&&o.idempotentAtaVerified===true));
 const verified=signed&&sourceAudit&&validBounds(b);
 const scope=sourceAudit&&o.path==='rpc_fallback'&&o.status==='OUTSIDE_V3_SCOPE'&&outside.has(o.error)&&!signed;
 const first=verified&&o.initialStatus==='SIMULATION_PASS'&&o.status==='SIMULATION_PASS'&&simPass(o.processedSimulation,b)&&simPass(o.confirmedSimulation,b);
 const recovered=verified&&o.initialStatus!=='SIMULATION_PASS'&&o.status==='SIMULATION_PASS'&&r?.status==='SIMULATION_PASS'&&boundsEqual(b,r.originalBounds)&&boundsEqual(b,r.recoveredBounds)&&simPass(r.processedSimulation,b)&&simPass(r.confirmedSimulation,b)&&timely(r.signedAtMs,Infinity)&&r.signedAtMs>=o.arrivalToSignedMs;
 let price=false;
 if(verified&&!first&&!recovered&&r?.status==='SAFE_PRICE_REFUSAL'&&r.error==='FIXED_PRICE_CAP_EXCEEDED'&&boundsEqual(b,r.originalBounds)){
   try{const sims=[o.processedSimulation,o.confirmedSimulation];price=sims.some(priceError)&&sims.every(x=>priceError(x)||simPass(x,b))&&BigInt(r.freshQuoteOutput)<BigInt(b.minimumOutput)&&Number.isSafeInteger(r.auditSlot)&&r.auditSlot>=Math.max(row.event.slot,...sims.map(x=>x.slot));}catch{}
 }
 const executable=Boolean(first||recovered);
 return {signed,verified,scope:Boolean(scope),first:Boolean(first),recovered:Boolean(recovered),executable,price,technical:Boolean(executable||price||scope),initialMs:signed?o.arrivalToSignedMs:null,executableMs:first?o.arrivalToSignedMs:recovered?r.signedAtMs:null};
}
function evaluate(rows,{limit=50,collector,collectorExitCode,balanceBefore,balanceAfter,broadcasts}={}){
 const all=rows.map(row=>({row,...outcome(row)}));
 const count=2*limit,required=Math.ceil(count*.99),total=k=>all.filter(x=>x[k]).length;
 const unique=new Set(rows.map(r=>JSON.stringify([r.event.signature,r.event.curve,r.event.slot]))).size,reports={};
 for(const kind of ['launch','buy']){
   const a=all.filter(x=>x.row.event.kind===kind),n=k=>a.filter(x=>x[k]).length;
   reports[kind]={observed:a.length,signed:n('signed'),verified:n('verified'),outsideV3Scope:n('scope'),firstBothPass:n('first'),recoveredPass:n('recovered'),executionPass:n('executable'),safePriceRefusal:n('price'),technicalPass:n('technical'),initialSigningMs:dist(a.map(x=>x.initialMs)),executableSigningMs:dist(a.map(x=>x.executableMs)),initialUnder15:a.filter(x=>timely(x.initialMs,15)).length,initialUnder50:a.filter(x=>timely(x.initialMs,50)).length,executableUnder15:a.filter(x=>timely(x.executableMs,15)).length,executableUnder50:a.filter(x=>timely(x.executableMs,50)).length};
 }
 const complete=collectorExitCode===0&&collector?.completed===true&&rows.length===count&&unique===count&&Object.values(reports).every(r=>r.observed===limit);
 const safe=Number.isSafeInteger(balanceBefore)&&balanceBefore>=0&&balanceBefore===balanceAfter&&broadcasts===0;
 const verified=total('verified'),executable=total('executable'),technical=total('technical'),scope=total('scope'),price=total('price');
 const initialUnder50=all.filter(x=>timely(x.initialMs,50)).length,executableUnder50=all.filter(x=>timely(x.executableMs,50)).length;
 const initialSpeedPassed=complete&&all.every(x=>x.signed)&&Object.values(reports).every(r=>r.initialUnder15>=Math.ceil(limit/2))&&initialUnder50>=required;
 const technicalPassed=complete&&safe&&verified===count&&technical>=required,decisionCorrectnessPassed=complete&&safe&&technical>=required;
 const executionPassed=complete&&safe&&verified===count&&executable>=required;
 const combinedPassed=executionPassed&&initialSpeedPassed&&Object.values(reports).every(r=>r.executableUnder15>=Math.ceil(limit/2))&&executableUnder50>=required;
 const eligible=count-price-scope,eligibleRequired=Math.ceil(eligible*.99);
 const eligibleExecutionPassed=complete&&safe&&eligible>0&&executable>=eligibleRequired;
 const supported=count-scope;
 const supportedSpeedPassed=complete&&supported>0&&verified===supported&&initialUnder50>=Math.ceil(supported*.99)&&Object.values(reports).every(r=>r.observed>r.outsideV3Scope&&r.initialUnder15>=Math.ceil((r.observed-r.outsideV3Scope)/2));
 return {observed:rows.length,unique,required,complete,safe,verified,technical,executable,firstPass:total('first'),recoveredPass:total('recovered'),safePriceRefusal:price,outsideV3Scope:scope,eligible,eligibleRequired,eligibleExecutionPassed,supportedSpeedPassed,decisionCorrectnessPassed,initialUnder50,executableUnder50,initialSpeedPassed,technicalPassed,executionPassed,combinedPassed,signedBoundVerified:verified,priceProtectionPassed:complete&&safe&&all.filter(x=>x.signed).every(x=>validBounds(x.row.optimized.bounds))&&all.filter(x=>x.executable).every(x=>x.verified),reports,failures:all.filter(x=>!x.executable).map(({row,price,technical,scope})=>({kind:row.event.kind,signature:row.event.signature,price,technical,scope,status:row.optimized?.status,error:row.optimized?.error||row.error||row.skip,initialOutcomes:row.optimized?.initialOutcomes,recovery:row.optimized?.recovery?.status,recoveryError:row.optimized?.recovery?.error}))};
}
module.exports={outcome,evaluate,createWorkPool};

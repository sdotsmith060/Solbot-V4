'use strict';
const sig='2SbhBAMhay3wgHcE33kaUL1jib4eqXyTW565htDWG5WXkS1AfP3R8kkYqcCgdETygyGuygMe36MPBWLSwMXPmyKJ';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const fee='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
async function rpc(method,params){
 const res=await fetch(process.env.RPC_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
 const data=await res.json(); if(data.error)throw Error(method+': '+JSON.stringify(data.error));return data.result;
}
(async()=>{
 const tx=await rpc('getTransaction',[sig,{encoding:'jsonParsed',commitment:'finalized',maxSupportedTransactionVersion:0}]);
 if(!tx||tx.transaction.signatures[0]!==sig||tx.meta.err)throw Error('TARGET_NOT_FINALIZED_SUCCESS');
 const keys=tx.transaction.message.accountKeys.map(k=>k.pubkey), idx=keys.indexOf(owner);
 if(idx<0)throw Error('OWNER_MISSING');
 const m=tx.meta;console.log('RECEIPT',JSON.stringify({slot:tx.slot,fee:m.fee,ownerIndex:idx,ownerPre:m.preBalances[idx],ownerPost:m.postBalances[idx],accountKeys:keys.map((k,i)=>({index:i,key:k,pre:m.preBalances[i],post:m.postBalances[i]})),preTokenBalances:m.preTokenBalances,postTokenBalances:m.postTokenBalances,topInstructions:tx.transaction.message.instructions,innerInstructions:m.innerInstructions,logMessages:m.logMessages?.filter(x=>/close|wrap|sync|transfer/i.test(x))}));
 const signs=await rpc('getSignaturesForAddress',[owner,{limit:30,commitment:'finalized'}]);
 const feeMatches=[];
 for(const s of signs.filter(s=>s.slot>tx.slot&&!s.err&&s.signature!==sig)){
  const t=await rpc('getTransaction',[s.signature,{encoding:'jsonParsed',commitment:'finalized',maxSupportedTransactionVersion:0}]);
  const ix=t?.transaction.message.instructions;
  if(ix?.length===1&&ix[0].program==='system'&&ix[0].parsed?.type==='transfer'&&ix[0].parsed.info.source===owner&&ix[0].parsed.info.destination===fee)
    feeMatches.push({signature:s.signature,lamports:ix[0].parsed.info.lamports,slot:s.slot});
 }
 console.log('FEE_TRANSFERS',JSON.stringify(feeMatches));
})().catch(e=>{console.error('READ_ONLY_DIAGNOSTIC_FAILED',e.message);process.exitCode=1});

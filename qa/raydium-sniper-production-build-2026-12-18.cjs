'use strict';
// QA: exercise the real production RaydiumSwap.buildTx for a known real
// Raydium CPMM mint/pool. Creates a throwaway test signer in RAM only.
// Does NOT send any transactions and does NOT load any funded wallet.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');
const {performance}=require('node:perf_hooks');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const base=process.cwd();
if(process.env.PAYMENT_AUTHORIZATION!=='NONE_NO_BROADCAST')throw Error('NO_BROADCAST_REQUIRED');
if(process.env.JITO_ENABLED!=='false')throw Error('JITO_MUST_NOT_BROADCAST');
if(process.env.SOLBOT_TEST_KEYPAIR_B64 || process.env.ADMIN_WALLET_PRIVATE_KEY)throw Error('FUNDED_WALLET_SECRET_MUST_BE_UNAVAILABLE');
const token=process.env.PUBLICNODE_TOKEN;
if(!token||!/^[A-Za-z0-9]+$/.test(token))throw Error('PUBLICNODE_TOKEN_NOT_AVAILABLE');
const rpc='https://api.mainnet-beta.solana.com'; // public fallback; no billed key
process.env.RPC_URL=rpc;
process.env.RPC_URL_FALLBACK_1=rpc;
const req=createRequire(path.join(base,'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(base,'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,VersionedTransaction}=req('@solana/web3.js');
const bs58=req('bs58');
const RaydiumSwap=require(path.join(base,'bot/src/RaydiumSwap.ts')).default;
const {verifySignedVersionedTransaction}=require(path.join(base,'bot/src/launch/verifiedJitoLaunchEnvelope.ts'));
const conn=new Connection(rpc,{commitment:'confirmed'});
const rpcCalls=[];
const originalRpcRequest=conn._rpcRequest.bind(conn);
conn._rpcRequest=async function(method,args){
  const t0=performance.now();
  try{
    const value=await originalRpcRequest(method,args);
    rpcCalls.push({method,ms:Math.round(performance.now()-t0),ok:true});
    return value;
  }catch(e){
    rpcCalls.push({method,ms:Math.round(performance.now()-t0),ok:false,error:safeError(e)});
    throw e;
  }
};
const mint='8GTcgY7pN7Wm9tk8rMobsk6AX2GLWbdUgWkL4NtWPkDC';
const pool='EAqrN4FAYuK7GK8n69uwx3d8mLzRmsLN9GMm2sMDyrPo';
const payer=Keypair.generate();
const swap=new RaydiumSwap(rpc,bs58.encode(payer.secretKey));
swap.connection=conn;
const summary={runId:process.env.GITHUB_RUN_ID,verifiedOnchainSource:{
  venue:'CPMM',pool,mint,creationSlot:483149187,
  observedFirstBuySlot:483149192,observedFirstBuyBlockIndex:0,
  archivedFirstBuySignature:'2NWQpHiq9MiMpjZLz1ZL12k6niASR6wFyqnN9gNRM7jBkZRYzrLqWC51L8ZGMxe89FCjVDgRtmxMQnbAwTz8xdkF'
},wallet:{
  ephemeral:true,publicKey:payer.publicKey.toBase58(),secretPersisted:false
},builds:[],broadcasts:0,mainnetSpendingLamports:0,
  competitiveFirstBuyProven:false,profitabilityProven:false};
fs.mkdirSync('results',{recursive:true});
function checkpoint(){summary.rpcCalls=rpcCalls.slice(-60);fs.writeFileSync('results/raydium-production-build-result.json',JSON.stringify(summary,null,2));}
function safeError(e){return String(e?.message||e).replace(/https?:\/\/[^\s]+/g,'[RPC URL REDACTED]').slice(0,330);}
async function bounded(label,fn,ms=20000){
  let timer;
  try{return await Promise.race([fn(),new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('BOUNDED_'+label+'_TIMEOUT_'+ms)),ms);
  })]);}finally{clearTimeout(timer);}
}
async function main(){
 checkpoint();
 const rpcStart=performance.now();
 let balances,slot;
 try{
  [balances,slot]=await bounded('RPC',()=>Promise.all([
    conn.getBalance(payer.publicKey,'confirmed'),conn.getSlot('confirmed')
  ]),10000);
  assert.equal(balances,0);
  summary.sourceRpcSlot=slot;
  summary.ephemeralWalletLamports=balances;
 }catch(e){
  summary.rpcError=safeError(e);checkpoint();
  console.log('RAYDIUM_SNIPER_READONLY_RESULT='+JSON.stringify(summary));process.exitCode=2;return;
 }
 summary.rpcLatencyMs=+(performance.now()-rpcStart).toFixed(2);checkpoint();
 // Two consecutive production build attempts: cold SDK + warmed SDK.
 for(let i=0;i<2;i++){
   const sample={trial:i+1,amountSol:0.001,slippageFraction:0.05,
     venue:'CPMM',realPool:true,preSubmissionOnly:true};
   const start=performance.now();
   try{
     const tx=await bounded('BUILD',()=>swap.buildTx(
       'buy',0.001,mint,{id:pool,type:'CPMM'},'CPMM',0.05),25000);
     sample.buildMs=+(performance.now()-start).toFixed(2);
     if(!(tx instanceof VersionedTransaction))throw Error('VERSIONED_TRANSACTION_NOT_RETURNED');
     if(!tx.message.staticAccountKeys[0].equals(payer.publicKey))throw Error('UNEXPECTED_PAYER');
     verifySignedVersionedTransaction(tx);
     const nonzero=tx.signatures.filter(sig=>sig.some(x=>x!==0)).length;
     if(nonzero===0)throw Error('NO_ED25519_SIGNATURE');
     sample.signed=true;
     sample.signedTransactionBytes=tx.serialize().length;
     sample.requiredSignatures=tx.message.header.numRequiredSignatures;
     sample.signaturesPresent=nonzero;
     sample.blockhash=tx.message.recentBlockhash;
     const simStart=performance.now();
     try{
       const sim=await bounded('SIM',()=>conn.simulateTransaction(tx,{
         sigVerify:true,commitment:'confirmed'
       }),15000);
       sample.simulationMs=+(performance.now()-simStart).toFixed(2);
       sample.simulationPassed=!sim.value.err;
       sample.simulationError=sim.value.err||null;
       sample.simulationLogsTail=(sim.value.logs||[]).slice(-4);
       sample.simulationUnits=sim.value.unitsConsumed;
     }catch(e){
       sample.simulationMs=+(performance.now()-simStart).toFixed(2);
       sample.simulationError=safeError(e);
       sample.simulationPassed=false;
     }
     sample.buildStatus='SIGNED';
   }catch(e){
     sample.buildMs=+(performance.now()-start).toFixed(2);
     sample.buildStatus='FAILED';sample.error=safeError(e);
   }
   summary.builds.push(sample);
   checkpoint();
 }
 const winnerSlots=summary.verifiedOnchainSource.observedFirstBuySlot-
                   summary.verifiedOnchainSource.creationSlot;
 summary.competitorFirstBuyerLagSlots=winnerSlots;
 summary.referenceOnly='Five-slot gap is an actual historic observation; no inference that our builder would land first.';
 summary.readiness=summary.builds.every(b=>b.buildStatus==='SIGNED')?
   'SIGNED_BUILDER_REPRODUCED':'NOT_PROVEN';
 summary.canBroadcast=false;
 checkpoint();
 console.log('RAYDIUM_SNIPER_READONLY_RESULT='+JSON.stringify(summary));
 if(summary.readiness!=='SIGNED_BUILDER_REPRODUCED')process.exitCode=2;
}
main().catch(e=>{
 summary.unexpectedError=safeError(e);checkpoint();
 console.log('RAYDIUM_SNIPER_READONLY_RESULT='+JSON.stringify(summary));
 process.exitCode=2;
});

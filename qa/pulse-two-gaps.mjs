import {Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {SwapExecutor} from '../src/execution.mjs';
import {extractSignals} from '../src/detectors.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
import {WSOL,LAUNCHLAB} from '../src/config.mjs';
if(process.env.PULSE_TARGET_AUTH!=='AUTHORIZE_TWO_GAPS_020')throw Error('Authorization missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;
try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const ex=new SwapExecutor(process.env.RPC_URL,process.env.JUPITER_API_KEY||''),c=ex.conn;
const log=(k,v)=>console.log(k+'='+JSON.stringify(v)),sleep=n=>new Promise(r=>setTimeout(r,n));
let gross=0n, packets=0;
async function guard(packet){
 const tx=VersionedTransaction.deserialize(Buffer.from(packet)),keys=tx.message.staticAccountKeys;
 if(keys[0].toBase58()!==owner&&!(keys[1]?.toBase58()===owner&&keys.some(k=>k.toBase58()==='61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH')))throw Error('Unexpected payer');
 if(++packets>6)throw Error('Packet limit');
 const sim=await c.simulateTransaction(tx,{commitment:'confirmed',sigVerify:false,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await c.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Simulation failed');
 const cost=BigInt(Math.max(0,before-after))+150000n;
 if(cost>5000000n||gross+cost>10000000n)throw Error('Spend cap');
 gross+=cost;log('TARGET_GUARD',{gross:String(gross),cost:String(cost)});
}
const send=c.sendRawTransaction.bind(c);
c.sendRawTransaction=async(p,o)=>{await guard(p);return send(p,o)};
const fetchOrig=globalThis.fetch;
globalThis.fetch=async(u,o)=>{
 if(String(u)==='https://api.jup.ag/swap/v2/execute'&&o?.method==='POST')await guard(Buffer.from(JSON.parse(o.body).signedTransaction,'base64'));
 return fetchOrig(u,o);
};
async function settle(sig,height){
 for(let i=0;i<90;i++){
  const s=(await c.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];
  if(s?.confirmationStatus==='finalized'){if(s.err)throw Error('Finalized failure '+sig);return}
  if(!s&&height&&await c.getBlockHeight('finalized')>height+2)throw Error('Expired '+sig);
  await sleep(1000);
 }throw Error('Unresolved '+sig);
}
async function roundtrip(label,mint,mode,pool,buyMode=mode,amount='100000'){
 if(await ex.balance(mint,owner)!==0n)throw Error('Existing inventory '+mint);
 let prepared=null;
 const policy={routeMode:mode,pool,submissionMode:'rpc',priorityFeeLamports:'50000',maxOverheadLamports:'5000000',onPrepared:m=>{prepared=m;log('TARGET_PREPARED',{label,...m})}};
 let buy;
 try{buy=await ex.jupiterSwap(WSOL,mint,amount,signer,1500,{...policy,routeMode:buyMode})}
 catch(e){
  if(prepared)throw e;
  log('TARGET_BUY_REFUSAL',{label,mode:buyMode,error:e.message.slice(0,180)});
  buy=await ex.jupiterSwap(WSOL,mint,amount,signer,1500,{...policy,routeMode:'fast-rpc',dexes:'Raydium CPMM,Orca V2'});
 }
 await settle(buy.signature,prepared?.lastValidBlockHeight);
 const qty=await ex.balance(mint,owner);if(qty<=0n)throw Error('No buy inventory');
 prepared=null;let sell,exitMode=mode;
 try{sell=await ex.jupiterSwap(mint,WSOL,String(qty),signer,5000,policy)}
 catch(e){
  if(prepared)throw e;
  log('TARGET_EXIT_REFUSAL',{label,error:String(e.message).slice(0,240)});
  exitMode='managed-metis';sell=await ex.jupiterSwap(mint,WSOL,String(qty),signer,5000,{...policy,routeMode:exitMode});
 }
 await settle(sell.signature,prepared?.lastValidBlockHeight);
 const remaining=await ex.balance(mint,owner);
 log('TARGET_RESULT',{label,mint,pool,buy:buy.signature,sell:sell.signature,exitMode,remaining:String(remaining)});
 if(remaining!==0n)throw Error('Residual inventory');
}
const task=process.env.TARGET_KIND;
if(task==='rfq'){
 const mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
 // Require a matching RFQ sell order before opening a position.
 async function quote(a,b,n,taker){
  const u=new URL('https://api.jup.ag/swap/v2/order');
  for(const [k,v] of Object.entries({inputMint:a,outputMint:b,amount:String(n),...(taker?{taker:owner}:{}),excludeRouters:'metis,dflow,okx',maxSupportedTransactionVersion:'0'}))u.searchParams.set(k,v);
  const r=await fetch(u,{headers:process.env.JUPITER_API_KEY?{'x-api-key':process.env.JUPITER_API_KEY}:{},signal:AbortSignal.timeout(12000)});
  const j=await r.json();if(!r.ok||j.router!=='jupiterz'||!j.outAmount||taker&&!j.transaction)throw Error('RFQ '+r.status+' '+String(j.router||'')+' code '+String(j.errorCode??'none'));return j;
 }
 let available=false;
 for(let i=0;i<3&&!available;i++){
  try{const b=await quote(WSOL,mint,1000000,false);await quote(mint,WSOL,b.outAmount,false);available=true}catch(e){log('RFQ_UNAVAILABLE',{attempt:i+1,error:e.message});await sleep(2000)}
 }
 if(available)await roundtrip('JupiterZ sell',mint,'managed-rfq',undefined,'managed-metis','1000000');
 else log('TARGET_NO_TRADE',{reason:'No two-sided JupiterZ quote'});

}else if(task==='migration'){
 const seen=new Set(),deadline=Date.now()+420000;let found=false,receipts=0,readErrors=0,reported=0;
 while(Date.now()<deadline&&!found){
  const sigs=await c.getSignaturesForAddress(new PublicKey(LAUNCHLAB),{limit:100},'confirmed');
  for(const h of sigs){
   if(h.err||seen.has(h.signature))continue;seen.add(h.signature);
   if(!h.blockTime||Date.now()/1000-h.blockTime>120)continue;
   await sleep(250);
   let tx;try{tx=await fetchRawReceipt(process.env.RPC_URL,h.signature)}catch{readErrors++;continue}
   if(!tx?.meta||tx.meta.err)continue;
   receipts++;
   if(tx.meta.logMessages?.some(x=>/Instruction: MigrateToCpswap/i.test(x))){reported++;log('TARGET_MIGRATION_RECEIPT',{signature:h.signature,signals:extractSignals(tx),logs:tx.meta.logMessages.filter(x=>/MigrateToCpswap|InitializeWithPermission/i.test(x))})}
   for(const s of extractSignals(tx).filter(s=>s.kind==='migration'&&s.venue==='launchlab'&&s.solOnly)){
    log('TARGET_MIGRATION',s);
    try{
     const q=await ex.quote(WSOL,s.mint,'100000',1500,{provider:'Raydium CPMM Direct',owner,pool:s.pool});
     if(q.priceImpact>5)continue;
     await roundtrip('LaunchLab to CPMM',s.mint,'direct-raydium',s.pool);found=true;break;
    }catch(e){log('TARGET_MIGRATION_ERROR',{error:e.message});throw e}
   }
   if(found)break;
  }
  await sleep(5000);
 }
 if(!found)log('TARGET_NO_TRADE',{reason:'No fresh verified LaunchLab to CPMM migration in observation window',scanned:seen.size,receipts,readErrors,reported});
}else throw Error('Unknown target');
const inventory=[];
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID}=await import('@solana/spl-token');
for(const programId of [TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID]){
 const r=await c.getParsedTokenAccountsByOwner(signer.publicKey,{programId},'finalized');
 for(const a of r.value){const i=a.account.data.parsed.info;if(i.tokenAmount.amount!=='0')inventory.push({mint:i.mint,amount:i.tokenAmount.amount})}
}
log('TARGET_FINAL',{gross:String(gross),balance:await c.getBalance(signer.publicKey,'finalized'),inventory});
if(inventory.length)throw Error('Nonzero inventory requires reconciliation');

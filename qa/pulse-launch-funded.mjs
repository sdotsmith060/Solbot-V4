import fs from 'node:fs';
import {Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {SwapExecutor} from '../src/execution.mjs';
import {WSOL} from '../src/config.mjs';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Authorization missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs',mint='5BpVzbxeiVWpGFSw5JHYN56fbuBF97Ui9qyzq69smray';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const ex=new SwapExecutor(process.env.RPC_URL,process.env.JUPITER_API_KEY||''),conn=ex.conn;
const delay=ms=>new Promise(r=>setTimeout(r,ms));let gross=70000000n,packets=0;const results=[];
const send=conn.sendRawTransaction.bind(conn);
async function guardPacket(p){
 const tx=VersionedTransaction.deserialize(Buffer.from(p));if(tx.message.staticAccountKeys[0].toBase58()!==owner||++packets>12)throw Error('Invalid payer or packet limit');
 const sim=await conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await conn.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Signed simulation failed');
 const guard=BigInt(Math.max(0,before-after))+150000n;if(guard>5000000n||gross+guard>120000000n)throw Error('Combined cap exceeded');
 gross+=guard;console.log('PULSE_GUARD='+JSON.stringify({gross:gross.toString(),guard:guard.toString()}));
}
conn.sendRawTransaction=async(p,o)=>{await guardPacket(p);return send(p,o)};
const originalFetch=globalThis.fetch;globalThis.fetch=async(url,init)=>{
 if(String(url).includes('block-engine.jito.wtf')&&init?.method==='POST'){const b=JSON.parse(init.body);await guardPacket(Buffer.from(b.params[0],'base64'))}
 return originalFetch(url,init);
};
async function settle(sig,height){
 for(let i=0;i<90;i++){const s=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];
  if(s?.confirmationStatus==='finalized')return s.err?'failed':'finalized';
  if(!s&&height&&await conn.getBlockHeight('finalized')>height+2)return 'expired';
  await delay(1000)
 }throw Error('Unresolved '+sig)
}
for(const dex of ['Raydium Launchlab']){
 let prepared=null,buy=null,opened=false;
 const policy={routeMode:'fast-rpc',dexes:dex,submissionMode:'jito',jitoTipLamports:'10000',priorityFeeLamports:'50000',maxOverheadLamports:'5000000',
   onPrepared:m=>{prepared=m;console.log('PULSE_PREPARED='+JSON.stringify({dex,...m}))}};
 try{
  if(await ex.balance(mint,owner)!==0n)throw Error('Existing token inventory');
  buy=await ex.jupiterSwap(WSOL,mint,'100000',signer,1500,policy);
  const b=await settle(buy.signature,prepared.lastValidBlockHeight);if(b!=='finalized'){results.push({dex,state:'buy-'+b});continue}
  opened=true;const qty=await ex.balance(mint,owner);if(qty<=0n)throw Error('Buy inventory unresolved');
  prepared=null;let sell=null,state;
  try{sell=await ex.jupiterSwap(mint,WSOL,qty.toString(),signer,5000,policy);
   state=await settle(sell.signature,prepared.lastValidBlockHeight);
  }catch(e){
   if(prepared)throw e;
   state='unsigned-refusal';
  }
  if(state!=='finalized'){
   console.log('PULSE_EXIT_FALLBACK='+JSON.stringify({dex,signature:sell?.signature,state}));
   prepared=null;sell=await ex.jupiterSwap(mint,WSOL,qty.toString(),signer,5000,{...policy,routeMode:'managed-metis',submissionMode:'rpc',dexes:undefined});
   if(await settle(sell.signature,prepared.lastValidBlockHeight)!=='finalized')throw Error('Fallback exit unresolved');
   results.push({dex,state:'closed-via-fallback',buy:buy.signature,sell:sell.signature});opened=false;continue
  }
  const left=await ex.balance(mint,owner);if(left!==0n)throw Error('Residual token');
  results.push({dex,state:'closed',buy:buy.signature,sell:sell.signature,remaining:left.toString()});opened=false;
 }catch(e){results.push({dex,state:opened?'exit-unresolved':prepared?'submission-unresolved':'unsigned-refusal',error:e.message.slice(0,220)});
  if(opened||prepared){console.error('PULSE_DEX='+JSON.stringify({results,gross:gross.toString()}));throw e}}
 await delay(2200);
}
fs.writeFileSync('/tmp/pulse-dex-proof.json',JSON.stringify({results,gross:gross.toString()}));
console.log('PULSE_DEX='+JSON.stringify({results,gross:gross.toString()}));

import fs from 'node:fs';
import {Connection,Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {SwapExecutor} from '../src/execution.mjs';
import {WSOL} from '../src/config.mjs';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Authorization missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs',mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const ex=new SwapExecutor(process.env.RPC_URL,process.env.JUPITER_API_KEY||''),conn=ex.conn;
const delay=ms=>new Promise(r=>setTimeout(r,ms));let gross=58000000n,packets=0,prepared=false;const results=[];
async function guard(packet){
 const tx=VersionedTransaction.deserialize(Buffer.from(packet));
 if(!(tx.message.staticAccountKeys[0].toBase58()===owner||tx.message.staticAccountKeys[1]?.toBase58()===owner&&tx.message.staticAccountKeys.some(k=>k.toBase58()==='61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH'))||++packets>16)throw Error('Invalid payer or packet limit');
 const sim=await conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:false,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await conn.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Signed simulation failed');
 const cost=BigInt(Math.max(0,before-after))+150000n;if(cost>5000000n||gross+cost>120000000n)throw Error('Combined cap exceeded');
 gross+=cost;console.log('PULSE_GUARD='+JSON.stringify({gross:gross.toString(),cost:cost.toString()}));
}
const send=conn.sendRawTransaction.bind(conn);
conn.sendRawTransaction=async(p,o)=>{await guard(p);return send(p,o)};
const fetchOriginal=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
 if(String(url)==='https://api.jup.ag/swap/v2/execute'&&init?.method==='POST'){
  const b=JSON.parse(init.body);await guard(Buffer.from(b.signedTransaction,'base64'));
 }
 return fetchOriginal(url,init);
};
async function finalized(sig){for(let n=0;n<60;n++){const s=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];if(s?.confirmationStatus==='finalized'){if(s.err)throw Error('Finalized failure '+sig);return}await delay(1000)}throw Error('Unresolved '+sig)}
async function held(){return ex.balance(mint,owner)}
for(const mode of ['managed-rfq']){
 prepared=false;let buy=null;
 try{
  if(await held()!==0n)throw Error('Existing USDC inventory');
  const policy={routeMode:mode,submissionMode:'rpc',priorityFeeLamports:'50000',maxOverheadLamports:'5000000',
   onPrepared:m=>{prepared=true;console.log('PULSE_PREPARED='+JSON.stringify({mode,...m}))}};
  const before=await conn.getBalance(signer.publicKey,'finalized');
  buy=await ex.jupiterSwap(WSOL,mint,'100000',signer,1500,policy);
  await finalized(buy.signature);const qty=await held();if(qty<=0n)throw Error('Buy inventory unresolved');
  prepared=false;let sell,exitMode=mode;
  try{sell=await ex.jupiterSwap(mint,WSOL,qty.toString(),signer,5000,policy)}
  catch(e){if(prepared)throw e;exitMode='managed-metis';sell=await ex.jupiterSwap(mint,WSOL,qty.toString(),signer,5000,{...policy,routeMode:'managed-metis'})}
  await finalized(sell.signature);const left=await held();if(left!==0n)throw Error('Residual USDC');
  results.push({mode,state:exitMode===mode?'closed':'closed-via-fallback',exitMode,buy:buy.signature,sell:sell.signature,units:qty.toString(),remaining:left.toString(),before,after:await conn.getBalance(signer.publicKey,'finalized')});
 }catch(e){
  results.push({mode,state:prepared||buy?'unresolved':'unsigned-refusal',error:String(e.message).slice(0,250)});
  if(prepared||buy){console.error('PULSE_MANAGED='+JSON.stringify({results,gross:gross.toString()}));throw e}
 }
}
fs.writeFileSync('/tmp/pulse-managed-proof.json',JSON.stringify({results,gross:gross.toString()},null,2));
console.log('PULSE_MANAGED='+JSON.stringify({results,gross:gross.toString()}));

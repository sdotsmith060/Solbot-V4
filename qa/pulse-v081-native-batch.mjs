import fs from 'node:fs';
import {Connection,Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {WSOL,PUMP} from '../src/config.mjs';
import {DBC,DAMM2,AMMV4,DLMM} from '../src/venues.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
import {classifyWalletSwap} from '../src/copy.mjs';
import {SwapExecutor} from '../src/execution.mjs';
import {buildPumpCurveOrder} from '../src/pump-curve-route.mjs';
import {buildMeteoraOrder} from '../src/meteora-route.mjs';
import {buildAmmv4Order} from '../src/ammv4-route.mjs';
import {buildDlmmOrder} from '../src/dlmm-route.mjs';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Authorization missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const ex=new SwapExecutor(process.env.RPC_URL),conn=ex.conn;
const balance=()=>conn.getBalance(signer.publicKey,'finalized');
const holdings=async mint=>{const r=await conn.getParsedTokenAccountsByOwner(signer.publicKey,{mint:new PublicKey(mint)},'finalized');return r.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n)};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
let gross=30000000n,packets=0;const results=[];
const send=conn.sendRawTransaction.bind(conn);
conn.sendRawTransaction=async(packet,opts)=>{
 const tx=VersionedTransaction.deserialize(Buffer.from(packet));
 if(tx.message.staticAccountKeys[0].toBase58()!==owner||++packets>20)throw Error('Invalid payer or packet limit');
 const sim=await conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await conn.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Signed simulation failed');
 const guard=BigInt(Math.max(0,before-after))+150000n;
 if(guard>5000000n||gross+guard>120000000n)throw Error('Combined cap exceeded');
 gross+=guard;console.log('PULSE_GUARD='+JSON.stringify({gross:gross.toString(),guard:guard.toString()}));
 return send(packet,opts);
};
async function finalized(sig){for(let n=0;n<60;n++){const s=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];if(s?.confirmationStatus==='finalized'){if(s.err)throw Error('Finalized failure '+sig);return s}await delay(1000)}throw Error('Unresolved signature '+sig)}
const routes=[
 ['dbc',DBC, (p)=>buildMeteoraOrder(conn,'dbc',p,50000)],
 ['curve',PUMP, (p)=>buildPumpCurveOrder(conn,p,50000)],
 ['ammv4',AMMV4,(p)=>buildAmmv4Order(conn,p,50000)],
 ['dlmm',DLMM,(p)=>buildDlmmOrder(conn,p,50000)]
];
for(const [kind,program,build] of routes){
 let candidate=null;
 try{
  const sigs=await conn.getSignaturesForAddress(new PublicKey(program),{limit:45},'confirmed');
  for(const h of sigs){if(h.err)continue;
   try{
    const tx=await fetchRawReceipt(process.env.RPC_URL,h.signature),source=tx?.transaction?.message?.accountKeys?.[0];
    if(typeof source!=='string'||!Number.isInteger(tx.blockTime))continue;
    const s=classifyWalletSwap(tx,source,tx.blockTime*1000+1000,120000);
    if(!s||s.nativeVenue!==kind||!s.mint||kind!=='curve'&&!s.pool||await holdings(s.mint)>0n)continue;
    const p={inputMint:WSOL,outputMint:s.mint,amount:'100000',owner,slippageBps:1500,pool:s.pool||undefined};
    const q=await build(p);
    if(q.priceImpact!=null&&Number(q.priceImpact)>5)continue;
    const reverse=await build({...p,inputMint:s.mint,outputMint:WSOL,amount:q.outAmount,slippageBps:5000,pool:q.pool});
    if(BigInt(reverse.outAmount)<70000n)continue;
    candidate={mint:s.mint,pool:q.pool};break;
   }catch(e){await delay(180)}
  }
  if(!candidate){results.push({kind,state:'no-eligible-candidate'});continue}
  const {mint,pool}=candidate,policy={routeMode:'direct-'+kind,pool,submissionMode:'rpc',priorityFeeLamports:'50000',maxOverheadLamports:'5000000',
   onPrepared:m=>console.log('PULSE_PREPARED='+JSON.stringify({kind,...m}))};
  const before=await balance(),initial=await holdings(mint);if(initial!==0n)throw Error('Existing inventory');
  const buy=await ex.jupiterSwap(WSOL,mint,'100000',signer,1500,policy);
  await finalized(buy.signature);
  const qty=await holdings(mint);if(qty<=0n)throw Error('Buy inventory unresolved');
  // Any exit failure halts the entire batch until the position is reconciled.
  let sell=await ex.jupiterSwap(mint,WSOL,qty.toString(),signer,5000,policy);
  await finalized(sell.signature);
  const left=await holdings(mint),after=await balance();if(left!==0n)throw Error('Residual position '+mint);
  results.push({kind,state:'closed',mint,pool,buy:buy.signature,sell:sell.signature,units:qty.toString(),remaining:left.toString(),before,after});
 }catch(e){
  results.push({kind,state:'failed-or-unresolved',error:String(e.message).slice(0,240),candidate});
  console.error('PULSE_BATCH='+JSON.stringify({results,gross:gross.toString()}));throw e;
 }
}
fs.writeFileSync('/tmp/pulse-batch-proof.json',JSON.stringify({results,gross:gross.toString()},null,2));
console.log('PULSE_BATCH='+JSON.stringify({results,gross:gross.toString()}));

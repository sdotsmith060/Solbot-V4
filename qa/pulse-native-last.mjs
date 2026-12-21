import fs from 'node:fs';
import {Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {SwapExecutor} from '../src/execution.mjs';
import {PUMP,WSOL} from '../src/config.mjs';import {DLMM,isSwapInstruction} from '../src/venues.mjs';
import {buildPumpCurveOrder} from '../src/pump-curve-route.mjs';import {buildDlmmOrder} from '../src/dlmm-route.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';import bs58 from 'bs58';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Authorization missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const ex=new SwapExecutor(process.env.RPC_URL,process.env.JUPITER_API_KEY||''),conn=ex.conn;
const delay=ms=>new Promise(r=>setTimeout(r,ms));let gross=50000000n,packets=0;const results=[];
const send=conn.sendRawTransaction.bind(conn);
conn.sendRawTransaction=async(p,o)=>{
 const tx=VersionedTransaction.deserialize(Buffer.from(p));if(tx.message.staticAccountKeys[0].toBase58()!==owner||++packets>8)throw Error('Invalid payer or packet limit');
 const sim=await conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await conn.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Signed simulation failed');
 const guard=BigInt(Math.max(0,before-after))+150000n;if(guard>5000000n||gross+guard>120000000n)throw Error('Combined cap exceeded');
 gross+=guard;console.log('PULSE_GUARD='+JSON.stringify({gross:gross.toString(),guard:guard.toString()}));return send(p,o)
};
async function settle(sig,height){for(let i=0;i<90;i++){const s=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];
 if(s?.confirmationStatus==='finalized')return s.err?'failed':'finalized';
 if(!s&&height&&await conn.getBlockHeight('finalized')>height+2)return 'expired';await delay(1000)
}throw Error('Unresolved '+sig)}
for(const [kind,program,build] of [['curve',PUMP,buildPumpCurveOrder],['dlmm',DLMM,buildDlmmOrder]]){
 let candidate=null;const errors={};
 try{
 const sigs=await conn.getSignaturesForAddress(new PublicKey(program),{limit:80},'confirmed');
 for(const h of sigs){if(h.err)continue;await delay(400);
  try{
   const tx=await fetchRawReceipt(process.env.RPC_URL,h.signature);if(!tx?.meta||tx.meta.err)continue;
   const keys=[...tx.transaction.message.accountKeys,...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])];
   const ixs=[...tx.transaction.message.instructions,...(tx.meta.innerInstructions||[]).flatMap(x=>x.instructions||[])];
   const ix=ixs.find(i=>keys[i.programIdIndex]===program&&isSwapInstruction(program,bs58.decode(i.data)));if(!ix)continue;
   const rows=[...(tx.meta.preTokenBalances||[]),...(tx.meta.postTokenBalances||[])];
   const mints=[...new Set(rows.map(x=>x.mint).filter(m=>m!==WSOL))];
   for(const mint of mints){try{
    if(await ex.balance(mint,owner)>0n)continue;
    const pool=kind==='dlmm'?keys[ix.accounts[0]]:undefined;
    const q=await build(conn,{inputMint:WSOL,outputMint:mint,amount:'100000',owner,slippageBps:1500,pool},50000);
    if(q.priceImpact!=null&&Number(q.priceImpact)>5)continue;
    if(kind==='dlmm'){const rev=await build(conn,{inputMint:mint,outputMint:WSOL,amount:q.outAmount,owner,slippageBps:5000,pool:q.pool},50000);if(BigInt(rev.outAmount)<70000n)continue}
    candidate={mint,pool:q.pool};break
   }catch(e){const k=e.message.slice(0,85);errors[k]=(errors[k]||0)+1}}
   if(candidate)break
  }catch(e){const k=e.message.slice(0,85);errors[k]=(errors[k]||0)+1}
 }
 }catch(e){errors[e.message.slice(0,85)]=1}
 if(!candidate){results.push({kind,state:'no-eligible-candidate',errors});continue}
 let prepared=null;const policy={routeMode:'direct-'+kind,pool:candidate.pool,submissionMode:'rpc',priorityFeeLamports:'50000',maxOverheadLamports:'5000000',
  onPrepared:m=>{prepared=m;console.log('PULSE_PREPARED='+JSON.stringify({kind,...m}))}};
 try{
 const buy=await ex.jupiterSwap(WSOL,candidate.mint,'100000',signer,1500,policy);
 const bs=await settle(buy.signature,prepared.lastValidBlockHeight);if(bs!=='finalized'){results.push({kind,state:'buy-'+bs});continue}
 const qty=await ex.balance(candidate.mint,owner);if(qty<=0n)throw Error('Buy inventory unresolved');
 prepared=null;let sell=null,state;
 try{sell=await ex.jupiterSwap(candidate.mint,WSOL,qty.toString(),signer,5000,policy);state=await settle(sell.signature,prepared.lastValidBlockHeight)}
 catch(e){if(prepared)throw e;state='unsigned-refusal'}
 if(state!=='finalized'){
  prepared=null;sell=await ex.jupiterSwap(candidate.mint,WSOL,qty.toString(),signer,5000,{...policy,routeMode:'managed-metis'});
  if(await settle(sell.signature,prepared.lastValidBlockHeight)!=='finalized')throw Error('Fallback unresolved');
  results.push({kind,state:'closed-via-fallback',buy:buy.signature,sell:sell.signature});continue
 }
 const left=await ex.balance(candidate.mint,owner);if(left!==0n)throw Error('Residual inventory');
 results.push({kind,state:'closed',...candidate,buy:buy.signature,sell:sell.signature,remaining:left.toString()})
 }catch(e){console.error('PULSE_NATIVE_LAST='+JSON.stringify({results,kind,candidate,error:e.message,gross:gross.toString()}));throw e}
}
fs.writeFileSync('/tmp/pulse-native-last.json',JSON.stringify({results,gross:gross.toString()},null,2));console.log('PULSE_NATIVE_LAST='+JSON.stringify({results,gross:gross.toString()}));

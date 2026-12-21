// Three bounded native route round trips through the unchanged buyer engine.
import fs from 'node:fs';
import {Connection,Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Funded route authorization missing');
if(!process.env.RPC_URL||!process.env.SOLBOT_TEST_KEYPAIR_B64)throw Error('Test RPC or signer missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
process.env.SNIPER_DATA_DIR='/tmp/pulse-native-batch-state';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const priorBalance=115670625n,priorGrossUpper=27437977n,cap=120000000n;
const routes=[
 {kind:'damm2',venue:'meteora',mode:'direct-damm2',mint:'5VfbB85Xi2Czp32a6VFGet7eYXveKhSwRZUbtST7YxAW',pool:'9y55zLjjkQRcab1eGNj6dhGixq9vCqMZ9ZAB4eNkn1x1',reference:'51oJYznDPYDgsRzn8o39eJWvRV4Ycure62Z6tddDhJXWwzCBEX2NqUcYvYr1K4BVyW2dUrqeqyYvZcMog3Afwkj5'},
 {kind:'dbc',venue:'meteora',mode:'direct-dbc',mint:'G3Db2fABUfDBp11587K82s92Vfp9VDAetCYp9QfRXrEi',pool:'Edjp91u7wpSHdpCFxfqzVmMt1kzCUgwE3msnDMN1J25J',reference:'5r8n9G5vpNpKPpF5RKVknNx53Rnu2djBfPfNyjX6TfQKP5UM3pHEqd8tGZyTaMeq25GyXSXmHvJcixeHvDx246qB'},
 {kind:'curve',venue:'pump',mode:'direct-curve',mint:'GTo3cGPjm75TW4TsGQUPcv62f4rBeTLzritn146Hpump',pool:'GPY1mem9PxBuq1Ta3nqd6TMRnm3yCLsLKnUBYKsRTioW',reference:'3VGkZwbkMHty1naooXP9ZNwdJ3KdAqY94M6v8k33srjqCq3fBYcbuC2RMxbjKontVS5uNaAGCJ3BzaFcZxKv3Y16'}
];
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let secret;
try{secret=Uint8Array.from(JSON.parse(raw.toString('utf8')))}catch{secret=Uint8Array.from(raw)}
const signer=secret.length===64?Keypair.fromSecretKey(Uint8Array.from(secret)):secret.length===32?Keypair.fromSeed(Uint8Array.from(secret)):null;
raw.fill(0);secret.fill(0);if(!signer||signer.publicKey.toBase58()!==owner)throw Error('Test signer mismatch');
const conn=new Connection(process.env.RPC_URL,'confirmed'),key=new PublicKey(owner);
if(BigInt(await conn.getBalance(key,'finalized'))!==priorBalance)throw Error('Wallet changed since prior finalized CPMM test');
const {SniperEngine}=await import('../src/engine.mjs');
const wallet={exists:()=>true,get unlocked(){return true},get publicKey(){return owner},get signer(){return signer}};
const noop=()=>({start:async()=>{},stop:async()=>{}});
let reserved=0n;const packets=[],results=[];
const original=Connection.prototype.sendRawTransaction;
Connection.prototype.sendRawTransaction=async function(packet,options){
 const tx=VersionedTransaction.deserialize(Buffer.from(packet));
 if(tx.message.staticAccountKeys[0]?.toBase58()!==owner||packets.length>=6||!tx.signatures[0]?.some(x=>x!==0))
   throw Error('Unapproved payer, unsigned packet or seventh broadcast');
 const balance=BigInt(await this.getBalance(key,'confirmed'));
 const sim=await this.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,replaceRecentBlockhash:false,
   accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value?.accounts?.[0]?.lamports;
 if(sim.value?.err!==null||!Number.isSafeInteger(after)||after<0)throw Error('Signed packet simulation failed; no broadcast');
 const debit=balance>BigInt(after)?balance-BigInt(after):0n,guard=debit+150000n;
 if(debit>5000000n||priorGrossUpper+reserved+guard>cap)throw Error('Combined 0.12 SOL cap blocks broadcast');
 reserved+=guard;packets.push({debitLamports:debit.toString(),reservedLamports:guard.toString()});
 return original.call(this,packet,options);
};
try{
 for(const route of routes){
  const pathPackets=packets.length;
  const engine=new SniperEngine(wallet,{rpcUrl:process.env.RPC_URL,apiKey:'',watcherFactory:noop});
  engine.configure({mode:'launch',venue:route.venue,paper:false,feedSource:'network',autoBuy:true,autoSell:false,
    routeMode:route.mode,submissionMode:'rpc',buySol:.001,maxSessionSol:.033,maxPurchases:3,maxOpenPositions:1,
    maxOverheadSol:.005,priorityFeeSol:.00005,jitoTipSol:.00001,slippageBps:2500,sellSlippageBps:2500,
    maxPriceImpactPercent:0,maxSignalAgeSeconds:120,connectionCommitment:'confirmed'});
  try{
   const before=BigInt(await conn.getBalance(key,'finalized'));
   await engine.start();
   await engine.onSignal({kind:'launch',venue:route.venue,nativeVenue:route.kind,mint:route.mint,pool:route.pool,
     solOnly:true,signature:route.reference,observedAt:Date.now()});
   const p=engine.journal.positions.find(x=>x.status==='open');
   if(!p){
     if(packets.length!==pathPackets||engine.journal.pending().length)throw Error(route.kind+' attempted submission without confirmed buy');
     results.push({kind:route.kind,state:'unsigned-refusal',reference:route.reference,
       reason:engine.journal.attempts.at(-1)?.error||engine.events.find(e=>e.level==='warning')?.message||'No entry'});
     continue;
   }
   await engine.stop();await engine.manualSell(p.id,100);
   const closed=engine.journal.positions.find(x=>x.id===p.id);
   if(closed?.status!=='closed'||!closed.sellSignature)throw Error(route.kind+' exit unresolved');
   let status=null;for(let i=0;i<30;i++){
     status=(await conn.getSignatureStatuses([closed.sellSignature],{searchTransactionHistory:true})).value[0];
     if(status?.confirmationStatus==='finalized')break;
     await new Promise(r=>setTimeout(r,1000));
   }
   if(status?.confirmationStatus!=='finalized'||status.err)throw Error(route.kind+' exit finality unresolved');
   const after=BigInt(await conn.getBalance(key,'finalized'));
   const proof={kind:route.kind,state:'closed',reference:route.reference,referenceReplay:true,mint:route.mint,pool:route.pool,
     buySignature:p.signature,buySlot:p.slot,sellSignature:closed.sellSignature,sellSlot:closed.closeSlot,
     acquiredUnits:p.initialUnits,remainingUnits:closed.units,beforeLamports:before.toString(),afterLamports:after.toString(),
     netWalletDeltaLamports:(after-before).toString(),packets:packets.slice(pathPackets)};
   results.push(proof);console.log('PULSE_NATIVE_ROUTE='+JSON.stringify(proof));
  }finally{if(engine.active)await engine.stop()}
 }
 const proof={results,packets,combinedGrossUpperBoundLamports:(priorGrossUpper+reserved).toString()};
 fs.writeFileSync('/tmp/pulse-native-batch.json',JSON.stringify(proof,null,2),{mode:0o600});
 console.log('PULSE_NATIVE_BATCH='+JSON.stringify(proof));
}catch(e){
 const failure={error:String(e.message).slice(0,240),results,packets,combinedGrossUpperBoundLamports:(priorGrossUpper+reserved).toString()};
 fs.writeFileSync('/tmp/pulse-native-batch-failure.json',JSON.stringify(failure,null,2),{mode:0o600});
 console.error('PULSE_NATIVE_FAILURE='+JSON.stringify(failure));throw e;
}

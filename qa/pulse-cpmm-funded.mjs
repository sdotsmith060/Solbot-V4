// One Raydium CPMM buy and exact exit through the shipped standalone engine.
import fs from 'node:fs';
import {Connection,Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
if(process.env.PULSE_ROUTE_AUTHORIZATION!=='ALL_ROUTES_012_SOL_MAX')throw Error('Funded route authorization missing');
if(!process.env.RPC_URL||!process.env.SOLBOT_TEST_KEYPAIR_B64)throw Error('Test RPC or signer missing');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
process.env.SNIPER_DATA_DIR='/tmp/pulse-cpmm-state';
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const expectedBefore=116540108n,priorGross=25328502n,absoluteCap=120000000n;
const mint='DiK9GkfE8aTo5xKv4qXwBcFFa2rUYeZWAzRWobLX94by';
const pool='6RB47FgLbsDoKimJ3KYSEm9iWyTy6onp1Gd6b5wbRa6c';
const reference='4xhydvgdDzNAkNmQNgwiJ3iuGBRQW6qt7wD1SAqRLCssjMR3iZ7JHR5xpzCasguzYY7srZj8zc5mDfZkReRh5jN3';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let secret;
try{secret=Uint8Array.from(JSON.parse(raw.toString('utf8')))}catch{secret=Uint8Array.from(raw)}
const signer=secret.length===64?Keypair.fromSecretKey(Uint8Array.from(secret)):secret.length===32?Keypair.fromSeed(Uint8Array.from(secret)):null;
raw.fill(0);secret.fill(0);
if(!signer||signer.publicKey.toBase58()!==owner)throw Error('Stored test signer mismatch');
const conn=new Connection(process.env.RPC_URL,'confirmed'),key=new PublicKey(owner);
const before=BigInt(await conn.getBalance(key,'finalized'));
if(before!==expectedBefore)throw Error('Wallet balance differs from prior finalized audit; no trade');
const {SniperEngine}=await import('../src/engine.mjs');
const wallet={exists:()=>true,get unlocked(){return true},get publicKey(){return owner},get signer(){return signer}};
const noop=()=>({start:async()=>{},stop:async()=>{}});
const engine=new SniperEngine(wallet,{rpcUrl:process.env.RPC_URL,apiKey:'',watcherFactory:noop});
engine.configure({mode:'launch',venue:'raydium',paper:false,feedSource:'network',autoBuy:true,autoSell:false,
 routeMode:'direct-raydium',submissionMode:'rpc',buySol:.001,maxSessionSol:.011,maxPurchases:1,maxOpenPositions:1,
 maxOverheadSol:.005,priorityFeeSol:.00005,jitoTipSol:.00001,slippageBps:2500,sellSlippageBps:2500,
 maxPriceImpactPercent:0,maxSignalAgeSeconds:120,connectionCommitment:'confirmed'});
let reserved=0n;const packets=[];
const original=Connection.prototype.sendRawTransaction;
Connection.prototype.sendRawTransaction=async function(packet,options){
 const tx=VersionedTransaction.deserialize(Buffer.from(packet));
 if(tx.message.staticAccountKeys[0]?.toBase58()!==owner||packets.length>=2||!tx.signatures[0]?.some(x=>x!==0))
   throw Error('Unapproved payer, unsigned packet or third broadcast');
 const balance=BigInt(await this.getBalance(key,'confirmed'));
 const sim=await this.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,replaceRecentBlockhash:false,
   accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value?.accounts?.[0]?.lamports;
 if(sim.value?.err!==null||!Number.isSafeInteger(after)||after<0)throw Error('Signed packet simulation failed; no broadcast');
 const debit=balance>BigInt(after)?balance-BigInt(after):0n,guard=debit+150000n;
 if(debit>5000000n||priorGross+reserved+guard>absoluteCap)throw Error('Combined 0.12 SOL cap blocks broadcast');
 reserved+=guard;packets.push({debitLamports:debit.toString(),reservedLamports:guard.toString()});
 return original.call(this,packet,options);
};
try{
 await engine.start();
 // A finalized real CPMM trade supplies the verified pool. This replay tests
 // product execution, not fresh launch detection latency.
 await engine.onSignal({kind:'launch',venue:'raydium',nativeVenue:'cpmm',mint,pool,solOnly:true,
   signature:reference,slot:484263900,observedAt:Date.now()});
 const p=engine.journal.positions.find(x=>x.status==='open');
 if(!p)throw Error('No confirmed CPMM buy; '+JSON.stringify(engine.journal.attempts.map(a=>({state:a.state,error:a.error,signature:a.signature}))));
 await engine.stop();await engine.manualSell(p.id,100);
 const closed=engine.journal.positions.find(x=>x.id===p.id);
 if(closed?.status!=='closed'||!closed.sellSignature)throw Error('CPMM exit not reconciled');
 let status=null;for(let i=0;i<30;i++){
   status=(await conn.getSignatureStatuses([closed.sellSignature],{searchTransactionHistory:true})).value[0];
   if(status?.confirmationStatus==='finalized')break;
   await new Promise(r=>setTimeout(r,1000));
 }
 if(status?.confirmationStatus!=='finalized'||status.err)throw Error('CPMM exit finality unresolved');
 const after=BigInt(await conn.getBalance(key,'finalized'));
 const proof={kind:'cpmm',network:'solana-mainnet-beta',reference,referenceReplay:true,mint,pool,
   buySignature:p.signature,buySlot:p.slot,sellSignature:closed.sellSignature,sellSlot:closed.closeSlot,
   acquiredUnits:p.initialUnits,remainingUnits:closed.units,beforeLamports:before.toString(),afterLamports:after.toString(),
   netWalletDeltaLamports:(after-before).toString(),packets,combinedGrossUpperBoundLamports:(priorGross+reserved).toString()};
 fs.writeFileSync('/tmp/pulse-cpmm-proof.json',JSON.stringify(proof,null,2),{mode:0o600});
 console.log('PULSE_CPMM_FUNDED='+JSON.stringify(proof));
}catch(e){
 const failure={error:String(e.message).slice(0,240),packets,
  attempts:engine.journal.attempts.map(a=>({state:a.state,signature:a.signature,error:a.error})),
  positions:engine.journal.positions.map(p=>({status:p.status,mint:p.mint,signature:p.signature,sellSignature:p.sellSignature,units:p.units}))};
 fs.writeFileSync('/tmp/pulse-cpmm-failure.json',JSON.stringify(failure,null,2),{mode:0o600});
 console.error('PULSE_CPMM_FAILURE='+JSON.stringify(failure));throw e;
}finally{if(engine.active)await engine.stop()}

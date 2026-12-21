import {Keypair,TransactionMessage,VersionedTransaction,SystemProgram} from '@solana/web3.js';
import {performance} from 'node:perf_hooks';
const signer=Keypair.generate(), recipient=Keypair.generate().publicKey, hash=Keypair.generate().publicKey.toBase58();
const message=new TransactionMessage({payerKey:signer.publicKey,recentBlockhash:hash,instructions:[SystemProgram.transfer({fromPubkey:signer.publicKey,toPubkey:recipient,lamports:1000})]}).compileToV0Message();
function run(){const tx=new VersionedTransaction(message);tx.sign([signer]);return tx.serialize()}
for(let i=0;i<100;i++)run();
const ms=[];for(let i=0;i<500;i++){const t=performance.now();run();ms.push(performance.now()-t)}
ms.sort((a,b)=>a-b);const pct=p=>+ms[Math.ceil(p*ms.length)-1].toFixed(3);
console.log(JSON.stringify({samples:ms.length,p50Ms:pct(.5),p95Ms:pct(.95),p99Ms:pct(.99),under15:ms.filter(x=>x<15).length,scope:'local v0 signing and serialization of precompiled synthetic transfer',broadcasts:0}));

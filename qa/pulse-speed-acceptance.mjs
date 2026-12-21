import {Connection,Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
if(process.env.AUTH!=='PULSE_SPEED_020')throw Error('Authorization required');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
process.env.SNIPER_DATA_DIR='/tmp/pulse-speed-state';
process.env.SOLANA_RPC_URL=process.env.RPC_URL;
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;
try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
const owner=signer.publicKey.toBase58();
if(owner!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')throw Error('Signer mismatch');
const c=new Connection(process.env.RPC_URL,'confirmed');
const {SniperEngine}=await import('../src/engine.mjs');
const wallet={exists:()=>true,unlocked:true,publicKey:owner,signer};
const engine=new SniperEngine(wallet,{rpcUrl:process.env.RPC_URL,apiKey:process.env.JUPITER_API_KEY||''});
const log=(k,v)=>console.log(k+'='+JSON.stringify(v)),sleep=n=>new Promise(r=>setTimeout(r,n));
let gross=0n,count=0,packets=0,signal=null,trace=[],busy=false;
const send=Connection.prototype.sendRawTransaction;
Connection.prototype.sendRawTransaction=async function(p,o){
 const tx=VersionedTransaction.deserialize(Buffer.from(p));
 if(tx.message.staticAccountKeys[0].toBase58()!==owner||++packets>6)throw Error('Packet limit');
 const sim=await this.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,accounts:{encoding:'base64',addresses:[owner]}});
 const after=sim.value.accounts?.[0]?.lamports,before=await this.getBalance(signer.publicKey,'confirmed');
 if(sim.value.err||!Number.isSafeInteger(after))throw Error('Simulation failed');
 const cost=BigInt(Math.max(0,before-after))+150000n;
 if(cost>5000000n||gross+cost>20000000n)throw Error('Gross cap');
 gross+=cost;trace.push({stage:'submit',at:Date.now(),cost:String(cost)});
 return send.call(this,p,o);
};
const swap=engine.executor.jupiterSwap.bind(engine.executor);
engine.executor.jupiterSwap=async(a,b,n,k,s,p)=>{
 trace.push({stage:'swap-start',at:Date.now()});
 return swap(a,b,n,k,s,{...p,onPrepared:m=>{trace.push({stage:'prepared',at:Date.now(),...m});p?.onPrepared?.(m)}});
};
const on=engine.onSignal.bind(engine);
engine.onSignal=async s=>{
 if(busy||count>=3||s.kind!=='migration')return;
 busy=true;signal={...s,receivedAt:Date.now()};trace=[{stage:'detected',at:Date.now(),sourceSlot:s.slot,sourceSignature:s.signature}];
 try{await on(s)}finally{busy=false}
};
engine.configure({mode:'migration',venue:'pump',paper:false,feedSource:'network',autoBuy:true,autoSell:false,routeMode:'direct-pump',submissionMode:'rpc',buySol:.001,maxSessionSol:.02,maxPurchases:3,maxOpenPositions:1,maxOverheadSol:.003,priorityFeeSol:.00005,slippageBps:2000,sellSlippageBps:2500,maxPriceImpactPercent:5,maxSignalAgeSeconds:30});
const deadline=Date.now()+900000;
try{
 await engine.start();
 while(Date.now()<deadline&&count<3&&engine.active){
  const p=engine.journal.positions.find(x=>x.status==='open');
  if(p&&!busy&&!engine.processing.size){
   busy=true;count++;
   const buyTrace=trace.slice(),source=signal;
   await engine.manualSell(p.id,100);
   const closed=engine.journal.positions.find(x=>x.id===p.id);
   if(closed?.status!=='closed')throw Error('Exit unresolved');
   const receipt=await c.getTransaction(p.signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
   const block=receipt?await c.getBlock(receipt.slot,{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0}):null;
   const sourceBlock=source?.slot?await c.getBlock(source.slot,{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0}).catch(()=>null):null;
   log('SPEED_SAMPLE',{sourceSlot:source?.slot,buySlot:receipt?.slot,slotDifference:receipt&&source?.slot!=null?receipt.slot-source.slot:null,
    transactionIndex:block?.signatures?.indexOf(p.signature),sourceTransactionIndex:sourceBlock?.signatures?.indexOf(source?.signature),
    buy:p.signature,sell:closed.sellSignature,trace:buyTrace,latency:engine.latencySummary()});
   busy=false;
  }
  await sleep(250);
 }
}finally{
 await engine.stop();
 const inventory=[];
 const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID}=await import('@solana/spl-token');
 for(const programId of [TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID]){
  const r=await c.getParsedTokenAccountsByOwner(signer.publicKey,{programId},'finalized');
  for(const a of r.value){const i=a.account.data.parsed.info;if(i.tokenAmount.amount!=='0')inventory.push([i.mint,i.tokenAmount.amount])}
 }
 log('SPEED_FINAL',{count,gross:String(gross),balance:await c.getBalance(signer.publicKey,'finalized'),inventory,stats:engine.stats,latency:engine.latencySummary()});
 if(inventory.length)throw Error('Inventory requires reconciliation');
}

'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const {createHash}=require('node:crypto');
const req=require('node:module').createRequire(path.resolve('bot/src/package.json'));
const w=req('@solana/web3.js'),spl=req('@solana/spl-token'),sdk=req('@pump-fun/pump-sdk'),BN=req('bn.js');
const {createFixedBuilder}=require('./pump-slot-builder.cjs');
const {streamEvidence}=require('../../baseline/qa/publicnode-fixed-input-stream-state.cjs');
const assert=(v,msg)=>{if(!v)throw Error(msg)};
const program=new w.PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const curveTag=createHash('sha256').update('account:BondingCurve').digest().subarray(0,8);
const signer=w.Keypair.fromSecretKey(Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64'));
delete process.env.SOLBOT_TEST_KEYPAIR_B64;
const owner=signer.publicKey;
assert(owner.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs','WRONG_SIGNER');
assert(process.env.GITHUB_RUN_ATTEMPT==='1' && process.env.GITHUB_EVENT_NAME==='push' && process.env.GITHUB_WORKFLOW_REF==='sdotsmith060/Solbot-V4/.github/workflows/pump-creation-slot-once.yml@refs/heads/qa/raydium-cpmm-live-signing-2026-12-19','JOB_SCOPE');
const url=process.env.RPC_URL_2;
const feedToken=process.env.PUBLICNODE_TOKEN;
assert(/^[a-zA-Z0-9]+$/.test(feedToken),'FEED_CONFIG');
const sendRoutes=[['helius',url],['publicnode','https://solana-rpc.publicnode.com/'+feedToken]];
assert(new URL(url).hostname==='mainnet.helius-rpc.com' && new URL(url).protocol==='https:','ENDPOINT');
const conn=new w.Connection(url,'processed'),online=new sdk.OnlinePumpSdk(conn);
const builder=createFixedBuilder({...w,...spl,...sdk,BN,pumpProgram:program,SOL_MINT:spl.NATIVE_MINT});
const cutoff=Date.parse(process.env.TRIAL_EXPIRES);
const report={skips:{},observed:0};
const save=()=>fs.writeFileSync('results/timed.json',JSON.stringify(report,null,2));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let cache,busy=false,child,opening,initialBalance;
const slots=[];
function observedAt(ns){
 for(let i=slots.length-1;i>=0;i--){
  if(slots[i].ns<=ns)return {slot:slots[i].slot,ageMs:Number(ns-slots[i].ns)/1e6};
 }
 return null;
}
async function warm(){
 if(busy)return;
 busy=true;
 try{
  const [global,feeConfig,hash,slot]=await Promise.all([online.fetchGlobal(),online.fetchFeeConfig(),conn.getLatestBlockhash('confirmed'),conn.getSlot('processed')]);
  cache={global,feeConfig,blockhash:hash.blockhash,slot,stamp:performance.now()};
  if(child?.stdin.writable)child.stdin.write(JSON.stringify({kind:'rpc_watermark',slot,wall_ms:Date.now()})+'\n');
 }finally{busy=false}
}
const maxDebit=4200000;
function bounded(ixs,blockhash,buy){
 // The last system transfer to self requires the balance floor and nets zero.
 // If the balance floor cannot be met, all trade instructions roll back.
 const floor=initialBalance-maxDebit+(buy?35000:0);
 const guard=w.SystemProgram.transfer({fromPubkey:owner,toPubkey:owner,lamports:floor});
 const message=new w.TransactionMessage({payerKey:owner,recentBlockhash:blockhash,instructions:[...ixs,guard]}).compileToV0Message();
 assert(message.header.numRequiredSignatures===1 && message.staticAccountKeys[0].equals(owner),'SIGNER');
 const tx=new w.VersionedTransaction(message);tx.sign([signer]);assert(tx.serialize().length<=1232,'SIZE');return tx;
}
const priority=w.ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000});
async function submit(tx,kind,event){
 assert(Date.now()<cutoff&&!report[kind],'ONE_SHOT');
 const sig=req('bs58');const signature=(sig.default??sig).encode(tx.signatures[0]);
 const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'sendTransaction',params:[Buffer.from(tx.serialize()).toString('base64'),{encoding:'base64',skipPreflight:true,maxRetries:3}]});
 const receiptSample=event?observedAt(BigInt(event.arrival_ns)):null;
 const dispatchSample=event?observedAt(process.hrtime.bigint()):null;
 if(event && (!receiptSample||!dispatchSample||dispatchSample.ageMs>900))throw Error('SLOT_OBSERVER_STALE');
 if(event && dispatchSample.slot>event.slot)throw Error('CREATION_SLOT_ALREADY_PASSED');
 const now=process.hrtime.bigint(),ms=event?Number(now-BigInt(event.arrival_ns))/1e6:null;
 if(event && (ms<0||ms>=15))throw Error('OVER_15_MS');
 const request=Promise.any(sendRoutes.map(async ([name,endpoint])=>{
  const reply=await (await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body,signal:AbortSignal.timeout(3500)})).json();
  assert(reply.result===signature,'ACK_MISMATCH');
  return name;
 }));
 if(event)report.launch={slot:event.slot,signature:event.signature,curve:event.curve,mint:event.mint,embeddedBuyCount:event.embedded_buy_count,embeddedBuyLamports:event.embedded_buy_lamports,creationLogsAvailable:event.creation_logs_available};
 report[kind]={signature,detectToSubmitMs:ms,receiptSample,dispatchSample};save();console.log('DISPATCH',kind,JSON.stringify(report[kind]));
 try{report[kind].firstAckRoute=await request;report[kind].ackMs=Number(process.hrtime.bigint()-now)/1e6;report[kind].ack=true}catch{report[kind].ack=false}
 for(let i=0;i<90;i++){
  let receipt;try{receipt=await conn.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0})}catch{}
  if(receipt){report[kind].blockTime=receipt.blockTime;report[kind].slot=receipt.slot;report[kind].error=receipt.meta.err;report[kind].fee=receipt.meta.fee;save();assert(!receipt.meta.err,'FINALIZED_FAILED');return receipt}
  await pause(800);
 }
 throw Error('FINALIZATION_UNKNOWN');
}
async function candidate(e){
 assert(e.kind==='launch'&&e.stream_superseded===false,'NO_EXACT_LAUNCH_WRITE');
 assert(e.creation_logs_available===true&&[0,1].includes(e.embedded_buy_count)&&Number.isSafeInteger(e.embedded_buy_lamports)&&e.embedded_buy_lamports<=500000000,'LARGE_EMBEDDED_BUY');
 const snapCache=cache;
 assert(performance.now()-snapCache.stamp<3500&&snapCache.slot-e.slot<=1&&e.slot-snapCache.slot<=12,'CACHE_STALE');
 const mint=new w.PublicKey(e.mint),curve=sdk.bondingCurvePda(mint);
 const evidence=streamEvidence(e,{expectedCurve:curve.toBase58(),pumpProgram:program.toBase58(),curveTag,deriveCurveAta:p=>spl.getAssociatedTokenAddressSync(mint,curve,true,new w.PublicKey(p)).toBase58(),maxAgeMs:15});
 const tokenProgram=new w.PublicKey(evidence.proof.program);
 const userAta=spl.getAssociatedTokenAddressSync(mint,owner,false,tokenProgram);
 const curveInfo={owner:program,lamports:evidence.lamports,executable:false,data:evidence.data};
 const state=sdk.PUMP_SDK.decodeBondingCurve(curveInfo);
 assert(state.isMayhemMode===false,'MAYHEM_OR_UNKNOWN');
 const snap={...snapCache,mintDescriptor:{program:tokenProgram,decimals:evidence.proof.decimals},curveInfo,curveBaseTokenBalance:evidence.proof.balance_amount,userAta,associatedUserAccountInfo:null};
 const built=await builder.build({mint,user:owner,snap});
 const {instructions}=w.TransactionMessage.decompile(built.tx.message);
 assert(instructions.length===3&&instructions[1].programId.equals(spl.ASSOCIATED_TOKEN_PROGRAM_ID)&&instructions[1].data[0]===1,'IX_ORDER');
 const buy=bounded([priority,...instructions],snapCache.blockhash,true);
 const receipt=await submit(buy,'buy',e);
 report.launch={slot:e.slot,signature:e.signature,curve:e.curve,mint:e.mint,embeddedBuyCount:e.embedded_buy_count,embeddedBuyLamports:e.embedded_buy_lamports,creationLogsAvailable:e.creation_logs_available};save();
 const keyIndex=receipt.transaction.message.staticAccountKeys.findIndex(k=>k.equals(userAta));
 const tokens=(rows)=>BigInt(rows.find(r=>r.accountIndex===keyIndex&&r.owner===owner.toBase58()&&r.mint===e.mint)?.uiTokenAmount.amount??0);
 const acquired=tokens(receipt.meta.postTokenBalances)-tokens(receipt.meta.preTokenBalances);
 assert(acquired>=BigInt(built.bounds.minimumOutput)&&tokens(receipt.meta.preTokenBalances)===0n,'RECEIPT_QUANTITY');
 report.buy.tokens=acquired.toString();report.buy.slotOffset=receipt.slot-e.slot;save();
 child.kill();
 const holdStarted=Number.isSafeInteger(receipt.blockTime)?receipt.blockTime*1000:Date.now();
 report.targetExitUtc=new Date(holdStarted+180000).toISOString();save();
 await pause(Math.max(0,holdStarted+180000-Date.now()));
 const close=spl.createCloseAccountInstruction(userAta,owner,owner,[],tokenProgram);
 const makeExit=async(min,closeAccount)=>{
  const snap=cache;
  const ix=await sdk.PUMP_SDK.getSellV3InstructionRaw({user:owner,mint,amount:new BN(acquired.toString()),quoteAmount:new BN(min.toString()),tokenProgram,quoteMint:spl.NATIVE_MINT,quoteTokenProgram:spl.TOKEN_PROGRAM_ID,buybackFeeRecipient:snap.global.buybackFeeRecipients.find(k=>!k.equals(w.PublicKey.default))});
  assert(ix.programId.equals(program)&&ix.data.readBigUInt64LE(8)===acquired&&ix.data.readBigUInt64LE(16)===min,'EXIT_LAYOUT');
  return bounded([w.ComputeBudgetProgram.setComputeUnitLimit({units:400000}),priority,ix,...(closeAccount?[close]:[])],snap.blockhash,false);
 };
 await warm();
 const sim=await conn.simulateTransaction(await makeExit(1n,false),{commitment:'processed',sigVerify:true,accounts:{encoding:'base64',addresses:[owner.toBase58()]}});
 assert(!sim.value.err&&Number.isSafeInteger(sim.value.preBalances?.[0])&&Number.isSafeInteger(sim.value.accounts?.[0]?.lamports),'EXIT_QUOTE');
 const proceeds=sim.value.accounts[0].lamports-sim.value.preBalances[0]+sim.value.fee;
 assert(Number.isSafeInteger(proceeds)&&proceeds>0,'EXIT_VALUE');
 const exit=await makeExit(BigInt(Math.max(1,Math.floor(proceeds*.99))),true);
 const checked=await conn.simulateTransaction(exit,{commitment:'processed',sigVerify:true});
 assert(!checked.value.err,'EXIT_PREFLIGHT');
 const sold=await submit(exit,'exit');
 report.walletNetLamports=receipt.meta.postBalances[0]-receipt.meta.preBalances[0]+sold.meta.postBalances[0]-sold.meta.preBalances[0];save();
}
async function main(){
 assert(await conn.getGenesisHash()==='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d','NETWORK');
 initialBalance=await conn.getBalance(owner,'finalized');assert(initialBalance>maxDebit,'BALANCE');
 assert(typeof sdk.PUMP_SDK.getSellV3InstructionRaw==='function','EXIT_API');
 // Warm both transports before the event arrives.
 await Promise.allSettled(sendRoutes.map(async ([,endpoint])=>{
  const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getSlot',params:[]}),signal:AbortSignal.timeout(2500)});
  await r.json();
 }));
 const subscription=conn.onSlotChange(s=>{
  if(slots.length&&s.slot<slots.at(-1).slot)return;
  slots.push({slot:s.slot,ns:process.hrtime.bigint()});if(slots.length>100)slots.shift();
 });
 await warm();
 for(let i=0;i<30&&!slots.length;i++)await pause(100);
 const code=fs.readFileSync('qa-home/qa/pump-profit-collector.py','utf8');
 const anchor='"arrival_wall_ms":wall/1e6,"stream_created_ms"';
 assert(code.split(anchor).length===2,'COLLECTOR_SCHEMA');
 fs.writeFileSync('baseline/qa/timed-collector.py',code.replace(anchor,'"arrival_ns":str(t),'+anchor));
 child=spawn('python',['-u','baseline/qa/timed-collector.py'],{env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:process.env.PUBLICNODE_TOKEN,QA_SAMPLE_LIMIT:'50',QA_COLLECTION_SECONDS:'600'},stdio:['pipe','pipe','inherit']});
 child.stdin.on('error',()=>{});
 const timer=setInterval(()=>warm().catch(()=>{}),1000);
 try{
  for await(const line of readline.createInterface({input:child.stdout})){
   const e=JSON.parse(line);if(e.kind!=='launch')continue;report.observed++;(report.creationSignals??=[]).push({slot:e.slot,mint:e.mint,embeddedBuyCount:e.embedded_buy_count,embeddedBuyLamports:e.embedded_buy_lamports,creationLogsAvailable:e.creation_logs_available});
   try{await candidate(e);break}catch(err){if(report.buy)throw err;const reason=String(err.message).replace(/https?:\S+/g,'RPC').slice(0,110);report.skips[reason]=(report.skips[reason]||0)+1;}
  }
  assert(report.buy&&report.exit,'NO_COMPLETED_TRADE');
 }finally{clearInterval(timer);child.kill();await conn.removeSlotChangeListener(subscription);save();console.log('RESULT',JSON.stringify(report))}
}
main().catch(err=>{console.log('STOP',String(err.message).replace(/https?:\S+/g,'RPC').slice(0,180));process.exitCode=1});

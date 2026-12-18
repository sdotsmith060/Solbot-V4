'use strict';
// Isolated no-send integration smoke. No signing until a successful exact-input
// V3 instruction has been independently verified on confirmed mainnet.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module'),{spawn}=require('node:child_process'),readline=require('node:readline');
const {TAG,BUDGET,floorOutput,checkInstruction}=require('./publicnode-fixed-input-policy.cjs');
const {acquireSnapshot}=require('./publicnode-snapshot-independent.cjs');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,TransactionMessage,VersionedTransaction,ComputeBudgetProgram}=req('@solana/web3.js');
const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,unpackMint,unpackAccount}=req('@solana/spl-token');
const {OnlinePumpSdk,PUMP_SDK,bondingCurvePda,getBuyV3TokenAmountFromQuoteAmount}=req('@pump-fun/pump-sdk');
const BN=req('bn.js'),bs58=req('bs58');
const PUMP=new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'),SOL=new PublicKey('So11111111111111111111111111111111111111112');
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const check=(v,m)=>{if(!v)throw Error(m)},sleep=ms=>new Promise(r=>setTimeout(r,ms));
const allowed=new Set(['getGenesisHash','getBalance','getAccountInfo','getMultipleAccounts','getLatestBlockhash','getTransaction','simulateTransaction','getSlot','isBlockhashValid','getBlockHeight']);
const rows=[],counts={};let balanceBefore=null,balanceAfter=null,summary={};
const safe=e=>{const m=String(e?.message||'');return /^[A-Z0-9_]+$/.test(m)?m:('ERROR_'+String(e?.name||'Unknown').replace(/[^A-Za-z0-9_]/g,''));};
function save(){fs.mkdirSync('results',{recursive:true});fs.writeFileSync('results/pump-fixed-input-compatibility.json',JSON.stringify({rows,counts,summary,balanceBefore,balanceAfter,broadcasts:0},null,2));}
async function main(){
 check(process.env.DRY_RUN==='true'&&process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST','NO_BROADCAST_GUARD');
 const url=process.env.RPC_URL_2,token=process.env.PUBLICNODE_TOKEN;
 check(url&&new URL(url).protocol==='https:'&&new URL(url).hostname==='mainnet.helius-rpc.com','WRONG_RPC_ENDPOINT');
 check(token&&/^[a-zA-Z0-9]+$/.test(token),'MISSING_STREAM_TOKEN');
 const pub='https://solana-rpc.publicnode.com/'+token;
 const secret=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');delete process.env.SOLBOT_TEST_KEYPAIR_B64;delete process.env.RPC_URL_2;
 check(secret.length===64,'MISSING_TEST_SIGNER');const owner=Keypair.fromSecretKey(Uint8Array.from(secret));secret.fill(0);check(owner.publicKey.toBase58()===OWNER,'WRONG_TEST_SIGNER');
 function connection(endpoint){
  return new Connection(endpoint,{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:async(input,init)=>{
   check([url,pub].includes(endpoint)&&String(input)===endpoint,'RPC_ENDPOINT_GUARD');
   const body=JSON.parse(String(init?.body||''));for(const c of Array.isArray(body)?body:[body]){check(allowed.has(c.method),'RPC_METHOD_GUARD');counts[c.method]=(counts[c.method]||0)+1;}
   return fetch(input,{...init,signal:AbortSignal.timeout(5000)});
  }});
 }
 const a=connection(url),b=connection(pub);
 async function confirmedSource(e){
   const attempts=[];
   for(let round=0;round<4;round++){
     const responses=await Promise.all([['helius',url],['publicnode',pub]].map(async([provider,endpoint])=>{
       try{
         check([url,pub].includes(endpoint)&&allowed.has('getTransaction'),'RAW_RPC_GUARD');
         counts.getTransaction=(counts.getTransaction||0)+1;
         const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getTransaction',params:[e.signature,{commitment:'confirmed',encoding:'json',maxSupportedTransactionVersion:1}]}),signal:AbortSignal.timeout(2000)});
         check(response.ok,'HTTP_'+response.status);
         const d=await response.json();if(d.error)throw Error('RPC_'+String(d.error.code).replace('-','NEG_'));
         const tx=d.result;
         if(!tx){attempts.push({provider,round,status:'NOT_VISIBLE'});return null;}
         if(tx.slot!==e.slot||tx.meta?.err!==null||!tx.transaction?.signatures?.includes(e.signature)){attempts.push({provider,round,status:'SOURCE_MISMATCH'});return null;}
         attempts.push({provider,round,status:'CONFIRMED'});return {provider,tx};
       }catch(err){attempts.push({provider,round,status:safe(err)});return null;}
     }));
     const winner=responses.find(Boolean);if(winner)return {...winner,attempts};
     if(round<3)await sleep([300,500,1000][round]);
   }
   return {attempts};
 }
 async function simulateExact(packet,commitment,slot,userAta){
   const attempts=[],encoded=Buffer.from(packet.serialize()).toString('base64');
   try{
     const {provider,value}=await acquireSnapshot({
       providers:['helius','publicnode'],attempts,hedgeMs:12,retryDelays:[100,300,650],attemptTimeoutMs:2000,
       read:async(provider,signal)=>{
         const endpoint=provider==='helius'?url:pub,method='simulateTransaction';
         check([url,pub].includes(endpoint)&&allowed.has(method),'RAW_RPC_GUARD');counts[method]=(counts[method]||0)+1;
         const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:[encoded,{encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,commitment,minContextSlot:slot,accounts:{encoding:'base64',addresses:[userAta.toBase58()]}}]}),signal:AbortSignal.any([signal,AbortSignal.timeout(1900)])});
         check(response.ok,'HTTP_'+response.status);
         const d=await response.json();if(d.error)throw Error(d.error.code===-32016?'MIN_CONTEXT_SLOT':'RPC_'+String(d.error.code).replace('-','NEG_'));
         check(d.id===1&&d.result,'SIMULATION_RESPONSE_INVALID');return d.result;
       },
       validate:r=>{check(Number.isSafeInteger(r.context?.slot)&&r.context.slot>=slot&&r.value&&Object.hasOwn(r.value,'err'),'SIMULATION_CONTEXT_MISMATCH');check(r.value.err!=='BlockhashNotFound','SIMULATION_BLOCKHASH_NOT_FOUND');}
     });
     return {commitment,provider,attempts,...value};
   }catch(e){return {commitment,attempts,unavailable:safe(e)};}
 }
 check(await a.getGenesisHash()===GENESIS&&await b.getGenesisHash()===GENESIS,'WRONG_MAINNET');
 balanceBefore=await a.getBalance(owner.publicKey,'confirmed');check(balanceBefore>=12000000,'TEST_BALANCE_TOO_LOW');
 check(typeof PUMP_SDK.getBuyExactQuoteInV3InstructionRaw==='function'&&typeof getBuyV3TokenAmountFromQuoteAmount==='function','SDK_V3_NOT_AVAILABLE');
 const online=new OnlinePumpSdk(a);
 const [global,feeConfig]=await Promise.all([online.fetchGlobal(),online.fetchFeeConfig()]);
 const child=spawn('python',['-u','qa-home/qa/publicnode-fixed-input-proof.py'],{env:{PATH:process.env.PATH,PUBLICNODE_TOKEN:token},stdio:['ignore','pipe','ignore']});
 const stopped=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
 const events=[];for await(const line of readline.createInterface({input:child.stdout,crlfDelay:Infinity})){const e=JSON.parse(line);if(e.signature)events.push(e);else summary.collector=e;}
 summary.collectorExitCode=await stopped;
 // Source collection is deliberately bounded; no repeat-until-pass loop.
 for(const e of events){
   const row={source:e,sourceVerified:false};rows.push(row);
   try{
     const source=await confirmedSource(e);row.sourceAttempts=source.attempts;row.sourceProvider=source.provider;
     if(!source.tx){row.status='SOURCE_NOT_CONFIRMED';continue;}
     const tx=source.tx,msg=tx.transaction.message,keys=[...msg.accountKeys,...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])];
     const sourceMatch=msg.instructions.find(ix=>{
       const d=Buffer.from(bs58.decode(ix.data)),k=ix.accounts;
       return keys[ix.programIdIndex]===PUMP.toBase58()&&d.length>=24&&d.subarray(0,8).toString('hex')===TAG&&k.length>=17&&keys[k[1]]===e.mint&&keys[k[2]]===SOL.toBase58()&&keys[k[5]]===e.curve&&keys[k[3]]===e.token_program&&keys[k[13]]===e.buyback&&d.readBigUInt64LE(8).toString()===e.source_spend&&d.readBigUInt64LE(16).toString()===e.source_min_out;
     });
     check(sourceMatch,'SOURCE_INSTRUCTION_MISMATCH');row.sourceVerified=true;
     const mint=new PublicKey(e.mint),curve=bondingCurvePda(mint),program=new PublicKey(e.token_program);
     check(curve.toBase58()===e.curve&&(program.equals(TOKEN_PROGRAM_ID)||program.equals(TOKEN_2022_PROGRAM_ID)),'SOURCE_ACCOUNT_MISMATCH');
     const curveAta=getAssociatedTokenAddressSync(mint,curve,true,program),userAta=getAssociatedTokenAddressSync(mint,owner.publicKey,false,program);
     const snap=await a.getMultipleAccountsInfoAndContext([mint,curve,curveAta,userAta],{commitment:'confirmed',minContextSlot:e.slot});
     const [mintInfo,curveInfo,curveAtaInfo,userAtaInfo]=snap.value;
     check(mintInfo?.owner.equals(program)&&curveInfo?.owner.equals(PUMP)&&curveAtaInfo?.owner.equals(program),'BAD_SNAPSHOT_OWNERS');
     check(unpackMint(mint,mintInfo,program).isInitialized,'BAD_MINT');
     const curveAccount=unpackAccount(curveAta,curveAtaInfo,program);
     check(curveAccount.owner.equals(curve)&&curveAccount.mint.equals(mint),'BAD_CURVE_ATA');
     const state=PUMP_SDK.decodeBondingCurve(curveInfo);
     if(state.complete||state.isCashbackCoin){row.status='UNSUPPORTED_CURVE';continue;}
     check(!state.quoteMint||state.quoteMint.equals(PublicKey.default)||state.quoteMint.equals(SOL),'NOT_SOL_CURVE');
     const q=getBuyV3TokenAmountFromQuoteAmount({global,feeConfig,mintSupply:state.tokenTotalSupply,bondingCurve:state,amount:new BN(BUDGET.toString()),curveBaseTokenBalance:new BN(curveAccount.amount.toString())});
     const quote=BigInt(q.toString()),minimum=floorOutput(quote);
     if(quote>=BigInt(state.realTokenReserves.toString())){row.status='MIGRATION_BOUNDARY_EXCLUDED';continue;}
     const buyback=new PublicKey(e.buyback);
     const t=performance.now();
     const ix=await PUMP_SDK.getBuyExactQuoteInV3InstructionRaw({user:owner.publicKey,mint,spendableQuoteIn:new BN(BUDGET.toString()),minTokensOut:new BN(minimum.toString()),tokenProgram:program,quoteMint:SOL,quoteTokenProgram:TOKEN_PROGRAM_ID,buybackFeeRecipient:buyback,partialFill:false});
     check(ix.programId.equals(PUMP)&&ix.keys.length===17&&ix.keys[1].pubkey.equals(mint)&&ix.keys[2].pubkey.equals(SOL)&&ix.keys[3].pubkey.equals(program)&&ix.keys[5].pubkey.equals(curve)&&ix.keys[6].pubkey.equals(curveAta)&&ix.keys[8].pubkey.equals(owner.publicKey)&&ix.keys[8].isSigner&&ix.keys[9].pubkey.equals(userAta)&&ix.keys[13].pubkey.equals(buyback)&&ix.keys.filter(k=>k.isSigner).length===1,'SDK_V3_ACCOUNT_LAYOUT');
     checkInstruction(ix.data,minimum);
     row.encodedBudget=BUDGET.toString();row.referenceOutput=quote.toString();row.minimumOutput=minimum.toString();row.snapshotSlot=snap.context.slot;
     const initialTokens=userAtaInfo?unpackAccount(userAta,userAtaInfo,program).amount:0n;
     const hash=await a.getLatestBlockhash('finalized');
     const packet=new VersionedTransaction(new TransactionMessage({payerKey:owner.publicKey,recentBlockhash:hash.blockhash,instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:400000}),createAssociatedTokenAccountIdempotentInstruction(owner.publicKey,userAta,owner.publicKey,mint,program),ix]}).compileToV0Message());
     check(packet.message.header.numRequiredSignatures===1&&packet.message.staticAccountKeys[0].equals(owner.publicKey),'WRONG_PACKET_SIGNER');
     packet.sign([owner]);check(packet.serialize().length<=1232,'PACKET_TOO_LARGE');row.signed=true;row.constructionIncludingBlockhashMs=performance.now()-t;
     const sims=await Promise.all(['processed','confirmed'].map(commitment=>simulateExact(packet,commitment,snap.context.slot,userAta)));
     row.simulations=sims.map(r=>{
       if(r.unavailable)return {commitment:r.commitment,unavailable:r.unavailable,attempts:r.attempts};
       check(r.context.slot>=snap.context.slot,'SIMULATION_CONTEXT_MISMATCH');
       const v=r.value,entry={commitment:r.commitment,provider:r.provider,slot:r.context.slot,error:v.err,attempts:r.attempts,anchorCodes:(v.logs||[]).filter(x=>x.includes('Error Code:')).map(x=>x.match(/Error Code: ([A-Za-z0-9_]+)/)?.[1]).filter(Boolean)};
       if(v.err===null){
         const z=v.accounts?.[0];check(z&&z.owner===program.toBase58()&&z.data?.[1]==='base64','SIMULATION_OUTPUT_MISSING');
         const acct=unpackAccount(userAta,{...z,owner:new PublicKey(z.owner),data:Buffer.from(z.data[0],'base64')},program);
         check(acct.mint.equals(mint)&&acct.owner.equals(owner.publicKey)&&acct.amount>=initialTokens+minimum,'SIMULATION_OUTPUT_BELOW_PROTECTED_MINIMUM');
         entry.receivedTokens=(acct.amount-initialTokens).toString();
       }
       return entry;
     });
     row.status=row.simulations.some(x=>x.unavailable)?'SIMULATION_UNAVAILABLE':row.simulations.every(x=>x.error===null)?'BOTH_SIMULATIONS_PASS':'PROGRAM_REJECTION';
   }catch(err){row.status='ERROR';row.error=safe(err);}
   finally{console.log('COMPATIBILITY_ROW='+JSON.stringify(row));}
   // Stop immediately for an unrecognized deployed instruction or local integration fault.
   if(row.status==='ERROR'||row.status==='SIMULATION_UNAVAILABLE'||row.simulations?.some(x=>JSON.stringify(x.error??null).includes('"Custom":101')))break;
 }
 balanceAfter=await a.getBalance(owner.publicKey,'confirmed');
 const passed=rows.filter(r=>r.status==='BOTH_SIMULATIONS_PASS').length;
 summary={...summary,observed:events.length,attempted:rows.length,sourceVerified:rows.filter(r=>r.sourceVerified).length,passed,balanceUnchanged:balanceBefore===balanceAfter,broadcasts:0,compatibilityPassed:rows.length===3&&rows.every(r=>r.sourceVerified&&r.status==='BOTH_SIMULATIONS_PASS')&&balanceBefore===balanceAfter};
 save();console.log('FIXED_INPUT_COMPATIBILITY='+JSON.stringify(summary));process.exitCode=summary.compatibilityPassed?0:2;
}
main().catch(e=>{summary.error=safe(e);save();console.error('COMPATIBILITY_FATAL='+summary.error);process.exitCode=1});

'use strict';
// No RPC or submission path in this module. Exact state + explicit verified
// dependency snapshots only. Original QA fixed spend and min-output guard.
const {createHash}=require('node:crypto');
const {BUDGET,check,floorOutput,fresh}=require('./raydium-cpmm-fast-policy.cjs');
const U64=(1n<<64n)-1n;
const AMM='675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',LAUNCH='LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const tag=n=>createHash('sha256').update(n).digest().subarray(0,8);
function u64(v){const x=BigInt(v.toString());check(x>=0n&&x<=U64,'U64');return x}
function ammQuote(input,inReserve,outReserve,feeNumerator,feeDenominator){
 const [i,x,y,n,d]=[input,inReserve,outReserve,feeNumerator,feeDenominator].map(u64);
 check(i>0n&&x>=i&&y>0n&&d>0n&&n<d&&n*20n<=d,'AMM_RESERVE_OR_FEE');
 const f=(i*n+d-1n)/d;check(f<i,'AMM_FEE_EXHAUSTS_INPUT');
 const net=i-f,quoted=net*y/(x+net);check(quoted>0n&&quoted<y,'AMM_ZERO_OR_EXCESS_OUT');
 return quoted;
}
function ammState(data,key){
 check(Buffer.isBuffer(data)&&data.length===752,'AMM_STATE_LAYOUT');
 const n=i=>data.readBigUInt64LE(i);
 return {status:n(0),nonce:n(8),baseDecimals:n(32),quoteDecimals:n(40),feeNumerator:n(176),feeDenominator:n(184),basePnl:n(192),quotePnl:n(200),openTime:n(224),baseVault:key(data.subarray(336,368)),quoteVault:key(data.subarray(368,400)),baseMint:key(data.subarray(400,432)),quoteMint:key(data.subarray(432,464))};
}
function validateExact(e,a,epoch,nowNs){
 check(a&&a.account===e.pool&&a.signature===e.signature&&a.slot===e.slot&&a.epoch===e.epoch&&a.epoch===epoch&&a.bank!=null&&a.bank===e.bank,'EXACT_STATE_MISMATCH');
 const age=Number(nowNs-BigInt(a.receivedNs))/1e6;check(age>=-1&&age<=3000,'EXACT_STATE_STALE');return Math.max(0,age)
}
function createAdapters({req,signer,verifySignedVersionedTransaction}){
 const {PublicKey,TransactionInstruction,TransactionMessage,VersionedTransaction,ComputeBudgetProgram,SystemProgram}=req('@solana/web3.js');
 const {TOKEN_PROGRAM_ID,NATIVE_MINT,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,createSyncNativeInstruction}=req('@solana/spl-token');
 const sdk=req('@raydium-io/raydium-sdk-v2'),BN=req('bn.js'),owner=signer.publicKey;
 const ammProgram=new PublicKey(AMM),launchProgram=new PublicKey(LAUNCH),[ammAuthority,ammBump]=PublicKey.findProgramAddressSync([Buffer.from('amm authority')],ammProgram);
 const launchApis=['LaunchpadPool','LaunchpadConfig','PlatformConfig','Curve','getPdaLaunchpadAuth','getPdaLaunchpadPoolId','getPdaLaunchpadVaultId','getPdaPlatformVault','getPdaCreatorVault','buyExactInInstruction'];
 const launchAvailable=launchApis.every(k=>sdk[k])&&typeof sdk.Curve?.buyExactIn==='function';
 const wsol=getAssociatedTokenAddressSync(NATIVE_MINT,owner,false,TOKEN_PROGRAM_ID);
 function bytes(a,program){check(a&&a.owner===program&&Array.isArray(a.data)&&a.data[1]==='base64'&&typeof a.data[0]==='string'&&!a.executable,'DIRECT_ACCOUNT_OWNER_OR_ENCODING');const b=Buffer.from(a.data[0],'base64');check(b.toString('base64')===a.data[0],'DIRECT_ACCOUNT_ENCODING');return b}
 function decodeLaunch(a,layout,discriminator){const b=bytes(a,LAUNCH);check(layout&&b.length===layout.span&&b.subarray(0,8).equals(tag('account:'+discriminator)),'LAUNCH_LAYOUT_'+discriminator);return layout.decode(b)}
 function launchPool(a){check(launchAvailable,'PINNED_LAUNCHLAB_API_UNAVAILABLE');return decodeLaunch(a,sdk.LaunchpadPool,'PoolState')}
 function launchDeps(a){const p=launchPool(a);return {config:p.configId.toBase58(),platform:p.platformId.toBase58()}}
 function launchDependency(a,type){check(launchAvailable,'PINNED_LAUNCHLAB_API_UNAVAILABLE');return type==='config'?decodeLaunch(a,sdk.LaunchpadConfig,'GlobalConfig'):decodeLaunch(a,sdk.PlatformConfig,'PlatformConfig')}
 function identity(e,m0,m1,v0,v1,authority,d0,d1){
   const p=[m0,m1].map(x=>x.toBase58()),vs=[v0,v1].map(x=>x.toBase58());
   check(p[0]!==p[1]&&vs[0]!==vs[1]&&p.includes(NATIVE_MINT.toBase58())&&p.includes(e.mint)&&new Set([e.pool,...p,...vs]).size===5,'DIRECT_POOL_IDENTITY');
   check(e.solVault===vs[p[0]===NATIVE_MINT.toBase58()?0:1]&&e.baseVault===vs[p[0]===NATIVE_MINT.toBase58()?1:0],'DIRECT_VAULT_IDENTITY');
   const proofs=e.vaultProof;check(Array.isArray(proofs)&&proofs.length===2,'DIRECT_VAULT_PROOF_MISSING');
   const map=new Map(proofs.map(v=>[v.vault,v]));check(map.size===2,'DIRECT_DUPLICATE_VAULT');
   const amount=(i,dec)=>{const v=map.get(vs[i]);check(dec>=0&&dec<=18&&v&&v.mint===p[i]&&v.owner===authority.toBase58()&&v.program===TOKEN_PROGRAM_ID.toBase58()&&v.decimals===Number(dec)&&/^\d+$/.test(v.amount),'DIRECT_VAULT_PROOF_INVALID');return u64(v.amount)};
   const a=amount(0,d0),b=amount(1,d1);return {a,b,solFirst:p[0]===NATIVE_MINT.toBase58(),mint:new PublicKey(e.mint),pool:new PublicKey(e.pool)}
 }
 function envelope(program,ix,mint,hash){
   const out=getAssociatedTokenAddressSync(mint,owner,false,TOKEN_PROGRAM_ID);
   const ixs=[ComputeBudgetProgram.setComputeUnitLimit({units:600000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:50000}),
    createAssociatedTokenAccountIdempotentInstruction(owner,wsol,owner,NATIVE_MINT,TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(owner,out,owner,mint,TOKEN_PROGRAM_ID),
    SystemProgram.transfer({fromPubkey:owner,toPubkey:wsol,lamports:Number(BUDGET)}),createSyncNativeInstruction(wsol,TOKEN_PROGRAM_ID),ix];
   const m=new TransactionMessage({payerKey:owner,recentBlockhash:hash,instructions:ixs}).compileToV0Message();
   check(m.header.numRequiredSignatures===1&&m.staticAccountKeys[0].equals(owner)&&m.compiledInstructions.filter(i=>m.staticAccountKeys[i.programIdIndex].equals(program)).length===1,'DIRECT_ENVELOPE');
   const tx=new VersionedTransaction(m);tx.sign([signer]);verifySignedVersionedTransaction(tx);const packet=tx.serialize();check(packet.length<=1232,'DIRECT_PACKET_TOO_LARGE');return {tx,packet,userOut:out}
 }
 function build(e,a,h,options){
   const age=validateExact(e,a,options.epoch,options.nowNs);
   return buildState(e,a,h,options,age);
 }
 // Separately identified coherent processed RPC snapshot: never pretend it is
 // the creation transaction's exact post-state. Caller validates raw vault and
 // mint accounts in the same snapshot, and retains the original creation clock.
 function buildSnapshot(e,a,h,options){
   check(options.snapshotSlot===e.slot&&Number.isFinite(options.stateAgeMs)&&options.stateAgeMs>=0,'SNAPSHOT_CONTEXT');
   return buildState(e,a,h,options,options.stateAgeMs);
 }
 function buildState(e,a,h,{epoch,nowSeconds,dependencies},age){
   const t=performance.now();
   fresh({stateAgeMs:age,hashAgeMs:t-h.cachedAt,stateSlot:e.slot,hashSlot:h.slot,nowSeconds,openTime:0});
   if(e.family==='AMM'){
     const p=ammState(bytes(a,AMM),x=>new PublicKey(x));
     check(p.nonce===BigInt(ammBump)&&[1n,6n,7n].includes(p.status)&&p.openTime<=BigInt(nowSeconds),'AMM_NOT_TRADABLE');
     const v=identity(e,p.baseMint,p.quoteMint,p.baseVault,p.quoteVault,ammAuthority,p.baseDecimals,p.quoteDecimals);
     check(v.a>p.basePnl&&v.b>p.quotePnl,'AMM_PNL_RESERVE');
     const ra=v.a-p.basePnl,rb=v.b-p.quotePnl,quote=ammQuote(BUDGET,v.solFirst?ra:rb,v.solFirst?rb:ra,p.feeNumerator,p.feeDenominator),minimum=floorOutput(quote);
     const out=getAssociatedTokenAddressSync(v.mint,owner,false,TOKEN_PROGRAM_ID);
     const data=Buffer.alloc(17);data[0]=16;data.writeBigUInt64LE(BUDGET,1);data.writeBigUInt64LE(minimum,9);
     const keys=[TOKEN_PROGRAM_ID,v.pool,ammAuthority,p.baseVault,p.quoteVault,wsol,out,owner].map((pubkey,i)=>({pubkey,isSigner:i===7,isWritable:[1,3,4,5,6].includes(i)}));
     const ix=new TransactionInstruction({programId:ammProgram,keys,data});
     const b=envelope(ammProgram,ix,v.mint,h.hash);return {...b,quote,minimum,slot:e.slot,pool:v.pool,mint:v.mint,preState:p,verifiedAtNs:process.hrtime.bigint(),localMs:performance.now()-t}
   }
   check(e.family==='LaunchLab','DIRECT_UNSUPPORTED_MARKET');const p=launchPool(a);
   check(p.status===0&&p.migrateType===1&&p.mintProgramFlag===0&&p.mintB.equals(NATIVE_MINT),'LAUNCH_NOT_CLASSIC_ACTIVE_CPMM');
   const auth=sdk.getPdaLaunchpadAuth(launchProgram);check(auth&&p.bump===auth.nonce,'LAUNCH_AUTH_BUMP');
   const v=identity(e,p.mintA,p.mintB,p.vaultA,p.vaultB,auth.publicKey,p.mintDecimalsA,p.mintDecimalsB);
   check(!v.solFirst&&sdk.getPdaLaunchpadPoolId(launchProgram,p.mintA,p.mintB).publicKey.equals(v.pool),'LAUNCH_POOL_PDA');
   check(sdk.getPdaLaunchpadVaultId(launchProgram,v.pool,p.mintA).publicKey.equals(p.vaultA)&&sdk.getPdaLaunchpadVaultId(launchProgram,v.pool,p.mintB).publicKey.equals(p.vaultB),'LAUNCH_VAULT_PDAS');
   const c=dependencies.get(p.configId.toBase58()),platform=dependencies.get(p.platformId.toBase58());
   check(c&&platform&&c.type==='config'&&platform.type==='platform'&&c.epoch===epoch&&platform.epoch===epoch&&c.slot<=e.slot&&platform.slot<=e.slot,'LAUNCH_DEPENDENCY_CACHE_MISS');
   check(c.value.mintB.equals(NATIVE_MINT)&&c.value.curveType===0,'LAUNCH_UNSUPPORTED_CURVE');
   // Same pinned SDK quote function as production; no RPC in quote.
   const q=sdk.Curve.buyExactIn({poolInfo:p,amountB:new BN(BUDGET.toString()),protocolFeeRate:c.value.tradeFeeRate,platformFeeRate:platform.value.feeRate,curveType:c.value.curveType,shareFeeRate:new BN(0),creatorFeeRate:platform.value.creatorFeeRate,slot:e.slot});
   check(q?.amountA?.amount&&q.amountB&&u64(q.amountB)===BUDGET,'LAUNCH_EXACT_INPUT_CLIPPED');
   const quote=u64(q.amountA.amount)-u64(q.amountA.fee??0),minimum=floorOutput(quote);check(quote<=v.a,'LAUNCH_VAULT_LIQUIDITY');
   const out=getAssociatedTokenAddressSync(v.mint,owner,false,TOKEN_PROGRAM_ID),pc=sdk.getPdaPlatformVault(launchProgram,p.platformId,p.mintB).publicKey,cc=sdk.getPdaCreatorVault(launchProgram,p.creator,p.mintB).publicKey;
   const ix=sdk.buyExactInInstruction(launchProgram,owner,auth.publicKey,p.configId,p.platformId,v.pool,out,wsol,p.vaultA,p.vaultB,p.mintA,p.mintB,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID,pc,cc,new BN(BUDGET.toString()),new BN(minimum.toString()),new BN(0));
   const d=Buffer.from(ix.data);check(ix.programId.equals(launchProgram)&&d.length===32&&d.subarray(0,8).equals(tag('global:buy_exact_in'))&&d.readBigUInt64LE(8)===BUDGET&&d.readBigUInt64LE(16)===minimum&&d.readBigUInt64LE(24)===0n,'LAUNCH_INSTRUCTION_AMOUNT');
   const expected=[owner,auth.publicKey,p.configId,p.platformId,v.pool,out,wsol,p.vaultA,p.vaultB,p.mintA,p.mintB,TOKEN_PROGRAM_ID,TOKEN_PROGRAM_ID];
   check(ix.keys.length>=18&&expected.every((k,i)=>ix.keys[i].pubkey.equals(k)&&ix.keys[i].isSigner===(i===0))&&ix.keys.at(-2).pubkey.equals(pc)&&ix.keys.at(-1).pubkey.equals(cc),'LAUNCH_INSTRUCTION_LAYOUT');
   const b=envelope(launchProgram,ix,v.mint,h.hash);return {...b,quote,minimum,slot:e.slot,pool:v.pool,mint:v.mint,preState:p,verifiedAtNs:process.hrtime.bigint(),localMs:performance.now()-t}
 }
 return {build,buildSnapshot,launchAvailable,launchDeps,launchDependency,launchPool,ammState,programs:{AMM:ammProgram,LaunchLab:launchProgram}};
}
module.exports={ammQuote,ammState,validateExact,createAdapters,AMM,LAUNCH};

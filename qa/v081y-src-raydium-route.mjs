// Direct exact-in Raydium CPMM for a known SOL pool. Fee/hook tokens fall back to Jupiter.
import {CpmmPoolInfoLayout,CpmmConfigInfoLayout,CurveCalculator,getPdaPoolAuthority,makeSwapCpmmBaseInInstruction} from '@raydium-io/raydium-sdk-v2';
import {getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,createSyncNativeInstruction,createCloseAccountInstruction,unpackMint,getTransferFeeConfig,getTransferHook,TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID} from '@solana/spl-token';
import BN from 'bn.js';
import {PublicKey,SystemProgram,TransactionMessage,VersionedTransaction,ComputeBudgetProgram} from '@solana/web3.js';
import {WSOL,CPMM} from './config.mjs';
const pk=x=>new PublicKey(x), program=pk(CPMM), sol=pk(WSOL), bn=x=>new BN(String(x));
const eq=(a,b)=>a.equals(b);
const validToken=p=>eq(p,TOKEN_PROGRAM_ID)||eq(p,TOKEN_2022_PROGRAM_ID);
// Cache account addresses only. Every quote re-reads the pool and all referenced
// accounts together and checks the references before using their balances.
const poolRefs=new WeakMap();
const refs=s=>[s.configId,s.vaultA,s.vaultB,s.mintA,s.mintB];
const sameRefs=(a,b)=>a.every((k,i)=>k.equals(b[i]));
export async function raydiumQuote(conn,{inputMint,outputMint,amount,owner,slippageBps,pool}){
  if(!pool||!(inputMint===WSOL||outputMint===WSOL)||inputMint===outputMint)throw Error('Direct CPMM requires a known SOL pool');
  const poolId=pk(pool),inMint=pk(inputMint),outMint=pk(outputMint),buyer=pk(owner);
  let cache=poolRefs.get(conn);if(!cache){cache=new Map();poolRefs.set(conn,cache)}
  const previous=cache.get(pool),batch=previous?await conn.getMultipleAccountsInfo([poolId,...previous],'confirmed'):null;
  const p=batch?batch[0]:await conn.getAccountInfo(poolId,'confirmed');
  if(!p||!eq(p.owner,program)||p.data.length!==CpmmPoolInfoLayout.span)throw Error('Not a supported Raydium CPMM pool');
  const state=CpmmPoolInfoLayout.decode(p.data),aIn=eq(state.mintA,inMint)&&eq(state.mintB,outMint);
  if(!aIn&&!(eq(state.mintB,inMint)&&eq(state.mintA,outMint)))throw Error('CPMM pair mismatch');
  if((state.status&4)!==0||state.openTime.gt(bn(Math.floor(Date.now()/1000))))throw Error('CPMM swaps not open');
  const current=refs(state);
  const [c,va,vb,ma,mb]=batch&&sameRefs(previous,current)?batch.slice(1):await conn.getMultipleAccountsInfo(current,'confirmed');
  if(cache.size>=128&&!cache.has(pool))cache.delete(cache.keys().next().value);
  cache.set(pool,current);
  if(!c||!eq(c.owner,program)||c.data.length!==CpmmConfigInfoLayout.span)throw Error('CPMM configuration mismatch');
  const cfg=CpmmConfigInfoLayout.decode(c.data),authority=getPdaPoolAuthority(program).publicKey;
  const reserve=(v,mint,tokenProgram,protocol,fund,creator)=>{
    if(!v||!validToken(tokenProgram)||!eq(v.owner,tokenProgram)||v.data.length<165||
      !eq(pk(v.data.subarray(0,32)),mint)||!eq(pk(v.data.subarray(32,64)),authority))throw Error('CPMM vault mismatch');
    const n=bn(v.data.readBigUInt64LE(64)).sub(protocol).sub(fund).sub(creator);if(n.lten(0))throw Error('Empty CPMM reserve');return n;
  };
  for(const [m,info,t] of [[state.mintA,ma,state.mintProgramA],[state.mintB,mb,state.mintProgramB]]){
    if(!info||!validToken(t)||!eq(info.owner,t))throw Error('CPMM mint owner mismatch');
    const mint=unpackMint(m,info,t);
    if(getTransferFeeConfig(mint)||getTransferHook(mint))throw Error('Transfer-fee/hook token requires aggregator route');
  }
  const ra=reserve(va,state.mintA,state.mintProgramA,state.protocolFeesMintA,state.fundFeesMintA,state.creatorFeesMintA);
  const rb=reserve(vb,state.mintB,state.mintProgramB,state.protocolFeesMintB,state.fundFeesMintB,state.creatorFeesMintB);
  const ri=aIn?ra:rb,ro=aIn?rb:ra,n=bn(amount);
  if(n.lten(0))throw Error('Invalid amount');
  const creatorOnInput=state.feeOn===0||state.feeOn===(aIn?1:2);
  const q=CurveCalculator.swapBaseInput(n,ri,ro,cfg.tradeFeeRate,state.enableCreatorFee?cfg.creatorFeeRate:bn(0),cfg.protocolFeeRate,cfg.fundFeeRate,creatorOnInput);
  const out=q.outputAmount,min=out.muln(10000-slippageBps).divn(10000);
  if(min.lten(0))throw Error('CPMM quote output below minimum');
  const ideal=n.mul(ro).div(ri),impact=ideal.lten(0)?100:Math.max(0,100*(1-Number(out.toString())/Number(ideal.toString())));
  const inProgram=aIn?state.mintProgramA:state.mintProgramB,outProgram=aIn?state.mintProgramB:state.mintProgramA;
  const userIn=getAssociatedTokenAddressSync(inMint,buyer,false,inProgram),userOut=getAssociatedTokenAddressSync(outMint,buyer,false,outProgram);
  const accounts=[buyer,authority,state.configId,poolId,userIn,userOut,aIn?state.vaultA:state.vaultB,aIn?state.vaultB:state.vaultA,inProgram,outProgram,inMint,outMint,state.observationId];
  return {pool,inputMint,outputMint,inAmount:String(amount),outAmount:out.toString(),otherAmountThreshold:min.toString(),priceImpact:impact,slippageBps,accounts};
}
export async function buildRaydiumOrder(conn,params,priorityFeeLamports){
  const [q,hash]=await Promise.all([raydiumQuote(conn,params),conn.getLatestBlockhash('confirmed')]);
  const a=q.accounts,owner=a[0],buy=params.inputMint===WSOL,wsol=buy?a[4]:a[5],units=300000;
  const ix=[ComputeBudgetProgram.setComputeUnitLimit({units}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:BigInt(priorityFeeLamports)*1000000n/BigInt(units)}),
    createAssociatedTokenAccountIdempotentInstruction(owner,a[4],owner,a[10],a[8]),
    createAssociatedTokenAccountIdempotentInstruction(owner,a[5],owner,a[11],a[9])];
  if(buy)ix.push(SystemProgram.transfer({fromPubkey:owner,toPubkey:wsol,lamports:BigInt(params.amount)}),createSyncNativeInstruction(wsol));
  ix.push(makeSwapCpmmBaseInInstruction(program,...a,bn(params.amount),bn(q.otherAmountThreshold)),createCloseAccountInstruction(wsol,owner,owner));
  const tx=new VersionedTransaction(new TransactionMessage({payerKey:owner,recentBlockhash:hash.blockhash,instructions:ix}).compileToV0Message());
  const {accounts,...quote}=q;
  return {...quote,directAccounts:accounts.map(k=>k.toBase58()),router:'raydium-direct',transactionVersion:0,swapMode:'ExactIn',taker:params.owner,
    signatureFeeLamports:0,prioritizationFeeLamports:0,rentFeeLamports:0,transaction:Buffer.from(tx.serialize()).toString('base64'),lastValidBlockHeight:hash.lastValidBlockHeight};
}

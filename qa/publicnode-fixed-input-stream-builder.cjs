'use strict';
// QA-only budget-first SDK builder; no RPC, signing or submission here.
const {BUDGET,TAG,floorOutput,checkInstruction}=require('./publicnode-fixed-input-policy.cjs');
const check=(v,m)=>{if(!v)throw Error(m)};
function createFixedBuilder({PUMP_SDK,getBuyV3TokenAmountFromQuoteAmount,BN,PublicKey,TransactionMessage,VersionedTransaction,ComputeBudgetProgram,TOKEN_PROGRAM_ID,getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,pumpProgram,SOL_MINT}){
 check(typeof PUMP_SDK.getBuyExactQuoteInV3InstructionRaw==='function'&&typeof getBuyV3TokenAmountFromQuoteAmount==='function','SDK_V3_NOT_AVAILABLE');
 function quote(snap){
   const state=PUMP_SDK.decodeBondingCurve(snap.curveInfo);
   check(!state.complete,'FIXED_CURVE_COMPLETE');
   check(!state.isCashbackCoin,'FIXED_V3_CASHBACK_UNSUPPORTED');
   check(!state.quoteMint||state.quoteMint.equals(PublicKey.default)||state.quoteMint.equals(SOL_MINT),'FIXED_NON_SOL_CURVE');
   const real=BigInt(state.realTokenReserves.toString()),balance=BigInt(snap.curveBaseTokenBalance);
   check(real>0n&&balance>=real,'FIXED_CURVE_BALANCE_INCONSISTENT');
   const q=BigInt(getBuyV3TokenAmountFromQuoteAmount({global:snap.global,feeConfig:snap.feeConfig,mintSupply:state.tokenTotalSupply,bondingCurve:state,amount:new BN(BUDGET.toString()),curveBaseTokenBalance:new BN(balance.toString())}).toString());
   check(q>0n&&q<real,'FIXED_MIGRATION_BOUNDARY_EXCLUDED');
   return {quoted:q,minimum:floorOutput(q)};
 }
 async function build({mint,user,snap,prior}){
   const program=snap.mintDescriptor?.program??snap.mintInfo?.owner;
   check(program&&snap.userAta,'FIXED_MINT_PROGRAM_MISSING');
   const curve=PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'),mint.toBuffer()],pumpProgram)[0];
   const curveAta=getAssociatedTokenAddressSync(mint,curve,true,program);
   const userAta=getAssociatedTokenAddressSync(mint,user,false,program);
   check(userAta.equals(snap.userAta),'FIXED_USER_ATA_MISMATCH');
   const {quoted,minimum:computed}=quote(snap);
   const minimum=prior?BigInt(prior.minimumOutput):computed;
   check(!prior||(prior.tag===TAG&&BigInt(prior.budgetLamports)===BUDGET&&prior.minimumOutput===floorOutput(prior.referenceOutput).toString()),'FIXED_RECOVERY_BOUND_MISMATCH');
   check(quoted>=minimum,'FIXED_PRICE_CAP_EXCEEDED');
   const buyback=(snap.global.buybackFeeRecipients||[]).find(k=>k&&!k.equals(PublicKey.default));
   check(buyback,'FIXED_BUYBACK_RECIPIENT_MISSING');
   const ix=await PUMP_SDK.getBuyExactQuoteInV3InstructionRaw({user,mint,spendableQuoteIn:new BN(BUDGET.toString()),minTokensOut:new BN(minimum.toString()),tokenProgram:program,quoteMint:SOL_MINT,quoteTokenProgram:TOKEN_PROGRAM_ID,buybackFeeRecipient:buyback,partialFill:false});
   check(ix.programId.equals(pumpProgram)&&ix.keys.length===17&&ix.keys[1].pubkey.equals(mint)&&ix.keys[2].pubkey.equals(SOL_MINT)&&ix.keys[3].pubkey.equals(program)&&ix.keys[5].pubkey.equals(curve)&&ix.keys[6].pubkey.equals(curveAta)&&ix.keys[8].pubkey.equals(user)&&ix.keys[8].isSigner&&ix.keys[9].pubkey.equals(userAta)&&ix.keys[13].pubkey.equals(buyback)&&ix.keys.filter(k=>k.isSigner).length===1,'SDK_V3_ACCOUNT_LAYOUT');
   checkInstruction(ix.data,minimum);
   const tx=new VersionedTransaction(new TransactionMessage({payerKey:user,recentBlockhash:snap.blockhash,instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:400000}),createAssociatedTokenAccountIdempotentInstruction(user,userAta,user,mint,program),ix]}).compileToV0Message());
   const msg=tx.message,trade=msg.compiledInstructions.filter(i=>msg.staticAccountKeys[i.programIdIndex].equals(pumpProgram));check(trade.length===1,'FIXED_TRADE_COUNT');
   checkInstruction(trade[0].data,minimum);
   return {tx,bounds:{tag:TAG,budgetLamports:BUDGET.toString(),referenceOutput:prior?prior.referenceOutput:quoted.toString(),minimumOutput:minimum.toString()},latestOutput:quoted.toString()};
 }
 return {build,quote};
}
module.exports={createFixedBuilder};

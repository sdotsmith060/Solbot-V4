'use strict';
// QA-only exact-SOL input conversion of the *SDK-generated legacy Pump buy*.
// Pump official IDL: identical account order/signer/writable flags for buy and
// buy_exact_sol_in, different u64 fields, same track_volume and partial_fill
// bool layout. Keep every SDK-generated account including remaining accounts.
// No other instruction or venue is transformed.
const BUY='66063d1201daebea',EXACT='38fc74089edfc95f',U64=(1n<<64n)-1n;
const SPEND=1000000n,SLIPPAGE_BPS=100n;
const flags=[[false,false],[true,false],[false,false],[true,false],[true,false],[true,false],[true,true],[false,false],[false,false],[true,false],[false,false],[false,false],[false,false],[true,false],[false,false],[false,false]];
function checked(x,code){if(!x)throw Error(code)}
function positive(v){let n=BigInt(v);checked(n>0n&&n<=U64,'FIXED_BUDGET_INVALID_U64');return n}
function minOutput(q){return positive((positive(q)*(10000n-SLIPPAGE_BPS)+9999n)/10000n)}
function safeTail(d){checked((d.length===25||d.length===26)&&(d[24]===0||d[24]===1)&&(d.length===25||d[25]===0),'FIXED_BUDGET_INVALID_OPTION_FLAGS')}
function readFixedBudgetBounds(data){
 const d=Buffer.from(data);safeTail(d);checked(d.subarray(0,8).toString('hex')===EXACT,'FIXED_BUDGET_WRONG_TAG');
 const spend=positive(d.readBigUInt64LE(8)),min=positive(d.readBigUInt64LE(16));checked(spend===SPEND,'FIXED_BUDGET_CHANGED_SPEND');
 return {tag:EXACT,cap:spend.toString(),tokens:min.toString(),kind:'fixed_input'};
}
function rewriteLegacyBuy(ix,budget,quoteTokens,prior=null){
 const spend=positive(budget),q=positive(quoteTokens);checked(spend===SPEND,'FIXED_BUDGET_CHANGED_SPEND');
 const d=Buffer.from(ix.data);safeTail(d);checked(d.subarray(0,8).toString('hex')===BUY,'FIXED_BUDGET_UNSUPPORTED_LEGACY_BUY');
 checked(d.readBigUInt64LE(8)===q&&d.readBigUInt64LE(16)>=spend,'FIXED_BUDGET_SOURCE_QUOTE_MISMATCH');
 checked(Array.isArray(ix.keys)&&ix.keys.length>=flags.length&&flags.every(([w,s],i)=>ix.keys[i]?.isWritable===w&&ix.keys[i]?.isSigner===s)&&ix.keys.slice(flags.length).every(k=>!k.isSigner),'FIXED_BUDGET_ACCOUNT_LAYOUT');
 let min=minOutput(q);
 if(prior){checked(prior.kind==='fixed_input'&&prior.tag===EXACT&&BigInt(prior.cap)===spend,'RECOVERY_CHANGED_BOUNDS');min=positive(prior.tokens);checked(q>=min,'RECOVERY_PRICE_CAP_EXCEEDED')}
 const out=Buffer.from(d);Buffer.from(EXACT,'hex').copy(out,0);out.writeBigUInt64LE(spend,8);out.writeBigUInt64LE(min,16);
 const bounds=readFixedBudgetBounds(out);
 return {data:out,bounds,quotedTokens:q.toString()};
}
module.exports={rewriteLegacyBuy,readFixedBudgetBounds,minOutput,SPEND,SLIPPAGE_BPS,EXACT};

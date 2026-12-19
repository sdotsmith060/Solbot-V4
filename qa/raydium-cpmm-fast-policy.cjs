'use strict';
const {createHash}=require('node:crypto');
const BUDGET=1000000n, BPS=100n, U64=(1n<<64n)-1n;
const TAG=createHash('sha256').update('global:swap_base_input').digest().subarray(0,8);
const check=(v,m)=>{if(!v)throw Error(m)};
function floorOutput(quote){
 const q=BigInt(quote);
 check(q>0n&&q<=U64,'INVALID_QUOTE');
 // At most 1% effective price deterioration; ceil division.
 return (q*10000n+10000n+BPS-1n)/(10000n+BPS);
}
function checkSwap(data,minimum){
 const d=Buffer.from(data);
 check(d.length===24&&d.subarray(0,8).equals(TAG),'CPMM_DISCRIMINATOR');
 check(d.readBigUInt64LE(8)===BUDGET,'CPMM_BUDGET');
 check(d.readBigUInt64LE(16)===BigInt(minimum)&&BigInt(minimum)>0n,'CPMM_FLOOR');
}
function fresh({stateAgeMs,hashAgeMs,stateSlot,hashSlot,nowSeconds,openTime}){
 check(Number.isFinite(stateAgeMs)&&stateAgeMs>=0&&stateAgeMs<=3000,'STATE_STALE');
 check(Number.isFinite(hashAgeMs)&&hashAgeMs>=0&&hashAgeMs<=3000,'HASH_CACHE_STALE');
 check(Number.isSafeInteger(stateSlot)&&Number.isSafeInteger(hashSlot)&&Math.abs(stateSlot-hashSlot)<=12,'CONTEXT_MISMATCH');
 check(Number.isSafeInteger(openTime)&&nowSeconds>=openTime,'POOL_NOT_OPEN');
}
module.exports={BUDGET,BPS,TAG,check,floorOutput,checkSwap,fresh};

'use strict';
// Fixed spend with a maximum 1% deterioration in effective unit price.
// The floor is calculated from the initial executable budget quote, not spot.
const {createHash}=require('node:crypto');
const TAG=createHash('sha256').update('global:buy_exact_quote_in_v3').digest().subarray(0,8).toString('hex');
const BUDGET=1000000n,TOLERANCE_BPS=100n,U64=(1n<<64n)-1n;
const check=(v,m)=>{if(!v)throw Error(m)};
function floorOutput(quoted){
 const q=BigInt(quoted);check(q>0n&&q<=U64,'INVALID_EXECUTABLE_QUOTE');
 const den=10000n+TOLERANCE_BPS;
 return (q*10000n+den-1n)/den;
}
function checkInstruction(data,minimum){
 const d=Buffer.from(data);
 check(d.length>=24&&d.subarray(0,8).toString('hex')===TAG,'WRONG_V3_DISCRIMINATOR');
 check(d.readBigUInt64LE(8)===BUDGET,'FIXED_SPEND_MISMATCH');
 check(d.readBigUInt64LE(16)===BigInt(minimum)&&BigInt(minimum)>0n,'OUTPUT_FLOOR_MISMATCH');
 const tail=d.subarray(24);
 check(tail.length===0||(tail.length===1&&tail[0]===0)||(tail.length===2&&tail[0]===1&&tail[1]===0),'PARTIAL_FILL_NOT_DISABLED');
}
module.exports={TAG,BUDGET,TOLERANCE_BPS,floorOutput,checkInstruction};

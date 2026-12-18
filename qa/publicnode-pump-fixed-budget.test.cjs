'use strict';
const assert=require('node:assert/strict');
const {rewriteLegacyBuy,readFixedBudgetBounds,minOutput,SPEND,EXACT}=require('./publicnode-pump-fixed-budget.cjs');
const flags=[[false,false],[true,false],[false,false],[true,false],[true,false],[true,false],[true,true],[false,false],[false,false],[true,false],[false,false],[false,false],[false,false],[true,false],[false,false],[false,false]];
function sdk(q=10001n,cap=1009998n,tail=[1]){const data=Buffer.alloc(24+tail.length);Buffer.from('66063d1201daebea','hex').copy(data);data.writeBigUInt64LE(q,8);data.writeBigUInt64LE(cap,16);Buffer.from(tail).copy(data,24);return {data,keys:flags.map(([isWritable,isSigner],i)=>({isWritable,isSigner,pubkey:'k'+i}))}}
const original=sdk(),before=Buffer.from(original.data),result=rewriteLegacyBuy(original,SPEND,10001n);
assert.equal(result.bounds.cap,'1000000');assert.equal(result.bounds.tokens,'9901');assert.equal(result.bounds.tag,EXACT);assert.deepEqual(original.data,before);assert.equal(result.data[24],1);assert.deepEqual(readFixedBudgetBounds(result.data),result.bounds);
console.log('PASS fixed spend, ceil-rounded 1% minimum, unchanged SDK instruction and flags');
assert.equal(minOutput(1n),1n);assert.equal(minOutput(100n),99n);assert.equal(minOutput(101n),100n);
console.log('PASS nonzero integer minimum never rounds down past tolerance');
for(const [name,mutate,budget,quote] of [
 ['source cap below budget',x=>x.data.writeBigUInt64LE(999999n,16),SPEND,10001n],
 ['wrong source amount',x=>x.data.writeBigUInt64LE(999n,8),SPEND,10001n],
 ['unknown account layout',x=>x.keys[6].isSigner=false,SPEND,10001n],
 ['unknown instruction',x=>x.data[0]=0,SPEND,10001n],
 ['higher budget',()=>{},1000001n,10001n],
 ['zero quote',()=>{},SPEND,0n],
 ['partial fill enabled',x=>x.data=Buffer.concat([x.data,Buffer.from([1])]),SPEND,10001n],
]){const x=sdk();mutate(x);assert.throws(()=>rewriteLegacyBuy(x,budget,quote));console.log('PASS rejects '+name)}
const better=rewriteLegacyBuy(sdk(12000n),SPEND,12000n,result.bounds);assert.deepEqual(better.bounds,result.bounds);
assert.throws(()=>rewriteLegacyBuy(sdk(9900n),SPEND,9900n,result.bounds),/RECOVERY_PRICE_CAP_EXCEEDED/);
assert.throws(()=>rewriteLegacyBuy(sdk(12000n),SPEND,12000n,{...result.bounds,cap:'1000001'}),/RECOVERY_CHANGED_BOUNDS/);
const bad=Buffer.from(result.data);bad.writeBigUInt64LE(1000001n,8);assert.throws(()=>readFixedBudgetBounds(bad),/FIXED_BUDGET_CHANGED_SPEND/);
console.log('PASS fresh recovery preserves signed floor and exact spend; refuses adverse price below floor');

'use strict';
const assert=require('node:assert/strict'),{TAG,BUDGET,floorOutput,checkInstruction}=require('./publicnode-fixed-input-policy.cjs');
assert.equal(floorOutput(1000000n),990100n);
assert.equal(floorOutput(1n),1n);
assert.throws(()=>floorOutput(0n));
const d=Buffer.alloc(25);Buffer.from(TAG,'hex').copy(d);d.writeBigUInt64LE(BUDGET,8);d.writeBigUInt64LE(990100n,16);
checkInstruction(d,990100n);
for(const [offset,value] of [[0,0],[8,0],[16,0],[24,1]]){let q=Buffer.from(d);q[offset]=value;assert.throws(()=>checkInstruction(q,990100n));}
console.log('PASS fixed budget, exact unit-price bound, discriminator and partial-fill guard');

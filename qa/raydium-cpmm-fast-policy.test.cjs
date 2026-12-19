'use strict';
const assert=require('node:assert/strict');
const {BUDGET,TAG,floorOutput,checkSwap,fresh}=require('./raydium-cpmm-fast-policy.cjs');
assert.equal(floorOutput(10000n),9901n);
assert.equal(floorOutput(1n),1n);
assert.throws(()=>floorOutput(0n),/INVALID_QUOTE/);
assert.throws(()=>floorOutput(1n<<64n),/INVALID_QUOTE/);
let data=Buffer.alloc(24);TAG.copy(data);data.writeBigUInt64LE(BUDGET,8);data.writeBigUInt64LE(9901n,16);
checkSwap(data,9901n);
assert.throws(()=>checkSwap(data,9900n),/CPMM_FLOOR/);
let copy=Buffer.from(data);copy.writeBigUInt64LE(BUDGET+1n,8);assert.throws(()=>checkSwap(copy,9901n),/CPMM_BUDGET/);
copy=Buffer.from(data);copy[0]^=1;assert.throws(()=>checkSwap(copy,9901n),/CPMM_DISCRIMINATOR/);
assert.throws(()=>checkSwap(Buffer.concat([data,Buffer.from([0])]),9901n),/CPMM_DISCRIMINATOR/);
const s={stateAgeMs:60,hashAgeMs:100,stateSlot:123,hashSlot:120,nowSeconds:500,openTime:499};
fresh(s);
for(const [key,value,err] of [['stateAgeMs',3001,'STATE_STALE'],['hashAgeMs',3001,'HASH_CACHE_STALE'],['hashSlot',100,'CONTEXT_MISMATCH'],['openTime',501,'POOL_NOT_OPEN']]){
 assert.throws(()=>fresh({...s,[key]:value}),new RegExp(err));
}
console.log('CPMM policy: twelve positive and negative guard assertions passed');

'use strict';
const assert=require('node:assert/strict'),{sellFloor,priorityLamports,paperNet}=require('./publicnode-paper-roundtrip-policy.cjs');
assert.equal(sellFloor(1000000n),990000n);
assert.equal(sellFloor(1n),1n);
assert.throws(()=>sellFloor(0n));
assert.equal(priorityLamports(10001,800000),8001n);
assert.equal(paperNet(1010000n,1000000n,10000n),0n);
assert.equal(paperNet(990000n,1000000n,10000n),-20000n);
console.log('PASS fixed exit floor and integer fee accounting; no paper profit without covering costs');

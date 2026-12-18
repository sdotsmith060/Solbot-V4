'use strict';
const assert=require('node:assert/strict');
const {streamEvidence,confirmedProof}=require('./publicnode-fixed-input-stream-state.cjs');
const program='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const curveTag=Buffer.from('12345678');
const e={kind:'launch',mint:'mint',curve:'curve',signature:'sig',slot:100,bank_id:7,stream_epoch:2,stream_superseded:false,arrival_wall_ms:1000,
  mint_proof:{mint:'mint',curve:'curve',program,decimals:6,curve_ata:'ata',account_index:3,balance_amount:'12345'},
  stream_curve:{curve:'curve',signature:'sig',slot:100,bank_id:7,stream_epoch:2,owner:'pump',lamports:100,executable:false,write_version:12,arrival_wall_ms:999,data_b64:curveTag.toString('base64')}};
const cfg={expectedCurve:'curve',pumpProgram:'pump',curveTag,deriveCurveAta:p=>{assert.equal(p,program);return 'ata'},nowMs:1001};
const valid=streamEvidence(e,cfg);assert.equal(valid.proof.decimals,6);assert.ok(valid.data.equals(curveTag));console.log('PASS exact signal-associated curve and mint descriptor');
const cases=[
 ['missing proof',x=>delete x.mint_proof,/STREAM_EVIDENCE_MISSING/],
 ['wrong signature',x=>x.stream_curve.signature='other',/STREAM_CAUSAL_MISMATCH/],
 ['wrong bank',x=>x.stream_curve.bank_id=8,/STREAM_CAUSAL_MISMATCH/],
 ['superseded write',x=>x.stream_superseded=true,/STREAM_SUPERSEDED_OR_EPOCH/],
 ['prior connection',x=>x.stream_curve.stream_epoch=1,/STREAM_SUPERSEDED_OR_EPOCH/],
 ['wrong curve owner',x=>x.stream_curve.owner='other',/STREAM_CURVE_ACCOUNT_INVALID/],
 ['expired signal',x=>x.arrival_wall_ms=800,/STREAM_EVIDENCE_STALE/],
 ['wrong discriminator',x=>x.stream_curve.data_b64=Buffer.from('abcdefgh').toString('base64'),/STREAM_CURVE_DATA/],
 ['wrong mint program',x=>x.mint_proof.program='other',/STREAM_MINT_DESCRIPTOR_INVALID/],
 ['wrong curve ATA',x=>x.mint_proof.curve_ata='other',/STREAM_CURVE_ATA_MISMATCH/],
];
for(const [name,change,expected] of cases){const x=structuredClone(e);change(x);assert.throws(()=>streamEvidence(x,cfg),expected);console.log('PASS rejects '+name);}
const tx={meta:{loadedAddresses:{writable:['ata'],readonly:[]},postTokenBalances:[{accountIndex:3,mint:'mint',owner:'curve',programId:program,uiTokenAmount:{decimals:6,amount:'12345'}}]},transaction:{message:{accountKeys:['x','y','z']}}};
assert.equal(confirmedProof(e,tx),true);
for(const change of [x=>x.meta.postTokenBalances[0].uiTokenAmount.decimals=9,x=>x.meta.postTokenBalances[0].owner='other',x=>x.meta.loadedAddresses.writable[0]='wrong',x=>x.meta.postTokenBalances.push(x.meta.postTokenBalances[0])]){const x=structuredClone(tx);change(x);assert.equal(confirmedProof(e,x),false)}
const wrongBalance=structuredClone(tx);wrongBalance.meta.postTokenBalances[0].uiTokenAmount.amount='12346';assert.equal(confirmedProof(e,wrongBalance),false);
console.log('PASS independent confirmed source proof, including token balance, loaded-address order and mismatch rejection');
const {confirmedCurveWriteProof}=require('./publicnode-fixed-input-stream-state.cjs');
const newer=structuredClone(e);
newer.stream_superseded=true;
newer.stream_newer_curve={...newer.stream_curve,signature:'next',write_version:13,arrival_wall_ms:1000,data_b64:Buffer.concat([curveTag,Buffer.from([9])]).toString('base64')};
const selected=streamEvidence(newer,cfg);
assert.equal(selected.stateKind,'same_bank_latest');assert.equal(selected.stateWrite.signature,'next');assert.equal(selected.data.at(-1),9);
assert.equal(streamEvidence(e,cfg).stateKind,'source_exact');
console.log('PASS newer same-bank curve state selected separately from original causal mint proof');
for(const [name,change,expected] of [
 ['cross-bank',x=>x.stream_newer_curve.bank_id=8,/STREAM_NEWER_CAUSAL_MISMATCH/],
 ['cross-slot',x=>x.stream_newer_curve.slot=101,/STREAM_NEWER_CAUSAL_MISMATCH/],
 ['old epoch',x=>x.stream_newer_curve.stream_epoch=1,/STREAM_NEWER_CAUSAL_MISMATCH/],
 ['non-increasing write',x=>x.stream_newer_curve.write_version=12,/STREAM_NEWER_CAUSAL_MISMATCH/],
 ['same signature',x=>x.stream_newer_curve.signature='sig',/STREAM_NEWER_CAUSAL_MISMATCH/],
 ['stale write',x=>x.stream_newer_curve.arrival_wall_ms=800,/STREAM_EVIDENCE_STALE/],
 ['wrong curve',x=>x.stream_newer_curve.curve='other',/STREAM_CURVE_ACCOUNT_INVALID/],
 ['wrong program owner',x=>x.stream_newer_curve.owner='other',/STREAM_CURVE_ACCOUNT_INVALID/],
 ['wrong account data',x=>x.stream_newer_curve.data_b64='eA==',/STREAM_CURVE_DATA/],
 ['lost original proof',x=>delete x.mint_proof,/STREAM_EVIDENCE_MISSING/],
 ['unknown original bank',x=>x.bank_id=null,/STREAM_CAUSAL_MISMATCH/],
]){
  const x=structuredClone(newer);change(x);assert.throws(()=>streamEvidence(x,cfg),expected);console.log('PASS newer-state rejects '+name);
}
const newerTx={slot:100,meta:{err:null,innerInstructions:[],loadedAddresses:{writable:[],readonly:[]}},transaction:{signatures:['next'],message:{header:{numRequiredSignatures:1,numReadonlySignedAccounts:0,numReadonlyUnsignedAccounts:1},accountKeys:['signer','curve','pump'],instructions:[{programIdIndex:2,accounts:[0,1]}]}}};
assert.ok(confirmedCurveWriteProof(selected.stateWrite,newerTx,'pump'));
const loaded=structuredClone(newerTx);loaded.transaction.message.accountKeys=['signer','pump'];loaded.meta.loadedAddresses.writable=['curve'];loaded.transaction.message.instructions=[{programIdIndex:1,accounts:[0,2]}];
assert.ok(confirmedCurveWriteProof(selected.stateWrite,loaded,'pump'));
const inner=structuredClone(newerTx);inner.transaction.message.instructions=[];inner.meta.innerInstructions=[{index:0,instructions:[{programIdIndex:2,accounts:[0,1]}]}];assert.ok(confirmedCurveWriteProof(selected.stateWrite,inner,'pump'));
for(const change of [x=>x.slot=101,x=>x.meta.err='rejected',x=>x.transaction.signatures=['different'],x=>x.transaction.message.header.numReadonlyUnsignedAccounts=2,x=>x.transaction.message.instructions[0].accounts=[0],x=>x.transaction.message.instructions[0].programIdIndex=0,x=>x.transaction.message.accountKeys[1]='wrong']){
 const x=structuredClone(newerTx);change(x);assert.equal(confirmedCurveWriteProof(selected.stateWrite,x,'pump'),false);
}
console.log('PASS independently confirmed newer Pump write must match signature, slot, writable curve and invocation, including loaded and inner instructions');

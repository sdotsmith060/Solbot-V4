'use strict';
const assert=require('node:assert/strict');
const {streamEvidence,confirmedProof}=require('./publicnode-pump-stream-state.cjs');
const program='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const curveTag=Buffer.from('12345678');
const e={kind:'launch',mint:'mint',curve:'curve',signature:'sig',slot:100,bank_id:7,stream_epoch:2,stream_superseded:false,arrival_wall_ms:1000,
  mint_proof:{mint:'mint',curve:'curve',program,decimals:6,curve_ata:'ata',account_index:3},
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
const tx={meta:{loadedAddresses:{writable:['ata'],readonly:[]},postTokenBalances:[{accountIndex:3,mint:'mint',owner:'curve',programId:program,uiTokenAmount:{decimals:6}}]},transaction:{message:{accountKeys:['x','y','z']}}};
assert.equal(confirmedProof(e,tx),true);
for(const change of [x=>x.meta.postTokenBalances[0].uiTokenAmount.decimals=9,x=>x.meta.postTokenBalances[0].owner='other',x=>x.meta.loadedAddresses.writable[0]='wrong',x=>x.meta.postTokenBalances.push(x.meta.postTokenBalances[0])]){const x=structuredClone(tx);change(x);assert.equal(confirmedProof(e,x),false)}
console.log('PASS independent confirmed source proof, including loaded-address order and mismatch rejection');

'use strict';
// QA-only stream evidence validator. A mint descriptor is NOT a mint account.
// Never infer a wallet ATA's absence from a filtered account stream.
const tokenPrograms=new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA','TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
const requireOk=(condition,code)=>{if(!condition)throw Error(code)};
function streamEvidence(e,{expectedCurve,pumpProgram,curveTag,deriveCurveAta,nowMs=Date.now(),maxAgeMs=100}){
  const a=e.stream_curve,p=e.mint_proof;
  requireOk(a&&p,'STREAM_EVIDENCE_MISSING');
  requireOk(e.curve===expectedCurve&&a.curve===expectedCurve,'STREAM_CURVE_PDA');
  requireOk(a.signature===e.signature&&a.slot===e.slot&&e.bank_id!=null&&a.bank_id===e.bank_id,'STREAM_CAUSAL_MISMATCH');
  requireOk(Number.isSafeInteger(e.stream_epoch)&&e.stream_epoch>0&&a.stream_epoch===e.stream_epoch&&e.stream_superseded===false,'STREAM_SUPERSEDED_OR_EPOCH');
  requireOk(a.owner===pumpProgram&&!a.executable&&Number.isSafeInteger(a.lamports)&&a.lamports>0&&Number.isSafeInteger(a.write_version)&&a.write_version>=0,'STREAM_CURVE_ACCOUNT_INVALID');
  requireOk(Number.isFinite(e.arrival_wall_ms)&&Number.isFinite(a.arrival_wall_ms)&&nowMs-e.arrival_wall_ms>=-5&&nowMs-e.arrival_wall_ms<=maxAgeMs&&nowMs-a.arrival_wall_ms>=-5&&nowMs-a.arrival_wall_ms<=maxAgeMs,'STREAM_EVIDENCE_STALE');
  requireOk(typeof a.data_b64==='string','STREAM_CURVE_DATA');
  const data=Buffer.from(a.data_b64,'base64');
  requireOk(data.toString('base64')===a.data_b64&&data.length>=8&&data.subarray(0,8).equals(curveTag),'STREAM_CURVE_DATA');
  requireOk(p.mint===e.mint&&p.curve===expectedCurve&&tokenPrograms.has(p.program)&&Number.isInteger(p.decimals)&&p.decimals>=0&&p.decimals<=18&&Number.isInteger(p.account_index)&&p.account_index>=0,'STREAM_MINT_DESCRIPTOR_INVALID');
  requireOk(p.curve_ata===deriveCurveAta(p.program),'STREAM_CURVE_ATA_MISMATCH');
  return {proof:p,data,lamports:a.lamports};
}
function confirmedProof(e,tx){
  const p=e.mint_proof;
  if(!p||!tx?.meta||!tx?.transaction?.message)return false;
  const message=tx.transaction.message;
  const normalize=x=>typeof x==='string'?x:x?.pubkey;
  const keys=[...(message.accountKeys||[]),...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])].map(normalize);
  if(keys[p.account_index]!==p.curve_ata)return false;
  const balances=(tx.meta.postTokenBalances||[]).filter(x=>x.accountIndex===p.account_index&&x.mint===p.mint&&x.owner===p.curve&&x.programId===p.program&&x.uiTokenAmount?.decimals===p.decimals);
  return balances.length===1;
}
module.exports={streamEvidence,confirmedProof,tokenPrograms};

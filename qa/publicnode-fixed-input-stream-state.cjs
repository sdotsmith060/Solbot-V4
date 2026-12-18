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
  requireOk(Number.isSafeInteger(e.stream_epoch)&&e.stream_epoch>0&&a.stream_epoch===e.stream_epoch,'STREAM_SUPERSEDED_OR_EPOCH');
  const fresh=t=>Number.isFinite(t)&&nowMs-t>=-5&&nowMs-t<=maxAgeMs;
  requireOk(fresh(e.arrival_wall_ms),'STREAM_EVIDENCE_STALE');
  function validateAccount(account){
    requireOk(account.curve===expectedCurve&&account.owner===pumpProgram&&account.executable===false&&Number.isSafeInteger(account.lamports)&&account.lamports>0&&Number.isSafeInteger(account.write_version)&&account.write_version>=0,'STREAM_CURVE_ACCOUNT_INVALID');
    requireOk(fresh(account.arrival_wall_ms),'STREAM_EVIDENCE_STALE');
    requireOk(typeof account.data_b64==='string','STREAM_CURVE_DATA');
    const data=Buffer.from(account.data_b64,'base64');
    requireOk(data.toString('base64')===account.data_b64&&data.length>=8&&data.subarray(0,8).equals(curveTag),'STREAM_CURVE_DATA');
    return data;
  }
  const exactData=validateAccount(a);
  requireOk(p.mint===e.mint&&p.curve===expectedCurve&&tokenPrograms.has(p.program)&&Number.isInteger(p.decimals)&&p.decimals>=0&&p.decimals<=18&&Number.isInteger(p.account_index)&&p.account_index>=0,'STREAM_MINT_DESCRIPTOR_INVALID');
  requireOk(p.curve_ata===deriveCurveAta(p.program),'STREAM_CURVE_ATA_MISMATCH');
  requireOk(typeof p.balance_amount==='string'&&/^\d+$/.test(p.balance_amount)&&BigInt(p.balance_amount)<=(1n<<64n)-1n,'STREAM_CURVE_BALANCE_MISSING');
  if(e.stream_superseded===false)return {proof:p,data:exactData,lamports:a.lamports,stateKind:'source_exact'};
  const n=e.stream_newer_curve;
  requireOk(e.stream_superseded===true&&n,'STREAM_SUPERSEDED_OR_EPOCH');
  requireOk(n.slot===a.slot&&n.bank_id===a.bank_id&&n.stream_epoch===e.stream_epoch&&typeof n.signature==='string'&&n.signature.length>0&&n.signature!==a.signature&&Number.isSafeInteger(n.write_version)&&n.write_version>a.write_version,'STREAM_NEWER_CAUSAL_MISMATCH');
  const data=validateAccount(n);
  return {proof:p,data,lamports:n.lamports,stateKind:'same_bank_latest',stateWrite:{signature:n.signature,slot:n.slot,curve:n.curve,bankId:n.bank_id,writeVersion:n.write_version}};
}
// Confirm the newer observed write's transaction on the independent RPC:
// exact signature/slot, successful, Pump invocation with the curve writable.
// This is required in addition to the original transaction's mint proof.
function confirmedCurveWriteProof(write,tx,pumpProgram){
  if(!write||!tx||tx.slot!==write.slot||tx.meta?.err!==null||!tx.transaction?.signatures?.includes(write.signature))return false;
  const m=tx.transaction.message, h=m?.header;
  if(!m||!h||!Array.isArray(m.accountKeys)||!Array.isArray(m.instructions))return false;
  const staticKeys=m.accountKeys, loadedW=tx.meta.loadedAddresses?.writable||[],loadedR=tx.meta.loadedAddresses?.readonly||[];
  const keys=[...staticKeys,...loadedW,...loadedR];
  if(keys.some(k=>typeof k!=='string'))return false;
  const n=h.numRequiredSignatures,rs=h.numReadonlySignedAccounts,ru=h.numReadonlyUnsignedAccounts;
  if(![n,rs,ru].every(Number.isSafeInteger)||n<1||n>staticKeys.length||rs<0||rs>n||ru<0||ru>staticKeys.length-n)return false;
  const c=keys.indexOf(write.curve);
  if(c<0||keys.lastIndexOf(write.curve)!==c)return false;
  const writable=c<n?c<n-rs:c<staticKeys.length?c<staticKeys.length-ru:c<staticKeys.length+loadedW.length;
  if(!writable)return false;
  const inner=(tx.meta.innerInstructions||[]).flatMap(x=>x.instructions||[]);
  return [...m.instructions,...inner].some(ix=>keys[ix.programIdIndex]===pumpProgram&&Array.isArray(ix.accounts)&&ix.accounts.includes(c));
}
function confirmedProof(e,tx){
  const p=e.mint_proof;
  if(!p||!tx?.meta||!tx?.transaction?.message)return false;
  const message=tx.transaction.message;
  const normalize=x=>typeof x==='string'?x:x?.pubkey;
  const keys=[...(message.accountKeys||[]),...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])].map(normalize);
  if(keys[p.account_index]!==p.curve_ata)return false;
  const balances=(tx.meta.postTokenBalances||[]).filter(x=>x.accountIndex===p.account_index&&x.mint===p.mint&&x.owner===p.curve&&x.programId===p.program&&x.uiTokenAmount?.decimals===p.decimals&&x.uiTokenAmount?.amount===p.balance_amount);
  return balances.length===1;
}
module.exports={streamEvidence,confirmedProof,confirmedCurveWriteProof,tokenPrograms};

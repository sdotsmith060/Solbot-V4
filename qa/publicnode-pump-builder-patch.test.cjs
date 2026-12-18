'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {patchStreamBuilder}=require('./publicnode-pump-builder-patch.cjs');
const source=fs.readFileSync(process.argv[2]||'bot/src/pumpCurveDirect.ts','utf8');
const patched=patchStreamBuilder(source);
assert.notEqual(source,patched);
for(const marker of ['const {mintInfo,curveInfo,mintDescriptor}=snapshot','const {global,feeConfig} = snapshot','const {blockhash} = snapshot','createAssociatedTokenAccountIdempotentInstruction','RECOVERY_PRICE_CAP_EXCEEDED','RECOVERY_CHANGED_BOUNDS','writeBigUInt64LE(cap,16)','snapshot.fixedInputRewrite(trades[0],buyBudget.toString(),requestedBaseAmount.toString())'])assert.ok(patched.includes(marker),marker);
assert.throws(()=>patchStreamBuilder(source.replace('  intent: DirectPumpIntent,\n): Promise<VersionedTransaction> {','  intent: DifferentIntent,\n): Promise<VersionedTransaction> {')),/SOURCE_PATCH_MISMATCH/);
console.log('PASS exact pinned builder patch applies; modified or unsupported source rejected');

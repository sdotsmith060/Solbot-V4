'use strict';
const check=(v,m)=>{if(!v)throw Error(m)};
function patchStreamBuilder(s){
 const swap=(from,to)=>{check(s.split(from).length===2,'SOURCE_PATCH_MISMATCH');s=s.replace(from,to)};
 swap("  intent: DirectPumpIntent,\n): Promise<VersionedTransaction> {","  intent: DirectPumpIntent,\n  snapshot: any,\n): Promise<VersionedTransaction> {");
 swap("  const [mintInfo, curveInfo] = await Promise.all([\n    connection.getAccountInfo(mint, 'confirmed'),\n    connection.getAccountInfo(curve, 'confirmed'),\n  ]);","  const {mintInfo,curveInfo,mintDescriptor}=snapshot;\n  if (mintDescriptor && intent.direction !== 'buy') throw Error('QA_STREAM_BUY_ONLY');\n  const mintOwner=mintDescriptor?.program ?? mintInfo?.owner;");
 swap("  if (!mintInfo || ![TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintInfo.owner.toBase58())) {","  if (!mintOwner || ![TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintOwner.toBase58())) {");
 swap("  if (mintInfo.data.length < 82) throw Error('PUMP_DIRECT_INVALID_MINT_DATA');\n  const decimals = mintInfo.data[44];","  if (!mintDescriptor && (!mintInfo || mintInfo.data.length < 82)) throw Error('PUMP_DIRECT_INVALID_MINT_DATA');\n  const decimals = mintDescriptor?.decimals ?? mintInfo.data[44];\n  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw Error('QA_STREAM_INVALID_DECIMALS');");
 swap("  const online = new OnlinePumpSdk(connection);\n  const [global,feeConfig] = await Promise.all([online.fetchGlobal(),online.fetchFeeConfig()]);","  const {global,feeConfig} = snapshot;");
 swap("    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintInfo.owner);","    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintOwner);");
 swap("    const associatedUserAccountInfo = await connection.getAccountInfo(userAta,'confirmed');","    if (!userAta.equals(snapshot.userAta)) throw Error('QA_ATA_SNAPSHOT_MISMATCH');\n    const associatedUserAccountInfo = snapshot.associatedUserAccountInfo;");
 swap("slippage:intent.slippageFraction*100,tokenProgram:mintInfo.owner,\n    });","slippage:intent.slippageFraction*100,tokenProgram:mintOwner,\n    });");
 swap("tokenProgram:mintInfo.owner,\n      mayhemMode:","tokenProgram:mintOwner,\n      mayhemMode:");
 // In the stream path, request the SDK's normal account creation plan,
 // then explicitly use the canonical idempotent instruction for our wallet ATA.
 // Do not create a fictional mint account or claim the wallet ATA is absent.
 swap("  ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,","  ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,");
 swap("    });\n  } else {\n    requestedBaseAmount = units(intent.amount,decimals);","    });\n    if (mintDescriptor) {\n      const matching = instructions.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && ix.keys[1]?.pubkey.equals(userAta));\n      if (matching.length > 1 || matching.some(ix => !ix.keys[0]?.pubkey.equals(intent.user) || !ix.keys[2]?.pubkey.equals(intent.user) || !ix.keys[3]?.pubkey.equals(mint) || !ix.keys[5]?.pubkey.equals(mintOwner))) throw Error('QA_STREAM_UNEXPECTED_ATA_CREATE');\n      instructions = [createAssociatedTokenAccountIdempotentInstruction(intent.user,userAta,intent.user,mint,mintOwner), ...instructions.filter(ix=>!matching.includes(ix))];\n    }\n  } else {\n    requestedBaseAmount = units(intent.amount,decimals);");
 // Fixed-bound recovery is QA only. The first candidate uses the unmodified quote.
 swap("    if (requestedBaseAmount.lte(new BN(0)))", "    if (snapshot.fixedBuy) requestedBaseAmount = new BN(snapshot.fixedBuy.tokens);\n    if (requestedBaseAmount.lte(new BN(0)))");
 swap("    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintOwner);", "    if (snapshot.fixedBuy && (quotedAmount.lte(new BN(0)) || quotedAmount.gt(new BN(snapshot.fixedBuy.cap)))) throw Error('RECOVERY_PRICE_CAP_EXCEEDED');\n    const userAta = getAssociatedTokenAddressSync(mint,intent.user,false,mintOwner);");
 swap("    if (mintDescriptor) {\n      const matching", "    if (snapshot.fixedBuy) {\n      const trades=instructions.filter(ix=>ix.programId.equals(PUMP_PROGRAM));\n      if(trades.length!==1 || trades[0].data.length<24 || trades[0].data.subarray(0,8).toString('hex')!==snapshot.fixedBuy.tag || trades[0].data.readBigUInt64LE(8)!==BigInt(snapshot.fixedBuy.tokens))throw Error('RECOVERY_CHANGED_BOUNDS');\n      const cap=BigInt(snapshot.fixedBuy.cap);\n      if(cap<=0n||cap>18446744073709551615n)throw Error('RECOVERY_INVALID_BOUNDS');\n      trades[0].data.writeBigUInt64LE(cap,16);\n    }\n    if (mintDescriptor || snapshot.fixedBuy) {\n      const matching");
 swap("    if (mintDescriptor || snapshot.fixedBuy) {", "    if (snapshot.fixedInputRewrite) {\n      const trades=instructions.filter(ix=>ix.programId.equals(PUMP_PROGRAM));\n      if(trades.length!==1)throw Error('FIXED_BUDGET_TRADE_COUNT');\n      trades[0].data=snapshot.fixedInputRewrite(trades[0],buyBudget.toString(),requestedBaseAmount.toString());\n    }\n    if (mintDescriptor || snapshot.fixedBuy || snapshot.fixedInputRecovery) {");
 swap("  const {blockhash} = await connection.getLatestBlockhash('confirmed');","  const {blockhash} = snapshot;");
 return s;
}
module.exports={patchStreamBuilder};

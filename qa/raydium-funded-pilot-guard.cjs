'use strict';
const check=(v,m)=>{if(!v)throw Error(m)};
function validateApproval(a,now=Date.now()){
 check(a.schema==='RAYDIUM_ONE_SHOT_V2'&&a.wallet==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs','APPROVAL_IDENTITY');
 check(a.buyLamports===1000000&&(a.maxGrossLamports===3000000&&(a.maxProgramVaultRents??0)===0||a.maxGrossLamports===4200000&&a.maxProgramVaultRents===2)&&a.maxSends===2&&a.noJito===true&&JSON.stringify(a.venues)===JSON.stringify(['CPMM','AMM','LaunchLab']),'APPROVAL_CAP');
 check(Number.isSafeInteger(a.maxFeePerTxLamports)&&a.maxFeePerTxLamports>0&&Number.isSafeInteger(a.maxAtaRentLamports)&&a.maxAtaRentLamports>0,'APPROVAL_COSTS');
 const t=Date.parse(a.approvedAtUtc),expiry=Date.parse(a.expiresUtc);check(Number.isFinite(t)&&Number.isFinite(expiry)&&t<=now&&now<expiry&&expiry-t<=15*60000,'APPROVAL_EXPIRED');
 check([300,600].includes(a.watchSeconds??300),'WATCH_LIMIT');
 check(typeof a.id==='string'&&/^[a-z0-9-]{12,100}$/.test(a.id),'APPROVAL_ID');return a;
}
function calculateGross({buyLamports,feeLamports,rentLamports,missingAtas,missingProgramVaults=0,family,exitFeeLamports},a){
 for(const v of [buyLamports,feeLamports,rentLamports,missingAtas,missingProgramVaults,exitFeeLamports])check(Number.isSafeInteger(v)&&v>=0,'COST_SCHEMA');
 check(buyLamports===a.buyLamports&&feeLamports<=a.maxFeePerTxLamports&&exitFeeLamports<=a.maxFeePerTxLamports&&rentLamports<=a.maxAtaRentLamports&&missingAtas<=2&&missingProgramVaults<=(family==='LaunchLab'?(a.maxProgramVaultRents??0):0),'COST_OVERRIDE');
 const gross=buyLamports+feeLamports+rentLamports*(missingAtas+missingProgramVaults)+exitFeeLamports;check(gross<=a.maxGrossLamports,'GROSS_CAP_EXCEEDED');return gross;
}
// Use only payer balances from the same signed simulation. A separate balance
// RPC (even on the same provider) can be from a different slot/bank.
function simulationDebit(sim,payerAfter,accountCount){
 const {preBalances,postBalances,fee}=sim;
 check(Array.isArray(preBalances)&&Array.isArray(postBalances)&&preBalances.length===accountCount&&postBalances.length===accountCount,'SIM_BANK_BALANCES_UNAVAILABLE');
 check([preBalances[0],postBalances[0],fee,payerAfter].every(v=>Number.isSafeInteger(v)&&v>=0)&&fee>0,'SIM_BANK_BALANCE_SCHEMA');
 check(postBalances[0]===payerAfter,'SIM_PAYER_POST_MISMATCH');
 return {payerBeforeLamports:preBalances[0],payerAfterLamports:postBalances[0],feeLamports:fee,debitLamports:preBalances[0]-postBalances[0]};
}
function assertBuyDebit(sim,gross,quotedFee,a){
 check(sim.feeLamports===quotedFee&&sim.feeLamports<=a.maxFeePerTxLamports,'SIM_BUY_FEE_MISMATCH');
 check(sim.payerBeforeLamports>=gross&&sim.debitLamports===gross-a.maxFeePerTxLamports,'SIM_BUY_WALLET_DEBIT_CAP');
}
function assertExitDebit(sim,buyDebit,quotedFee,a){
 check(sim.feeLamports===quotedFee&&sim.feeLamports<=a.maxFeePerTxLamports,'SIM_EXIT_FEE_MISMATCH');
 check(Number.isSafeInteger(buyDebit)&&buyDebit>=0&&sim.payerBeforeLamports>=sim.feeLamports&&buyDebit+Math.max(sim.feeLamports,sim.debitLamports)<=a.maxGrossLamports,'SIM_EXIT_WALLET_DEBIT_CAP');
}
// The sender accepts only a previously validated byte-identical envelope and
// monotonically burns its permit BEFORE the HTTP call. An uncertain call also
// burns the permit; it cannot be retried with a new or identical signature.
function assertEnvelope(gate,kind,packet,approvedPacket){
 check(kind==='buy'||kind==='exit','SEND_KIND');
 check(Buffer.isBuffer(packet)&&Buffer.isBuffer(approvedPacket)&&packet.equals(approvedPacket),'PACKET_CHANGED');
 check(gate.sent===0&&kind==='buy'||gate.sent===1&&gate.finalizedBuy===true&&kind==='exit','SEND_STATE');
 gate.sent++;return gate.sent;
}
module.exports={validateApproval,calculateGross,simulationDebit,assertBuyDebit,assertExitDebit,assertEnvelope};

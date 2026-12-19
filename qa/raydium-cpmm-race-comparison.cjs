'use strict';
// No network or signer. Compare exact runner receipt times, not delivery/rank.
function compareRace(race,row) {
 const lossOfEvidence=race.streamGapAfterLaunch||race.coverageLimitReached||race.conflictingFrames>0;
 let status,leadMs=null;
 if(!row||!row.verifiedAtNs) status='NO_VERIFIED_PACKET';
 else if(lossOfEvidence) status='OBSERVATION_UNCERTAIN';
 else if(!race.firstReceipt) status='NO_COMPETING_BUY_OBSERVED';
 else {
  const delta=BigInt(race.firstReceipt.receivedNs)-BigInt(row.verifiedAtNs);
  leadMs=Number(delta)/1e6;
  status=delta>0n?'PACKET_READY_BEFORE_OBSERVED_BUY':delta<0n?'PACKET_READY_AFTER_OBSERVED_BUY':'SAME_RECEIPT_TIME';
 }
 const first=race.firstReceipt,earliest=race.earliestObservedChainPosition;
 return {...race,packetStatus:row?.status??'ROW_NOT_AVAILABLE',
  refusalReason:row?.error??null,detectToSignedMs:row?.detectToSignedMs??null,
  detectToVerifiedMs:row?.detectToVerifiedMs??null,detectToRefusalMs:row?.detectToRefusalMs??null,
  verifiedAtNs:row?.verifiedAtNs??null,under15:row?.under15??false,dualSimulationPass:row?.dualSimulationPass??false,
  firstReceiptMatchesEarliestObservedChainPosition:first&&earliest?first.signature===earliest.signature:null,
  readinessLeadMs:leadMs===null?null:+leadMs.toFixed(3),comparison:status,
  validReadinessComparison:leadMs!==null,actualRankProven:false,broadcasts:0,spentLamports:0};
}
module.exports={compareRace};

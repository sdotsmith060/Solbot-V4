'use strict';
// Real owner + actual available USDC. Create a fresh executable sell quote,
// verify the production Jupiter Build instructions, sign exactly once, and
// simulate against mainnet. NO journal, sendRawTransaction, Jito, or broadcast.
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey,VersionedTransaction}=req('@solana/web3.js');
const {prepareUnifiedSpotPlan}=require(path.join(process.cwd(),'bot/src/unifiedSpotRouter.ts'));
const {inspectForwardTransaction}=require(path.join(process.cwd(),'bot/src/spotForwardAdapters.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const EXPECTED_UNITS=55963n;
const assert=(x,m)=>{if(!x)throw Error(m)};
async function main(){
 assert(process.env.DRY_RUN==='true'&&process.env.JITO_ENABLED==='false','THIS_IS_NO_SPEND_ONLY');
 assert(process.env.PAYMENT_AUTHORIZATION==='NONE_NO_BROADCAST','NO_BROADCAST_REQUIRED');
 const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 assert(raw.length===64,'TEST_SIGNER_MISSING');
 const signer=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 assert(signer.publicKey.toBase58()===OWNER,'WRONG_OWNER');
 const endpoint=process.env.RPC_URL||'';
 assert(endpoint&&new URL(endpoint).hostname==='mainnet.helius-rpc.com',
   'HELIUS_ENDPOINT_REQUIRED_NO_FALLBACK');
 const conn=new Connection(endpoint,{commitment:'confirmed'});
 const owner=new PublicKey(OWNER),mint=new PublicKey(USDC);
 const [accounts,solBefore]=await Promise.all([
   conn.getParsedTokenAccountsByOwner(owner,{mint},'finalized'),
   conn.getBalance(owner,'finalized')
 ]);
 const holdings=accounts.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
 assert(holdings===EXPECTED_UNITS,'ORIGINAL_USDC_HOLDINGS_CHANGED');
 const intent={owner:OWNER,direction:'sell',tokenMint:USDC,
   tokenDecimals:6,inputAmountBaseUnits:holdings.toString()};
 let plan=await prepareUnifiedSpotPlan(intent,conn,{},'standard');
 assert(plan.kind==='executable-quote','EXPECTED_EXECUTABLE_MAINNET_QUOTE');
 assert(plan.forward.candidate.venue==='jupiter-build'&&
   plan.forward.candidate.router==='metis','EXPECTED_PROVEN_JUPITER_BUILD_ROUTE');
 const tx=VersionedTransaction.deserialize(Buffer.from(
   plan.forward.candidate.order.transactionBase64,'base64'));
 const inspected=await inspectForwardTransaction(conn,tx,plan.forward.candidate.intent,'metis');
 const fresh=await conn.isBlockhashValid(tx.message.recentBlockhash,{commitment:'confirmed'});
 assert(fresh.value===true,'QUOTE_BLOCKHASH_EXPIRED_BEFORE_SIGNED_TEST');
 tx.sign([signer]);
 const sim=await conn.simulateTransaction(tx,{
   commitment:'confirmed',sigVerify:true,replaceRecentBlockhash:false
 });
 assert(sim.value?.err===null,'ACTUAL_SIGNED_SELL_SIMULATION_ERROR_'+JSON.stringify(sim.value?.err));
 const solAfter=await conn.getBalance(owner,'finalized');
 assert(solBefore===solAfter,'SOL_CHANGED_DURING_NO_BROADCAST_DIAGNOSTIC');
 const after=await conn.getParsedTokenAccountsByOwner(owner,{mint},'finalized');
 const afterUnits=after.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
 assert(afterUnits===holdings,'TOKEN_BALANCE_CHANGED_DURING_NO_BROADCAST');
 console.log('TWO_LAP_OUTSTANDING_SELL_SIGNED_NO_SEND_PASS='+JSON.stringify({
   wallet:OWNER,usdcUnits:holdings.toString(),selectedVenue:plan.selectedVenue,
   quoteOutLamports:plan.estimatedOutputBaseUnits,
   estimatedPlatformFeeLamports:plan.estimatedPlatformFeeLamports,
   examinedPrograms:inspected.programIds.length,
   simulatedComputeUnits:sim.value.unitsConsumed,
   packetBytes:tx.serialize().length,
   zeroBroadcast:true,tokenBalanceStillHeld:true,signerNeverRevealed:true
 }));
}
main().catch(e=>{console.error('TWO_LAP_OUTSTANDING_SELL_SIMULATION_ERROR='+String(e.stack||e).slice(0,1800));process.exitCode=1});

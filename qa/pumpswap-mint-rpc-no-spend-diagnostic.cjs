'use strict';
// Read-only signed mint-creation simulation across two public mainnet RPCs.
// No transaction submission, no fee, no mint creation, no real SOL spent.
const path=require('node:path'),{createRequire}=require('node:module');
const r=createRequire(path.join(process.cwd(),'bot/src/package.json'));
const {Connection,Keypair,SystemProgram,Transaction}=r('@solana/web3.js');
const {MINT_SIZE,createInitializeMintInstruction,TOKEN_PROGRAM_ID}=r('@solana/spl-token');
const keyBytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
if(keyBytes.length!==64)throw Error('TEST_ENV_SECRET_INVALID');
const owner=Keypair.fromSecretKey(new Uint8Array(keyBytes));keyBytes.fill(0);
delete process.env.SOLBOT_TEST_KEYPAIR_B64;
if(owner.publicKey.toBase58()!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')
 throw Error('UNEXPECTED_QA_WALLET');
const urls=[
 ['official','https://api.mainnet-beta.solana.com'],
 ['publicnode','https://solana-rpc.publicnode.com'],
 ['rpcnode','https://public-solana-mainnet.rpcnode.dev']
];
(async()=>{
 for(const [label,url] of urls){
  try{
   const c=new Connection(url,{commitment:'confirmed',confirmTransactionInitialTimeout:25000});
   const [rent,block,balance]=await Promise.all([
    c.getMinimumBalanceForRentExemption(MINT_SIZE,'confirmed'),
    c.getLatestBlockhash('confirmed'),c.getBalance(owner.publicKey,'confirmed')
   ]);
   const mint=Keypair.generate();
   const tx=new Transaction({feePayer:owner.publicKey,recentBlockhash:block.blockhash});
   tx.add(SystemProgram.createAccount({
    fromPubkey:owner.publicKey,newAccountPubkey:mint.publicKey,
    lamports:rent,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID
   }),createInitializeMintInstruction(mint.publicKey,6,owner.publicKey,null));
   tx.sign(owner,mint);
   const sim=await c.simulateTransaction(tx,{sigVerify:true,commitment:'confirmed'});
   console.log('PUMPSWAP_MINT_NO_SPEND_RPC_DIAGNOSTIC='+JSON.stringify({
    provider:label,wallet:owner.publicKey.toBase58(),
    balanceLamports:balance,rentLamports:rent,
    simulatedErr:sim.value.err,simulatedLogs:sim.value.logs?.slice(-12),
    unitsConsumed:sim.value.unitsConsumed,
    noSubmission:true
   }));
  }catch(e){
   console.log('PUMPSWAP_MINT_NO_SPEND_RPC_DIAGNOSTIC='+JSON.stringify({
    provider:label,exception:String(e.message||e).slice(0,600),noSubmission:true
   }));
  }
 }
})().catch(e=>{console.error('PUMPSWAP_MINT_RPC_DIAGNOSTIC_ERROR='+e.message);process.exitCode=1;});

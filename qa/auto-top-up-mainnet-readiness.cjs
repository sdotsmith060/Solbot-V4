'use strict';
// Read-only mainnet checkpoint for one deterministic, recoverable generated QA wallet.
// Do not print a private key or key material. No transaction is constructed or sent.
const {createHmac}=require('node:crypto');
const path=require('node:path');
const {createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const assert=(ok,message)=>{if(!ok)throw Error(message)};
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LABEL='SolbotV4 AutoTopUp funded QA 2026-12-16 wallet #1';
async function main(){
  const url=process.env.RPC_URL||'';
  assert(url&&new URL(url).hostname==='mainnet.helius-rpc.com',
    'EXPECTED_MAINNET_HELIUS_RPC_URL_2');
  const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  assert(raw.length===64,'SOLBOT_TEST_KEYPAIR_B64_UNAVAILABLE');
  const admin=Keypair.fromSecretKey(new Uint8Array(raw));
  const seed=createHmac('sha256',raw).update(LABEL).digest();
  const child=Keypair.fromSeed(seed);
  raw.fill(0);seed.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  assert(admin.publicKey.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs',
    'UNEXPECTED_ADMIN_TEST_SIGNER');
  const rpc=new Connection(url,'finalized');
  const [adminSol,childSol,adminHistory,childHistory,childUsdc]=await Promise.all([
    rpc.getBalance(admin.publicKey,'finalized'),
    rpc.getBalance(child.publicKey,'finalized'),
    rpc.getSignaturesForAddress(admin.publicKey,{limit:1},'finalized'),
    rpc.getSignaturesForAddress(child.publicKey,{limit:1},'finalized'),
    rpc.getParsedTokenAccountsByOwner(child.publicKey,{mint:new PublicKey(USDC)},'finalized')
  ]);
  const childUnits=childUsdc.value.reduce((sum,x)=>
    sum+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
  const result={checkedAt:new Date().toISOString(),cluster:'mainnet-beta',
    admin:admin.publicKey.toBase58(),adminLamports:adminSol,
    adminLastFinalizedSignature:adminHistory[0]?.signature||null,
    generatedWallet:child.publicKey.toBase58(),childLamports:childSol,
    childUsdcUnits:childUnits.toString(),
    childLastFinalizedSignature:childHistory[0]?.signature||null,
    noTransactionsSubmitted:true};
  console.log('AUTO_TOP_UP_MAINNET_READ_ONLY_CHECKPOINT='+JSON.stringify(result));
  assert(adminHistory.length>0,'ADMIN_HAS_NO_CHECKPOINT_SIGNATURE');
  assert(childSol===0&&childUnits===0n,
    'PREVIOUS_QA_WALLET_FUNDS_OR_TOKENS_PRESENT_DO_NOT_REFUND_OR_REFUND_BLINDLY');
  console.log('AUTO_TOP_UP_MAINNET_NEW_WALLET_READINESS_PASS');
}
main().catch(e=>{console.error('AUTO_TOP_UP_READINESS_FAIL='+String(e?.message||e));process.exitCode=1});

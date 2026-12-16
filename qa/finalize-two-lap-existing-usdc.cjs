'use strict';
// Finish the existing second lap only. Never construct a new purchase.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {runAuthorizedOneShotSpotTrade}=require(path.join(process.cwd(),'bot/src/authorizedSpotCli.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PRIOR_FEE='3YXDvob8sCLc8LqyyFcseacmjqWGeQtnBwArimAtUuekntpm3s568bC3JutEwnqUPYaZajUCbXuF5dPsufF2WdhA';
const PRIOR_SELL='VCA7omv3z9E7ycQY78PNwhnAeEQn1mJe94giLv8qYv7LHB4vJuY7q3KAvZ894LaYvCSgi5v1VhVkYHjtRLX5asr';
const assert=(x,msg)=>{if(!x)throw Error(msg)};
const root=path.join(os.homedir(),'.solbot-final-second-lap');
process.env.JUPITER_SPOT_PERSISTENT_JOURNAL_DIR=path.join(root,'spot');
process.env.TRADE_JOURNAL_DIR=path.join(root,'trades');
process.env.SPOT_TRADE_FEE_JOURNAL_DIR=path.join(root,'fees');
process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody');
const results='/tmp/finalize-second-lap';
fs.mkdirSync(results,{recursive:true,mode:0o700});
const report=(key,v)=>{
 console.log(key+'='+JSON.stringify(v));
 fs.writeFileSync(path.join(results,key.toLowerCase()+'.json'),JSON.stringify(v,null,2),{mode:0o600});
};
async function units(conn,owner){
 const data=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(USDC)},'finalized');
 return data.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
}
async function finalized(conn,sig){
 const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
 assert(tx?.meta?.err===null&&tx?.transaction.signatures[0]===sig,'TRANSACTION_NOT_VERIFIED_'+sig);
 return tx;
}
async function main(){
 assert(process.env.FUNDED_SELL_AUTHORIZATION==='SELL_EXISTING_55963_USDC_ONCE',
  'EXPLICIT_ONE_SALE_AUTHORIZATION_REQUIRED');
 assert(process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false',
  'WRONG_DELIVERY_MODE');
 const url=process.env.RPC_URL||'';
 assert(url&&new URL(url).hostname==='mainnet.helius-rpc.com','HELIUS_REQUIRED');
 const bytes=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
 assert(bytes.length===64,'SIGNER_UNAVAILABLE');
 const signer=Keypair.fromSecretKey(new Uint8Array(bytes));bytes.fill(0);
 delete process.env.SOLBOT_TEST_KEYPAIR_B64;
 assert(signer.publicKey.toBase58()===OWNER,'WRONG_SIGNER');
 const conn=new Connection(url,{commitment:'confirmed'});
 const [history,status,block,held,balanceBefore,payeeBefore]=await Promise.all([
  conn.getSignaturesForAddress(signer.publicKey,{limit:1},'finalized'),
  conn.getSignatureStatuses([PRIOR_SELL],{searchTransactionHistory:true}),
  conn.getBlockHeight('finalized'),
  units(conn,signer.publicKey),
  conn.getBalance(signer.publicKey,'finalized'),
  conn.getBalance(new PublicKey(PAYEE),'finalized')
 ]);
 assert(history[0]?.signature===PRIOR_FEE,'WALLET_ALREADY_CHANGED_ABORT');
 assert(status.value[0]===null&&block>460095250,
   'PREVIOUS_SELL_NOT_PROVEN_ABSENT_AND_EXPIRED');
 assert(held===55963n,'EXISTING_USDC_CHANGED_ABORT');
 assert(balanceBefore>=30000000,'INSUFFICIENT_SOL_FOR_SALE');
 report('SECOND_LAP_RESUME_READY',{remainingUsdcUnits:held.toString(),
  walletSolLamports:balanceBefore,payeeSolLamports:payeeBefore,
  previousSellAbsent:true,finalizedBlockHeight:block});
 const signerFile=path.join(results,'signer.json');
 fs.writeFileSync(signerFile,JSON.stringify(Array.from(signer.secretKey)),{mode:0o600});
 try{
  const result=await runAuthorizedOneShotSpotTrade({
   walletFile:signerFile,tokenMint:USDC,direction:'sell',
   amount:'0.055963',delivery:'standard',
   approve:q=>{
    assert(q.direction==='sell'&&q.amount==='0.055963','WRONG_SELL_INTENT');
    assert(q.platformFeeBps===50&&q.platformFeeRecipient===PAYEE,'FEE_POLICY_MISMATCH');
    assert(q.executableQuoteAvailable===true&&q.submissionTransport==='standard',
      'UNAPPROVED_TRADE_PATH');
    assert(['jupiter-build','jupiter-order','raydium-direct'].includes(q.selectedVenue),
      'UNAPPROVED_VENUE');
    assert(BigInt(q.estimatedOutputBaseUnits)>=800000n,'SELL_QUOTE_TOO_LOW');
    assert(BigInt(q.estimatedPlatformFeeLamports)<=20000n&&
      BigInt(q.estimatedRouteFeeLamports)<=200000n,'UNAPPROVED_FEE');
    report('SECOND_LAP_SELL_APPROVED',{venue:q.selectedVenue,router:q.selectedRouter,
     quotedSolLamports:q.estimatedOutputBaseUnits,estimatedFeeLamports:q.estimatedPlatformFeeLamports});
    return true;
   }
  });
  assert(result?.signature&&result.platformFee?.signature,'SALE_AND_FEE_NOT_BOTH_FINALIZED');
  const [swap,fee,remaining,balanceAfter,payeeAfter]=await Promise.all([
   finalized(conn,result.signature),finalized(conn,result.platformFee.signature),
   units(conn,signer.publicKey),
   conn.getBalance(signer.publicKey,'finalized'),
   conn.getBalance(new PublicKey(PAYEE),'finalized')
  ]);
  assert(remaining===0n,'USDC_NOT_ALL_SOLD');
  assert(result.platformFee.recipient===PAYEE&&result.platformFee.rateBps===50,'WRONG_FEE_RECEIPT');
  const expected=Number(result.platformFee.feeLamports);
  const ix=fee.transaction.message.instructions;
  assert(ix.length===1&&ix[0].program==='system'&&ix[0].parsed?.type==='transfer',
    'PLATFORM_FEE_NOT_NATIVE_SOL_TRANSFER');
  const info=ix[0].parsed.info;
  assert(info.source===OWNER&&info.destination===PAYEE&&Number(info.lamports)===expected,
    'FEE_ADDRESS_OR_AMOUNT_WRONG');
  const index=fee.transaction.message.accountKeys.findIndex(x=>x.pubkey.toBase58()===PAYEE);
  assert(index>=0&&fee.meta.postBalances[index]-fee.meta.preBalances[index]===expected,
   'PAYEE_NOT_CREDITED_ONCHAIN');
  report('SECOND_LAP_REAL_FUNDED_SALE_COMPLETE',{
   swapSignature:result.signature,swapSlot:swap.slot,feeSignature:result.platformFee.signature,
   feeSlot:fee.slot,feeLamports:expected,payeeRecipient:PAYEE,
   payeeBalanceBeforeFeeLamports:fee.meta.preBalances[index],
   payeeBalanceAfterFeeLamports:fee.meta.postBalances[index],
   payeeBalanceCurrentLamports:payeeAfter,
   walletBeforeLamports:balanceBefore,walletAfterLamports:balanceAfter,
   remainingUsdcUnits:remaining.toString(),newBuys:0
  });
 }finally{try{fs.unlinkSync(signerFile)}catch{}}
}
main().catch(e=>{console.error('SECOND_LAP_REAL_FUNDED_SALE_ERROR='+String(e.stack||e).slice(0,1600));process.exitCode=1});

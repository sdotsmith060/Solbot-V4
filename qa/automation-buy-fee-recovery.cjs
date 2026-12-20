'use strict';
// One exact finalized buy: reconcile its unpaid platform fee, then exit its
// 60,326 USDC base units. Never create a replacement buy or follower order.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {createRequire}=require('node:module');
const root=process.cwd(),bot=path.join(root,'bot');
const req=createRequire(path.join(bot,'src/package.json'));
process.env.TS_NODE_PROJECT=path.join(bot,'src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {collectSpotTradeFee}=require(path.join(bot,'src/spotTradeFeeCollector.ts'));
const {runAuthorizedOneShotSpotTrade}=require(path.join(bot,'src/authorizedSpotCli.ts'));
const OWNER='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const FOLLOWER='8ubgLCrpnAWEkkXCq83uw5syJdNBctxweqxN9Q2EhTap';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL='So11111111111111111111111111111111111111112';
const PAYEE='5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s';
const BUY='2SbhBAMhay3wgHcE33kaUL1jib4eqXyTW565htDWG5WXkS1AfP3R8kkYqcCgdETygyGuygMe36MPBWLSwMXPmyKJ';
const FUNDING='55MnD8gja7bBQXXuDyA2h4rA44TcWWtM4mFcZJ7PQApjTnScvNMmMzg4kdi5PGaqpJv1A4aD4Kv4JAvDjW9ja6hv';
const SLOT=483888613,BOUGHT=60326n,CAP=30000000n;
const assert=(ok,reason)=>{if(!ok)throw Error(reason)};
const output=path.join(root,'results');fs.mkdirSync(output,{recursive:true,mode:0o700});
function record(name,value){const clean=JSON.stringify(value);console.log(name+'='+clean);
  fs.writeFileSync(path.join(output,name.toLowerCase()+'.json'),clean+'\n',{mode:0o600});}
async function holdings(conn,pubkey){const rows=await conn.getParsedTokenAccountsByOwner(pubkey,
  {mint:new PublicKey(USDC)},'finalized');return rows.value.reduce((a,x)=>
    a+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);}
async function platformFeeTx(conn,sig){
  const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
  if(!tx||tx.meta?.err!==null||tx.slot<SLOT||tx.transaction.signatures[0]!==sig)return null;
  const msg=tx.transaction.message,ix=msg.instructions;
  if(msg.accountKeys[0]?.pubkey.toBase58()!==OWNER||!msg.accountKeys[0]?.signer||ix.length!==1||
     !('parsed' in ix[0])||ix[0].program!=='system'||ix[0].parsed?.type!=='transfer')return null;
  const info=ix[0].parsed.info;
  return info.source===OWNER&&info.destination===PAYEE?BigInt(info.lamports):null;
}
async function main(){
  assert(process.env.RECOVER_EXACT_FEE==='YES_ONE_SOURCE_SELL'&&
    process.env.GITHUB_REF==='refs/heads/qa/copy-sniper-receipt-diagnostic'&&
    process.env.GITHUB_EVENT_NAME==='push'&&process.env.GITHUB_RUN_ATTEMPT==='1'&&
    process.env.DRY_RUN==='false'&&process.env.JITO_ENABLED==='false',
    'EXACT_RECOVERY_ONE_SHOT_GUARD');
  assert(process.env.PLATFORM_FEE_WALLET===PAYEE&&!process.env.ADMIN_WALLET_PRIVATE_KEY,
    'FEE_PAYEE_OR_SIGNER_CHANGED');
  const rpc=new URL(process.env.RPC_URL||'');
  assert(rpc.protocol==='https:'&&rpc.hostname==='mainnet.helius-rpc.com','MAINNET_RPC_REQUIRED');
  const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
  assert(raw.length===64,'TEST_SIGNER_MISSING');
  const signer=Keypair.fromSecretKey(new Uint8Array(raw));raw.fill(0);
  delete process.env.SOLBOT_TEST_KEYPAIR_B64;
  assert(signer.publicKey.toBase58()===OWNER,'WRONG_TEST_SIGNER');
  const seed=crypto.createHash('sha256').update(Buffer.from(signer.secretKey))
    .update('solana-launch-tools-copy-pilot-v1').digest().subarray(0,32);
  const follower=Keypair.fromSeed(seed);seed.fill(0);
  assert(follower.publicKey.toBase58()===FOLLOWER,'FOLLOWER_DERIVATION_CHANGED');
  const conn=new Connection(process.env.RPC_URL,'confirmed');
  const [tx,status,sourceUnits,followerBalance,sourceBalance]=await Promise.all([
    conn.getParsedTransaction(BUY,{commitment:'finalized',maxSupportedTransactionVersion:0}),
    conn.getSignatureStatuses([BUY,FUNDING],{searchTransactionHistory:true}),
    holdings(conn,signer.publicKey),conn.getBalance(follower.publicKey,'finalized'),
    conn.getBalance(signer.publicKey,'finalized')]);
  assert(tx?.slot===SLOT&&tx.meta?.err===null&&tx.transaction.signatures[0]===BUY&&
    status.value[0]?.confirmationStatus==='finalized'&&status.value[0].err===null&&
    status.value[1]?.confirmationStatus==='finalized'&&status.value[1].err===null&&
    followerBalance===17100000&&sourceBalance>=16000000,
    'PREVIOUS_PILOT_TRANSACTIONS_OR_BALANCES_CHANGED');
  const msg=tx.transaction.message,meta=tx.meta,ix=msg.instructions,keys=msg.accountKeys;
  const ownerIndex=keys.findIndex(k=>k.pubkey.toBase58()===OWNER);
  const wrappedIndex=keys.findIndex(k=>k.pubkey.toBase58()==='B8cqxmwQBRefvbzLUvyFCvosr6dabtDZgqjKQmyXhXos');
  const wsol=meta.preTokenBalances.filter(x=>x.accountIndex===wrappedIndex&&x.mint===SOL&&x.owner===OWNER);
  const usdcBefore=meta.preTokenBalances.filter(x=>x.mint===USDC&&x.owner===OWNER)
    .reduce((a,x)=>a+BigInt(x.uiTokenAmount.amount),0n);
  const usdcAfter=meta.postTokenBalances.filter(x=>x.mint===USDC&&x.owner===OWNER)
    .reduce((a,x)=>a+BigInt(x.uiTokenAmount.amount),0n);
  const transfer=ix.filter(x=>'parsed' in x&&x.program==='system'&&x.parsed?.type==='transfer'&&
    x.parsed.info.source===OWNER&&x.parsed.info.destination===keys[wrappedIndex]?.pubkey.toBase58());
  const close=ix.filter(x=>'parsed' in x&&x.program==='spl-token'&&x.parsed?.type==='closeAccount'&&
    x.parsed.info.account===keys[wrappedIndex]?.pubkey.toBase58()&&
    x.parsed.info.destination===OWNER);
  assert(ownerIndex===0&&wrappedIndex>0&&wsol.length===1&&
    wsol[0].uiTokenAmount.amount==='950331'&&
    meta.preBalances[wrappedIndex]===1704806&&meta.postBalances[wrappedIndex]===0&&
    meta.postBalances[0]-meta.preBalances[0]===699395&&meta.fee===5411&&
    transfer.length===1&&transfer[0].parsed.info.lamports===1000000&&close.length===1&&
    usdcBefore===0n&&usdcAfter===BOUGHT&&sourceUnits===BOUGHT,
    'EXACT_FINALIZED_BUY_RECEIPT_OR_HOLDINGS_CHANGED');
  // Scan finalized history back through the original buy. If the window no
  // longer includes it, do not assume absence of a previously paid fee.
  const history=await conn.getSignaturesForAddress(signer.publicKey,{limit:100},'finalized');
  assert(history.some(x=>x.signature===BUY),'FEE_HISTORY_WINDOW_INCOMPLETE');
  const found=[];
  for(const row of history.filter(x=>x.slot>SLOT&&!x.err)){
    const amount=await platformFeeTx(conn,row.signature);
    if(amount!==null)found.push({signature:row.signature,lamports:amount.toString()});
  }
  assert(found.length<=1&&found.every(x=>x.lamports==='5000'),
    'PLATFORM_FEE_HISTORY_AMBIGUOUS');
  record('original-buy-verified',{buySignature:BUY,slot:SLOT,sourceUnits:sourceUnits.toString(),
    followerLamports:followerBalance,existingFee:found});
  const journal=path.join(os.homedir(),'.solbot-copy-pilot-fee-recovery-'+process.env.GITHUB_RUN_ID);
  for(const [env,sub] of Object.entries({CUSTODY_JOURNAL_DIR:'custody',
    SPOT_TRADE_FEE_JOURNAL_DIR:'fees',JUPITER_SPOT_PERSISTENT_JOURNAL_DIR:'spot',
    TRADE_JOURNAL_DIR:'trades'})){
    process.env[env]=path.join(journal,sub);fs.mkdirSync(process.env[env],{recursive:true,mode:0o700});
  }
  let feeSignature=found[0]?.signature;
  if(!feeSignature){
    const paid=await collectSpotTradeFee({owner:OWNER,direction:'buy',
      swapSignature:BUY,swapSlot:SLOT,inputAmountBaseUnits:'1000000',
      netSolDeltaLamports:'699395',networkFeeLamports:5411},
      signer,conn,'copy-source-recovery',50);
    assert(paid.state==='verified'&&paid.feeLamports==='5000'&&
      paid.recipient===PAYEE&&paid.feeSignature,'BUY_FEE_NOT_VERIFIED');
    feeSignature=paid.feeSignature;
  }
  assert(await platformFeeTx(conn,feeSignature)===5000n,'BUY_FEE_FINALIZED_PROOF_INVALID');
  record('buy-fee-recovered',{buySignature:BUY,feeSignature,feeLamports:'5000'});
  assert(await holdings(conn,signer.publicKey)===BOUGHT,'SOURCE_HOLDINGS_CHANGED_BEFORE_SELL');
  const keyfile=path.join(journal,'signer.json');
  fs.writeFileSync(keyfile,JSON.stringify(Array.from(signer.secretKey)),{mode:0o600});
  try{
    const sold=await runAuthorizedOneShotSpotTrade({walletFile:keyfile,tokenMint:USDC,
      direction:'sell',amount:'0.060326',delivery:'standard',approve:q=>{
        assert(q.direction==='sell'&&q.amount==='0.060326'&&
          q.platformFeeBps===50&&q.platformFeeRecipient===PAYEE&&
          q.submissionTransport==='standard'&&q.executableQuoteAvailable===true&&
          ['jupiter-order','jupiter-build','raydium-direct'].includes(q.selectedVenue)&&
          BigInt(q.estimatedPlatformFeeLamports)<=25000n&&
          BigInt(q.estimatedRouteFeeLamports)<=200000n,
          'SOURCE_SELL_QUOTE_OUTSIDE_APPROVAL');
        record('source-sell-quote',{venue:q.selectedVenue,output:q.estimatedOutputBaseUnits,
          feeLamports:q.estimatedPlatformFeeLamports});return true;
      }});
    assert(sold?.signature&&sold.platformFee?.signature&&
      await holdings(conn,signer.publicKey)===0n,
      'SOURCE_SELL_OR_FEE_NOT_FINALIZED');
    assert(await platformFeeTx(conn,sold.platformFee.signature)===
      BigInt(sold.platformFee.feeLamports),'SOURCE_SELL_PLATFORM_FEE_INVALID');
    const finalBalance=await conn.getBalance(signer.publicKey,'finalized');
    assert(BigInt(17105000+1000000+5000+5000+200000+25000)<CAP&&
      finalBalance>=sourceBalance-250000,'SOURCE_SELL_OUTFLOW_BOUND');
    record('source-round-trip-recovered',{buySignature:BUY,sellSignature:sold.signature,
      buyFeeSignature:feeSignature,sellFeeSignature:sold.platformFee.signature,
      followerStillFundedLamports:await conn.getBalance(follower.publicKey,'finalized'),
      remainingSourceUsdcUnits:'0',sourceBalanceLamports:finalBalance});
  }finally{fs.unlinkSync(keyfile);}
}
main().catch(e=>{console.error('EXACT_RECOVERY_STOP='+String(e.message||e).replace(/https?:\/\/\S+/g,'[RPC]').slice(0,260));
  process.exitCode=1;});

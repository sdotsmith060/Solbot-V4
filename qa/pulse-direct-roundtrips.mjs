import {Keypair,PublicKey} from '@solana/web3.js';
import {SwapExecutor} from './src/execution.mjs';
import {WSOL} from './src/config.mjs';
if(process.env.AUTH!=='PULSE_SPEED_020')throw Error('Authorization required');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';process.env.SNIPER_HOT_PATH='live';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');
let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
const owner=signer.publicKey.toBase58();if(owner!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')throw Error('Wallet mismatch');
const ex=new SwapExecutor(process.env.RPC_URL);
const routes=[{mode:'direct-pump',mint:'5rU7dA3R5vZJ2gvpBzJdBrAxfNNQYa9FvMELzqcupump',pool:'6cX7JLENjpFAFUvBfzzFtMxrrqmjTEipvtmKvTRTurvD'},
{mode:'direct-raydium',mint:'5ncjxroYnJJ9DaXQA3gCNRCVDx6XgdioHb1BCXxrcMYt',pool:'CbKy3PzQogvsYe5TyBPd2edUYVJrtXf1KXmQE2WGzK9n'}];
const policy=r=>({routeMode:r.mode,pool:r.pool,maxOverheadLamports:'4200000',priorityFeeLamports:'50000',jitoTipLamports:'0',submissionMode:'rpc',maxPriceImpactPercent:5});
const start=await ex.conn.getBalance(signer.publicKey,'confirmed');if(start<18_800_000)throw Error('Insufficient budget');
for(const r of routes){
 const t=performance.now();
 const buy=await ex.jupiterSwap(WSOL,r.mint,'1000000',signer,2000,policy(r));console.log('BUY='+JSON.stringify({route:r.mode,...buy}));
 const receipt=await ex.verify(buy.signature,r.mint,owner,'buy',undefined,'1000000',{minOut:buy.minOut,maxBuyOverheadLamports:'4200000'});
 console.log('BUY_VERIFIED='+JSON.stringify({route:r.mode,receipt,elapsedMs:performance.now()-t}));
 const accounts=await ex.conn.getParsedTokenAccountsByOwner(signer.publicKey,{mint:new PublicKey(r.mint)},'confirmed');
 const balance=accounts.value.reduce((n,x)=>n+BigInt(x.account.data.parsed.info.tokenAmount.amount),0n);
 if(balance<BigInt(receipt.tokenDelta))throw Error('Balance insufficient for exact exit');
 const sell=await ex.jupiterSwap(r.mint,WSOL,receipt.tokenDelta,signer,2500,policy(r));console.log('SELL='+JSON.stringify({route:r.mode,...sell}));
 const exit=await ex.verify(sell.signature,r.mint,owner,'sell',receipt.tokenDelta,undefined,{minOut:sell.minOut,maxBuyOverheadLamports:'4200000'});
 console.log('EXIT_VERIFIED='+JSON.stringify({route:r.mode,exit}));
}
console.log('WALLET_DELTA_LAMPORTS='+String((await ex.conn.getBalance(signer.publicKey,'confirmed'))-start));process.exit(0);

import {Keypair} from '@solana/web3.js';
import {SwapExecutor} from './src/execution.mjs';
import {warmPumpState} from './src/pump-route.mjs';
import {startHashRefresh,stopHashRefresh} from './src/rpc-cache.mjs';
import {WSOL} from './src/config.mjs';
if(process.env.AUTH!=='PULSE_SPEED_020')throw Error('Authorization required');
process.env.SNIPER_LIVE_TRADING_ENABLED='true';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');
let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
const owner=signer.publicKey.toBase58();
if(owner!=='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs')throw Error('Wallet mismatch');
const ex=new SwapExecutor(process.env.RPC_URL),mint='5rU7dA3R5vZJ2gvpBzJdBrAxfNNQYa9FvMELzqcupump',pool='6cX7JLENjpFAFUvBfzzFtMxrrqmjTEipvtmKvTRTurvD';
const policy={routeMode:'direct-pump',pool,maxOverheadLamports:'3000000',priorityFeeLamports:'50000',submissionMode:'rpc',maxPriceImpactPercent:5,
 onPrepared:m=>console.log('PREPARED='+JSON.stringify(m))};
startHashRefresh(ex.conn);
const warmStart=performance.now();
await warmPumpState(ex.conn,mint,owner,pool);
console.log('PREWARM_MS='+String(performance.now()-warmStart));
const start=performance.now();
const buy=await ex.jupiterSwap(WSOL,mint,'1000000',signer,3000,policy);
console.log('BUY='+JSON.stringify(buy));
const receipt=await ex.verify(buy.signature,mint,owner,'buy',undefined,'1000000',{minOut:buy.minOut,maxBuyOverheadLamports:'3000000'});
console.log('BUY_VERIFIED='+JSON.stringify({receipt,elapsedMs:performance.now()-start}));
const sell=await ex.jupiterSwap(mint,WSOL,receipt.tokenDelta,signer,3000,policy);
console.log('SELL='+JSON.stringify(sell));
const exit=await ex.verify(sell.signature,mint,owner,'sell',receipt.tokenDelta,undefined,{minOut:sell.minOut,maxBuyOverheadLamports:'3000000'});
console.log('EXIT_VERIFIED='+JSON.stringify(exit));

stopHashRefresh(ex.conn);
process.exit(0);

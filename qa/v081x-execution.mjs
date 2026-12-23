import {mintInfo} from './rpc-cache.mjs';
import {Connection,VersionedTransaction,PublicKey,TransactionMessage,SystemProgram} from '@solana/web3.js';
import {WSOL} from './config.mjs';
import {requireLive} from './release.mjs';
import {fetchRawReceipt} from './rpc-receipt.mjs';
import {reconcileReceipt} from './reconcile.mjs';
import {authorizeSwap} from './authorize.mjs';
import {buildOrder} from './build-route.mjs';
import {buildPumpOrder,pumpQuote} from './pump-route.mjs';
import {buildRaydiumOrder,raydiumQuote} from './raydium-route.mjs';
import {buildPumpCurveOrder,pumpCurveQuote} from './pump-curve-route.mjs';
import {buildMeteoraOrder,meteoraQuote} from './meteora-route.mjs';
import {buildAmmv4Order,ammv4Quote} from './ammv4-route.mjs';
import {buildDlmmOrder,dlmmQuote} from './dlmm-route.mjs';
import {impactRefusal} from '../public/policy.js';
import bs58 from 'bs58';
import {createPublicKey,verify as verifySignature} from 'node:crypto';

const JUPITER='https://api.jup.ag/swap/v2';
const JITO_TIPS=Object.freeze([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5','HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY','ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh','ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL','3AVi9Tg9Uo68tJFuvoKvqKNWKkC5wPdSSdeBnizKZ6jT']);
const JITO_HOSTS=new Set(['mainnet.block-engine.jito.wtf','ny.mainnet.block-engine.jito.wtf','slc.mainnet.block-engine.jito.wtf','amsterdam.mainnet.block-engine.jito.wtf','dublin.mainnet.block-engine.jito.wtf','frankfurt.mainnet.block-engine.jito.wtf','london.mainnet.block-engine.jito.wtf','singapore.mainnet.block-engine.jito.wtf','tokyo.mainnet.block-engine.jito.wtf']);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function jsonRequest(url,init={}){
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),12000);
  try{
    const r=await fetch(url,{...init,redirect:'error',signal:controller.signal});
    if(!r.ok)throw Error(`HTTP ${r.status} from swap provider`);
    const d=await r.json();if(d?.error)throw Error(`Swap provider: ${String(d.error).slice(0,130)}`);
    return d;
  }finally{clearTimeout(timer)}
}
function jitoEndpoint(){
  const u=new URL(process.env.JITO_BLOCK_ENGINE_URL||'https://ny.mainnet.block-engine.jito.wtf');
  if(u.protocol!=='https:'||!JITO_HOSTS.has(u.hostname)||u.username||u.password||u.port)throw Error('Invalid Jito Block Engine URL');
  u.pathname='/api/v1/transactions';u.search='';u.hash='';return u;
}
export async function attachJitoTip(conn,order,owner,tipLamports){
  const tip=BigInt(tipLamports||0);if(tip<1000n||tip>20_000_000n)throw Error('Jito tip must be 1,000–20,000,000 lamports');
  const original=VersionedTransaction.deserialize(Buffer.from(order.transaction,'base64'));
  const tables=await Promise.all(original.message.addressTableLookups.map(async l=>{const r=await conn.getAddressLookupTable(l.accountKey);if(!r.value)throw Error('Jito tip lookup table unavailable');return r.value}));
  const message=TransactionMessage.decompile(original.message,{addressLookupTableAccounts:tables});
  const index=Buffer.from(owner).reduce((n,b)=>(n+b)%JITO_TIPS.length,0),tipAccount=JITO_TIPS[index];
  message.instructions.push(SystemProgram.transfer({fromPubkey:new PublicKey(owner),toPubkey:new PublicKey(tipAccount),lamports:tip}));
  const tx=new VersionedTransaction(message.compileToV0Message(tables)),bytes=tx.serialize();
  if(bytes.length>1232)throw Error('Transaction is too large after adding the Jito tip');
  return {...order,transaction:Buffer.from(bytes).toString('base64'),jitoTipLamports:tip.toString(),jitoTipPayer:owner,jitoTipAccount:tipAccount};
}
async function sendJito(tx,expected){
  const response=await fetch(jitoEndpoint(),{method:'POST',redirect:'error',headers:{'content-type':'application/json',...(process.env.JITO_AUTH_UUID?{'x-jito-auth':process.env.JITO_AUTH_UUID}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'sendTransaction',params:[Buffer.from(tx.serialize()).toString('base64'),{encoding:'base64'}]}),signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw Error('Jito HTTP '+response.status);
  const body=await response.json();if(body.error||body.result!==expected)throw Error(body.error?.message||'Jito signature mismatch');
  return {signature:body.result,bundleId:response.headers.get('x-bundle-id')};
}
export function signTx(base64,signer){
  if(typeof base64!=='string'||base64.length<50||base64.length>20000)throw Error('Invalid unsigned swap transaction');
  const tx=VersionedTransaction.deserialize(Buffer.from(base64,'base64'));
  if(tx.version!==0)throw Error('Only v0 transactions are supported; update the builder');
  const needed=tx.message.staticAccountKeys.slice(0,tx.message.header.numRequiredSignatures);
  const at=needed.findIndex(x=>x.equals(signer.publicKey));
  if(at!==0||needed.length!==1)throw Error('Swap must have the wallet as sole signer and fee payer');
  if(!tx.signatures[0]||tx.signatures[0].some(b=>b!==0))throw Error('Unexpected existing wallet signature');
  // This signer check is not a complete instruction/account authorization policy.
  signedSignature(tx,signer);
  return Buffer.from(tx.serialize()).toString('base64');
}
function signedSignature(tx,signer){
  tx.sign([signer]);
  const key=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),signer.publicKey.toBuffer()]),format:'der',type:'spki'});
  if(!verifySignature(null,Buffer.from(tx.message.serialize()),key,Buffer.from(tx.signatures[0])))
    throw Error('Invalid local wallet signature; transaction was not submitted');
  return bs58.encode(tx.signatures[0]);
}

export class SwapExecutor {
  constructor(rpcUrl,apiKey=''){
    this.rpcUrl=rpcUrl;this.conn=new Connection(rpcUrl,{commitment:'confirmed'});
    this.apiKey=apiKey;
  }
  headers(){return this.apiKey?{'x-api-key':this.apiKey}:{};}
  async quote(inputMint,outputMint,amount,slippageBps,policy={}){
    if(policy.pool&&policy.owner&&policy.provider==='PumpSwap Direct')return pumpQuote(this.conn,{inputMint,outputMint,amount,slippageBps,owner:policy.owner,pool:policy.pool});
    if(policy.pool&&policy.owner&&policy.provider==='Raydium CPMM Direct')return raydiumQuote(this.conn,{inputMint,outputMint,amount,slippageBps,owner:policy.owner,pool:policy.pool});
    if(policy.owner&&policy.pool){const p={inputMint,outputMint,amount,slippageBps,owner:policy.owner,pool:policy.pool};
      if(policy.provider==='Pump.fun Direct')return pumpCurveQuote(this.conn,p);
      if(policy.provider==='Meteora DBC Direct')return meteoraQuote(this.conn,'dbc',p);
      if(policy.provider==='Meteora DAMM V2 Direct')return meteoraQuote(this.conn,'damm2',p);
      if(policy.provider==='Meteora DLMM Direct')return dlmmQuote(this.conn,p);
      if(policy.provider==='Raydium AMM V4 Direct')return ammv4Quote(this.conn,p);}
    const u=new URL(JUPITER+'/order');
    u.searchParams.set('inputMint',inputMint);u.searchParams.set('outputMint',outputMint);
    u.searchParams.set('amount',String(amount));u.searchParams.set('maxSupportedTransactionVersion','0');
    if(slippageBps)u.searchParams.set('slippageBps',String(slippageBps));
    return jsonRequest(u.toString(),{headers:this.headers()});
  }
  async jupiterSwap(inputMint,outputMint,amount,signer,slippageBps,policy={}){
    const mode=policy.routeMode??'managed';
    const methods=mode==='direct-curve'?['nativeCurveSwap']:mode==='direct-dbc'?['nativeDbcSwap']:mode==='direct-damm2'?['nativeDamm2Swap']:mode==='direct-dlmm'?['nativeDlmmSwap']:mode==='direct-ammv4'?['nativeAmmv4Swap']:mode==='direct-raydium'?['nativeRaydiumSwap']:mode==='direct-pump'?['nativePumpSwap']:mode==='fast-rpc'?['buildSwap']:mode.startsWith('managed')?['managedSwap']:policy.preset==='fast'?['buildSwap','managedSwap']:['managedSwap','buildSwap'];
    if(mode==='auto'&&policy.nativeKind){const m={curve:'nativeCurveSwap',dbc:'nativeDbcSwap',damm2:'nativeDamm2Swap',ammv4:'nativeAmmv4Swap',dlmm:'nativeDlmmSwap'}[policy.nativeKind];if(m)methods.unshift(m)}
    if(mode==='auto'&&policy.nativeRaydium)methods.unshift('nativeRaydiumSwap');
    if(mode==='auto'&&policy.nativePump)methods.unshift('nativePumpSwap');
    let last;
    for(const method of methods){
      let prepared=false;
      try{return await this[method](inputMint,outputMint,amount,signer,slippageBps,{...policy,onPrepared:m=>{policy.onPrepared?.(m);prepared=true}})}
      catch(e){last=e;if(prepared||e instanceof UncertainSwapError||policy.canSubmit&&!policy.canSubmit())throw e;}
    }
    throw last;
  }
  async nativeCurveSwap(...args){return this.nativeSwap('curve',...args)}
  async nativeDbcSwap(...args){return this.nativeSwap('dbc',...args)}
  async nativeDamm2Swap(...args){return this.nativeSwap('damm2',...args)}
  async nativeDlmmSwap(...args){return this.nativeSwap('dlmm',...args)}
  async nativeAmmv4Swap(...args){return this.nativeSwap('ammv4',...args)}
  async nativeRaydiumSwap(...args){return this.nativeSwap('raydium',...args)}
  async nativePumpSwap(...args){return this.nativeSwap('pump',...args)}
  async nativeSwap(kind,inputMint,outputMint,amount,signer,slippageBps,policy={}){
    requireLive();const owner=signer.publicKey.toBase58(),started=Date.now(),clock=()=>performance.now(),t0=clock();
    const provider={raydium:'Raydium CPMM Direct',pump:'PumpSwap Direct',curve:'Pump.fun Direct',dbc:'Meteora DBC Direct',damm2:'Meteora DAMM V2 Direct',ammv4:'Raydium AMM V4 Direct',dlmm:'Meteora DLMM Direct'}[kind];
    const build={raydium:buildRaydiumOrder,pump:buildPumpOrder,curve:buildPumpCurveOrder,dbc:(c,p,f)=>buildMeteoraOrder(c,'dbc',p,f),damm2:(c,p,f)=>buildMeteoraOrder(c,'damm2',p,f),ammv4:buildAmmv4Order,dlmm:buildDlmmOrder}[kind];
    // Native authorization fetches the mint with the writable accounts in one batch.
    let order=await build(this.conn,{inputMint,outputMint,amount,owner,slippageBps,pool:policy.pool},policy.priorityFeeLamports??100000);
    const builtAt=clock();
    const useJito=policy.submissionMode==='jito'||policy.submissionMode==='auto'&&policy.preset==='fast';
    if(useJito)order=await attachJitoTip(this.conn,order,owner,policy.jitoTipLamports??10000);
    const quoteMs=Date.now()-started;
    if(inputMint===WSOL){const reason=impactRefusal(order,policy);if(reason)throw Error(reason)}
    const authorized=await authorizeSwap(this.conn,order,{owner,inputMint,outputMint,amount,slippageBps,staticNative:true,directPool:order.pool,directKind:kind,directAccounts:order.directAccounts,maxOverheadLamports:String(policy.maxOverheadLamports??3000000),jitoTipAccount:order.jitoTipAccount,jitoTipLamports:order.jitoTipLamports});
    const validatedAt=clock();
    if(policy.canSubmit&&!policy.canSubmit())throw Error('Order cancelled before signing');
    const tx=authorized.tx,signature=signedSignature(tx,signer),preparedMs=Date.now()-started;
    const signedAt=clock(),timings={buildMs:builtAt-t0,validationMs:validatedAt-builtAt,signMs:signedAt-validatedAt,prepareMs:signedAt-t0};
    policy.onPrepared?.({signature,minOut:authorized.minOut,pool:order.pool,quoteMs,preparedMs,timings,lastValidBlockHeight:order.lastValidBlockHeight,provider});
    let sent;try{sent=useJito?await sendJito(tx,signature):{signature:await this.conn.sendRawTransaction(tx.serialize(),{skipPreflight:true,maxRetries:12,preflightCommitment:'confirmed'})}}
    catch(e){throw new UncertainSwapError('Direct swap submission uncertain; reconcile '+signature+': '+e.message)}
    if(sent.signature!==signature)throw new UncertainSwapError('Direct submission signature mismatch: '+signature);
    return {signature,provider,transport:useJito?'Jito':'RPC',bundleId:sent.bundleId??null,pool:order.pool,inAmount:String(amount),outAmount:order.outAmount,minOut:authorized.minOut,route:order.router,status:'Submitted',quoteMs,preparedMs,timings:{...timings,submitAckMs:clock()-signedAt},executeMs:Date.now()-started};
  }
  async buildSwap(inputMint,outputMint,amount,signer,slippageBps,policy={}){
    requireLive();
    const started=Date.now(),owner=signer.publicKey.toBase58();
    const u=new URL(JUPITER+'/build');
    for(const [k,v] of Object.entries({inputMint,outputMint,amount:String(amount),taker:owner,slippageBps:String(slippageBps),transactionVersion:'0',mode:'fast',wrapAndUnwrapSol:'true'}))u.searchParams.set(k,v);
    if(policy.dexes)u.searchParams.set('dexes',policy.dexes);
    const b=await jsonRequest(u.toString(),{headers:this.headers()});
    if(policy.dexes){
      const allowed=new Set(policy.dexes.split(','));
      if(!Array.isArray(b.routePlan)||!b.routePlan.length||b.routePlan.some(x=>!allowed.has(x.swapInfo?.label)))
        throw Error('Builder returned an unexpected DEX');
    }
    const quoteMs=Date.now()-started;
    if(inputMint===WSOL){const reason=impactRefusal(b,policy);if(reason)throw Error(reason)}
    let order=await buildOrder(this.conn,b,{owner,priorityFeeLamports:policy.priorityFeeLamports??100000});
    const useJito=policy.submissionMode==='jito'||policy.submissionMode==='auto'&&policy.preset==='fast';
    if(useJito)order=await attachJitoTip(this.conn,order,owner,policy.jitoTipLamports??10000);
    const authorized=await authorizeSwap(this.conn,order,{owner,inputMint,outputMint,amount,slippageBps,maxOverheadLamports:String(policy.maxOverheadLamports??3000000),jitoTipAccount:order.jitoTipAccount,jitoTipLamports:order.jitoTipLamports});
    if(policy.canSubmit&&!policy.canSubmit())throw Error('Order cancelled before signing');
    const tx=authorized.tx,signature=signedSignature(tx,signer);
    const preparedMs=Date.now()-started;
    policy.onPrepared?.({signature,minOut:authorized.minOut,quoteMs,preparedMs,lastValidBlockHeight:order.lastValidBlockHeight,provider:'Jupiter Build / RPC'});
    let sent;
    try{sent=useJito?await sendJito(tx,signature):{signature:await this.conn.sendRawTransaction(tx.serialize(),{skipPreflight:false,maxRetries:2,preflightCommitment:'confirmed'})}}
    catch(e){throw new UncertainSwapError('RPC submission uncertain; reconcile '+signature+': '+e.message)}
    if(sent.signature!==signature)throw new UncertainSwapError('Submission signature mismatch: '+signature);
    return {signature,provider:'Jupiter Build / '+(useJito?'Jito':'RPC'),bundleId:sent.bundleId??null,inAmount:String(amount),outAmount:b.outAmount,minOut:authorized.minOut,route:'metis-fast',status:'Submitted',quoteMs,preparedMs,executeMs:Date.now()-started};
  }
  async managedSwap(inputMint,outputMint,amount,signer,slippageBps,policy={}){
    requireLive();

    const owner=signer.publicKey.toBase58(),maxOverheadLamports=String(policy.maxOverheadLamports??3000000);
    const started=Date.now();
    const u=new URL(JUPITER+'/order');
    for(const [k,v] of Object.entries({inputMint,outputMint,amount:String(amount),
      taker:owner,slippageBps:String(slippageBps),maxSupportedTransactionVersion:'0',
      excludeRouters:'jupiterz,dflow,okx',priorityFeeLamports:String(policy.priorityFeeLamports??100000),broadcastFeeType:'maxCap'}))u.searchParams.set(k,v);
    const useJito=policy.submissionMode==='jito'||policy.submissionMode==='auto'&&policy.preset==='fast';
    if(useJito&&BigInt(policy.jitoTipLamports??0)>=1000n)u.searchParams.set('jitoTipLamports',String(policy.jitoTipLamports));
    const wanted=({'managed-metis':'metis','managed-dflow':'dflow','managed-okx':'okx','managed-rfq':'jupiterz'})[policy.routeMode];
    const routers=['metis','dflow','okx','jupiterz'];
    if(wanted)u.searchParams.set('excludeRouters',routers.filter(x=>x!==wanted).join(','));
    else u.searchParams.delete('excludeRouters');
    let order,authorized,quoteMs;
    const getAuthorized=async()=>{
      order=await jsonRequest(u.toString(),{headers:this.headers()});
      if(!order.transaction||!order.requestId||!routers.includes(order.router)||wanted&&order.router!==wanted)throw Error('No matching tradable Jupiter transaction');
      if(inputMint===WSOL){const reason=impactRefusal(order,policy);if(reason)throw Error(reason);}
      quoteMs=Date.now()-started;
      return authorizeSwap(this.conn,order,{owner,inputMint,outputMint,amount,slippageBps,maxOverheadLamports,router:order.router,jitoTipLamports:useJito?policy.jitoTipLamports:0});
    };
    try{authorized=await getAuthorized()}catch(e){
      if(wanted||!order||order.router==='metis'||policy.canSubmit&&!policy.canSubmit())throw e;
      // Do not disable authorization for alternate provider forms. Requote via Metis before signing.
      u.searchParams.set('excludeRouters','jupiterz,dflow,okx');authorized=await getAuthorized();
    }
    const provider='Jupiter '+({metis:'Metis',dflow:'DFlow',okx:'OKX',jupiterz:'JupiterZ'})[order.router];
    if(policy.canSubmit&&!policy.canSubmit())throw Error('Order cancelled before signing');
    const tx=authorized.tx;
    const sponsored=order.router==='jupiterz'&&tx.message.staticAccountKeys[0].toBase58()!==owner;
    if(sponsored){
      const index=tx.message.staticAccountKeys.findIndex(k=>k.toBase58()===owner);
      if(index!==1)throw Error('Unexpected RFQ wallet signer');
      tx.sign([signer]);
      const key=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),signer.publicKey.toBuffer()]),format:'der',type:'spki'});
      if(!verifySignature(null,Buffer.from(tx.message.serialize()),key,Buffer.from(tx.signatures[index])))throw Error('Invalid RFQ wallet signature');
      const message=Buffer.from(tx.message.serialize());
      const signed=Buffer.from(tx.serialize()).toString('base64'),preparedMs=Date.now()-started;
      // The market maker signs the fee-payer slot after submission.
      policy.onPrepared?.({signature:null,requestId:order.requestId,minOut:authorized.minOut,quoteMs,preparedMs,lastValidBlockHeight:order.lastValidBlockHeight??null,provider});
      let response;
      try{response=await jsonRequest(JUPITER+'/execute',{method:'POST',headers:{...this.headers(),'content-type':'application/json'},body:JSON.stringify({signedTransaction:signed,requestId:order.requestId})})}
      catch(e){throw new UncertainSwapError('RFQ acknowledgement unknown. Reconcile request '+order.requestId+': '+e.message)}
      if(!response.signature)throw new UncertainSwapError('RFQ signature unavailable. Reconcile request '+order.requestId);
      const signature=response.signature;
      policy.onPrepared?.({signature,requestId:order.requestId,minOut:authorized.minOut,quoteMs,preparedMs,lastValidBlockHeight:order.lastValidBlockHeight??null,provider});
      let matched=false;
      for(let i=0;i<30;i++){
        const receipt=await this.conn.getTransaction(signature,{commitment:'confirmed',maxSupportedTransactionVersion:0}).catch(()=>null);
        if(receipt){if(receipt.meta?.err||!Buffer.from(receipt.transaction.message.serialize()).equals(message))throw new UncertainSwapError('RFQ receipt mismatch: '+signature);matched=true;break}
        await delay(800);
      }
      if(!matched)throw new UncertainSwapError('RFQ receipt unresolved: '+signature);
      return {signature,provider,inAmount:String(amount),outAmount:response.totalOutputAmount||order.outAmount,minOut:authorized.minOut,route:order.router,status:response.status,quoteMs,preparedMs,executeMs:Date.now()-started};
    }
    const signature=signedSignature(tx,signer);
    const signed=Buffer.from(tx.serialize()).toString('base64');
    const preparedMs=Date.now()-started;
    // Journal the deterministic signature before the first possible broadcast.
    policy.onPrepared?.({signature,minOut:authorized.minOut,quoteMs,preparedMs,lastValidBlockHeight:order.lastValidBlockHeight??null,provider});
    let response;
    try{
      response=await jsonRequest(JUPITER+'/execute',{method:'POST',headers:{...this.headers(),'content-type':'application/json'},
        body:JSON.stringify({signedTransaction:signed,requestId:order.requestId,...(order.lastValidBlockHeight?{lastValidBlockHeight:String(order.lastValidBlockHeight)}:{})})});
    }catch(e){throw new UncertainSwapError('Execution acknowledgement unknown. Reconcile signature '+signature+': '+e.message)}
    if(response.signature&&response.signature!==signature)throw new UncertainSwapError('Provider signature mismatch: '+signature);
    // A provider response is not proof. The same signature is checked against the chain even for a failed acknowledgement.
    return {signature,provider,inAmount:String(amount),outAmount:response.totalOutputAmount||order.outAmount,
      minOut:authorized.minOut,route:order.router,status:response.status,quoteMs,preparedMs,executeMs:Date.now()-started};
  }
  async pumpSwap(){throw Error('Direct Pump proposals are not enabled; use the validated Jupiter route.')}
  async lookupStatus(signature){
    const s=(await this.conn.getSignatureStatuses([signature],{searchTransactionHistory:true}))?.value?.[0];
    if(s?.confirmationStatus==='finalized'&&s.err){const tx=await fetchRawReceipt(this.rpcUrl,signature);return {state:'failed',slot:s.slot,feeLamports:tx?.meta?.fee};}
    if(s?.confirmationStatus==='confirmed'||s?.confirmationStatus==='finalized'){
      if(s.err)return {state:'pending',slot:s.slot};
      return {state:'confirmed',slot:s.slot};
    }
    return {state:'pending'};
  }
  async balance(mint,owner){
    const pubkey=new PublicKey(owner);
    const accts=await this.conn.getParsedTokenAccountsByOwner(pubkey,{mint:new PublicKey(mint)},{commitment:'confirmed'});
    return accts.value.reduce((sum,a)=>sum+BigInt(a.account.data.parsed.info.tokenAmount.amount),0n);
  }
  async verify(signature,mint,owner,side,expectedSellUnits,expectedBuyLamports,policy={}){
    for(let n=0;n<30;n++){
      const sig=(await this.conn.getSignatureStatuses([signature],{searchTransactionHistory:true}))?.value?.[0];
      if(sig?.err)throw Error('Transaction failed on-chain: '+JSON.stringify(sig.err));
      if(sig?.confirmationStatus==='confirmed'||sig?.confirmationStatus==='finalized'){
        const tx=await fetchRawReceipt(this.rpcUrl,signature).catch(()=>null);
        if(tx){
          if(tx.meta?.err)throw Error('Transaction failed on-chain: '+JSON.stringify(tx.meta.err));
          try{return reconcileReceipt(tx,{signature,mint,owner,side,expectedSellUnits,expectedBuyLamports,...policy})}
          catch(e){throw new UncertainSwapError('Receipt reconciliation refused: '+e.message)}
        }
      }
      if(n<29)await delay(n<4?200:800);
    }
    throw new UncertainSwapError('Transaction confirmation not independently verified; do not resubmit automatically');
  }
}
export class UncertainSwapError extends Error{constructor(m){super(m);this.name='UncertainSwapError'}}
export const solUnits=sol=>BigInt(Math.round(Number(sol)*1e9));

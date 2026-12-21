// Bounded, no-signature mainnet candidate scan for the exact standalone adapters.
import {Connection,PublicKey} from '@solana/web3.js';
import {PUMP,CPMM,WSOL} from '../src/config.mjs';
import {DBC,DAMM2,AMMV4,DLMM} from '../src/venues.mjs';
import {fetchRawReceipt} from '../src/rpc-receipt.mjs';
import {classifyWalletSwap} from '../src/copy.mjs';
import {buildRaydiumOrder} from '../src/raydium-route.mjs';
import {buildPumpCurveOrder} from '../src/pump-curve-route.mjs';
import {buildMeteoraOrder} from '../src/meteora-route.mjs';
import {buildAmmv4Order} from '../src/ammv4-route.mjs';
import {buildDlmmOrder} from '../src/dlmm-route.mjs';
import {authorizeSwap} from '../src/authorize.mjs';

if(!process.env.RPC_URL)throw Error('Test RPC is unavailable');
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const conn=new Connection(process.env.RPC_URL,'confirmed');
const routes={curve:[PUMP,buildPumpCurveOrder],cpmm:[CPMM,buildRaydiumOrder],
  dbc:[DBC,(c,p,f)=>buildMeteoraOrder(c,'dbc',p,f)],
  damm2:[DAMM2,(c,p,f)=>buildMeteoraOrder(c,'damm2',p,f)],
  ammv4:[AMMV4,buildAmmv4Order],dlmm:[DLMM,buildDlmmOrder]};
const selected=process.env.ROUTE_KIND?process.env.ROUTE_KIND.split(','):Object.keys(routes);
for(const kind of selected){
  if(!routes[kind])throw Error('Unknown route kind');
  const [program,builder]=routes[kind],result={kind,seen:0,candidates:0,refusals:{},candidateDetails:[],ready:null,broadcasts:0};
  const mark=e=>{const key=String(e.message||e).replace(/https?:\/\/\S+/g,'[URL hidden]').slice(0,110);result.refusals[key]=(result.refusals[key]||0)+1};
  try{
    const signatures=await conn.getSignaturesForAddress(new PublicKey(program),{limit:60},'confirmed');
    const used=new Set();
    for(const item of signatures){
      if(result.seen++>=30||result.candidates>=8||result.ready)break;
      if(item.err)continue;
      try{
        const tx=await fetchRawReceipt(process.env.RPC_URL,item.signature);
        const source=tx?.transaction?.message?.accountKeys?.[0];
        if(typeof source!=='string'||!Number.isInteger(tx.blockTime))continue;
        const signal=classifyWalletSwap(tx,source,tx.blockTime*1000+1000,120000);
        if(!signal||signal.nativeVenue!==kind||!signal.mint||kind!=='curve'&&!signal.pool)continue;
        const id=signal.mint+':'+(signal.pool||'');if(used.has(id))continue;used.add(id);result.candidates++;
        result.candidateDetails.push({mint:signal.mint,pool:signal.pool,signature:signal.signature,source:signal.source});
        const p={inputMint:WSOL,outputMint:signal.mint,amount:'1000000',owner,slippageBps:2500,pool:signal.pool||undefined};
        const order=await builder(conn,p,50000);
        const a=await authorizeSwap(conn,order,{...p,directPool:order.pool,directKind:kind==='cpmm'?'raydium':kind,
          directAccounts:order.directAccounts,maxOverheadLamports:'5000000'});
        result.ready={mint:signal.mint,pool:order.pool,sourceSignature:signal.signature,sourceSlot:signal.slot,
          priceImpact:order.priceImpact??null,simulatedTokenDelta:a.tokenDelta,simulatedSolDeltaLamports:a.solDeltaLamports};
      }catch(e){mark(e)}
    }
  }catch(e){mark(e)}
  console.log('PULSE_ROUTE_SCAN='+JSON.stringify(result));
}

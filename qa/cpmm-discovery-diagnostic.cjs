'use strict';
const path=require('node:path'),{createRequire}=require('node:module');
const bot=path.join(process.cwd(),'bot'),req=createRequire(path.join(bot,'src/package.json'));
process.env.TS_NODE_PROJECT=path.join(bot,'src/tsconfig.json');req('ts-node/register/transpile-only');
const {Connection}=req('@solana/web3.js');
const {CpmmPoolInfoLayout,CREATE_CPMM_POOL_PROGRAM}=req('@raydium-io/raydium-sdk-v2');
const {verifyFreshCpmmSignal}=require(path.join(bot,'src/automation/cpmmSignal.ts'));
const SOL='So11111111111111111111111111111111111111112';
const TOKEN='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const conn=new Connection(process.env.RPC_URL,'confirmed'),seen=new Set();
const stats={uniqueAccounts:0,solPair:0,legacyTokenPair:0,recentOpen:0,
 verified:0,reasons:{}};
let active=0;
const id=conn.onProgramAccountChange(CREATE_CPMM_POOL_PROGRAM,(event,context)=>{
 const pool=event.accountId.toBase58();if(seen.has(pool)||seen.size>=160)return;
 seen.add(pool);stats.uniqueAccounts++;
 try{
 const s=CpmmPoolInfoLayout.decode(event.accountInfo.data);
 const a=s.mintA.toBase58(),b=s.mintB.toBase58();
 const pair=(a===SOL)!==(b===SOL),legacy=s.mintProgramA.toBase58()===TOKEN&&s.mintProgramB.toBase58()===TOKEN;
 const open=Number(s.openTime.toString()),recent=Math.abs(Date.now()/1000-open)<120;
 if(pair)stats.solPair++;if(pair&&legacy)stats.legacyTokenPair++;if(pair&&legacy&&recent)stats.recentOpen++;
 if(pair&&legacy&&recent&&active<3){active++;
  void verifyFreshCpmmSignal(conn,pool,context.slot).then(signal=>{
   stats.verified++;console.log('FRESH_POOL_VERIFIED='+JSON.stringify({pool,mint:signal.mint,slot:signal.observedSlot}));
  }).catch(e=>{const key=String(e.message||e).slice(0,100);stats.reasons[key]=(stats.reasons[key]||0)+1;
   console.log('RECENT_SOL_POOL_REFUSED='+JSON.stringify({pool,slot:context.slot,reason:key,status:s.status,
     openTime:open,mintA:a,mintB:b,programA:s.mintProgramA.toBase58(),programB:s.mintProgramB.toBase58()}));
  }).finally(()=>active--);
 }
 }catch(e){stats.reasons.decode=(stats.reasons.decode||0)+1}
},'confirmed',[{dataSize:CpmmPoolInfoLayout.span}]);
setTimeout(async()=>{await conn.removeProgramAccountChangeListener(id);
 console.log('CPMM_DISCOVERY_DIAGNOSTIC='+JSON.stringify(stats));process.exit(0)},60000);

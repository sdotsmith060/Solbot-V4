import {mintInfo} from './rpc-cache.mjs';
// Narrow live adapter: one Jupiter Metis exact-in swap, one local signer,
// only the wallet's expected SOL/token associated accounts, bounded simulation.
import crypto from 'node:crypto';
import {PublicKey,VersionedTransaction,SystemProgram,ComputeBudgetProgram} from '@solana/web3.js';
import {WSOL,PUMP,PUMPSWAP,CPMM} from './config.mjs';
import {DBC,DAMM2,AMMV4,DLMM,ROUTER_PROGRAMS,isSwapInstruction} from './venues.mjs';
export const JUP='JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
export const RFQ_PAYER='ARmPY6PrBd2baXDQPeykfm2KSFUxxfuYikMdj5FMuhW2',RFQ_PROGRAM='61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH';
const SYSTEM=SystemProgram.programId.toBase58(), COMPUTE=ComputeBudgetProgram.programId.toBase58();
const JITO_TIPS=new Set(['96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5','HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe','Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY','ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49','DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh','ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt','DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL','3AVi9Tg9Uo68tJFuvoKvqKNWKkC5wPdSSdeBnizKZ6jT']);
const TOKEN='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', TOKEN22='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', ATA='ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const tokenPrograms=new Set([TOKEN,TOKEN22]);
const tags=new Set(['route','shared_accounts_route','route_v2','shared_accounts_route_v2'].map(n=>crypto.createHash('sha256').update('global:'+n).digest().subarray(0,8).toString('hex')));
const pk=v=>new PublicKey(v);
const ata=(owner,mint,program)=>PublicKey.findProgramAddressSync([pk(owner).toBuffer(),pk(program).toBuffer(),pk(mint).toBuffer()],pk(ATA))[0].toBase58();
const raw=v=>{if(!/^[0-9]+$/.test(String(v)))throw Error('Invalid unsigned integer');return BigInt(v)};
const sol=v=>{if(!Number.isSafeInteger(v)||v<0)throw Error('Invalid SOL account balance');return BigInt(v)};
export function checkOrder(order,{owner,inputMint,outputMint,amount,slippageBps,maxOverheadLamports,directPool,directKind,router='metis'}){
  if(!order||order.router!==(directPool?({raydium:'raydium-direct',curve:'pump-curve',dbc:'dbc-direct',damm2:'damm2-direct',ammv4:'ammv4-direct',dlmm:'dlmm-direct'}[directKind]??'pump-direct'):router)||order.transactionVersion!==0||order.swapMode!=='ExactIn'||
    order.taker!==owner||order.inputMint!==inputMint||order.outputMint!==outputMint||raw(order.inAmount)!==raw(amount))
    throw Error('Jupiter order does not match requested wallet, pair, size or supported route');
  if(!Number.isInteger(order.slippageBps)||order.slippageBps<0||order.slippageBps>slippageBps)throw Error('Order exceeds slippage authorization');
  const out=raw(order.outAmount),min=raw(order.otherAmountThreshold);
  if(min<=0n||out<min||min<out*BigInt(10000-slippageBps)/10000n)throw Error('Invalid minimum swap output');
  let overhead=0n;
  for(const field of ['signatureFee','prioritizationFee','rentFee']){
    const n=raw(order[field+'Lamports']??0);
    if(n>0n&&order[field+'Payer']!==owner&&!(router==='jupiterz'&&field!=='rentFee'&&typeof order.signatureFeePayer==='string'&&order[field+'Payer']===order.signatureFeePayer&&order.signatureFeePayer!==owner))throw Error('Unexpected fee payer');
    overhead+=n;
  }
  if(overhead>raw(maxOverheadLamports))throw Error('Quoted fees/rent exceed configured limit');
  return min;
}
export function inspectInstructions(tx,keys,{owner,inputMint,outputMint,tokenProgram,amount,directPool,directKind,directAccounts,minOut,rfqPayer,router='metis',jitoTipAccount,jitoTipLamports}){
  const wsol=ata(owner,WSOL,TOKEN),mint=inputMint===WSOL?outputMint:inputMint, token=ata(owner,mint,tokenProgram);
  let routes=0,wrap=0n,tips=0;const routerAtas=[];const permitted=new Set([wsol,token]),expectedTip=raw(jitoTipLamports??0);
  const get=i=>{const k=keys.get(i);if(!k)throw Error('Unresolved instruction account');return k.toBase58()};
  for(const ix of tx.message.compiledInstructions){
    const p=get(ix.programIdIndex), a=Array.from(ix.accountKeyIndexes,get),d=Buffer.from(ix.data);
    if(p===COMPUTE){if(![1,2,3,4].includes(d[0])||a.length)throw Error('Unsupported compute instruction');continue}
    if(directPool&&['curve','dbc','damm2','ammv4','dlmm'].includes(directKind)){
      const expected={curve:PUMP,dbc:DBC,damm2:DAMM2,ammv4:AMMV4,dlmm:DLMM}[directKind],buy=inputMint===WSOL;
      if(p===expected){
        const same=directAccounts&&a.length===directAccounts.length&&a.every((x,i)=>x===directAccounts[i]);
        let ok=false;
        if(directKind==='curve'){
          const tag=crypto.createHash('sha256').update('global:'+(buy?'buy_exact_quote_in_v3':'sell_v3')).digest().subarray(0,8);
          ok=d.length>=24&&d.length<=26&&d.subarray(0,8).equals(tag)&&d.readBigUInt64LE(8)===raw(amount)&&d.readBigUInt64LE(16)===raw(minOut)&&a.length===17&&a[1]===mint&&a[2]===WSOL&&a[3]===tokenProgram&&a[4]===TOKEN&&a[5]===directPool&&a[8]===owner&&a[9]===token&&a[14]===SYSTEM&&a[16]===PUMP;
        } else if(directKind==='dlmm'){
          const tag=crypto.createHash('sha256').update('global:swap2').digest().subarray(0,8),legacy=crypto.createHash('sha256').update('global:swap').digest().subarray(0,8);
          ok=((d.length===24&&d.subarray(0,8).equals(legacy))||(d.length>=28&&d.subarray(0,8).equals(tag)))&&d.readBigUInt64LE(8)===raw(amount)&&d.readBigUInt64LE(16)===raw(minOut)&&a[0]===directPool&&a[4]===(buy?wsol:token)&&a[5]===(buy?token:wsol)&&a[10]===owner&&[a[6],a[7]].includes(mint)&&[a[6],a[7]].includes(WSOL)&&a.includes(tokenProgram)&&a.includes(TOKEN);
        } else if(directKind==='ammv4'){
          ok=d.length===17&&d[0]===16&&d.readBigUInt64LE(1)===raw(amount)&&d.readBigUInt64LE(9)===raw(minOut)&&a.length===8&&a[0]===TOKEN&&a[1]===directPool&&a[5]===(buy?wsol:token)&&a[6]===(buy?token:wsol)&&a[7]===owner&&tokenProgram===TOKEN;
        } else {
          const dbc=directKind==='dbc',tag=crypto.createHash('sha256').update('global:'+(dbc?'swap2':'swap')).digest().subarray(0,8);
          ok=d.length===(dbc?25:24)&&d.subarray(0,8).equals(tag)&&d.readBigUInt64LE(8)===raw(amount)&&d.readBigUInt64LE(16)===raw(minOut)&&(!dbc||d[24]===0)&&
            a[dbc?2:1]===directPool&&a[dbc?3:2]===(buy?wsol:token)&&a[dbc?4:3]===(buy?token:wsol)&&a[dbc?9:8]===owner&&a.includes(mint)&&a.includes(WSOL)&&a.includes(tokenProgram)&&a.includes(TOKEN);
        }
        if(!same||!ok)throw Error('Native direct exact-in instruction/account mismatch');
        routes++;continue;
      }
    }
    if(p===CPMM&&directPool&&directKind==='raydium'){
      const tag=crypto.createHash('sha256').update('global:swap_base_input').digest().subarray(0,8),buy=inputMint===WSOL;
      if(d.length!==24||!d.subarray(0,8).equals(tag)||d.readBigUInt64LE(8)!==raw(amount)||d.readBigUInt64LE(16)!==raw(minOut)||
        a.length!==13||!directAccounts||a.some((k,i)=>k!==directAccounts[i])||a[0]!==owner||a[3]!==directPool||
        a[4]!== (buy?wsol:token)||a[5]!== (buy?token:wsol)||a[8]!== (buy?TOKEN:tokenProgram)||a[9]!== (buy?tokenProgram:TOKEN)||a[10]!==inputMint||a[11]!==outputMint)throw Error('Direct CPMM instruction mismatch');
      routes++;continue;
    }
    if(p===PUMPSWAP&&directPool&&directKind!=='raydium'){
      const tag=crypto.createHash('sha256').update('global:'+(inputMint===WSOL?'buy_exact_quote_in_v2':'sell_v2')).digest().subarray(0,8);
      if(d.length!==24||!d.subarray(0,8).equals(tag)||d.readBigUInt64LE(8)!==raw(amount)||d.readBigUInt64LE(16)!==raw(minOut)||
        a.length!==17||a[0]!==directPool||a[1]!==owner||a[3]!==mint||a[4]!==WSOL||a[5]!==token||a[6]!==wsol||a[9]!==tokenProgram||a[10]!==TOKEN||a[11]!==SYSTEM||a[16]!==PUMPSWAP)throw Error('Direct PumpSwap instruction does not match exact amount, minimum or canonical wallet accounts');
      routes++;continue;
    }
    if(!directPool&&router==='dflow'&&p===ROUTER_PROGRAMS.dflow){
      const tag=d.subarray(0,8).toString('hex');
      if(tag==='2f3e9bac83cd25c9'&&inputMint===WSOL&&d.length===16&&d.readBigUInt64LE(8)===raw(amount)&&
        a.length===6&&[owner,wsol,WSOL,TOKEN,ATA,SYSTEM].every((v,i)=>a[i]===v)){wrap+=raw(amount);continue}
      if(tag==='63280e692d6bacc9'&&inputMint!==WSOL&&d.length===8&&a.length===3&&a[0]===owner&&a[1]===wsol&&a[2]===TOKEN)continue;
      if(tag!=='f8c69e91e17587c8'||!a.includes(owner)||![wsol,token].every(x=>a.includes(x)))throw Error('Unsupported DFlow instruction '+d.subarray(0,8).toString('hex')+' accounts='+a.length+' wallet='+a.includes(owner)+' wsol='+a.includes(wsol)+' token='+a.includes(token));
      routes++;continue;
    }
    if(!directPool&&router==='okx'&&p===ROUTER_PROGRAMS.okx){
      if(d.subarray(0,8).toString('hex')!=='aa2955b184501f35'||!a.includes(owner)||![wsol,token,WSOL,mint].every(x=>a.includes(x))||routerAtas.some(x=>!a.includes(x)))
        throw Error('Unsupported OKX instruction');
      routes++;continue;
    }
    if(!directPool&&router==='jupiterz'&&p===RFQ_PROGRAM){
      // Jupiter Order Engine fill uses positional mint and token accounts.
      // The program address represents an omitted optional native-SOL account.
      const inputAta=inputMint===WSOL?wsol:token,outputAta=outputMint===WSOL?wsol:token;
      const inputProgram=inputMint===WSOL?TOKEN:tokenProgram,outputProgram=outputMint===WSOL?TOKEN:tokenProgram;
      const inputAccount=a[2]===inputAta||inputMint===WSOL&&a[2]===RFQ_PROGRAM;
      const outputAccount=a[4]===outputAta||outputMint===WSOL&&a[4]===RFQ_PROGRAM;
      if(![32,37].includes(d.length)||d.subarray(0,8).toString('hex')!=='a860b7a35c0a28a0'||
        d.readBigUInt64LE(8)!==raw(amount)||d.readBigUInt64LE(16)<raw(minOut)||
        d.readBigInt64LE(24)<=BigInt(Math.floor(Date.now()/1000))||
        a.length<11||a[0]!==owner||a[1]!==rfqPayer||!inputAccount||!outputAccount||
        a[6]!==inputMint||a[7]!==inputProgram||a[8]!==outputMint||a[9]!==outputProgram||a[10]!==SYSTEM)
        throw Error('Unsupported sponsored RFQ fill layout');
      routes++;continue;
    }
    if(!directPool&&router!=='metis'&&p===ROUTER_PROGRAMS[router]){
      if(!isSwapInstruction(p,d)||!a.includes(owner)||!a.includes(wsol)||!a.includes(token))throw Error('Unsupported managed '+router+' swap instruction/accounts');
      routes++;continue;
    }
    if(p===JUP&&!directPool){if(!tags.has(d.subarray(0,8).toString('hex'))||!a.includes(owner)||!a.includes(wsol)||!a.includes(token))throw Error('Unsupported Jupiter swap instruction/accounts');routes++;continue}
    if(p===SYSTEM){
      if(d.length===12&&d.readUInt32LE(0)===2&&a.length===2&&a[0]===owner&&JITO_TIPS.has(a[1])&&(!jitoTipAccount||a[1]===jitoTipAccount)&&d.readBigUInt64LE(4)===expectedTip&&expectedTip>=1000n){tips++;continue}
      // A wrapping transfer may only fund this wallet's WSOL ATA.
      if(d.length!==12||d.readUInt32LE(0)!==2||a.length!==2||a[0]!==owner||a[1]!==wsol||inputMint!==WSOL)throw Error('Unexpected native SOL transfer');
      wrap+=d.readBigUInt64LE(4);continue;
    }
    if(p===ATA){
      if(router==='okx'&&!directPool&&d.length===1&&d[0]===1&&a.length===6&&a[0]===owner&&a[4]===SYSTEM&&
        [WSOL,mint].includes(a[3])&&a[5]===(a[3]===WSOL?TOKEN:tokenProgram)&&!PublicKey.isOnCurve(pk(a[2]).toBytes())&&a[1]===ata(a[2],a[3],a[5])){
        routerAtas.push(a[1]);continue;
      }
      if(!(d.length===0||d.length===1&&[0,1].includes(d[0]))||a[0]!==owner||a[2]!==owner||
        !permitted.has(a[1])||a[1]!==ata(owner,a[3],a[5])||a[4]!==SYSTEM||
        ![WSOL,mint].includes(a[3])||a[5]!== (a[3]===WSOL?TOKEN:tokenProgram))throw Error('Unexpected associated token account creation');
      continue;
    }
    if(tokenPrograms.has(p)){
      // No arbitrary transfer, delegate, approve, burn or authority change.
      if(p!==TOKEN||d.length!==1||!(d[0]===17&&a.length===1&&a[0]===wsol||
        d[0]===9&&a.length===3&&a[0]===wsol&&a[1]===owner&&a[2]===owner))throw Error('Unexpected token instruction');
      continue;
    }
    throw Error('Unapproved top-level program: '+p);
  }
  if(routerAtas.length&&routes!==1)throw Error('Unlinked router accounts');
  if(routes!==1||wrap>(inputMint===WSOL?raw(amount):0n)||tips!==(expectedTip>0n?1:0))throw Error('Invalid swap count, wrapping amount or Jito tip');
  return {wsol,token};
}
function tokenAccount(account,owner,mint,program){
  if(!account)return {amount:0n,lamports:0n};
  const data=Buffer.isBuffer(account.data)?account.data:Buffer.from(account.data[0],'base64');
  // Solana simulation can represent a closed account as a zero-lamport system account.
  if(account.lamports===0&&String(account.owner)===SYSTEM&&data.length===0)return {amount:0n,lamports:0n};
  if(String(account.owner)!==program||data.length<165||!pk(data.subarray(0,32)).equals(pk(mint))||!pk(data.subarray(32,64)).equals(pk(owner))||
    data.readUInt32LE(72)!==0||data.readUInt32LE(129)!==0)throw Error('Unexpected token account owner/mint/delegate/close authority');
  return {amount:data.readBigUInt64LE(64),lamports:sol(account.lamports)};
}
export function checkSimulation({buy,amount,min,overhead,priorWallet,afterWallet,priorToken,afterToken,priorWsol,afterWsol,fee}){
  if(priorWsol.amount!==0n||afterWsol.amount!==0n||afterWsol.lamports!==0n)throw Error('Unexpected existing or residual wrapped SOL');
  const delta=afterToken.amount-priorToken.amount, native=afterWallet-priorWallet;
  if(fee>overhead)throw Error('Network fee exceeds overhead');
  if(buy){
    if(delta<min||native>=0n||-native>amount+overhead||-native<amount-priorWsol.lamports)
      throw Error('Simulated buy exceeds authorization or does not acquire minimum tokens');
  }else{
    // Existing WSOL rent may be refunded on close; exclude it from sale proceeds.
    if(-delta!==amount||native+fee-priorWsol.lamports+afterToken.lamports-priorToken.lamports<min||native+fee-priorWsol.lamports+afterToken.lamports-priorToken.lamports<0n)throw Error('Simulated sell does not return expected SOL');
  }
  return {tokenDelta:delta.toString(),solDeltaLamports:native.toString()};
}
export async function authorizeSwap(conn,order,context){
  const min=checkOrder(order,context),bytes=Buffer.from(order.transaction,'base64');
  if(bytes.length<60||bytes.length>1232)throw Error('Invalid transaction size');
  const tx=VersionedTransaction.deserialize(bytes),{owner,inputMint,outputMint,amount,maxOverheadLamports}=context;
  const signerCount=context.router==='jupiterz'?2:1;
  const payer=tx.message.staticAccountKeys[0].toBase58();
  const sponsored=context.router==='jupiterz'&&payer!==owner&&payer===order.signatureFeePayer;
  const walletIndex=sponsored?1:0;
  if(tx.version!==0||tx.message.header.numRequiredSignatures!==signerCount||tx.message.staticAccountKeys[walletIndex].toBase58()!==owner||
    tx.signatures.length!==signerCount||tx.signatures.some(sig=>sig.some(x=>x!==0)))throw Error('Unexpected signer or fee payer');
  const mint=inputMint===WSOL?outputMint:inputMint;
  // Native v0 routes without lookup tables can read wallet accounts while
  // mint and fee metadata are being fetched. Validate the same accounts below.
  const earlyNative=context.staticNative===true&&Boolean(context.directPool)&&
    ['raydium','pump','curve','dbc','damm2','ammv4','dlmm'].includes(context.directKind)&&tx.message.addressTableLookups.length===0;
  let earlyRead=null;
  if(earlyNative){
    const k=tx.message.getAccountKeys();
    const candidates=[owner,ata(owner,WSOL,TOKEN),ata(owner,mint,TOKEN),ata(owner,mint,TOKEN22),mint];
    for(let i=0;i<k.length;i++)if(tx.message.isAccountWritable(i))candidates.push(k.get(i).toBase58());
    const unique=[...new Set(candidates)];
    if(unique.length>100)throw Error('Too many writable accounts for validation');
    earlyRead=conn.getMultipleAccountsInfo(unique.map(pk),'confirmed').then(values=>new Map(unique.map((a,i)=>[a,values[i]])));
  }
  const [mintAccount,lookups,feeRes,early]=await Promise.all([earlyRead?earlyRead.then(accounts=>accounts.get(mint)):mintInfo(conn,pk(mint)),
    Promise.all(tx.message.addressTableLookups.map(async l=>{const x=await conn.getAddressLookupTable(l.accountKey);if(!x.value)throw Error('Address lookup unavailable');return x.value})),
    conn.getFeeForMessage(tx.message,'confirmed'),earlyRead]);
  const tokenProgram=mintAccount?.owner?.toBase58();
  if(!tokenPrograms.has(tokenProgram)||mintAccount.data&&mintAccount.data.length<82)throw Error('Unsupported token mint program');
  if(feeRes.value===null||sol(feeRes.value)>raw(maxOverheadLamports))throw Error('Network fee exceeds authorized cap or blockhash expired');
  const keys=tx.message.getAccountKeys({addressLookupTableAccounts:lookups});
  const {wsol,token}=inspectInstructions(tx,keys,{...context,tokenProgram,rfqPayer:sponsored?payer:undefined,minOut:min.toString()});
  const addresses=[owner,wsol,token];
  const writable=[];for(let i=0;i<keys.length;i++)if(tx.message.isAccountWritable(i)){const address=keys.get(i).toBase58();if(!addresses.includes(address))writable.push(address)}
  const all=[...addresses,...writable];
  if(all.length>100)throw Error('Too many writable accounts for validation');
  // Native live execution can explicitly select static authorization.
  // Aggregator routes retain simulation unless explicitly supported here.
  const staticNative=context.staticNative===true&&Boolean(context.directPool)&&
    ['raydium','pump','curve','dbc','damm2','ammv4','dlmm'].includes(context.directKind);
  const [pre,simulation]=await Promise.all([
    early?Promise.resolve(all.map(a=>{if(!early.has(a))throw Error('Missing prefetched account');return early.get(a)})):conn.getMultipleAccountsInfo(all.map(pk),'confirmed'),
    staticNative?null:conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:false,replaceRecentBlockhash:false,accounts:{encoding:'base64',addresses}})
  ]);
  if(!pre[0]||String(pre[0].owner)!==SYSTEM)throw Error('Trading wallet must be an ordinary system account');
  // Never permit a route to touch another token account belonging to this wallet.
  for(const acc of pre.slice(3)){
    if(acc&&tokenPrograms.has(String(acc.owner))&&acc.data.length>=165&&pk(acc.data.subarray(32,64)).equals(pk(owner)))throw Error('Unexpected writable wallet token account');
  }
  const priorToken=tokenAccount(pre[2],owner,mint,tokenProgram),priorWsol=tokenAccount(pre[1],owner,WSOL,TOKEN);
  if(inputMint!==WSOL&&priorToken.amount<raw(amount))throw Error('Insufficient associated token balance');
  if(staticNative){
    const required=inputMint===WSOL?raw(amount)+raw(maxOverheadLamports):raw(maxOverheadLamports);
    if(sol(pre[0].lamports)<required)throw Error('Insufficient SOL for authorized spend and overhead');
    if(priorWsol.amount!==0n)throw Error('Unexpected existing wrapped SOL');
    return {tx,minOut:min.toString(),authorization:'static-native'};
  }
  if(simulation.value.err!==null||!Array.isArray(simulation.value.accounts)||simulation.value.accounts.length!==3)throw Error('Unsigned swap simulation failed: '+JSON.stringify(simulation.value.err));
  const post=simulation.value.accounts;
  if(!post[0]||String(post[0].owner)!==SYSTEM)throw Error('Simulation changed wallet ownership');
  const afterToken=tokenAccount(post[2],owner,mint,tokenProgram),afterWsol=tokenAccount(post[1],owner,WSOL,TOKEN);
  const evidence=checkSimulation({buy:inputMint===WSOL,amount:raw(amount),min,overhead:raw(maxOverheadLamports),fee:sponsored?0n:sol(feeRes.value),
    priorWallet:sol(pre[0].lamports),afterWallet:sol(post[0].lamports),priorToken,afterToken,priorWsol,afterWsol});
  return {tx,minOut:min.toString(),...evidence};
}

import test from 'node:test';
import assert from 'node:assert/strict';
import BN from 'bn.js';
import {Keypair,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {CpmmPoolInfoLayout,CpmmConfigInfoLayout,getPdaPoolAuthority} from '@raydium-io/raydium-sdk-v2';
import {TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {CPMM,WSOL} from '../src/config.mjs';
import {buildRaydiumOrder,raydiumQuote} from '../src/raydium-route.mjs';
import {checkOrder,inspectInstructions,JUP} from '../src/authorize.mjs';
import {buildOrder} from '../src/build-route.mjs';
const pk=()=>Keypair.generate().publicKey,bn=x=>new BN(x);
const program=new PublicKey(CPMM),sol=new PublicKey(WSOL),mint=pk(),owner=pk(),pool=pk(),authority=getPdaPoolAuthority(program).publicKey;
const cfg=pk(),vaultA=pk(),vaultB=pk(),ob=pk(),hash=pk().toBase58();
const raw=(layout,fields)=>{const buf=Buffer.alloc(layout.span);layout.encode(fields,buf);return buf};
const z=bn(0),poolBytes=raw(CpmmPoolInfoLayout,{configId:cfg,poolCreator:pk(),vaultA,vaultB,mintLp:pk(),mintA:sol,mintB:mint,mintProgramA:TOKEN_PROGRAM_ID,mintProgramB:TOKEN_PROGRAM_ID,observationId:ob,bump:0,status:0,lpDecimals:9,mintDecimalA:9,mintDecimalB:6,lpAmount:bn(1000000),protocolFeesMintA:z,protocolFeesMintB:z,fundFeesMintA:z,fundFeesMintB:z,openTime:z,epoch:z,feeOn:0,enableCreatorFee:false,creatorFeesMintA:z,creatorFeesMintB:z});
const configBytes=raw(CpmmConfigInfoLayout,{bump:0,disableCreatePool:false,index:0,tradeFeeRate:bn(2500),protocolFeeRate:bn(120000),fundFeeRate:bn(40000),createPoolFee:z,protocolOwner:pk(),fundOwner:pk(),creatorFeeRate:z,creatorFeeShareRate:z});
const acc=(owner,data)=>({owner,data,lamports:10000000,executable:false,rentEpoch:0});
const vault=(m,n)=>{const b=Buffer.alloc(165);m.toBuffer().copy(b,0);authority.toBuffer().copy(b,32);b.writeBigUInt64LE(n,64);b[108]=1;return acc(TOKEN_PROGRAM_ID,b)};
const mintAcc=()=>{const b=Buffer.alloc(82);b[45]=1;return acc(TOKEN_PROGRAM_ID,b)};
const conn={getAccountInfo:async()=>acc(program,poolBytes),getMultipleAccountsInfo:async keys=>keys.map(k=>k.equals(pool)?acc(program,poolBytes):k.equals(cfg)?acc(program,configBytes):k.equals(vaultA)?vault(sol,100000000000n):k.equals(vaultB)?vault(mint,200000000000n):mintAcc()),getLatestBlockhash:async()=>({blockhash:hash,lastValidBlockHeight:42})};
const params=(buy)=>({pool:pool.toBase58(),inputMint:buy?WSOL:mint.toBase58(),outputMint:buy?mint.toBase58():WSOL,amount:'1000000',owner:owner.toBase58(),slippageBps:500});
test('native CPMM builds exact-in buy and sell, validates account order, fees, and minimum; wrong pair refused',async()=>{
  for(const buy of [true,false]){
    const p=params(buy),order=await buildRaydiumOrder(conn,p,100000),tx=VersionedTransaction.deserialize(Buffer.from(order.transaction,'base64'));
    const ctx={...p,maxOverheadLamports:'3000000',directPool:p.pool,directKind:'raydium',directAccounts:order.directAccounts,tokenProgram:TOKEN_PROGRAM_ID.toBase58()};
    const min=checkOrder(order,ctx);
    assert.ok(min>0n);assert.ok(Buffer.from(order.transaction,'base64').length<=1232);
    assert.ok(inspectInstructions(tx,tx.message.getAccountKeys(),{...ctx,minOut:String(min)}).wsol);
    assert.throws(()=>inspectInstructions(tx,tx.message.getAccountKeys(),{...ctx,minOut:String(min+1n)}),/mismatch/);
  }
  await assert.rejects(raydiumQuote(conn,{...params(true),outputMint:pk().toBase58()}),/mismatch/);
});
test('Jupiter Build serializes a v0 unsigned exact-in transaction and rejects unsupported tip instructions',async()=>{
 const data={transactionVersion:0,swapMode:'ExactIn',inputMint:WSOL,outputMint:mint.toBase58(),inAmount:'1000',outAmount:'10000',otherAmountThreshold:'9500',slippageBps:500,setupInstructions:[],otherInstructions:[],swapInstruction:{programId:JUP,accounts:[{pubkey:owner.toBase58(),isSigner:true,isWritable:true}],data:'AAAA'},blockhashWithMetadata:{blockhash:[...new PublicKey(hash).toBytes()],lastValidBlockHeight:42}};
 const order=await buildOrder({},data,{owner:owner.toBase58(),priorityFeeLamports:100000});
 const tx=VersionedTransaction.deserialize(Buffer.from(order.transaction,'base64'));
 assert.equal(tx.version,0);assert.equal(tx.message.staticAccountKeys[0].toBase58(),owner.toBase58());assert.equal(tx.signatures.length,1);assert.ok(tx.signatures[0].every(x=>x===0));
 await assert.rejects(buildOrder({},{...data,tipInstruction:{}},{owner:owner.toBase58(),priorityFeeLamports:1}),/Unsupported/);
});

import {Keypair,PublicKey,Transaction} from '@solana/web3.js';
import {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,createCloseAccountInstruction} from '@solana/spl-token';
import {SwapExecutor} from '../src/execution.mjs';
if(process.env.PULSE_CLEANUP_AUTH!=='CLOSE_EMPTY_TEST_ACCOUNTS')throw Error('Authorization missing');
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const raw=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64,'base64');let bytes;try{bytes=Uint8Array.from(JSON.parse(raw.toString()))}catch{bytes=Uint8Array.from(raw)}
const signer=bytes.length===64?Keypair.fromSecretKey(Uint8Array.from(bytes)):Keypair.fromSeed(Uint8Array.from(bytes));raw.fill(0);bytes.fill(0);
if(signer.publicKey.toBase58()!==owner)throw Error('Signer mismatch');
const conn=new SwapExecutor(process.env.RPC_URL,'').conn,accounts=[];let gross=85000000n,recovered=0,closed=0;
for(const program of [TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID]){
 const r=await conn.getParsedTokenAccountsByOwner(signer.publicKey,{programId:program},'finalized');
 for(const a of r.value){const info=a.account.data.parsed.info;
  if(info.owner!==owner||info.tokenAmount.amount!=='0'||info.closeAuthority&&info.closeAuthority!==owner)continue;
  accounts.push({key:a.pubkey,program,lamports:a.account.lamports});
 }
}
for(const sig of ['5DVYWGEmxeAKyCmyvg7dJ9HkZSkdxSt9RXdUcYaG2tMQHuNB1mERozdQPkcu7LF3hjTwwqZwvcXvC5GFVz3d6vTn','3eGwc4wHcUrVj6GQC7jXzsffV1vUkAiAkpHk6JKWXQU6Gk1YDMusoHkHN1RBJH2cJ7hrC4a72mKSbyEtsSu7Rq77']){
 const s=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];if(s&&s.confirmationStatus!=='finalized')throw Error('Prior close unresolved');}
const prior=(await conn.getSignatureStatuses(['3ndhq29EjQJcvcRZhBaZ3nuibmme9xoSyn45say1VLLn31L6jxrSf1WJ6kAfJy9Nvscz7TJw7XjAQtHTN7AedtUs'],{searchTransactionHistory:true})).value[0];
if(prior&&prior.confirmationStatus!=='finalized')throw Error('Prior close unresolved');
console.log('PULSE_PRIOR_CLOSE='+JSON.stringify(prior));
for(const a of accounts){
 const bh=await conn.getLatestBlockhash('confirmed');
 const tx=new Transaction({feePayer:signer.publicKey,blockhash:bh.blockhash,lastValidBlockHeight:bh.lastValidBlockHeight}).add(createCloseAccountInstruction(a.key,signer.publicKey,signer.publicKey,[],a.program));tx.sign(signer);
 const sim=await conn.simulateTransaction(tx);
 if(sim.value.err){console.log('PULSE_CLOSE_SKIP='+JSON.stringify({account:a.key.toBase58(),reason:sim.value.err}));continue}
 if(gross+100000n>120000000n)throw Error('Cap exceeded');gross+=100000n;
 const sig=await conn.sendRawTransaction(tx.serialize(),{skipPreflight:false,maxRetries:2});
 let status=null;
 for(let i=0;i<70;i++){
  status=(await conn.getSignatureStatuses([sig],{searchTransactionHistory:true})).value[0];
  if(status?.confirmationStatus==='finalized')break;
  if(!status&&await conn.getBlockHeight('finalized')>bh.lastValidBlockHeight+2)break;
  await new Promise(r=>setTimeout(r,1000));
 }
 if(!status){console.log('PULSE_CLOSE_EXPIRED='+sig);continue}
 if(status.confirmationStatus!=='finalized'||status.err)throw Error('Close unresolved or failed '+sig);
 recovered+=a.lamports;closed++;console.log('PULSE_CLOSE='+JSON.stringify({signature:sig,account:a.key.toBase58(),rent:a.lamports}));
}
const inventory=[];for(const program of [TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID]){
 const r=await conn.getParsedTokenAccountsByOwner(signer.publicKey,{programId:program},'finalized');
 for(const a of r.value){let i=a.account.data.parsed.info;if(i.tokenAmount.amount!=='0')inventory.push({mint:i.mint,amount:i.tokenAmount.amount})}
}
console.log('PULSE_CLEANUP='+JSON.stringify({closed,rentRecoveredLamports:recovered,conservativeGross: gross.toString(),balance:await conn.getBalance(signer.publicKey,'finalized'),inventory}));
if(inventory.length)throw Error('Nonzero token inventory remains');

'use strict';
/** Real Solana mainnet RPC / Raydium account-read acceptance. No secret, signing, wallet mutation, simulate-send or broadcast. */
const url=process.env.RPC_URL;
const owner='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const cpmm='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const token22='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const cfg='D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2';
const fee='DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8';
if(!url||new URL(url).protocol!=='https:')throw Error('MAINNET_HTTPS_RPC_REQUIRED');
if(process.env.DRY_RUN!=='true'||process.env.JITO_ENABLED!=='false')throw Error('NO_BROADCAST_GUARDS_REQUIRED');
let seq=0;
async function rpc(method,params){
 const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params}),signal:AbortSignal.timeout(15000)});
 const body=await response.json();
 if(!response.ok||body.error)throw Error('MAINNET_RPC_'+method+'_'+response.status+'_'+(body.error?.code||''));
 return body.result;
}
async function main(){
 const [genesis,balance,blockhash,accounts,tokens,rent165,rent82]=await Promise.all([
  rpc('getGenesisHash',[]),
  rpc('getBalance',[owner,{commitment:'confirmed'}]),
  rpc('getLatestBlockhash',[{commitment:'confirmed'}]),
  rpc('getMultipleAccounts',[[cpmm,token22,cfg,fee],{encoding:'base64',commitment:'confirmed'}]),
  rpc('getTokenAccountsByOwner',[owner,{programId:token22},{encoding:'jsonParsed',commitment:'confirmed'}]),
  rpc('getMinimumBalanceForRentExemption',[165,{commitment:'confirmed'}]),
  rpc('getMinimumBalanceForRentExemption',[82,{commitment:'confirmed'}]),
 ]);
 const [cp,tk,config,feeAcct]=accounts.value;
 if(!cp?.executable||!tk?.executable)throw Error('REQUIRED_MAINNET_PROGRAM_NOT_EXECUTABLE');
 if(!config?.data?.[0]||config.owner!==cpmm)throw Error('RAYDIUM_CPMM_FEE_CONFIG_NOT_OWNED_BY_PROGRAM');
 if(!feeAcct||feeAcct.owner!=='11111111111111111111111111111111')throw Error('RAYDIUM_CPMM_FEE_RECEIVER_UNEXPECTED_OWNER');
 const holdings=tokens.value.map(x=>({
  mint:x.account?.data?.parsed?.info?.mint||null,
  rawAmount:x.account?.data?.parsed?.info?.tokenAmount?.amount||'0',
 })).filter(x=>x.mint);
 const result={checkedAtUtc:new Date().toISOString(),genesisHash:genesis,
  mainnetProgram:cpmm,cpmmExecutable:true,token2022Executable:true,
  cpmmConfigAddress:cfg,cpmmConfigOwner:config.owner,
  cpmmConfigDataBytes:Buffer.from(config.data[0],'base64').length,
  cpmmFeeAccount:fee,cpmmFeeAccountOwner:feeAcct.owner,
  wallet:owner,walletLamports:balance.value,
  walletSol:balance.value/1e9,
  token2022AccountCount:holdings.length,
  token2022NonzeroMintCount:holdings.filter(x=>BigInt(x.rawAmount)>0n).length,
  positiveHeldMints:holdings.filter(x=>BigInt(x.rawAmount)>0n).map(x=>x.mint).slice(0,12),
  token2022AccountDetails:holdings.slice(0,12),
  rentLamports:{splAccount165:rent165,mint82:rent82},
  recentMainnetBlockhash:!!blockhash?.value?.blockhash,
  noSigner:true,noSimulationBroadcast:true,noPoolCreation:true,
 };
 console.log('SLT_TOKEN22_LIVE_MAINNET_READ_ONLY_EVIDENCE='+JSON.stringify(result));
 if(!result.recentMainnetBlockhash)throw Error('MAINNET_BLOCKHASH_NOT_AVAILABLE');
 console.log('SLT_TOKEN22_LIVE_MAINNET_CONFIG_AND_WALLET_PRECHECK_PASS_NO_BROADCAST');
}
main().catch(e=>{console.error('SLT_TOKEN22_MAINNET_READONLY_FAILED='+String(e.stack||e).slice(0,1200));process.exitCode=1});

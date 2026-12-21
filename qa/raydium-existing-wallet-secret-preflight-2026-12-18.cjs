'use strict';
// Read-only wallet check. Refreshed after Pulse RPC submission attempt. Never log, upload, sign with, or broadcast signer bytes.
const assert=require('node:assert/strict');
const expected='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs';
const alpha='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes){let n=BigInt('0x'+Buffer.from(bytes).toString('hex'));let out='';while(n){out=alpha[Number(n%58n)]+out;n/=58n}for(const c of bytes){if(c!==0)break;out='1'+out}return out}
const data=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
assert.equal(data.length,64,'EXISTING_SIGNER_SECRET_NOT_AVAILABLE_OR_INVALID_SIZE');
const pub=b58(data.subarray(32));data.fill(0);delete process.env.SOLBOT_TEST_KEYPAIR_B64;
assert.equal(pub,expected,'WRONG_EXISTING_GITHUB_QA_SIGNER');
const raw=process.env.RPC_URL||'';assert(raw,'RPC_URL_2_SECRET_MISSING');
const parsed=new URL(raw);assert.equal(parsed.protocol,'https:');
assert.equal(parsed.hostname,'mainnet.helius-rpc.com','HELIUS_MAINNET_REQUIRED');
async function rpc(method,params){const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),11000);
try{const res=await fetch(raw,{method:'POST',headers:{'content-type':'application/json'},
body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:controller.signal});
const j=await res.json();if(!res.ok||j.error)throw Error(method+'_RPC_FAIL_'+res.status+'_CODE_'+(j.error?.code||'none'));return j.result;
}finally{clearTimeout(timer)}}
(async()=>{const [bal,slot,last]=await Promise.all([
rpc('getBalance',[pub,{commitment:'finalized'}]),rpc('getSlot',[{commitment:'confirmed'}]),
rpc('getSignaturesForAddress',[pub,{limit:10,commitment:'finalized'}])
]);const result={wallet:pub,rpcProvider:'Helius',rpcWorking:true,
balanceLamports:bal.value,balanceSol:bal.value/1e9,slot:slot,
latestWalletSignature:last[0]?.signature||null,recentFinalizedSignatures:last.map(x=>({signature:x.signature,slot:x.slot,blockTime:x.blockTime,err:x.err})),secretPresent:true,secretRevealed:false,
transactionsBroadcast:0,readyForSmallCappedTest:bal.value>=65000000};
console.log('RAYDIUM_EXISTING_WALLET_READONLY_PREFLIGHT='+JSON.stringify(result));
if(process.env.GITHUB_STEP_SUMMARY){
require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY,
'### Existing funded GitHub QA wallet preflight\n\nWallet '+pub+', SOL balance '+(bal.value/1e9).toFixed(6)+', Helius RPC responsive, no transactions. QA source only.\n')}
if(!result.readyForSmallCappedTest)process.exitCode=2;
})().catch(e=>{console.error('RAYDIUM_EXISTING_WALLET_PREFLIGHT_FAILED='+String(e.message||e).replace(/https?:\/\/\S+/gi,'[RPC_URL]'));process.exitCode=2});

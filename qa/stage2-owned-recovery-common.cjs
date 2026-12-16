'use strict';
// Isolated real-mainnet QA: all signing keys derive from the existing funded
// GitHub test signer. Only platform-generated test wallets are eligible
// for the 12-hour sweep to the explicitly configured platform payee.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createRequire}=require('node:module');
const root=path.join(process.cwd(),'bot');
const req=createRequire(path.join(root,'src/package.json'));
const {Connection,Keypair,PublicKey,Transaction,SystemProgram}=req('@solana/web3.js');
const bs58=req('bs58');
function ensure(ok,msg){if(!ok)throw Error(msg);}
ensure(['FUNDED_OWNED_WALLETS_RETURN_TO_SOURCE',
 'RECOVER_EXISTING_FUNDED_WALLETS_TO_PAYEE'].includes(process.env.STAGE2_QA_APPROVED),
 'STAGE2_EXPLICIT_REAL_SOL_TEST_APPROVAL_REQUIRED');
ensure(process.env.CI==='true'&&process.env.DRY_RUN==='false'&&
 process.env.NODE_ENV==='test','STAGE2_BOUNDED_TEST_ENV_REQUIRED');
const endpoint=process.env.RPC_URL||'';
ensure(endpoint&&new URL(endpoint).hostname==='mainnet.helius-rpc.com',
 'STAGE2_HELIUS_MAINNET_REQUIRED');
const keyMaterial=Buffer.from(process.env.SOLBOT_TEST_KEYPAIR_B64||'','base64');
ensure(keyMaterial.length===64,'STAGE2_TEST_SOURCE_SIGNER_UNAVAILABLE');
const owner=Keypair.fromSecretKey(new Uint8Array(keyMaterial));
ensure(owner.publicKey.toBase58()==='DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs',
 'STAGE2_UNEXPECTED_SOURCE_WALLET');
const derive=name=>Keypair.fromSeed(crypto.createHash('sha256')
 .update('solbot-stage2-explicit-owned-funds-2026-12-16-')
 .update(name).update(keyMaterial).digest());
const generated={admin:derive('generated-admin'),trading:derive('generated-trading'),
 holder:derive('generated-holder')};
const imported=derive('test-external-imported');
process.env.SESSION_ENCRYPTION_KEY=crypto.createHash('sha256').update('stage2-qa-key').update(keyMaterial).digest('hex');
process.env.CRON_SECRET=crypto.createHash('sha256').update('stage2-qa-cron').update(keyMaterial).digest('hex');
process.env.SESSION_AUTH_SECRET=crypto.createHash('sha256').update('stage2-qa-auth').update(keyMaterial).digest('hex');
keyMaterial.fill(0);
delete process.env.SOLBOT_TEST_KEYPAIR_B64;
const base='/tmp/solbot-real-sol-recovery-qa';
const SID='stage2_qa_owned_wallets_1216';
const USER='stage2_test_user';
for(const [k,v] of Object.entries({
 SESSION_DIR:path.join(base,'sessions'),
 RECOVERY_DIR:path.join(base,'recovery'),
 CUSTODY_JOURNAL_DIR:path.join(base,'custody'),
 TRADE_JOURNAL_DIR:path.join(base,'trades'),
 // The real fee ledger intentionally rejects /tmp outside a Jest process.
 // Keep this QA-only journal on an ordinary absolute runner path.
 LAP_TRADE_FEE_JOURNAL_DIR:path.join(require('node:os').homedir(),'.stage2-real-sol-qa','lap-fees'),
 SPOT_TRADE_FEE_JOURNAL_DIR:path.join(base,'spot-fees'),
 JUPITER_SPOT_PERSISTENT_JOURNAL_DIR:path.join(base,'spot-operations'),
 PLATFORM_FEE_WALLET:'5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s',
 PLATFORM_RECOVERY_PAYEE_WALLET:'5bVGpohGj5YPq783rV21eQrN43VHPUYiBB2A5898uX1s',
 AUTO_SWEEP_ENABLED:'true',
 RECOVERY_CUSTODY_TRANSFERS_ENABLED:'true',
 RECOVERY_MONITOR_ENABLED:'false'
}))process.env[k]=v;
process.env.TS_NODE_PROJECT=path.join(root,'src/tsconfig.json');
req('ts-node/register/transpile-only');
const Module=require('node:module'),originalResolve=Module._resolveFilename;
Module._resolveFilename=function(id,parent,isMain,opts){
 return originalResolve.call(this,id.startsWith('@/')?path.join(root,id.slice(2)):id,parent,isMain,opts);
};
const connection=new Connection(endpoint,'confirmed');
const evidence='/tmp/solbot-stage2-owned-qa-receipts';
fs.mkdirSync(evidence,{recursive:true,mode:0o700});
function record(label,data){
 console.log(label+'='+JSON.stringify(data));
 fs.writeFileSync(path.join(evidence,label.toLowerCase()+'.json'),
  JSON.stringify(data,null,2),{mode:0o600});
}
async function balance(key){
 return connection.getBalance(key.publicKey,'finalized');
}
async function finalized(signature){
 const tx=await connection.getParsedTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
 ensure(tx&&tx.meta?.err===null&&tx.transaction.signatures[0]===signature,
   'STAGE2_SIGNATURE_NOT_FINALIZED_'+signature);
 return tx;
}
function callRoute(route){
 const {NextRequest}=req('next/server');
 return new NextRequest('http://localhost:3000'+route,{
  method:'POST',headers:{authorization:'Bearer '+process.env.CRON_SECRET}
 });
}
module.exports={fs,path,root,req,Connection,Keypair,PublicKey,Transaction,SystemProgram,
 bs58,ensure,owner,generated,imported,base,SID,USER,connection,evidence,record,balance,finalized,callRoute};

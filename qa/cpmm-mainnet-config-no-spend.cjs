'use strict';
// Current mainnet Raydium CPMM config and price-of-create read only.
// No wallet secret, transaction signing, transaction broadcast, or SOL spent.
const path=require('node:path'),{createRequire}=require('node:module');
const req=createRequire(path.join(process.cwd(),'bot/src/package.json'));
process.env.TS_NODE_PROJECT=path.join(process.cwd(),'bot/src/tsconfig.json');
req('ts-node/register/transpile-only');
const {Connection,Keypair}=req('@solana/web3.js');
const {Raydium,CREATE_CPMM_POOL_PROGRAM,CREATE_CPMM_POOL_FEE_ACC}=req('@raydium-io/raydium-sdk-v2');
const {launchPlatformFeeLamports}=require(path.join(process.cwd(),'bot/src/launch/launchPricing.ts'));
(async()=>{
 const connection=new Connection(process.env.RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
 const sdk=await Raydium.load({
   owner:Keypair.generate(),connection,cluster:'mainnet',
   disableFeatureCheck:true,disableLoadToken:true,blockhashCommitment:'confirmed'
 });
 const configs=await sdk.api.getCpmmConfigs();
 const config=configs.find(c=>Number(c.index)===0);
 if(!config)throw Error('MAINNET_CPMM_CONFIG_0_UNAVAILABLE');
 const [program,fee,configInfo,balance]=await Promise.all([
  connection.getAccountInfo(CREATE_CPMM_POOL_PROGRAM,'confirmed'),
  connection.getAccountInfo(CREATE_CPMM_POOL_FEE_ACC,'confirmed'),
  connection.getAccountInfo(new (req('@solana/web3.js').PublicKey)(config.id),'confirmed'),
  connection.getBalance(new (req('@solana/web3.js').PublicKey)(
   'DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs'),'confirmed')
 ]);
 const data={
   program:CREATE_CPMM_POOL_PROGRAM.toBase58(),
   programExecutable:!!program?.executable,
   feeReceiver:CREATE_CPMM_POOL_FEE_ACC.toBase58(),feeReceiverExists:!!fee,
   configId:config.id,configIndex:Number(config.index),
   configExists:!!configInfo,configOwner:configInfo?.owner.toBase58(),
   protocolCreateFeeLamports:String(config.createPoolFee),
   platformCreateFeeLamports:launchPlatformFeeLamports('raydium-cpmm'),
   testWalletBalanceLamports:balance,
   protocolFeeReceiver:CREATE_CPMM_POOL_FEE_ACC.toBase58(),
   noBroadcast:true
 };
 console.log('CPMM_REAL_MAINNET_POOL_COST_AND_CLONE_CONFIG='+JSON.stringify(data));
 if(!data.programExecutable||!data.configExists||!data.feeReceiverExists)
  throw Error('RAYDIUM_CPMM_MAINNET_CONFIG_ACCOUNT_MISSING');
})().catch(e=>{console.error('CPMM_READONLY_MAINNET_DISCOVERY_FAILED='+String(e.stack||e).slice(0,1800));process.exitCode=1});

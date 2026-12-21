import {Connection,PublicKey} from '@solana/web3.js';
const c=new Connection(process.env.RPC_URL,'confirmed'),p=new PublicKey('DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs');
console.log('WALLET_BALANCE='+await c.getBalance(p,'finalized'));
console.log('RECENT='+JSON.stringify(await c.getSignaturesForAddress(p,{limit:10},'finalized')));

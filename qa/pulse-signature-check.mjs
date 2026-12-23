import {Connection} from '@solana/web3.js';
const c=new Connection(process.env.RPC_URL,'confirmed');
console.log('EXACT_STATUS='+JSON.stringify((await c.getSignatureStatuses(['3a1pmJLhhodzFJi4wc413cZNx33NpVQbn6ftp6GKpKtQnVi5sNLeWZXQqX6xNp66u9KxL7kLH3rJrFr5jDBhCMfi','5CWatYeKFD9DEsN5WcNq7oqMD9oXD9RaDjdZdLVH5DV3AXf4Wqy3sSWyqnaeXpQYnF64CQGfXED95sry7nQKZ8ZJ'],{searchTransactionHistory:true})).value));
process.exit(0);

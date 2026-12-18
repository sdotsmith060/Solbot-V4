'use strict';
const check=(x,m)=>{if(!x)throw Error(m)};
function sellFloor(q){q=BigInt(q);check(q>0n&&q<=(1n<<64n)-1n,'INVALID_EXIT_QUOTE');return (q*9900n+9999n)/10000n}
function priorityLamports(rate,units){rate=BigInt(rate);units=BigInt(units);check(rate>=0n&&units>0n,'INVALID_FEE_SCENARIO');return (rate*units+999999n)/1000000n}
function paperNet(proceeds,budget,fees){proceeds=BigInt(proceeds);budget=BigInt(budget);fees=BigInt(fees);check(proceeds>=0n&&budget>0n&&fees>=0n,'INVALID_PAPER_COST');return proceeds-budget-fees}
module.exports={sellFloor,priorityLamports,paperNet};

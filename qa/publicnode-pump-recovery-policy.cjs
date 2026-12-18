'use strict';
// QA-only recovery policy: never expand the signed trade's economic bounds.
const EXACT_TOKEN_BUYS=new Set(['66063d1201daebea','b817ee6167c5d33d','07051dc4f5176550']);
function readBounds(data){
 data=Buffer.from(data);
 const tag=data.subarray(0,8).toString('hex');
 if(data.length<24||!EXACT_TOKEN_BUYS.has(tag))throw Error('RECOVERY_UNSUPPORTED_TRADE');
 const tokens=data.readBigUInt64LE(8),cap=data.readBigUInt64LE(16);
 if(tokens<=0n||cap<=0n)throw Error('RECOVERY_INVALID_BOUNDS');
 return {tag,tokens:tokens.toString(),cap:cap.toString()};
}
function sameBounds(a,b){
 if(!a||!b||a.tag!==b.tag||a.tokens!==b.tokens||a.cap!==b.cap)throw Error('RECOVERY_CHANGED_BOUNDS');
}
function checkQuote(bounds,quote){
 const value=BigInt(quote);
 if(value<=0n)throw Error('RECOVERY_INVALID_QUOTE');
 if(value>BigInt(bounds.cap))throw Error('RECOVERY_PRICE_CAP_EXCEEDED');
}
function rejectionType(sim){
 if(sim?.ok)return 'passed';
 if(!sim||sim.slot==null)return 'unavailable';
 const code=sim.error?.InstructionError?.[1]?.Custom;
 if(code===6002&&sim.anchorErrors?.some(x=>x.number===6002&&x.code==='TooMuchSolRequired'))return 'price_cap';
 if(code===6042&&sim.anchorErrors?.some(x=>x.number===6042&&x.code==='BuySlippageBelowMinTokensOut'))return 'min_output';
 if(code===2006&&sim.anchorErrors?.some(x=>x.number===2006&&x.account==='creator_vault'&&x.code==='ConstraintSeeds'))return 'creator_change';
 return 'other';
}
function recoveryTrigger(processed,confirmed){
 const types=[rejectionType(processed),rejectionType(confirmed)];
 if(types.includes('other'))return null;
 if(types.includes('creator_change'))return 'creator_change';
 if(types.includes('min_output'))return 'min_output';
 if(types.includes('price_cap'))return 'price_cap';
 return null;
}
async function refreshWithBackup(primary,backup,onError){
 try{return await primary()}catch(e){onError('primary',e)}
 try{return await backup()}catch(e){onError('backup',e)}
 return null;
}
module.exports={readBounds,sameBounds,checkQuote,rejectionType,recoveryTrigger,refreshWithBackup};

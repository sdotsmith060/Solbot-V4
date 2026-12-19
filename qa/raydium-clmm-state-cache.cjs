'use strict';
const assert=(ok,why)=>{if(!ok)throw Error(why)};
class LiveState {
  constructor(keys){this.keys=new Set(keys);this.baseline=null;this.writes=new Map()}
  write(a){
    if(!this.keys.has(a.account))return;
    const old=this.writes.get(a.account);
    if(!old||a.slot>old.slot||a.slot===old.slot&&BigInt(a.writeVersion)>BigInt(old.writeVersion))this.writes.set(a.account,a);
  }
  seed(slot,values){assert(Number.isSafeInteger(slot)&&slot>0&&values.length===this.keys.size,'BASELINE_SCHEMA');this.baseline={slot,accounts:new Map([...this.keys].map((k,i)=>[k,values[i]]))}}
  read(key,e){
    assert(this.baseline&&this.baseline.slot<e.slot,'BASELINE_NOT_BEFORE_SIGNAL');
    assert(this.keys.has(key),'UNCACHED_ACCOUNT');
    const a=this.writes.get(key),required=e.writable.includes(key);
    if(required)assert(a&&a.slot===e.slot&&a.signature===e.signature&&a.bank!=null&&a.bank===e.bank,'MISSING_OR_SUPERSEDED_EXACT_WRITE');
    if(!a||a.slot<=this.baseline.slot){assert(!required,'REQUIRED_WRITE_BEFORE_BASELINE');return this.baseline.accounts.get(key)}
    assert(a.slot<=e.slot,'FUTURE_STATE');
    if(a.slot===e.slot)assert(a.signature===e.signature&&a.bank!=null&&a.bank===e.bank,'SAME_SLOT_CONFLICT');
    return a.lamports===0?null:{owner:a.owner,lamports:a.lamports,executable:a.executable,data:a.data,rentEpoch:a.rentEpoch||0};
  }
}
module.exports={LiveState};

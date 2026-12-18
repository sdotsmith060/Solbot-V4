import importlib.util,pathlib
p=pathlib.Path(__file__).with_name("publicnode-first-buyer-audit.py");s=importlib.util.spec_from_file_location("a",p);a=importlib.util.module_from_spec(s);s.loader.exec_module(a)
def b58(b):
 n=int.from_bytes(b,'big');out=""
 while n:n,r=divmod(n,58);out=a.A[r]+out
 return '1'*(len(b)-len(b.lstrip(b'\0')))+out
def tx(sig,kind,err=None,inner=False):
 keys=["g","mint","curve","x","x","curve","x","x","x","x","curve",a.PUMP]
 idx=list(range(11))
 if kind=="create_v2":idx[0]=1;idx[2]=2
 ix={"programIdIndex":11,"accounts":idx,"data":b58(a.disc(kind))}
 return {"transaction":{"signatures":[sig],"message":{"accountKeys":keys,"instructions":[] if inner else [ix]}},"meta":{"err":err,"innerInstructions":[{"instructions":[ix]}] if inner else []}}
sample={"mint":"mint","curve":"curve","launchSignature":"create","launchSlot":7,"firstObservedBuy":{"signature":"later","slot":7,"index":3}}
blocks={7:{"blockhash":"hash","transactions":[tx("create","create_v2"),tx("failed","buy_v3",{"err":1}),tx("earlier","buy_v3",inner=True),tx("later","buy_v3")]}}
r=a.audit(sample,blocks);assert r["status"]=="VERIFIED" and r["firstFinalizedDirectBuy"]["signature"]=="earlier" and not r["streamFirstIsLedgerFirst"]
assert a.audit(sample,{})["status"]=="UNVERIFIED"
print("PASS finalized ordering includes inner buys, ignores failures, detects earlier buyer and disallows missing blocks")

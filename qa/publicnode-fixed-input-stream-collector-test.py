"""Offline proof extraction tests; never connects or signs."""
import os, importlib.util, pathlib
os.environ.setdefault("PUBLICNODE_TOKEN","mocktoken")
spec=importlib.util.spec_from_file_location("collector",pathlib.Path(__file__).with_name("publicnode-fixed-input-stream-collector.py"))
c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
def decode(s):
    n=0
    for v in s:n=n*58+c.alphabet.index(v)
    return b"\0"*(len(s)-len(s.lstrip("1")))+n.to_bytes((n.bit_length()+7)//8,"big")
def raw_event(kind,valid=True,proof=True):
    keys=[bytes([i+1])*32 for i in range(28)]
    p=27;keys[p]=decode(c.PROGRAM)
    if kind=="launch":m,w,curve,ata,token=0,5,2,3,7;tag=c.disc("create_v2");accounts=list(range(16))
    else:m,w,curve,ata,token=1,13,10,11,3;tag=c.disc("buy_v2");accounts=list(range(27));keys[2]=decode(c.SOL)
    program="TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";keys[token]=decode(program)
    f=c.field
    ix=f(1,p)+f(2,bytes(accounts))+f(3,tag)
    header=f(1,14)
    msg=f(1,header)+b"".join(f(2,k) for k in keys)+f(4,ix)
    owner=c.b58(keys[curve]) if valid else c.b58(keys[w])
    amount=f(2,6)+f(3,"123")
    balance=f(1,ata)+f(2,c.b58(keys[m]))+f(3,amount)+f(4,owner)+f(5,program)
    meta=f(8,balance) if proof else b""
    info=f(1,b"x"*64)+f(3,f(2,msg))+f(4,meta)
    return f(4,f(1,info)+f(2,100)+f(3,7))
for kind in ("launch","buy"):
    event=c.extract(raw_event(kind))[0]
    assert event["kind"]==kind and event["mint_proof"]["decimals"]==6 and event["mint_proof"]["curve"]==event["curve"] and event["mint_proof"]["balance_amount"]=="123"
    assert c.extract(raw_event(kind,valid=False))[0]["mint_proof"] is None
    assert c.extract(raw_event(kind,proof=False))[0]["mint_proof"] is None
    print("PASS",kind,"proof extracted from source token balance; incomplete/wrong proof remains in sample")

for kind in ("launch","buy"):
    lazy=c.extract(raw_event(kind),include_proof=False)[0]
    assert "mint_proof" not in lazy and c.mint_proof(*lazy.pop("_proof_args"))==c.extract(raw_event(kind))[0]["mint_proof"]
print("PASS mint proof deferred until after sample selection")
w=c.Watermark();w.update(100,1000)
assert w.observe(87,1001)==(13,False)
assert w.observe(86,1002)==(14,False)
assert w.observe(85,1003)==(15,True)
w.reset();assert w.observe(100,1004)==(0,False)
assert w.observe(74,1005)==(26,True)
assert w.observe(1,8000)==(None,False)
print("PASS repeated or severe lag requests reconnect; stale watermark cannot trigger reconnect")
stamp=c.parse(c.field(11,c.field(1,1700000000)+c.field(2,125000000)))
assert c.created_at_ms(stamp)==1700000000125
assert c.created_at_ms({}) is None
print("PASS optional server creation timestamp reported without assuming availability")

cadence=c.CohortSpacing(3.0)
assert cadence.take("launch",100.0)
assert cadence.take("buy",100.1) # launch cannot suppress independent buy cohort
assert not cadence.take("launch",102.9)
assert not cadence.take("buy",102.9)
assert cadence.take("launch",103.0) and cadence.take("buy",103.2)
print("PASS independent cohort sampling; same cadence and no launch/buy interference")
a={"curve":"curve","slot":100,"bank_id":7,"stream_epoch":2,"signature":"first","write_version":8}
b=dict(a,signature="second",write_version=9)
assert c.newer_same_bank(a,b)
for field,value in (("curve","other"),("slot",101),("bank_id",8),("bank_id",None),("stream_epoch",3),("signature","first"),("write_version",8),("write_version",7)):
    assert not c.newer_same_bank(a,dict(b,**{field:value})),(field,value)
assert not c.newer_same_bank(dict(a,bank_id=None),dict(b,bank_id=None))
print("PASS newer account write candidate restricted to same known bank and monotonically higher version")

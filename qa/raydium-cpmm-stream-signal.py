"""QA read-only CPMM transaction + correlated pool-state stream. No signer."""
import argparse, asyncio, base64, collections, hashlib, importlib.util, json, os, pathlib, time
from raydium_cpmm_shadow_race_feed import parse_frame, CPMM, SPL, SOL
from raydium_cpmm_live_race_tracker import RaceTracker
ROOT=pathlib.Path(__file__).resolve().parent
POOL_TAG=hashlib.sha256(b"account:PoolState").digest()[:8]
CONFIG_TAG=hashlib.sha256(b"account:AmmConfig").digest()[:8]
WAIT_NS=100_000_000
def emit(kind,**v): print(json.dumps({"kind":kind,**v},separators=(",",":")),flush=True)
def account_filter(p,label,tag):
    return p.field(1,p.field(1,label)+p.field(2,p.field(3,CPMM)+p.field(4,p.field(1,p.field(2,tag)))+p.field(5,1)))
def account_event(d,p,received,epoch):
    u=p.parse(p.one(d,2)); a=p.parse(p.one(u,1))
    k=p.one(a,1); owner=p.one(a,3); sig=p.one(a,8); data=p.one(a,6)
    if len(k)!=32 or owner!=p.b58decode(CPMM) or len(sig)!=64 or p.one(u,3,0) or p.one(a,4,0):return None
    if not data.startswith((POOL_TAG,CONFIG_TAG)):return None
    slot=p.one(u,2,0);version=p.one(a,7,0)
    if not isinstance(slot,int) or slot<=0 or not isinstance(version,int) or version<=0:return None
    return {"account":p.b58(k),"signature":p.b58(sig),"slot":slot,"bank":p.one(u,4,None),"writeVersion":str(version),
      "owner":CPMM,"lamports":p.one(a,2,0),"executable":False,"data":[base64.b64encode(data).decode(),"base64"],
      "receivedNs":str(received),"epoch":epoch,"config":data.startswith(CONFIG_TAG)}
def proof(raw,p,e):
    """Require exactly one post balance for each vault in this exact transaction."""
    d=p.parse(raw);u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));meta=p.parse(p.one(info,4))
    msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    out=[]
    for addr,mint in [(e["solVault"],SOL),(e["baseVault"],e["mint"])]:
        matches=[]
        for item in meta.get(8,[]):
            b=p.parse(item);idx=p.one(b,1,0)
            if not isinstance(idx,int) or idx>=len(keys) or p.b58(keys[idx])!=addr:continue
            if p.one(b,2).decode()!=mint or p.one(b,5).decode()!=SPL:continue
            am=p.parse(p.one(b,3)); dec=p.one(am,2,0); value=p.one(am,3).decode(); owner=p.one(b,4).decode()
            if not isinstance(dec,int) or not 0<=dec<=18 or not value.isdecimal() or int(value)>2**64-1:continue
            matches.append({"vault":addr,"mint":mint,"owner":owner,"program":SPL,"amount":value,"decimals":dec})
        if len(matches)!=1:return None
        out.append(matches[0])
    return out
def exact_key(e):return (e["pool"],e["signature"],e["slot"],e["epoch"])
def write_key(a):return (a["account"],a["signature"],a["slot"],a["epoch"])
def relation(e,a,newest):
    if not a:return "MISSING_POOL_WRITE"
    if exact_key(e)!=write_key(a):return "WRITE_MISMATCH"
    if e["bank"] is None or a["bank"] is None:return "BANK_ID_UNAVAILABLE"
    if e["bank"]!=a["bank"]:return "BANK_MISMATCH"
    if not newest or write_key(newest)!=write_key(a) or newest["writeVersion"]!=a["writeVersion"]:return "SUPERSEDED_POOL_WRITE"
    if not e.get("vaultProof"):return "MISSING_VAULT_PROOF"
    return "EXACT"
async def main(seconds):
    import grpc
    spec=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py")
    p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds;counts=collections.Counter();seen=set();epoch=0
    selected={"LAUNCH":0,"BUY":0};MAX={"LAUNCH":12,"BUY":6}
    writes=collections.OrderedDict();latest=collections.OrderedDict();pending={};racer=RaceTracker()
    def report(e,a=None,why=None):
        status=why or relation(e,a,latest.get(e["pool"]))
        counts[e["kind"]+"_"+status]+=1
        emit("SIGNAL",signal=e,state=a if status=="EXACT" else None,status=status)
    def flush(now,all_pending=False,why=None):
        for k,(e,expiry) in list(pending.items()):
            if all_pending or now>=expiry:
                pending.pop(k);report(e,why=why)
    def cache(d,k,v):
        d[k]=v;d.move_to_end(k)
        while len(d)>6000:d.popitem(last=False)
    while time.monotonic()<deadline and epoch<3:
        epoch+=1;writes.clear();latest.clear()
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
             metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(.1,deadline-time.monotonic()))
            try:
                await call.write(p.sub(CPMM)+account_filter(p,"pools",POOL_TAG)+account_filter(p,"configs",CONFIG_TAG))
                emit("SUBSCRIBED",epoch=epoch,monotonicNs=str(time.monotonic_ns()))
                # A short periodic flush continues even when no messages arrive.
                async def periodic():
                    while True:
                        await asyncio.sleep(.02);flush(time.monotonic_ns())
                tick=asyncio.create_task(periodic())
                try:
                    async for raw in call:
                        received=time.monotonic_ns()
                        if time.monotonic()>=deadline:break
                        try:
                            d=p.parse(raw)
                            if 6 in d:
                                await call.write(p.field(9,p.field(1,1)));continue
                            if 2 in d:
                                a=account_event(d,p,received,epoch)
                                if not a:continue
                                if a["config"]:
                                    counts["config_writes"]+=1;emit("CONFIG_WRITE",account=a["account"]);continue
                                counts["pool_writes"]+=1
                                cache(writes,write_key(a),a)
                                prev=latest.get(a["account"])
                                if not prev or (a["slot"],int(a["writeVersion"]))>=(prev["slot"],int(prev["writeVersion"])):cache(latest,a["account"],a)
                                k=write_key(a)
                                if k in pending:
                                    e,_=pending.pop(k);report(e,a)
                                continue
                            typ,events=parse_frame(raw,p)
                            counts[typ]+=1
                            if not events:continue
                            u=p.parse(p.one(d,4))
                            for e in events:
                                e.update(receivedNs=str(received),epoch=epoch,bank=p.one(u,3,None))
                                racer.observe(e)
                                k=(e["kind"],e["pool"],e["signature"])
                                if k in seen:continue
                                seen.add(k);counts[e["kind"]]+=1
                                if selected[e["kind"]]>=MAX[e["kind"]]:continue
                                if e["kind"]=="BUY" and not e["payerIsSigner"]:continue
                                selected[e["kind"]]+=1
                                e["vaultProof"]=proof(raw,p,e)
                                e["slot"]=e.get("creationSlot",e.get("slot"))
                                k=exact_key(e);a=writes.get(k)
                                if a:report(e,a)
                                else:pending[k]=(e,received+WAIT_NS)
                        except (ValueError,TypeError,IndexError,KeyError,AttributeError,UnicodeError):counts["malformed"]+=1
                finally:
                    tick.cancel()
                    try:await tick
                    except asyncio.CancelledError:pass
            except grpc.aio.AioRpcError as err:
                if time.monotonic()<deadline-.2:counts["grpc_"+err.code().name]+=1
            finally:
                flush(time.monotonic_ns(),True,"STREAM_ENDED_BEFORE_MATCH");call.cancel()
        if time.monotonic()<deadline:await asyncio.sleep(.25)
    emit("RACE_SUMMARY",**racer.summarize(epoch,time.monotonic_ns()))
    emit("FEED_SUMMARY",counts=dict(counts),selected=selected,streamEpochs=epoch,elapsedSeconds=round(time.monotonic()-start,3))
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("--seconds",type=int,default=300);args=a.parse_args()
    asyncio.run(main(min(300,max(3,args.seconds))))

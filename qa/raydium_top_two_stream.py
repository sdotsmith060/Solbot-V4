"""A single multivenue subscription, including exact CPMM pool/config writes.
No wallet or RPC mutation. Selection caps never hide observed creation counts."""
import argparse, asyncio, collections, importlib.util, json, os, time
from raydium_all_market_scan import *
# Existing module name contains hyphens; load the exact file explicitly.
_spec=importlib.util.spec_from_file_location("locked_cpmm_stream_signal",ROOT/"raydium-cpmm-stream-signal.py")
_locked=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(_locked)
account_filter,account_event,proof,relation,exact_key,write_key,POOL_TAG,CONFIG_TAG=(
    getattr(_locked,n) for n in ("account_filter","account_event","proof","relation","exact_key","write_key","POOL_TAG","CONFIG_TAG"))
from raydium_cpmm_shadow_race_feed import parse_frame
def launch_signal(e,p,raw):
    # Same full account identity as the original fast path; include InitializeV2.
    if e["family"]!="CPMM" or e["type"]!="LAUNCH" or not e.get("solPair") or any(x!=SPL for x in e["tokenPrograms"]) or e["variant"]=="initialize_with_permission":return None
    i=e["mints"].index(SOL)
    d=p.parse(raw);u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    signer_count=p.one(p.parse(p.one(msg,1)),1,0)
    signers=[p.b58(k) for k in msg.get(2,[])[:signer_count]]
    if not signers:return None
    return {"kind":"LAUNCH","pool":e["pool"],"mint":e["mint"],"solVault":e["vaults"][i],"baseVault":e["vaults"][1-i],"signature":e["signature"],"slot":e["slot"],"index":e["index"],"creationSlot":e["slot"],"creationSignature":e["signature"],"requestedOpenTime":e.get("requestedOpenTime",0),"creationSignerKeys":signers,"creatorOrPayer":signers[0],"source":"LIVE_PROCESSED","variant":e["variant"]}
async def run(seconds):
    import grpc
    spec=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py");p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds;counts=collections.Counter();selected=collections.Counter();epoch=0
    writes=collections.OrderedDict();latest=collections.OrderedDict();pending={};selected_signals=set();seen=set();launches={};buys=collections.defaultdict(list);control_pools=collections.defaultdict(set);buy_n=0;caps=collections.Counter()
    def cache(d,k,a):
        d[k]=a;d.move_to_end(k)
        while len(d)>6000:d.popitem(last=False)
    def report(e,a=None,why=None):
        status=why or relation(e,a,latest.get(e["pool"]))
        counts["FAST:"+e["kind"]+":"+status]+=1;emit("SIGNAL",signal=e,state=a if status=="EXACT" else None,status=status)
    def flush(now,all_pending=False,why=None):
        for k,(e,expiry) in list(pending.items()):
            if all_pending or now>=expiry:pending.pop(k);report(e,why=why)
    while time.monotonic()<deadline and epoch<3:
        epoch+=1;writes.clear();latest.clear()
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
            call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(.1,deadline-time.monotonic()))
            try:
                await call.write(sub_all(p)+account_filter(p,"cpmm_pools",POOL_TAG)+account_filter(p,"cpmm_configs",CONFIG_TAG));emit("SUBSCRIBED",epoch=epoch,monotonicNs=str(time.monotonic_ns()))
                async def tick():
                    while True:await asyncio.sleep(.02);flush(time.monotonic_ns())
                timer=asyncio.create_task(tick())
                try:
                    async for raw in call:
                        received=time.monotonic_ns()
                        if time.monotonic()>=deadline:break
                        try:
                            d=p.parse(raw)
                            if 6 in d:await call.write(p.field(9,p.field(1,1)));continue
                            if 2 in d:
                                a=account_event(d,p,received,epoch)
                                if not a:continue
                                if a["config"]:counts["FAST:config_writes"]+=1;emit("CONFIG_WRITE",account=a["account"]);continue
                                counts["FAST:pool_writes"]+=1;cache(writes,write_key(a),a);prev=latest.get(a["account"])
                                if not prev or (a["slot"],int(a["writeVersion"]))>=(prev["slot"],int(prev["writeVersion"])):cache(latest,a["account"],a)
                                k=write_key(a)
                                if k in pending:e,_=pending.pop(k);report(e,a)
                                continue
                            typ,evs=live_events(raw,p,received,epoch);counts[typ]+=1
                            for fam in {e["family"] for e in evs}:counts[fam+":TX"]+=1
                            if not evs:continue
                            u=p.parse(p.one(d,4));bank=p.one(u,3,None)
                            sigs=[]
                            for e in evs:
                                e["bank"]=bank
                                k=(e["family"],e["type"],e["pool"],e["signature"],e["variant"])
                                if k in seen:continue
                                seen.add(k);f=e["family"];t=e["type"];counts[f+":"+t]+=1;counts[f+":variant:"+e["variant"]]+=1
                                if t=="LAUNCH":
                                    if len(launches)<100:launches[(f,e["pool"],e["signature"])]=e
                                    else:caps["launchFrames"]+=1
                                    emit("ALL_LAUNCH",event=e)
                                    s=launch_signal(e,p,raw)
                                    if s:sigs.append(s)
                                elif t=="SWAP":
                                    if e.get("direction")=="BUY_SOL" and buy_n<15000:
                                        buys[(f,e["pool"])].append(e);buy_n+=1
                                    elif e.get("direction")=="BUY_SOL":caps["buyFrames"]+=1
                                    if e.get("solPair") and e.get("evidence")=="VAULT_DELTA" and all(x==SPL for x in e["tokenPrograms"]) and e["pool"] not in control_pools[f] and len(control_pools[f])<12:
                                        control_pools[f].add(e["pool"]);emit("MARKET_CONTROL",event=e)
                            if any(e["family"]=="CPMM" and e["type"]=="SWAP" for e in evs):
                                _,old=parse_frame(raw,p)
                                for s in old:
                                    if s["kind"]!="BUY" or not s.get("payerIsSigner"):continue
                                    if any(e["family"]=="CPMM" and e["type"]=="SWAP" and e["pool"]==s["pool"] and e.get("direction")=="BUY_SOL" and all(x==SPL for x in e.get("tokenPrograms",[])) for e in evs):sigs.append(s)
                            for e in sigs:
                                e.update(receivedNs=str(received),epoch=epoch,bank=bank)
                                k=(e["kind"],e["pool"],e["signature"])
                                if k in selected_signals:continue
                                max_n=16 if e["kind"]=="LAUNCH" else 24
                                if selected[e["kind"]]>=max_n:caps["fast_"+e["kind"]]+=1;continue
                                selected_signals.add(k);selected[e["kind"]]+=1;e["vaultProof"]=proof(raw,p,e)
                                k=exact_key(e);a=writes.get(k)
                                if a:report(e,a)
                                else:pending[k]=(e,received+100_000_000)
                        except (ValueError,TypeError,IndexError,KeyError,AttributeError,UnicodeError):counts["malformed"]+=1
                finally:
                    timer.cancel()
                    try:await timer
                    except asyncio.CancelledError:pass
            except grpc.aio.AioRpcError as er:
                if time.monotonic()<deadline-.2:counts["grpc_"+er.code().name]+=1
            finally:flush(time.monotonic_ns(),True,"STREAM_ENDED_BEFORE_MATCH");call.cancel()
        if time.monotonic()<deadline:await asyncio.sleep(.25)
    races=[]
    for (f,pool,sig),e in launches.items():
        if not e.get("solPair"):continue
        valid=[];conflicts=0;done=set()
        for b in buys[(f,pool)]:
            if b["epoch"]!=e["epoch"] or b["slot"]<e["slot"] or set(e["mints"])!=set(b["mints"]) or b["slot"]==e["slot"] and (b["bank"]!=e["bank"] or not isinstance(b["index"],int) or not isinstance(e["index"],int) or b["index"]<e["index"]):conflicts+=1;continue
            if b["signature"] in done:continue
            done.add(b["signature"]);valid.append(b)
        valid.sort(key=lambda b:int(b["receiptNs"]))
        races.append({"launch":e,"firstObservedBuy":valid[0] if valid else None,"secondObservedBuy":valid[1] if len(valid)>1 else None,"observedBuyCount":len(valid),"coverageGap":epoch!=e["epoch"] or bool(caps["buyFrames"] or caps["launchFrames"]) or conflicts>0,"actualRankProven":False})
    emit("ALL_RACES",races=races)
    emit("FEED_SUMMARY",counts=dict(counts),selected={"LAUNCH":selected["LAUNCH"],"BUY":selected["BUY"]},streamEpochs=epoch,limits=dict(caps),classicControlPools={f:len(v) for f,v in control_pools.items()},elapsedSeconds=round(time.monotonic()-start,3))
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("--seconds",type=int,default=120);args=a.parse_args()
    asyncio.run(run(min(180,max(5,args.seconds))))

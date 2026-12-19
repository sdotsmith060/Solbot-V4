"""A single multivenue subscription, including exact CPMM pool/config writes.
No wallet or RPC mutation. Selection caps never hide observed creation counts."""
import argparse, asyncio, base64, collections, hashlib, importlib.util, json, os, time
from raydium_all_market_scan import *
# Existing module name contains hyphens; load the exact file explicitly.
_spec=importlib.util.spec_from_file_location("locked_cpmm_stream_signal",ROOT/"raydium-cpmm-stream-signal.py")
_locked=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(_locked)
account_filter,account_event,proof,relation,exact_key,write_key,POOL_TAG,CONFIG_TAG=(
    getattr(_locked,n) for n in ("account_filter","account_event","proof","relation","exact_key","write_key","POOL_TAG","CONFIG_TAG"))
from raydium_cpmm_shadow_race_feed import parse_frame
def launch_ineligibility(e):
    if e["family"] not in ("CPMM","AMM","LaunchLab"):return "OBSERVE_ONLY_VENUE"
    if not e.get("solPair"):return "NON_SOL_PAIR"
    if any(x!=SPL for x in e["tokenPrograms"]):return "NON_CLASSIC_SPL"
    if e["family"]=="CPMM" and e["variant"]=="initialize_with_permission":return "PERMISSIONED_INITIALIZE"
    return "SIGNER_PROOF_UNAVAILABLE" if e["family"]=="CPMM" else "SIGNAL_UNAVAILABLE"
def launch_signal(e,p,raw):
    # Same full account identity as the original fast path; include InitializeV2.
    if e["family"]!="CPMM" or e["type"]!="LAUNCH" or not e.get("solPair") or any(x!=SPL for x in e["tokenPrograms"]) or e["variant"]=="initialize_with_permission":return None
    i=e["mints"].index(SOL)
    d=p.parse(raw);u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    signer_count=p.one(p.parse(p.one(msg,1)),1,0)
    signers=[p.b58(k) for k in msg.get(2,[])[:signer_count]]
    if not signers:return None
    return {"kind":"LAUNCH","pool":e["pool"],"mint":e["mint"],"solVault":e["vaults"][i],"baseVault":e["vaults"][1-i],"signature":e["signature"],"slot":e["slot"],"index":e["index"],"creationSlot":e["slot"],"creationSignature":e["signature"],"requestedOpenTime":e.get("requestedOpenTime",0),"creationSignerKeys":signers,"creatorOrPayer":signers[0],"source":"LIVE_PROCESSED","variant":e["variant"]}
# The account update must carry the transaction signature and exact bank.
DIRECT_TAGS={hashlib.sha256(("account:"+n).encode()).digest()[:8]:n for n in ("PoolState","GlobalConfig","PlatformConfig")}
def direct_filter(p,label,program,tag=None,size=None):
    filt=p.field(1,p.field(2,tag)) if tag else p.field(2,size)
    return p.field(1,p.field(1,label)+p.field(2,p.field(3,program)+p.field(4,filt)+p.field(5,1)))
def direct_account_event(d,p,received,epoch):
    u=p.parse(p.one(d,2));a=p.parse(p.one(u,1));key=p.one(a,1);owner=p.one(a,3);sig=p.one(a,8);data=p.one(a,6)
    if len(key)!=32 or len(owner)!=32 or len(sig)!=64 or p.one(u,3,0) or p.one(a,4,0):return None
    program=p.b58(owner);family=BY_ID.get(program)
    if family=="AMM" and len(data)==752:typ="PoolState"
    elif family=="LaunchLab" and data[:8] in DIRECT_TAGS:typ=DIRECT_TAGS[data[:8]]
    else:return None
    slot=p.one(u,2,0);ver=p.one(a,7,0)
    if not isinstance(slot,int) or slot<=0 or not isinstance(ver,int) or ver<=0:return None
    return {"family":family,"stateType":typ,"account":p.b58(key),"owner":program,"signature":p.b58(sig),"slot":slot,"bank":p.one(u,4,None),"writeVersion":str(ver),"lamports":p.one(a,2,0),"executable":False,"data":[base64.b64encode(data).decode(),"base64"],"receivedNs":str(received),"epoch":epoch}
def direct_signal(e):
    if e["family"] not in ("AMM","LaunchLab") or not e.get("solPair") or any(x!=SPL for x in e["tokenPrograms"]):return None
    if e["type"]!="LAUNCH" and not(e["type"]=="SWAP" and e.get("direction")=="BUY_SOL" and e.get("evidence")=="VAULT_DELTA"):return None
    i=e["mints"].index(SOL)
    return {"family":e["family"],"program":e["program"],"kind":"LAUNCH" if e["type"]=="LAUNCH" else "BUY","pool":e["pool"],"mint":e["mint"],"solVault":e["vaults"][i],"baseVault":e["vaults"][1-i],"signature":e["signature"],"slot":e["slot"],"index":e["index"],"requestedOpenTime":e.get("requestedOpenTime",0),"variant":e["variant"]}
async def run(seconds):
    fresh_only=os.environ.get("FRESH_ONLY")=="1"
    import grpc
    spec=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py");p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds;counts=collections.Counter();selected=collections.Counter();epoch=0
    writes=collections.OrderedDict();latest=collections.OrderedDict();pending={};selected_signals=set();selected_direct=collections.Counter();seen=set();launches={};buys=collections.defaultdict(list);control_pools=collections.defaultdict(set);buy_n=0;caps=collections.Counter()
    def cache(d,k,a):
        d[k]=a;d.move_to_end(k)
        while len(d)>6000:d.popitem(last=False)
    def report(e,a=None,why=None):
        status=why or relation(e,a,latest.get(e["pool"]))
        fam=e.get("family","CPMM");counts["FAST:"+fam+":"+e["kind"]+":"+status]+=1;emit("SIGNAL" if fam=="CPMM" else "DIRECT_SIGNAL",signal=e,state=a if status=="EXACT" else None,status=status)
    def flush(now,all_pending=False,why=None):
        for k,(e,expiry) in list(pending.items()):
            if all_pending or now>=expiry:pending.pop(k);report(e,why=why)
    while time.monotonic()<deadline and epoch<3:
        epoch+=1;writes.clear();latest.clear()
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
            call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(.1,deadline-time.monotonic()))
            try:
                await call.write(sub_all(p)+account_filter(p,"cpmm_pools",POOL_TAG)+account_filter(p,"cpmm_configs",CONFIG_TAG)+direct_filter(p,"amm_v4_pools",PROGRAMS["AMM"],size=752)+b"".join(direct_filter(p,"launch_"+typ,PROGRAMS["LaunchLab"],tag=tag) for tag,typ in DIRECT_TAGS.items()));emit("SUBSCRIBED",epoch=epoch,monotonicNs=str(time.monotonic_ns()))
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
                                if a and a["config"]:counts["FAST:config_writes"]+=1;emit("CONFIG_WRITE",account=a["account"],state=a);continue
                                if not a:
                                    a=direct_account_event(d,p,received,epoch)
                                    if not a:continue
                                    if a["stateType"]!="PoolState":counts["FAST:LaunchLab:dependency_writes"]+=1;emit("DIRECT_DEP_WRITE",state=a);continue
                                counts["FAST:"+a.get("family","CPMM")+":pool_writes"]+=1;cache(writes,write_key(a),a);prev=latest.get(a["account"])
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
                                    ds=direct_signal(e)
                                    if ds:sigs.append(ds)
                                    if not s and not ds:
                                        reason=launch_ineligibility(e);counts[f+":LAUNCH_INELIGIBLE:"+reason]+=1
                                        emit("LAUNCH_INELIGIBLE",family=f,pool=e["pool"],slot=e["slot"],reason=reason)
                                elif t=="SWAP":
                                    if e.get("direction")=="BUY_SOL" and buy_n<15000:
                                        buys[(f,e["pool"])].append(e);buy_n+=1
                                    elif e.get("direction")=="BUY_SOL":caps["buyFrames"]+=1
                                    if e.get("solPair") and e.get("evidence")=="VAULT_DELTA" and all(x==SPL for x in e["tokenPrograms"]) and e["pool"] not in control_pools[f] and len(control_pools[f])<12:
                                        control_pools[f].add(e["pool"]);emit("MARKET_CONTROL",event=e)
                                    ds=direct_signal(e)
                                    if ds:sigs.append(ds)
                            if any(e["family"]=="CPMM" and e["type"]=="SWAP" for e in evs):
                                _,old=parse_frame(raw,p)
                                for s in old:
                                    if s["kind"]!="BUY" or not s.get("payerIsSigner"):continue
                                    if any(e["family"]=="CPMM" and e["type"]=="SWAP" and e["pool"]==s["pool"] and e.get("direction")=="BUY_SOL" and all(x==SPL for x in e.get("tokenPrograms",[])) for e in evs):sigs.append(s)
                            for e in sigs:
                                e.update(receivedNs=str(received),epoch=epoch,bank=bank)
                                fam=e.get("family","CPMM");k=(fam,e["kind"],e["pool"],e["signature"])
                                if fresh_only and e["kind"]!="LAUNCH":continue
                                if k in selected_signals:continue
                                max_n=16 if e["kind"]=="LAUNCH" else 20 if fam=="CPMM" else 16
                                counter=selected if fam=="CPMM" else selected_direct
                                label=e["kind"] if fam=="CPMM" else fam+":"+e["kind"]
                                if counter[label]>=max_n:caps["fast_"+fam+"_"+e["kind"]]+=1;continue
                                selected_signals.add(k);counter[label]+=1;e["vaultProof"]=proof(raw,p,e)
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
    emit("FEED_SUMMARY",counts=dict(counts),selected={"LAUNCH":selected["LAUNCH"],"BUY":selected["BUY"]},selectedDirect=dict(selected_direct),streamEpochs=epoch,limits=dict(caps),classicControlPools={f:len(v) for f,v in control_pools.items()},elapsedSeconds=round(time.monotonic()-start,3))
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("--seconds",type=int,default=120);args=a.parse_args()
    asyncio.run(run(min(600,max(5,args.seconds))))

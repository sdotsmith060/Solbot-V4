"""CPMM-only processed Yellowstone feed + finalized, read-only shadow race audits."""
import argparse, asyncio, collections, importlib.util, json, os, pathlib, sys, time
from raydium_cpmm_first_buyer_profit_study import (
    CPMM, FEE_ACCOUNT, SOL, SPL, INIT, PERMISSION, SWAPS, Rpc, gtfa, creations,
    event, valid_url, fullopts, Stop
)
ROOT=pathlib.Path(__file__).resolve().parent

def emit(kind, **data):
    print(json.dumps({"kind":kind,**data},separators=(",",":")),flush=True)

def parse_frame(raw,p):
    d=p.parse(raw)
    if 6 in d:return "PING",[]
    if 4 not in d:return "CONTROL",[]
    u=p.parse(p.one(d,4));info=p.parse(p.one(u,1))
    slot=p.one(u,2,0);sig=p.one(info,1)
    if not isinstance(slot,int) or slot<=0 or not isinstance(sig,bytes) or len(sig)!=64 or not any(sig):
        return "MALFORMED",[]
    if p.one(info,2,0) or 4 not in info or 3 not in info:return "TX",[]
    meta=p.parse(p.one(info,4))
    if 1 in meta:return "TX",[]
    msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    raw_keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    if not raw_keys or any(not isinstance(k,bytes) or len(k)!=32 for k in raw_keys):
        return "MALFORMED",[]
    signer_count=p.one(p.parse(p.one(msg,1)),1,0)
    if not isinstance(signer_count,int) or not 0<=signer_count<=len(raw_keys):return "MALFORMED",[]
    keys=[p.b58(x) for x in raw_keys]
    signers=keys[:signer_count]
    ixs=list(msg.get(4,[]))
    for group in meta.get(5,[]):ixs.extend(p.parse(group).get(2,[]))
    out=[];signature=p.b58(sig);idx=p.one(info,5,None)
    for raw_ix in ixs:
        a=p.parse(raw_ix);pi=p.one(a,1,0)
        if not isinstance(pi,int) or not 0<=pi<len(keys) or keys[pi]!=CPMM:continue
        data=p.one(a,3);indices=list(p.one(a,2))
        if not isinstance(data,bytes) or any(x>=len(keys) for x in indices):continue
        accounts=[keys[x] for x in indices];tag=data[:8]
        common={"signature":signature,"slot":slot,"index":idx if isinstance(idx,int) else None}
        if tag in (INIT,PERMISSION):
            shift=int(tag==PERMISSION)
            if len(data)<32 or len(accounts)<17+shift or accounts[12+shift]!=FEE_ACCOUNT:continue
            m0,m1=accounts[4+shift:6+shift]
            if (m0==SOL)==(m1==SOL):continue
            i=0 if m0==SOL else 1
            v0,v1=accounts[10+shift:12+shift]
            pool=accounts[3+shift]
            if len({pool,m0,m1,v0,v1})!=5:continue
            if shift or accounts[15+shift+i]!=SPL or accounts[15+shift+1-i]!=SPL:continue
            out.append({"kind":"LAUNCH","pool":pool,"mint":(m0,m1)[1-i],
                        "solVault":(v0,v1)[i],"baseVault":(v0,v1)[1-i],
                        "creationSignerKeys":signers,"creatorOrPayer":accounts[shift],
                        "requestedOpenTime":int.from_bytes(data[24:32],"little"),
                        "creationSignature":signature,"creationSlot":slot,"creationIndex":common["index"],
                        "source":"LIVE_PROCESSED",**common})
        elif tag in SWAPS and len(accounts)>=13:
            if accounts[10]!=SOL or accounts[11]==SOL:continue
            out.append({"kind":"BUY","pool":accounts[3],"payer":accounts[0],
                        "payerIsSigner":accounts[0] in signers,"solVault":accounts[6],
                        "baseVault":accounts[7],"mint":accounts[11],**common})
    return "TX",out

async def live(seconds):
    import grpc
    spec=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py")
    p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds;count=collections.Counter();reconnects=0;seen=set()
    while time.monotonic()<deadline and reconnects<3:
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),
                              options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(.1,deadline-time.monotonic()))
            try:
                await call.write(p.sub(CPMM))
                emit("SUBSCRIBED",wallMs=time.time_ns()//10**6)
                async for raw in call:
                    recv_wall=time.time_ns()//10**6
                    if time.monotonic()>=deadline:break
                    try:
                        typ,events=parse_frame(raw,p)
                        count[typ]+=1
                        if typ=="PING":
                            await call.write(p.field(9,p.field(1,1)));continue
                        for e in events:
                            k=(e["kind"],e["pool"],e["signature"])
                            if k in seen:continue
                            seen.add(k);count[e["kind"]]+=1
                            emit(e.pop("kind"),**e,feedRecvWallMs=recv_wall)
                    except (ValueError,TypeError,IndexError,AttributeError):
                        count["malformed"]+=1
            except grpc.aio.AioRpcError as err:
                if time.monotonic()<deadline-.15:
                    count["grpc_"+err.code().name]+=1
            finally:call.cancel()
        if time.monotonic()<deadline:
            reconnects+=1
            await asyncio.sleep(.25)
    emit("FEED_SUMMARY",counts=dict(count),elapsedSeconds=round(time.monotonic()-start,3),reconnects=reconnects)

def rpc_client():
    helius=valid_url(os.environ.get("RPC_URL",""),"mainnet.helius-rpc.com")
    token=os.environ.get("PUBLICNODE_TOKEN","")
    return Rpc(helius,"https://solana-rpc.publicnode.com/"+token if token.isalnum() else None)

def seed(seconds):
    """Pre-stage finalized pools only if a scheduled opening is genuinely ahead."""
    r=rpc_client();now=int(time.time());count=0;upcoming=[]
    try:
        data=gtfa(r,FEE_ACCOUNT,False,{},100)
        if data:
            count=len(data["data"])
            for tx in data["data"]:
                try:pool_list=creations(tx)
                except (ValueError,KeyError,TypeError,IndexError):continue
                for p in pool_list:
                    if p["standardSPL"] and p["variant"]=="standard" and now+2<=p["requestedOpenTime"]<=now+seconds-12:
                        upcoming.append(p)
            upcoming.sort(key=lambda p:p["requestedOpenTime"])
            for p in upcoming[:3]:
                emit("LAUNCH",**p,source="FINALIZED_PREOPEN_SEED",feedRecvWallMs=time.time_ns()//10**6)
    except Stop:pass
    emit("SEED_SUMMARY",recentCreationFeeTransactions=count,upcoming=len(upcoming),rpcCounts=dict(r.count))

def audit(path):
    r=rpc_client();out=[]
    races=json.loads(pathlib.Path(path).read_text())
    for item in races.get("races",[]):
        if item.get("source")=="HISTORICAL_CONTROL":continue
        pool=item["candidate"]
        report={"pool":pool["pool"],"creationSignature":pool["creationSignature"],"firstExternal":None}
        try:
            data=gtfa(r,pool["pool"],True,{"slot":{"gte":pool["creationSlot"]}},100)
            if not data or not any(t.get("transaction",{}).get("signatures",[None])[0]==pool["creationSignature"] for t in data["data"]):
                report["status"]="FINALIZED_CREATION_NOT_AVAILABLE";out.append(report);continue
            txs=data["data"]
            if not all(isinstance(t.get("transactionIndex"),int) for t in txs):
                report["status"]="BLOCK_INDEX_UNAVAILABLE";out.append(report);continue
            ordered=sorted(txs,key=lambda t:(t["slot"],t["transactionIndex"]))
            observed=[]
            for t in ordered:
                e=event(t,pool)
                if not e:continue
                if e["kind"] in ("UNKNOWN","AMBIGUOUS_SWAP","BUY_UNKNOWN_PAYER"):
                    if not observed:report["status"]="EARLIEST_PURCHASE_UNCERTAIN"
                    break
                if e.get("external"):observed.append(e)
            if "status" not in report:
                report["status"]="FINALIZED_EARLIEST_EXTERNAL_OBSERVED" if observed else "NO_EXTERNAL_BUY_IN_PREFIX"
            report["firstExternal"]=observed[0] if observed else None
            report["finalizedExternalPrefix"]=[{k:e[k] for k in ("signature","slot","index","payer")} for e in observed[:20]]
            report["prefixTruncated"]=bool(data.get("paginationToken"))
        except (Stop,KeyError,TypeError,ValueError,IndexError) as e:report["status"]="AUDIT_UNAVAILABLE_"+type(e).__name__
        out.append(report)
    print("CPMM_RACE_FINALIZED_AUDIT="+json.dumps({"pools":out,"rpcCounts":dict(r.count),"broadcasts":0},separators=(",",":")),flush=True)
    pathlib.Path("results/raydium-race-finalized-audit.json").write_text(json.dumps(out,indent=2))

if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("mode",choices=["live","seed","audit"]);a.add_argument("--seconds",type=int,default=85);a.add_argument("--input")
    args=a.parse_args()
    if args.mode=="live":asyncio.run(live(min(90,max(3,args.seconds))))
    elif args.mode=="seed":seed(min(90,args.seconds))
    else:audit(args.input)

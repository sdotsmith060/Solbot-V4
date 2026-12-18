"""Four-minute REAL Raydium new-pool/first-buyer/market-quote experiment.
Reads Yellowstone processed tx feed and confirmed onchain vaults; never signs or broadcasts.
No market manipulation, funded orders, creator-owned test pools, or invented fills.
"""
import asyncio, base64, datetime, importlib.util, json, os, pathlib, sys, time, urllib.request
from collections import Counter
import grpc

ROOT=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("ray_proto",ROOT/"publicnode-launch-adaptive-collector.py")
proto=importlib.util.module_from_spec(spec);spec.loader.exec_module(proto)
CPMM="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
AMM="675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"
SOL=proto.SOL
PROGRAMS={proto.b58decode(CPMM):"CPMM",proto.b58decode(AMM):"AMM_V4"}
SOL_RAW=proto.b58decode(SOL)
CP_INIT=bytes([175,175,109,31,13,152,155,237])
CP_INIT_PERMISSION=bytes([63,55,254,65,49,178,89,121])
CP_SWAP_INPUT=bytes([143,190,90,218,196,30,51,222])
CP_SWAP_OUTPUT=bytes([55,217,98,86,163,74,180,173])
AMM_SWAP_TAGS={9,11,16,17}
BUDGET=1_000_000;APP_BPS=50;NETWORK=5_000
SECONDS=180;HORIZONS=(5,15,30);CAP=24
RPC="https://solana-rpc.publicnode.com/"+os.environ.get("PUBLICNODE_TOKEN","")
OUT=pathlib.Path("results");TRACE=OUT/"raydium-first-buyer-stream.jsonl"
STATS=Counter();POOLS={};FOLLOW_TASKS=[];OBSERVED_SWAPS=[]
RPC_SEM=asyncio.Semaphore(5)
assert os.environ.get("DRY_RUN")=="true"
assert os.environ.get("PAYMENT_AUTHORIZATION")=="NONE_NO_BROADCAST"
assert os.environ.get("PUBLICNODE_TOKEN","").isalnum()
def record(tag,obj):
    v={"kind":tag,"recordedUtc":datetime.datetime.now(datetime.timezone.utc).isoformat(),**obj}
    with TRACE.open("a",encoding="utf8") as f:f.write(json.dumps(v,separators=(",",":"))+"\n")
    if tag in ("NEW_POOL","SAMPLE_COMPLETE","SUMMARY"):print(tag.upper()+"="+json.dumps(v),flush=True)
def safe_key(keys,ac,pos):
    if pos>=len(ac) or ac[pos]>=len(keys):return None
    raw=keys[ac[pos]]
    return raw if len(raw)==32 else None
def parse_tx(raw):
    d=proto.parse(raw)
    if 4 not in d:return []
    u=proto.parse(proto.one(d,4));info=proto.parse(proto.one(u,1))
    sig=proto.one(info,1)
    if len(sig)!=64 or proto.one(info,2,0) or 4 not in info:return []
    meta=proto.parse(proto.one(info,4))
    if 1 in meta:return []
    message=proto.parse(proto.one(proto.parse(proto.one(info,3)),2))
    keys=message.get(2,[])+meta.get(12,[])+meta.get(13,[])
    ixs=list(message.get(4,[]))
    for g in meta.get(5,[]):ixs+=proto.parse(g).get(2,[])
    out=[];signer_count=proto.one(proto.parse(proto.one(message,1)),1,0)
    for ixraw in ixs:
        ix=proto.parse(ixraw);pi=proto.one(ix,1,0);ac=list(proto.one(ix,2))
        if pi>=len(keys):continue
        venue=PROGRAMS.get(keys[pi])
        if not venue:continue
        dat=proto.one(ix,3)
        if venue=="CPMM" and dat[:8] in (CP_INIT,CP_INIT_PERMISSION):
            shift=1 if dat[:8]==CP_INIT_PERMISSION else 0
            # Verified against raydium_cp_swap IDL account ordering.
            pool=safe_key(keys,ac,3+shift);m0=safe_key(keys,ac,4+shift);m1=safe_key(keys,ac,5+shift)
            v0=safe_key(keys,ac,10+shift);v1=safe_key(keys,ac,11+shift)
            category="new"
        elif venue=="AMM_V4" and dat[:1]==b"\x01" and len(ac) in (19,21):
            shift=1 if len(ac)==21 else 0
            pool=safe_key(keys,ac,4)
            m0=safe_key(keys,ac,7+shift);m1=safe_key(keys,ac,8+shift)
            v0=safe_key(keys,ac,9+shift);v1=safe_key(keys,ac,10+shift)
            category="new"
        elif venue=="CPMM" and dat[:8] in (CP_SWAP_INPUT,CP_SWAP_OUTPUT):
            pool=safe_key(keys,ac,3);category="swap";m0=m1=v0=v1=None
        elif venue=="AMM_V4" and dat[:1] and dat[0] in AMM_SWAP_TAGS:
            pool=safe_key(keys,ac,1);category="swap";m0=m1=v0=v1=None
        else:continue
        if not pool:continue
        e={"kind":category,"venue":venue,"pool":proto.b58(pool),
           "signature":proto.b58(sig),"slot":proto.one(u,2,0),
           "txIndex":proto.one(info,5,None),
           "signer":proto.b58(keys[0]) if keys and signer_count>0 else None}
        if category=="new":
            if None in (m0,m1,v0,v1) or SOL_RAW not in (m0,m1) or m0==m1:continue
            i=0 if m0==SOL_RAW else 1
            e.update({"baseMint":proto.b58((m0,m1)[1-i]),
                      "baseVault":proto.b58((v0,v1)[1-i]),
                      "quoteVault":proto.b58((v0,v1)[i]),
                      "quoteMint":SOL})
        out.append(e)
    return out
def sync_rpc(method,params):
    req=urllib.request.Request(RPC,data=json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}).encode(),
            headers={"content-type":"application/json"})
    with urllib.request.urlopen(req,timeout=8) as response:payload=json.load(response)
    if payload.get("error"):raise ValueError(str(payload["error"].get("code")))
    return payload["result"]
async def rpc(method,params):
    async with RPC_SEM:
        for n in range(2):
            try:return await asyncio.to_thread(sync_rpc,method,params)
            except Exception as exc:
                STATS["rpc_"+type(exc).__name__]+=1
                if n==1:return None
                await asyncio.sleep(.4)
def account_bytes(a):
    try:return base64.b64decode(a["data"][0],validate=True) if a and a["data"][1]=="base64" else None
    except (ValueError,KeyError,TypeError,IndexError):return None
def u64(data,off=64):
    return int.from_bytes(data[off:off+8],"little") if len(data)>=off+8 else None
async def snapshot(e):
    addresses=[e["pool"],e["baseVault"],e["quoteVault"]]
    r=await rpc("getMultipleAccounts",[addresses,{"commitment":"confirmed","encoding":"base64","minContextSlot":e["slot"]}])
    if not r or len(r.get("value",[]))!=3 or not all(r["value"]):return {"status":"RPC_MISSING"}
    pool,bv,qv=r["value"]; b=account_bytes(bv);q=account_bytes(qv)
    if pool.get("owner")!=(CPMM if e["venue"]=="CPMM" else AMM):return {"status":"POOL_PROGRAM_MISMATCH"}
    if bv.get("owner")!="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" or qv.get("owner")!="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA":return {"status":"UNSUPPORTED_TOKEN_PROGRAM"}
    if not b or not q or len(b)<72 or len(q)<72:return {"status":"INVALID_VAULT_DATA"}
    if proto.b58(b[:32])!=e["baseMint"] or proto.b58(q[:32])!=SOL:return {"status":"VAULT_MINT_MISMATCH"}
    base,quote=u64(b),u64(q)
    if base is None or quote is None or base<=0 or quote<=0:return {"status":"EMPTY_RESERVES"}
    return {"status":"OK","base":base,"sol":quote,"confirmedSlot":r.get("context",{}).get("slot")}
def hypothetical(entry,exit,swap_bps):
    # For each snapshot, a hypothetical purchase was NOT really executed:
    # model its effect then an exit. Fixed fees are scenarios, not pool's actual tier.
    b0,q0=entry["base"],entry["sol"]
    b1,q1=exit["base"],exit["sol"]
    if q0<10*BUDGET or b1<=0 or q1<=0:return None
    net_in=BUDGET*(10000-swap_bps)//10000
    tokens=b0*net_in//(q0+net_in)
    if tokens<=0 or tokens>=b1:return None
    net_tokens=tokens*(10000-swap_bps)//10000
    sol_out=(q1+net_in)*net_tokens//(b1-tokens+net_tokens)
    app_cost=(BUDGET*APP_BPS+9999)//10000+(sol_out*APP_BPS+9999)//10000
    net=sol_out-BUDGET-app_cost-2*NETWORK
    return {"netLamports":net,"roiPct":round(net*100/BUDGET,3),"buyTokens":tokens,"solOutLamports":sol_out}
async def follow(e):
    start=time.monotonic()
    s0=await snapshot(e)
    e["snapshots"]={"0":{"elapsedMs":round((time.monotonic()-start)*1000),"data":s0}}
    record("ENTRY_SNAPSHOT",{"pool":e["pool"],"data":s0})
    if s0["status"]!="OK":
        STATS[s0["status"]]+=1
        return
    STATS["valid_entry"]+=1
    for horizon in HORIZONS:
        await asyncio.sleep(max(0,start+horizon-time.monotonic()))
        snap=await snapshot(e)
        e["snapshots"][str(horizon)]={"elapsedMs":round((time.monotonic()-start)*1000),"data":snap}
        model={str(fee):hypothetical(s0,snap,fee) for fee in (25,100,400)} if snap["status"]=="OK" else None
        e["snapshots"][str(horizon)]["scenarios"]=model
        record("EXIT_SNAPSHOT",{"pool":e["pool"],"horizon":horizon,"data":snap,"scenarios":model})
    STATS["finished_all_horizons"]+=1
    record("SAMPLE_COMPLETE",{"pool":e["pool"],"venue":e["venue"],"initialSlot":e["slot"]})
def summarise():
    out={}
    for venue in ("CPMM","AMM_V4"):
        subset=[e for e in POOLS.values() if e["venue"]==venue]
        v={"poolCount":len(subset),"completed":sum(str(HORIZONS[-1]) in e.get("snapshots",{}) for e in subset),
           "sameSlotObservedBuyers":sum(any(s["slot"]==e["slot"] for s in e["swaps"]) for e in subset),
           "firstBuyObserved":sum(bool(e["swaps"]) for e in subset),"horizonScenarios":{}}
        for h in HORIZONS:
            for fee in (25,100,400):
                a=[e["snapshots"].get(str(h),{}).get("scenarios",{}).get(str(fee)) for e in subset if isinstance(e["snapshots"].get(str(h),{}).get("scenarios"),dict)]
                a=[z for z in a if z]
                v["horizonScenarios"][f"{h}s_{fee}bps"]={"count":len(a),"wins":sum(z["netLamports"]>0 for z in a),
                   "netLamports":sum(z["netLamports"] for z in a),"meanRoiPct":round(sum(z["roiPct"] for z in a)/len(a),3) if a else None}
        out[venue]=v
    return {"elapsedCaptureSeconds":SECONDS,"counts":dict(STATS),"marketSamples":out,
            "signingOrBroadcasts":0,"mainnetSOLSpent":0,
            "firstRankProven":False,"realizedProfitProven":False,
            "caveats":"Observed swap ranking from processed stream, not exhaustive finalized ordering; no transaction sent or fill; RPC snapshots may lag events; model fees are sensitivity scenarios; real price also depends on fee tier, Token-2022, liquidity/risk and timing."}
def selftest():
    assert CP_INIT.hex()=="afaf6d1f0d989bed"
    assert len(proto.b58decode(AMM))==32
    s0={"base":20_000_000_000,"sol":1_000_000_000}
    assert hypothetical(s0,s0,25)["netLamports"]<0
    assert hypothetical(s0,{"base":19_000_000_000,"sol":1_100_000_000},25)["netLamports"]>0
    assert hypothetical(s0,{"base":21_000_000_000,"sol":900_000_000},25)["netLamports"]<0
    assert hypothetical(s0,{"base":21_000_000_000,"sol":900_000_000},400)["netLamports"]<hypothetical(s0,{"base":21_000_000_000,"sol":900_000_000},25)["netLamports"]
    print("RAYDIUM_FIRST_BUY_OFFLINE_SELFTEST_PASS",flush=True)
async def main():
    OUT.mkdir(exist_ok=True);selftest()
    start=time.monotonic();seen_swaps=set();restart=0
    # Across both venues, retain every observed launch, subject to a fixed sample cap.
    while time.monotonic()-start<SECONDS and len(POOLS)<CAP and restart<=3:
        failure=None
        async with grpc.aio.secure_channel(proto.HOST,grpc.ssl_channel_credentials(),
                options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
            call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),
                timeout=max(1,SECONDS-(time.monotonic()-start)))
            try:
                await call.write(proto.field(3,proto.field(1,"amm_v4")+proto.field(2,proto.field(1,0)+proto.field(2,0)+proto.field(3,AMM)))+proto.field(3,proto.field(1,"cpmm")+proto.field(2,proto.field(1,0)+proto.field(2,0)+proto.field(3,CPMM)))+proto.field(6,0))
                async for raw in call:
                    if time.monotonic()-start>=SECONDS:break
                    d=proto.parse(raw)
                    if 6 in d:
                        await call.write(proto.field(9,proto.field(1,1)));continue
                    if 4 not in d:continue
                    STATS["transaction_updates"]+=1
                    for item in parse_tx(raw):
                        STATS["recognized_"+item["venue"]+"_"+item["kind"]]+=1
                        if item["kind"]=="new":
                            if item["pool"] in POOLS or len(POOLS)>=CAP:continue
                            item["observedAtMs"]=time.time()*1000
                            item["decodedAtMs"]=time.time()*1000
                            item["swaps"]=[]
                            POOLS[item["pool"]]=item
                            record("NEW_POOL",{k:v for k,v in item.items() if k not in ("swaps",)})
                            FOLLOW_TASKS.append(asyncio.create_task(follow(item)))
                        else:
                            if item["pool"] not in POOLS:continue
                            key=(item["pool"],item["signature"])
                            if key in seen_swaps:continue
                            seen_swaps.add(key);e=POOLS[item["pool"]]
                            item["detectionAgeMs"]=round(time.time()*1000-e["observedAtMs"],2)
                            e["swaps"].append(item)
                            record("OBSERVED_SWAP",item)
                    if len(POOLS)>=CAP:break
            except grpc.aio.AioRpcError as exc:failure=exc.code().name
            finally:call.cancel()
        if len(POOLS)>=CAP or time.monotonic()-start>=SECONDS:break
        STATS["reconnections"]+=1
        restart+=1
        await asyncio.sleep(.3*restart)
    if FOLLOW_TASKS:
        settled=await asyncio.gather(*FOLLOW_TASKS,return_exceptions=True)
        STATS["taskExceptions"]=sum(isinstance(e,BaseException) for e in settled)
    for event in POOLS.values():
        event["swaps"].sort(key=lambda x:(x["slot"],x["txIndex"] if isinstance(x.get("txIndex"),int) else 99999999))
    summary=summarise()
    report={"summary":summary,"pools":list(POOLS.values())}
    (OUT/"raydium-first-buy-results.json").write_text(json.dumps(report,indent=2))
    record("SUMMARY",summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write("## Raydium new pool first-buyer & simulated market exits\n\n")
            f.write(f"Observed CPMM: {summary['marketSamples']['CPMM']['poolCount']}; AMM V4: {summary['marketSamples']['AMM_V4']['poolCount']}. Time-capped at {SECONDS} seconds. This is NOT a funded snipe or realized profit.\n")
    if not POOLS:
        print("RAYDIUM_ZERO_NEW_POOLS_WITHIN_BUDGET",flush=True)
        # Always preserve partial trace and explicit result; no empty pass.
        raise SystemExit(2)
if __name__=="__main__":
    if "--self-test" in sys.argv:selftest()
    else:asyncio.run(main())

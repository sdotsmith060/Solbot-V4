"""Read-only PumpSwap new-pool paper-market test. Never signs, sends, or funds trades."""
import asyncio, base64, collections, importlib.util, json, math, os, pathlib, sys, time, urllib.request
import grpc

ROOT=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("pump_qa_proto",ROOT/"publicnode-launch-adaptive-collector.py")
proto=importlib.util.module_from_spec(spec);spec.loader.exec_module(proto)
PAMM="pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"
PUMP="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
SOL="So11111111111111111111111111111111111111112"
POOL_TAG=bytes.fromhex("f19a6d0411b16dbc")
CREATE_TAG=proto.disc("create_pool")
PAMM_RAW=proto.b58decode(PAMM);PUMP_RAW=proto.b58decode(PUMP)
BUDGET=1_000_000;FEE_BPS=125;APP_BPS=50;NETWORK_PER_LEG=25_000
HORIZONS=(5,15,30,60)
SAMPLE_CAP=75;TARGET=50;COLLECT_SECONDS=480
RPC_LIMIT=asyncio.Semaphore(3)
COUNTS=collections.Counter()
RESULTS=[]
SEQ=0
RPC="https://solana-rpc.publicnode.com/"+os.environ.get("PUBLICNODE_TOKEN","")
assert os.environ.get("DRY_RUN")=="true"
assert os.environ.get("PAYMENT_AUTHORIZATION")=="NONE_NO_BROADCAST"
assert os.environ.get("PUBLICNODE_TOKEN","").isalnum()

def integer(data,at):
    return int.from_bytes(data[at:at+8],"little") if len(data)>=at+8 else None

def decode_account(a):
    if not isinstance(a,dict) or "data" not in a or not isinstance(a["data"],list) or a["data"][1]!="base64":return None
    return base64.b64decode(a["data"][0],validate=True)

def rpc_sync(method,params):
    payload=json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}).encode()
    req=urllib.request.Request(RPC,data=payload,headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=9) as response:
        data=json.load(response)
    if data.get("error"):raise RuntimeError("RPC_ERROR_"+str(data["error"].get("code")))
    return data["result"]

async def rpc(method,params):
    async with RPC_LIMIT:
        for n in range(3):
            try:return await asyncio.to_thread(rpc_sync,method,params)
            except Exception as exc:
                COUNTS["rpc_error_"+str(type(exc).__name__)]+=1
                if n==2:return None
                await asyncio.sleep(.4*(n+1))

def extract(raw):
    d=proto.parse(raw)
    if 4 not in d:return []
    u=proto.parse(proto.one(d,4));info=proto.parse(proto.one(u,1))
    sig=proto.one(info,1)
    if len(sig)!=64 or proto.one(info,2,0) or 4 not in info:return []
    meta=proto.parse(proto.one(info,4))
    if 1 in meta:return []
    msg=proto.parse(proto.one(proto.parse(proto.one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    # Pump.fun migrations create legitimate PumpSwap pools via CPI; never discard them.
    source_program_present=PUMP_RAW in keys
    ixs=list(msg.get(4,[]))
    for g in meta.get(5,[]):ixs.extend(proto.parse(g).get(2,[]))
    out=[]
    for x in ixs:
        ix=proto.parse(x);idx=proto.one(ix,1,0);ac=list(proto.one(ix,2))
        if idx>=len(keys) or keys[idx]!=PAMM_RAW:continue
        if proto.one(ix,3)[:8]!=CREATE_TAG:continue
        COUNTS["create_pool_instructions"]+=1
        if len(ac)<11:
            COUNTS["create_pool_short_accounts"]+=1
            continue
        try:
            selected=[keys[ac[i]] for i in (0,2,3,4,9,10)]
            if any(len(q)!=32 for q in selected):
                COUNTS["create_pool_invalid_keys"]+=1
                continue
            if selected[3]!=proto.b58decode(SOL):
                COUNTS["create_pool_non_sol_quote"]+=1
                continue
            pool,creator,base,quote,bv,qv=[proto.b58(q) for q in selected]
            out.append({"signature":proto.b58(sig),"slot":proto.one(u,2,0),
                        "pool":pool,"creator":creator,"baseMint":base,"quoteMint":quote,
                        "baseVault":bv,"quoteVault":qv,"pumpProgramPresent":source_program_present})
        except (ValueError,IndexError):continue
    return out

async def snapshot(event):
    data=await rpc("getMultipleAccounts",[[event["pool"],event["baseVault"],event["quoteVault"]],
                           {"commitment":"confirmed","encoding":"base64","minContextSlot":event["slot"]}])
    if not data or len(data.get("value",[]))!=3:return {"status":"RPC_UNAVAILABLE"}
    pool,bv,qv=data["value"]
    if not all((pool,bv,qv)):return {"status":"ACCOUNT_UNAVAILABLE"}
    pd=decode_account(pool);bd=decode_account(bv);qd=decode_account(qv)
    if not pd or not bd or not qd or pd[:8]!=POOL_TAG or len(pd)<244:return {"status":"UNKNOWN_POOL_LAYOUT"}
    if pool.get("owner")!=PAMM or proto.b58(pd[43:75])!=event["baseMint"] or proto.b58(pd[75:107])!=SOL:return {"status":"POOL_MINT_MISMATCH"}
    if proto.b58(pd[139:171])!=event["baseVault"] or proto.b58(pd[171:203])!=event["quoteVault"]:return {"status":"POOL_VAULT_MISMATCH"}
    if len(pd)<261:return {"status":"POOL_LAYOUT_TOO_SHORT"}
    if pd[243] not in (0,1):return {"status":"MAYHEM_UNKNOWN"}
    if pd[243]==1:return {"status":"MAYHEM_EXCLUDED"}
    virtual_quote=int.from_bytes(pd[245:261],"little",signed=True)
    if bv.get("owner") not in ("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA","TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") or qv.get("owner")!="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA":return {"status":"TOKEN_OWNER_MISMATCH"}
    base=integer(bd,64);quote=integer(qd,64)
    if base is None or quote is None or base<=0 or quote<=0 or quote+virtual_quote<=0:return {"status":"RESERVES_UNAVAILABLE"}
    return {"status":"OK","baseReserve":base,"quoteReserve":quote+virtual_quote,
            "rawQuoteReserve":quote,"virtualQuoteReserve":virtual_quote,
            "slot":data.get("context",{}).get("slot"),"mayhem":False}

def quote_return(entry,cur):
    # Conservative prospective 0.001 SOL counterfactual overlay; NOT an executable fill.
    b0,q0=entry["baseReserve"],entry["quoteReserve"]
    b1,q1=cur["baseReserve"],cur["quoteReserve"]
    if q0<10*BUDGET or b0<=0 or b1<=0:return None
    net_in=BUDGET*(10000-FEE_BPS)//10000
    tokens=b0*net_in//(q0+net_in)
    if tokens<=0 or b1<=tokens:return None
    # Counterfactual buy adjusts both reserves; then sell tokens with fee.
    after_buy_base=b1-tokens
    after_buy_quote=q1+net_in
    if after_buy_base<=0:return None
    sell_in=tokens*(10000-FEE_BPS)//10000
    gross=after_buy_quote*sell_in//(after_buy_base+sell_in)
    after_fee=gross
    app_entry=(BUDGET*APP_BPS+9999)//10000
    app_exit=(after_fee*APP_BPS+9999)//10000
    net=after_fee-BUDGET-app_entry-app_exit-2*NETWORK_PER_LEG
    return {"grossQuote":gross,"afterPoolFee":after_fee,"netLamports":net,
            "roiPct":round(net/BUDGET*100,3),"tokens":tokens,
            "feeAssumptions":{"poolBpsEachLeg":FEE_BPS,"applicationBpsEachLeg":APP_BPS,
                              "networkLamportsEachLeg":NETWORK_PER_LEG}}

def self_test():
    assert CREATE_TAG==bytes.fromhex("e992d18ecf6840bc")
    assert POOL_TAG==bytes.fromhex("f19a6d0411b16dbc")
    assert len(proto.b58decode(PAMM))==32
    x={"baseReserve":20_000_000_000,"quoteReserve":1_000_000_000}
    y=quote_return(x,x);assert y and -20<y["roiPct"]<0
    assert quote_return(x,{"baseReserve":10_000_000_000,"quoteReserve":2_000_000_000})["roiPct"]>0
    assert quote_return(x,{"baseReserve":40_000_000_000,"quoteReserve":500_000_000})["roiPct"]<0
    assert quote_return(x,{"baseReserve":1,"quoteReserve":1}) is None
    print("PUMPSWAP_OFFLINE_SELF_TEST_PASS")

async def follow(event):
    begun=time.monotonic()
    event["readings"]={}
    entry=await snapshot(event);event["readings"]["entry"]={**entry,"elapsedSeconds":round(time.monotonic()-begun,2)}
    if entry["status"]!="OK":
        COUNTS[entry["status"]]+=1
        return
    COUNTS["eligible_nonmayhem"]+=1
    for seconds in HORIZONS:
        await asyncio.sleep(max(0,begun+seconds-time.monotonic()))
        mark=await snapshot(event)
        if mark["status"]=="OK":
            mark["counterfactualQuote"]=quote_return(entry,mark)
        event["readings"][str(seconds)]={**mark,"elapsedSeconds":round(time.monotonic()-begun,2)}
    COUNTS["complete_60s"]+=1

def analyze(events):
    eligible=[e for e in events if e["readings"].get("entry",{}).get("status")=="OK"]
    reports={}
    for h in HORIZONS:
        evaluated=[e["readings"].get(str(h),{}).get("counterfactualQuote")
                   for e in eligible]
        quotes=[x for x in evaluated if x is not None]
        net=sum(x["netLamports"] for x in quotes)
        reports[str(h)]={"eligible":len(eligible),"priced":len(quotes),
             "missing":len(eligible)-len(quotes),
             "wins":sum(x["netLamports"]>0 for x in quotes),
             "losses":sum(x["netLamports"]<0 for x in quotes),
             "sumNetLamports":net,
             "meanRoiPct":round(sum(x["roiPct"] for x in quotes)/len(quotes),3) if quotes else None,
             "unpricedAssumedFullLossLamports":net-(len(eligible)-len(quotes))*BUDGET}
    return {"observedNewPools":len(events),"nonMayhemEligible":len(eligible),
            "counts":dict(COUNTS),"horizons":reports,
            "target":TARGET,"targetMet":len(eligible)>=TARGET,
            "method":"real mainnet Yellowstone pool creation stream and confirmed account reserve snapshots",
            "classification":"onchain Pool.is_mayhem_mode at byte offset 243; unknown rejected; effective SOL quote = vault + signed i128 virtual_quote_reserves",
            "execution":"READ_ONLY; no signed trades, mainnet broadcasts or capital deployed",
            "profitabilityProven":False,
            "limitations":"fixed fee scenario (pool 125 bps each leg, app 50 bps, network 25k lamports); counterfactual entry-reserve overlay; 0.001 SOL, no actual inclusion, exact protocol fee tier, slippage, LP withdrawals, rent, order flow replay or executable sell proof"}

async def main():
    self_test()
    seen=set();tasks=[];start=time.monotonic();last_take=-1e9;reconnects=0
    while time.monotonic()-start<COLLECT_SECONDS and len(RESULTS)<SAMPLE_CAP:
        failure=None
        async with grpc.aio.secure_channel(proto.HOST,grpc.ssl_channel_credentials(),
                options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",
                        request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                        metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),
                        timeout=max(1,COLLECT_SECONDS-(time.monotonic()-start)))
            try:
                await call.write(proto.sub(PAMM))
                async for raw in call:
                    if time.monotonic()-start>=COLLECT_SECONDS:break
                    d=proto.parse(raw)
                    if 6 in d:
                        await call.write(proto.field(9,proto.field(1,1)));continue
                    if 4 not in d:continue
                    COUNTS["transaction_updates"]+=1
                    for e in extract(raw):
                        COUNTS["observed_create_pool"]+=1
                        if e["pool"] in seen:continue
                        seen.add(e["pool"])
                        COUNTS["unique_create_pool"]+=1
                        if e["pumpProgramPresent"]:COUNTS["create_pool_with_pump_program"]+=1
                        if time.monotonic()-last_take<2.0:continue
                        last_take=time.monotonic()
                        e["observedAtUtc"]=__import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
                        RESULTS.append(e)
                        tasks.append(asyncio.create_task(follow(e)))
                        print("PUMPSWAP_POOL_OBSERVED="+json.dumps({"n":len(RESULTS),"pool":e["pool"],"slot":e["slot"]}),flush=True)
                        if len(RESULTS)>=SAMPLE_CAP:break
                    if len(RESULTS)>=SAMPLE_CAP:break
            except grpc.aio.AioRpcError as e:failure=e.code().name
            finally:call.cancel()
        if len(RESULTS)>=SAMPLE_CAP or time.monotonic()-start>=COLLECT_SECONDS:break
        reconnects+=1
        COUNTS["reconnects"]+=1
        if reconnects>5:break
        await asyncio.sleep(min(reconnects,4))
    if tasks:await asyncio.gather(*tasks,return_exceptions=True)
    report=analyze(RESULTS)
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/pumpswap-50-pools.json").write_text(json.dumps({"summary":report,"pools":RESULTS},indent=2))
    print("PUMPSWAP_50_POOL_REPORT="+json.dumps(report),flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write("## PumpSwap 50-pool read-only market paper test\n\n")
            f.write("Observed: "+str(len(RESULTS))+"; non-Mayhem verified: "+str(report["nonMayhemEligible"])+"; target "+str(TARGET)+".\n\n")
            f.write("No onchain trade execution and no profitability proof. See evidence artifact.\n")
    if not RESULTS or report["nonMayhemEligible"]<TARGET:sys.exit(2)

if __name__=="__main__":
    if "--self-test" in sys.argv:self_test()
    else:asyncio.run(main())

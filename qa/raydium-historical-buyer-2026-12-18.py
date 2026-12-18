"""Raydium historical launch and first-buyer reconstruction, 100-second read-only cap.
Collect active pools briefly then backfill account signatures to identify pool creation,
actual first buyers and historical realized reserve changes. DO NOT send transactions.
"""
import asyncio, datetime, importlib.util, json, os, pathlib, sys, time
import grpc
ROOT=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("ray_live",ROOT/"raydium-first-buy-live-2026-12-18.py")
ray=importlib.util.module_from_spec(spec);spec.loader.exec_module(ray)
p=ray.proto
CPMM=ray.CPMM;AMM=ray.AMM;SOL=ray.SOL
SIG_LIMIT=250;MAX_POOLS=70;STREAM_SECONDS=22;TOTAL_SECONDS=115
sigs_seen=set();pools={};counts=ray.STATS;deadline=0
def checkpoint(kind,entry):
    ray.record(kind,entry)
def rpc(method,params):
    return ray.rpc(method,params)
def keytext(a):
    if isinstance(a,str):return a
    if isinstance(a,dict):return a.get("pubkey")
    return None
def data_of(ix):
    data=ix.get("data")
    if isinstance(data,str):
        try:return p.b58decode(data)
        except Exception:return b""
    return b""
def layout(tx,pool):
    message=(tx.get("transaction") or {}).get("message") or {}
    for ix in message.get("instructions") or []:
        program=keytext(ix.get("programId"));acc=ix.get("accounts") or []
        tag=data_of(ix)
        if program==CPMM and tag[:8] in (ray.CP_INIT,ray.CP_INIT_PERMISSION):
            shift=1 if tag[:8]==ray.CP_INIT_PERMISSION else 0
            try:
                if acc[3+shift]!=pool:continue
                m0,m1=acc[4+shift],acc[5+shift]
                v0,v1=acc[10+shift],acc[11+shift]
                if SOL not in (m0,m1):continue
                i=0 if m0==SOL else 1
                return {"venue":"CPMM","baseMint":(m0,m1)[1-i],"baseVault":(v0,v1)[1-i],"quoteVault":(v0,v1)[i],"creatorSigner":acc[shift]}
            except (IndexError,TypeError):continue
        if program==AMM and tag[:1]==b"\x01" and len(acc) in (19,21):
            try:
                if acc[4]!=pool:continue
                shift=1 if len(acc)==21 else 0
                m0,m1=acc[7+shift],acc[8+shift]
                v0,v1=acc[9+shift],acc[10+shift]
                if SOL not in (m0,m1):continue
                i=0 if m0==SOL else 1
                return {"venue":"AMM_V4","baseMint":(m0,m1)[1-i],"baseVault":(v0,v1)[1-i],"quoteVault":(v0,v1)[i],"creatorSigner":acc[15+shift]}
            except (IndexError,TypeError):continue
    return None
def reserve_from_transaction(tx,base_vault,sol_vault):
    msg=((tx.get("transaction") or {}).get("message") or {})
    keys=[keytext(k) for k in msg.get("accountKeys") or []]
    meta=tx.get("meta") or {}
    out={}
    for label in ("preTokenBalances","postTokenBalances"):
        values={}
        for item in meta.get(label) or []:
            idx=item.get("accountIndex")
            if isinstance(idx,int) and idx<len(keys) and keys[idx] in (base_vault,sol_vault):
                amount=(item.get("uiTokenAmount") or {}).get("amount")
                if amount and str(amount).isdigit():values[keys[idx]]=int(amount)
        if base_vault in values and sol_vault in values:
            out[label]={"base":values[base_vault],"sol":values[sol_vault]}
    return out
async def tx(signature):
    return await rpc("getTransaction",[signature,{"encoding":"jsonParsed","commitment":"confirmed","maxSupportedTransactionVersion":0}])
async def gather_active():
    began=time.monotonic();retries=0
    while time.monotonic()-began<STREAM_SECONDS and len(pools)<MAX_POOLS and retries<3:
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as c:
            call=c.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                    metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(1,STREAM_SECONDS-(time.monotonic()-began)))
            try:
                request=(p.field(3,p.field(1,"amm_hist")+p.field(2,p.field(1,0)+p.field(2,0)+p.field(3,AMM)))+
                  p.field(3,p.field(1,"cp_hist")+p.field(2,p.field(1,0)+p.field(2,0)+p.field(3,CPMM)))+p.field(6,0))
                await call.write(request)
                async for raw in call:
                    if time.monotonic()-began>=STREAM_SECONDS or len(pools)>=MAX_POOLS:break
                    d=p.parse(raw)
                    if 6 in d:
                        await call.write(p.field(9,p.field(1,1)));continue
                    if 4 not in d:continue
                    counts["stream_tx"]+=1
                    for a in ray.parse_tx(raw):
                        if a["kind"]!="swap":continue
                        k=(a["venue"],a["pool"])
                        if k not in pools:
                            pools[k]={"pool":a["pool"],"venue":a["venue"],"latestSwapSlot":a["slot"],"firstSeenSignature":a["signature"]}
                            checkpoint("HISTORICAL_POOL_CANDIDATE",pools[k])
            except grpc.aio.AioRpcError:counts["grpc_error"]+=1
            finally:call.cancel()
        retries+=1
async def evaluate(e):
    if time.monotonic()>deadline:return None
    sigs=await rpc("getSignaturesForAddress",[e["pool"],{"limit":SIG_LIMIT,"commitment":"confirmed"}])
    if not isinstance(sigs,list) or not sigs:
        counts["history_unavailable"]+=1;return None
    # Keep original chronological ordering, never confuse reverse chronological with buyer rank.
    ordered=list(reversed([x for x in sigs if x.get("err") is None]))
    if len(ordered)<2:return None
    oldest=ordered[0]
    created=await tx(oldest["signature"])
    if not created:
        counts["oldest_tx_unavailable"]+=1;return None
    lay=layout(created,e["pool"])
    if lay is None:
        counts["creation_not_in_recent_history"]+=1
        return None
    e.update(lay)
    e["creationSignature"]=oldest["signature"];e["creationSlot"]=oldest["slot"]
    e["historicalTxCount"]=len(ordered)
    e["creationAtUtc"]=datetime.datetime.fromtimestamp(oldest["blockTime"],datetime.timezone.utc).isoformat() if oldest.get("blockTime") else None
    checkpoint("VERIFIED_REAL_POOL_CREATION",{k:v for k,v in e.items() if k not in ("trades","snapshots")})
    counts["verified_pool_creation"]+=1
    # Use first up to eight transactions and their REAL vault pre/post token balances.
    # If same-slot order is ambiguous in signature-history data, leave it ambiguous.
    transactions=ordered[1:11]
    fetched=await asyncio.gather(*(tx(x["signature"]) for x in transactions))
    observations=[]
    for si,full in zip(transactions,fetched):
        if not full or (full.get("meta") or {}).get("err") is not None:continue
        balances=reserve_from_transaction(full,e["baseVault"],e["quoteVault"])
        if not balances:continue
        message=(full.get("transaction") or {}).get("message") or {}
        keys=[keytext(k) for k in message.get("accountKeys") or []]
        signer=next((z.get("pubkey") for z in message.get("accountKeys") or [] if isinstance(z,dict) and z.get("signer")),None)
        observed={"signature":si["signature"],"slot":si["slot"],"blockTime":si.get("blockTime"),
                  "signer":signer,"reserveBalances":balances}
        observations.append(observed)
        checkpoint("REAL_EARLY_POOL_TRANSACTION",{"pool":e["pool"],**observed})
    e["earlyTransactions"]=observations
    buys=[x for x in observations if "preTokenBalances" in x["reserveBalances"] and "postTokenBalances" in x["reserveBalances"] and
        x["reserveBalances"]["postTokenBalances"]["sol"]>x["reserveBalances"]["preTokenBalances"]["sol"]]
    e["observedBuys"]=len(buys)
    e["firstObservedBuy"]=buys[0] if buys else None
    e["sameSlotExternalBuyObserved"]=any(x["slot"]==e["creationSlot"] for x in buys)
    # Conservative sensitivity after first observed real buy, then later REAL reserve state;
    # cannot calculate profitable trade if no post-buy exit-liquidity evidence.
    scenarios={}
    if buys:
        initial=buys[0]["reserveBalances"]["postTokenBalances"]
        for follow in observations:
            if follow["slot"]<=buys[0]["slot"] or "postTokenBalances" not in follow["reserveBalances"]:continue
            final=follow["reserveBalances"]["postTokenBalances"]
            vals={str(bps):ray.hypothetical(initial,final,bps) for bps in (25,100,400)}
            scenarios[follow["signature"]]={"slot":follow["slot"],"elapsedS":(follow["blockTime"]-buys[0]["blockTime"]) if follow.get("blockTime") and buys[0].get("blockTime") else None,"returns":vals}
    e["estimatedLaterExits"]=scenarios
    checkpoint("VERIFIED_POOL_BACKFILL_COMPLETE",{"pool":e["pool"],"venue":e["venue"],"buysObserved":len(buys),"firstBuySlot":buys[0]["slot"] if buys else None,"counterfactualExits":len(scenarios)})
    return e
def selftest():
    ray.selftest()
    fake={"transaction":{"message":{"instructions":[{"programId":CPMM,"data":p.b58(ray.CP_INIT),"accounts":["payer","config","authority","POOL","TOKEN",SOL,"lp","u0","u1","ulp","vbase","vsol"]}]}}}
    lay=layout(fake,"POOL")
    assert lay and lay["quoteVault"]=="vsol" and lay["baseVault"]=="vbase"
    assert ray.hypothetical({"base":100000000,"sol":500000000},{"base":90000000,"sol":550000000},25)["netLamports"]>0
    print("RAYDIUM_HISTORICAL_OFFLINE_SELFTEST_PASS",flush=True)
async def main():
    global deadline
    ray.OUT.mkdir(exist_ok=True)
    selftest();deadline=time.monotonic()+TOTAL_SECONDS
    await gather_active()
    counts["unique_traded_pools"]=len(pools)
    # Limit historical lookups to a bounded subset; no hidden runaway request loop.
    candidate=list(pools.values())[:MAX_POOLS]
    sem=asyncio.Semaphore(5)
    async def run(e):
        async with sem:
            if time.monotonic()>deadline:return None
            try:return await evaluate(e)
            except Exception as ex:
                counts["backfill_exception_"+type(ex).__name__]+=1
                return None
    work=[asyncio.create_task(run(e)) for e in candidate]
    completed=await asyncio.gather(*work)
    verified=[x for x in completed if x]
    report={"testedAtUtc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"streamSampleSeconds":STREAM_SECONDS,
            "historicalLookupBudgetSeconds":TOTAL_SECONDS-STREAM_SECONDS,
            "candidates":len(candidate),"verifiedLaunches":len(verified),"counts":dict(counts),
            "eligiblePools":verified,"fundedSnipeExecuted":False,"profitabilityProven":False,
            "notes":"Authentic mainnet pool-creation and swap transactions. Historical signature order is not block transaction index order; same-slot exact rank unresolved. Return scenarios are hypothetical and require protocol-level simulation/realized costs."}
    (ray.OUT/"raydium-historical-buyer-audit.json").write_text(json.dumps(report,indent=2))
    checkpoint("HISTORICAL_AUDIT_SUMMARY",{k:v for k,v in report.items() if k!="eligiblePools"})
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write(f"## Raydium historical actual-chain buyer audit\n\nTraded pool candidates {len(candidate)}; verified original creation transactions {len(verified)}. No funded trades or realized P&L.\n")
    if not verified:raise SystemExit("NO_VERIFIED_LAUNCH_IN_BOUNDED_HISTORY")
if __name__=="__main__":
    if "--self-test" in sys.argv:selftest()
    else:asyncio.run(main())

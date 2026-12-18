"""Independent 50-active-PumpSwap-pool mainnet market-observation test (no trades)."""
import asyncio, datetime, importlib.util, json, os, pathlib, sys, time
import grpc
ROOT=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("market_base",ROOT/"pumpswap-50-market-paper-2026-12-18.py")
base=importlib.util.module_from_spec(spec);spec.loader.exec_module(base)
p=base.proto
PAMM_RAW=p.b58decode(base.PAMM);SOL_RAW=p.b58decode(base.SOL)
SWAP_TAGS={p.disc("buy"):"buy",p.disc("buy_exact_quote_in"):"buy_exact_quote_in",
           p.disc("sell"):"sell"}
TARGET=50;MAX_CANDIDATES=175;DEADLINE=180
counts=base.COUNTS;seen=set();last_selection=-1e9

def active_events(raw):
    update=p.parse(raw)
    if 4 not in update:return []
    u=p.parse(p.one(update,4));info=p.parse(p.one(u,1))
    sig=p.one(info,1)
    if len(sig)!=64 or p.one(info,2,0) or 4 not in info:return []
    meta=p.parse(p.one(info,4))
    if 1 in meta:return []
    message=p.parse(p.one(p.parse(p.one(info,3)),2))
    keys=message.get(2,[])+meta.get(12,[])+meta.get(13,[])
    ixs=list(message.get(4,[]))
    for group in meta.get(5,[]):ixs.extend(p.parse(group).get(2,[]))
    out=[]
    for rawix in ixs:
        ix=p.parse(rawix);i=p.one(ix,1,0);ac=list(p.one(ix,2))
        if i>=len(keys) or keys[i]!=PAMM_RAW:continue
        kind=SWAP_TAGS.get(p.one(ix,3)[:8])
        if not kind or len(ac)<9:continue
        try:
            pool,base_mint,quote_mint,bv,qv=(keys[ac[j]] for j in (0,3,4,7,8))
            if any(len(k)!=32 for k in (pool,base_mint,quote_mint,bv,qv)):continue
            if quote_mint!=SOL_RAW:continue
            out.append({"pool":p.b58(pool),"baseMint":p.b58(base_mint),"quoteMint":base.SOL,
                        "baseVault":p.b58(bv),"quoteVault":p.b58(qv),"slot":p.one(u,2,0),
                        "signature":p.b58(sig),"sourceSwap":kind,"cohort":"active_traded_pool"})
        except (IndexError,ValueError):continue
    return out

async def main():
    base.self_test()
    assert p.disc("buy")==bytes([102,6,61,18,1,218,235,234])
    assert p.disc("sell")==bytes([51,230,133,164,1,127,131,173])
    selected_tasks=[];started=time.monotonic();reconnects=0
    while time.monotonic()-started<DEADLINE and len(base.RESULTS)<MAX_CANDIDATES and counts["eligible_nonmayhem"]<TARGET:
        failure=None
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),
                timeout=max(1,DEADLINE-(time.monotonic()-started)))
            try:
                await call.write(p.sub(base.PAMM))
                async for raw in call:
                    if time.monotonic()-started>=DEADLINE:break
                    d=p.parse(raw)
                    if 6 in d:
                        await call.write(p.field(9,p.field(1,1)));continue
                    if 4 not in d:continue
                    counts["tx_updates"]+=1
                    for event in active_events(raw):
                        counts["matching_swap_ix"]+=1
                        if event["pool"] in seen:continue
                        seen.add(event["pool"])
                        now=time.monotonic()
                        if now-last_selection_global[0]<0.7:continue
                        last_selection_global[0]=now
                        event["firstObservedAtUtc"]=datetime.datetime.now(datetime.timezone.utc).isoformat()
                        base.RESULTS.append(event)
                        selected_tasks.append(asyncio.create_task(base.follow(event)))
                        if len(base.RESULTS)>=MAX_CANDIDATES:break
                    if len(base.RESULTS)>=MAX_CANDIDATES or counts["eligible_nonmayhem"]>=TARGET:break
            except grpc.aio.AioRpcError as exc:failure=exc.code().name
            finally:call.cancel()
        if counts["eligible_nonmayhem"]>=TARGET or len(base.RESULTS)>=MAX_CANDIDATES or time.monotonic()-started>=DEADLINE:break
        reconnects+=1;counts["reconnects"]+=1
        if reconnects>5:break
        await asyncio.sleep(min(reconnects,3))
    if selected_tasks:
        all_results=await asyncio.gather(*selected_tasks,return_exceptions=True)
        for exc in all_results:
            if isinstance(exc,Exception):counts["task_errors"]+=1
    report=base.analyze(base.RESULTS)
    del report["observedNewPools"]
    report.update({"observedActivePools":len(base.RESULTS),
         "method":"Live PumpSwap buy/sell transaction stream, then confirmed vault reserves at entry and 5/15/30/60 seconds; sampled actively trading pools NOT new-pool openings",
         "sampleTarget":TARGET,"targetMet":report["nonMayhemEligible"]>=TARGET,
         "source":"PublicNode Yellowstone gRPC and read-only mainnet RPC",
         "transactionsBroadcast":0,"spentLamports":0,
         "limitations":"This is not a launch or snipe test. Sample biased toward actively traded pools; unrealized counterfactual quotes not executable or realized P&L. Fees are a fixed conservative scenario; no mainnet buys, sells, live inclusion, full swap-route liquidity or post-trade competition effects."})
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/pumpswap-50-active-pools.json").write_text(json.dumps({"summary":report,"pools":base.RESULTS},indent=2))
    print("PUMPSWAP_ACTIVE_50_REPORT="+json.dumps(report),flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as out:
            out.write("## PumpSwap real active-market read-only evaluation\n\n")
            out.write(f"Observed distinct pools: {len(base.RESULTS)}; verified non-Mayhem: {report['nonMayhemEligible']}; target: {TARGET}. No trades or profitability proof.\n")
    if not report["targetMet"]:sys.exit(2)

last_selection_global=[-1e9]
if __name__=="__main__":
    if "--self-test" in sys.argv:base.self_test()
    else:asyncio.run(main())

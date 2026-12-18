"""Extended read-only PumpSwap new-pool observation; never signs or broadcasts."""
import asyncio, importlib.util, json, os, pathlib, sys
HERE=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("new_pool_observer",HERE/"pumpswap-50-market-paper-2026-12-18.py")
observer=importlib.util.module_from_spec(spec);spec.loader.exec_module(observer)
observer.COLLECT_SECONDS=10800
observer.SAMPLE_CAP=160
observer.TARGET=50
original_follow=observer.follow
async def complete_and_stop(e):
    await original_follow(e)
    if (observer.COUNTS["complete_60s"]>=observer.TARGET
        and observer.COUNTS["eligible_nonmayhem"]>=observer.TARGET):
        observer.COLLECT_SECONDS=0
observer.follow=complete_and_stop
async def main():
    await observer.main()
    path=pathlib.Path("results/pumpswap-50-pools.json")
    data=json.loads(path.read_text()); report=data["summary"]
    complete=(report["nonMayhemEligible"]>=observer.TARGET and
      all(report["horizons"][str(h)]["priced"]>=observer.TARGET for h in observer.HORIZONS))
    report["statisticalSampleComplete"]=complete
    report["sampleDefinition"]="50 genuinely new unique non-Mayhem SOL-quoted PumpSwap pools"
    report["resultInterpretation"]="Read-only counterfactual quotes; NOT executed onchain trades or realized profit"
    path.write_text(json.dumps(data,indent=2))
    print("PUMPSWAP_NEW_POOL_50_EXTENDED_ACCEPTANCE="+json.dumps({
      "complete":complete,"observedNewPools":report["observedNewPools"],
      "nonMayhemEligible":report["nonMayhemEligible"],
      "horizons":report["horizons"],"mainnetBroadcasts":0,"spentLamports":0}),flush=True)
    if not complete:raise SystemExit("INCOMPLETE_SAMPLE_NO_ACCEPTANCE")
if __name__=="__main__":
    if "--self-test" in sys.argv:
        observer.self_test()
        assert observer.TARGET==50 and observer.SAMPLE_CAP>=100
        print("PUMPSWAP_EXTENDED_SAMPLING_POLICY_PASS")
    else:
        assert os.environ.get("DRY_RUN")=="true"
        assert os.environ.get("PAYMENT_AUTHORIZATION")=="NONE_NO_BROADCAST"
        asyncio.run(main())

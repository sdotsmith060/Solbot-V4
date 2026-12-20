#!/usr/bin/env python3
"""Fresh wallet-free forward challenge of five PRESELECTED cross-venue gaps.

Candidates were frozen from earlier separate market snapshot, not chosen
using outcomes of this run. This study checks (1) current SOL-quoted pool price
differences with quote-asset filtering and recent volume, and (2) REAL Jupiter
keyless $50/$250 USDC -> token -> USDC route availability in two passes.

It is a ROUTE FEASIBILITY negative-control experiment, not an onchain
cross-pool or same-slot executable arbitrage simulation. No wallet or send.
"""
import argparse,importlib.util,json,os,statistics,time
from collections import defaultdict,Counter
from pathlib import Path
from datetime import datetime,timezone

def imp(path,name):
    spec=importlib.util.spec_from_file_location(name,path)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    return m
old=imp("qa/solana_dislocation_probe.py","past")
route=old.route
market=old.market
OUT=Path("results")
USD_SIZES=(50_000_000,250_000_000)
ROUNDS=2
# Immutable universe: these 5 markets had the largest comparable, live,
# $20k+ liquidity SOL-quoted venue discrepancies in the previous snapshot.
WATCH=[
 ("SKYNET","2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC"),
 ("SAKURA","EWiVNxCqNatzV2paBHyfKUwGLnk7WKs9uZTA5jkTpump"),
 ("LAMPORT","D4CzGsZgusVj2K8R1its5H8WWdo9mazbDwBc6qvsmfun"),
 ("jellyjelly","FeR8VBqNRSUD5NtXAj2n3j1dAHkZHfyDktKuLXD4pump"),
 ("USELESS","Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk"),
]
COUNTS=Counter()
def clock():return datetime.now(timezone.utc).isoformat()

def inspect_token(name,mint):
    response={"label":name,"mint":mint,"checked_at":clock(),"pairs":[]}
    try:
        pairs=market.http_json(
           f"https://api.dexscreener.com/token-pairs/v1/solana/{mint}",
           tries=1)
        for p in pairs if isinstance(pairs,list) else []:
            if p.get("chainId")!="solana":continue
            s=market.as_snapshot(p)
            if s and s["token"]==mint:
                response["pairs"].append({
                    k:s.get(k) for k in ("pair","dex","quote_symbol","liquidity_usd",
                      "vol_h1","vol_m5","price_usd","age_hours")})
        eligible=[x for x in response["pairs"] if
          x["quote_symbol"] in ("SOL","WSOL") and
          x["price_usd"]>0 and x["liquidity_usd"]>=20000 and
          x["vol_h1"]>1000 and x["vol_m5"]>0]
        if len(eligible)>=2:
            prices=[x["price_usd"] for x in eligible]
            response["latest_comparable_spread_pct"]=round(
                 100*(max(prices)/min(prices)-1),4)
            response["active_venues"]=sorted(set(x["dex"] for x in eligible))
            response["pair_count"]=len(eligible)
        else:
            response["latest_comparable_spread_pct"]=None
            response["missing_comparable_pool_reason"]="less_than_two_active_SOL_quoted_pools"
        COUNTS["dex_checked"]+=1
    except Exception as e:
        response["error"]=str(e)[:180]
        COUNTS["dex_fail"]+=1
    return response

def amm_ids(quote):
    return sorted(set(
        i.get("swapInfo",{}).get("ammKey") for i in quote.get("routePlan") or []
        if i.get("swapInfo",{}).get("ammKey")))

def test_row(label,mint,amount,round_id):
    t0=time.time()
    row={"label":label,"mint":mint,"round":round_id,
         "amount_usdc":amount/1e6,"observed_utc":clock(),"quoted":False}
    try:
        buy=route.jup_order(route.USDC,mint,amount)
        sell=route.jup_order(mint,route.USDC,int(buy["outAmount"]))
        gap=round(sell["at"]-buy["at"],3)
        gross=(int(sell["outAmount"])-amount)/1e6
        buy_pools=amm_ids(buy);sell_pools=amm_ids(sell)
        row.update({"quoted":True,"valid_gap":gap<=10,
            "gap_seconds":gap,"buy_router":buy["router"],
            "sell_router":sell["router"],
            "gross_usd":round(gross,5),
            "base_net_usd":round(gross-.20,5),
            "stress_net_usd":round(gross-1.50,5),
            "buy_pools":buy_pools,"sell_pools":sell_pools,
            "different_routing_pool":bool(buy_pools and sell_pools and
                     not(set(buy_pools)&set(sell_pools))),
            "buy_output_token_units":buy["outAmount"],
            "sell_output_usdc_units":sell["outAmount"],
            "quote_not_transaction":True})
        COUNTS["paired_succeeded"]+=1
    except Exception as e:
        COUNTS["failed_route_pairs"]+=1
        row["error"]=str(e)[:220]
    row["duration_seconds"]=round(time.time()-t0,3)
    return row

def selftest():
    assert len(WATCH)==5 and len(set(m for _,m in WATCH))==5
    assert sum(USD_SIZES)==300_000_000
    q={"routePlan":[{"swapInfo":{"ammKey":"a"}},{"swapInfo":{"ammKey":"b"}}]}
    assert amm_ids(q)==["a","b"]
    assert not amm_ids({"routePlan":[]})
    print("CROSSVENUE_PREDECLARED_SELF_TEST_OK",flush=True)

def main():
    OUT.mkdir(exist_ok=True)
    pairs=[{"label":n,"mint":m} for n,m in WATCH]
    OUT.joinpath("locked_watchlist.json").write_text(json.dumps({
        "locked_at":clock(),"source":"previous independent SOL-quote spread screen",
        "watch":pairs,"sizes_usdc":[x/1e6 for x in USD_SIZES]},indent=2))
    nowmarket=[inspect_token(n,m) for n,m in WATCH]
    OUT.joinpath("current_venue_spreads.json").write_text(json.dumps(nowmarket,indent=2))
    print("CURRENT_VENUE_SPREADS="+json.dumps([{
        "label":r["label"],"spread_pct":r.get("latest_comparable_spread_pct"),
        "active_pairs":r.get("pair_count",0)} for r in nowmarket]),flush=True)
    rows=[]
    for round_id in range(1,ROUNDS+1):
        for idx,(name,mint) in enumerate(WATCH):
            for amount in USD_SIZES:
                rows.append(test_row(name,mint,amount,round_id))
            print("QUOTED_PAIR="+json.dumps({
                "round":round_id,"label":name,
                "last_two":rows[-2:]}),flush=True)
        OUT.joinpath(f"pass_{round_id}.json").write_text(json.dumps(
            {"pass":round_id,"checked_utc":clock(),"rows":rows},indent=2))
        if round_id==1:time.sleep(12)
    groups=[]
    for name,mint in WATCH:
        for amt in USD_SIZES:
            cohort=[x for x in rows if x["label"]==name and
                    x["amount_usdc"]==amt/1e6]
            quoted=[x for x in cohort if x["quoted"] and x["valid_gap"]]
            vals=[x["base_net_usd"] for x in quoted]
            groups.append({"label":name,"size_usdc":amt/1e6,
                 "checked":len(cohort),"priced":len(quoted),
                 "missing":len(cohort)-len(quoted),
                 "positive_base":sum(v>0 for v in vals),
                 "positive_stress":sum(x["stress_net_usd"]>0 for x in quoted),
                 "mean_net_base_usd":round(statistics.mean(vals),4) if vals else None,
                 "route_programs_seen":sorted({x.get("buy_router","?") for x in quoted}),
                 "different_pools_in_route":sum(x.get("different_routing_pool",False)
                                                 for x in quoted)})
    results={"study":"out_of_sample_locked_crossvenue_spread_challenge",
       "read_only":True,"no_wallet":True,"no_sent_transactions":True,
       "no_paid_API_key":True,"no_same_slot_claim":True,
       "no_actual_fill":True,"crossvenue_spread_preselection_from_prior_data":True,
       "current_pool_price_estimates_not_account_verified":True,
       "initial_pool_price_snapshots":nowmarket,
       "groups":groups,"rows":rows,
       "api_counts":dict(route.counts),"coverage":dict(COUNTS),
       "limitations":[
        "Two sequential Jupiter quotes per round are NOT same-slot atomic executable PnL",
        "Jupiter may route to other pools than the triggering screener pair",
        "Screener pool price divergence may be from stale ticks, liquidity bins or missing token valuations",
        "Per-pool Meteora DLMM and CLMM state simulation remains unimplemented",
        "No signer, wallet, transaction build, priority tip, guaranteed fill or MEV competition",
        "No other candidate searches or parameter optimizations after results"
       ]}
    OUT.joinpath("crossvenue_route_challenge.json").write_text(json.dumps(results,indent=2))
    summary=["# Fresh cross-venue price gap challenge via keyless Jupiter quotes",
      "Preselected 5 tokens from prior eligible SOL-quote pool spread; two passes, $50/$250.",
      "| Token | USDC size | Valid quote pairs | Base wins | Stress wins | Mean base net USD |",
      "|---|---:|---:|---:|---:|---:|"]
    for g in groups:
        summary.append("| {label} | {size_usdc} | {priced}/{checked} | {positive_base} | {positive_stress} | {mean_net_base_usd} |".format(**g))
    summary.append("\nQuotes are NOT atomic fills; no claims of arbitrage profitability.")
    OUT.joinpath("SUMMARY.md").write_text("\n".join(summary)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(summary)+"\n")
    print("CROSSVENUE_FINAL="+json.dumps({"groups":groups,
          "coverage":dict(COUNTS),"calls":dict(route.counts),
          "broadcasts":0}),flush=True)
if __name__=="__main__":
    ap=argparse.ArgumentParser();ap.add_argument("--self-test",action="store_true")
    args=ap.parse_args()
    if args.self_test:selftest()
    else:main()

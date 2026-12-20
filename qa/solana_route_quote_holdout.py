#!/usr/bin/env python3
"""No-key/no-wallet Jupiter V2 executable-route-quote SOLANA trading holdout.

Candidate rankings are frozen from t0 public DexScreener + GeckoTerminal data.
For each candidate request a REAL Jupiter quote to buy $100 USDC worth,
then an independent sell quote for the EXACT token-unit amount received.
At +180s and +360s after each entry, requote that same token amount. This
measures route availability and estimated tradable P&L; NO transactions
are submitted, so execution, latency, landing and fill profitability are
NOT proven. Collect negative outcomes, missing routes and failed requests.
"""
import argparse
import csv
import datetime as dt
import importlib.util
import json
import math
import os
import pathlib
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
from collections import Counter

# Reuse existing public only verified discovery. Its run() is NOT invoked.
sp=importlib.util.spec_from_file_location("market", "qa/solana_survivor_forward.py")
market=importlib.util.module_from_spec(sp)
sp.loader.exec_module(market)

USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
SOL="So11111111111111111111111111111111111111112"
BASE="https://api.jup.ag/swap/v2/order"
USD_IN=100_000_000
COHORT_LIMIT=7
HORIZONS=(180,360)
MIN_JUP_GAP=2.5
EXTRA_USD_BASE=.20
EXTRA_USD_STRESS=1.50
OUTDIR=pathlib.Path("results")
LAST_JUP_CALL=[0.0]
started_at=time.time()
counts=Counter()

def iso(t=None):
    return dt.datetime.fromtimestamp(time.time() if t is None else t,dt.timezone.utc).isoformat()

def metric(s):
    l=s["liquidity_usd"]
    h1=s["change_h1"]
    m5=s["change_m5"]
    ratio=s["buy_ratio"]
    turnover=min(s["vol_h1"]/max(1,l),3)
    market_quality=math.log1p(l/10000)+.7*min(turnover,3)+.8*ratio
    # These formulae are STATIC and outcome-agnostic, not fitted on this run.
    momentum=(market_quality + .075*max(-30,min(h1,40))
              + 1.5*ratio - .12*max(0,m5-6)
              - .05*max(0,-m5-2))
    # Pullback with a strong 1h move receives bonus, but violent 5m
    # collapse receives a penalty, not a buy signal.
    recovery=(market_quality + .055*max(-30,min(h1,40))
              - .22*abs(m5+1.4) + 1.2*ratio
              - .025*max(0,-h1))
    return {"momentum":round(momentum,5),"recovery":round(recovery,5),
            "market_quality":round(market_quality,5),
            "turnover_h1":round(turnover,4)}

def match_dist(a,b):
    return (abs(math.log(max(1,a["liquidity_usd"])/max(1,b["liquidity_usd"])))
            +.35*abs(math.log(max(1,a["vol_h1"])/max(1,b["vol_h1"])))
            +.12*abs(math.log(max(2,a["age_hours"])/max(2,b["age_hours"]))))

def select(snapshots):
    # Distinct token identities. No futures; candidate sampling fixed at t0.
    rows=[]
    for x in snapshots:
        if x["token"] in (USDC,SOL) or x["liquidity_usd"]<25000:
            continue
        z=dict(x)
        z["scores"]=metric(x)
        rows.append(z)
    rows.sort(key=lambda x:x["pair"])
    used=set()
    arms={"ranked_momentum":[],"ranked_recovery":[],"matched_control":[]}
    for arm,name in [("ranked_momentum","momentum"),("ranked_recovery","recovery")]:
        ranked=sorted(rows,key=lambda x:(-x["scores"][name],x["pair"]))
        for x in ranked:
            if x["token"] in used:continue
            arms[arm].append(x)
            used.add(x["token"])
            if len(arms[arm])==COHORT_LIMIT:break
    targets=arms["ranked_momentum"]+arms["ranked_recovery"]
    eligible=[x for x in rows if x["token"] not in used]
    for x in targets:
        if not eligible or len(arms["matched_control"])==COHORT_LIMIT:break
        best=min(eligible,key=lambda y:(match_dist(x,y),y["pair"]))
        arms["matched_control"].append(best)
        eligible.remove(best)
        used.add(best["token"])
    output=[]
    for a,entries in arms.items():
        for e in entries:
            output.append({"arm":a,"market":e,
                "buy_quote":None,"buy_at":None,"immediate_sell":None,
                "exits":{},"errors":[]})
    return output,{a:len(xs) for a,xs in arms.items()}

def pause_jup():
    elapsed=time.monotonic()-LAST_JUP_CALL[0]
    if elapsed<MIN_JUP_GAP:time.sleep(MIN_JUP_GAP-elapsed)
    LAST_JUP_CALL[0]=time.monotonic()

def jup_order(input_mint,output_mint,amount):
    if not isinstance(amount,int) or amount<=0:
        raise ValueError("positive quote amount required")
    query=urllib.parse.urlencode({
        "inputMint":input_mint,"outputMint":output_mint,"amount":str(amount)
    })
    url=BASE+"?"+query
    last=None
    for attempt in range(2):
        pause_jup()
        counts["jupiter_order_requests"]+=1
        try:
            req=urllib.request.Request(url,headers={
                "Accept":"application/json",
                "User-Agent":"Solbot-QuoteHoldout-NoKey-NoWallet/1.0"
            })
            with urllib.request.urlopen(req,timeout=16) as response:
                j=json.load(response)
            if j.get("transaction") is not None:
                raise RuntimeError("REJECTED_SIGNABLE_TRANSACTION_IN_READONLY_TEST")
            if not isinstance(j.get("outAmount"),str) or not j["outAmount"].isdigit():
                raise RuntimeError("JUP_NO_VALID_OUT_AMOUNT "+str(j.get("error") or j.get("message"))[:140])
            quote={
                "at":time.time(),"at_utc":iso(),
                "inputMint":j.get("inputMint"),
                "outputMint":j.get("outputMint"),
                "inAmount":str(j.get("inAmount")),
                "outAmount":str(j["outAmount"]),
                "router":j.get("router"),
                "feeBps":j.get("feeBps"),
                "priceImpact":j.get("priceImpact"),
                "inUsdValue":j.get("inUsdValue"),"outUsdValue":j.get("outUsdValue"),
                "routePlan":j.get("routePlan"),
                "transaction_is_null":True
            }
            if int(j["outAmount"])<=0:raise RuntimeError("NON_POSITIVE_OUTPUT")
            return quote
        except urllib.error.HTTPError as e:
            last=f"HTTP_{e.code} {str(e)[:100]}"
            if e.code!=429:break
            time.sleep(5)
        except Exception as e:
            last=str(e)[:180]
            if "REJECTED_SIGNABLE" in last:break
            time.sleep(2)
    counts["jup_failed"]+=1
    raise RuntimeError(last or "NO_QUOTE")

def net_usd(sell_quote,add_cost):
    return round(int(sell_quote["outAmount"])/1e6-USD_IN/1e6-add_cost,5)

def sell_mark(row,label):
    mint=row["market"]["token"]
    buy=row["buy_quote"]
    if buy is None:
        row["exits"][label]={"status":"NO_BUY_ROUTE","quoted":False}
        return
    before=time.time()
    try:
        q=jup_order(mint,USDC,int(buy["outAmount"]))
        row["exits"][label]={"status":"QUOTED","quoted":True,
             "observed_at":q["at"],"since_buy_sec":round(q["at"]-row["buy_at"],2),
             "sell_quote":q,"base_net_usd":net_usd(q,EXTRA_USD_BASE),
             "stress_net_usd":net_usd(q,EXTRA_USD_STRESS)}
    except Exception as e:
        row["exits"][label]={"status":"MISSING_SELL_ROUTE","quoted":False,
             "observed_at":time.time(),"error":str(e)[:170]}
    counts["sell_checks"]+=1
    if time.time()-before>30:counts["slow_sell_checks"]+=1

def snap_watch(rows,stage):
    OUTDIR.mkdir(exist_ok=True)
    (OUTDIR/f"lock_{stage}.json").write_text(json.dumps({
       "at":iso(),"rows":rows,"cost_assumptions":{"base_extra_usd":EXTRA_USD_BASE,
            "stress_extra_usd":EXTRA_USD_STRESS}},indent=2))

def summarize(rows,label,checkpoint):
    selected=[x for x in rows if x["arm"]==label]
    bought=[x for x in selected if x["buy_quote"]]
    exits=[x["exits"].get(checkpoint,{}) for x in bought]
    vals=[x["base_net_usd"] for x in exits if x.get("quoted")]
    stress=[x["stress_net_usd"] for x in exits if x.get("quoted")]
    missing=len(bought)-len(vals)
    return {
        "arm":label,"checkpoint":checkpoint,
        "selected":len(selected),"buy_routes":len(bought),"failed_buy_routes":len(selected)-len(bought),
        "sell_routes":len(vals),"missing_sell_routes":missing,
        "wins_after_base_cost":sum(x>0 for x in vals),"losses_after_base_cost":sum(x<=0 for x in vals),
        "mean_base_net_usd_per_100":round(sum(vals)/len(vals),4) if vals else None,
        "mean_stress_net_usd_per_100":round(sum(stress)/len(stress),4) if stress else None,
        "sum_base_net_usd":round(sum(vals),4),
        "sum_excluding_largest_win_usd":round(sum(vals)-max(vals),4) if len(vals)>1 else None,
        "missing_full_loss_sensitivity_usd":round(sum(vals)-missing*100,4),
        "elapsed_range_seconds":[
            round(min((x.get("since_buy_sec",0) for x in exits if x.get("quoted")),default=0),1),
            round(max((x.get("since_buy_sec",0) for x in exits if x.get("quoted")),default=0),1)]
    }

def self_test():
    s={"pair":"P","token":"M","liquidity_usd":100000,"vol_h1":20000,
       "age_hours":200,"change_h1":8,"change_m5":-2,"buy_ratio":.6}
    q=metric(s)
    assert math.isfinite(q["momentum"]) and math.isfinite(q["recovery"])
    assert net_usd({"outAmount":"102000000"},.20)==1.8
    assert net_usd({"outAmount":"97500000"},.20)==-2.7
    assert abs(match_dist(s,s))<1e-9
    try:jup_order(USDC,USDC,0)
    except ValueError:pass
    else:raise AssertionError("nonpositive must fail")
    print("EXECUTABLE_ROUTE_HOLDOUT_SELF_TEST_OK",flush=True)

def main():
    OUTDIR.mkdir(exist_ok=True)
    sources,errs=market.discover()
    pairs,fail=market.batch_pairs(sorted(sources))
    errs+=fail
    extra,extra_src,eerr=market.supplemental_pairs()
    errs+=eerr
    pairs.update(extra)
    for pair,s in extra_src.items():
        sources[pair]=sorted(set(sources.get(pair,[])+s))
    profiles=market.dedupe(pairs,sources)
    print("MARKET_DISCOVERY="+json.dumps({
         "unique_pairs":len(pairs),"eligible_distinct_tokens":len(profiles),
         "public_errors":errs[:4]}),flush=True)
    if len(profiles)<12:raise RuntimeError("INSUFFICIENT_PREDECLARED_MARKET_UNIVERSE")
    rows,arms=select(profiles)
    print("COHORT_LOCK="+json.dumps(arms),flush=True)
    if min(arms.values())<3:raise RuntimeError("INSUFFICIENT_3_ARMS")
    # Write BEFORE requesting any Jupiter quote; cannot select by route.
    snap_watch(rows,"t0_cohorts")
    # Preflight on USD -> SOL with keyless Jupiter's documented V2 /order,
    # without taker (no transaction, no wallet). Shared bucket 0.5 RPS.
    try:
        test=jup_order(USDC,SOL,1_000_000)
        print("JUPITER_KEYLESS_PREFLIGHT="+json.dumps({
            "router":test["router"],"quoted":True,
            "transaction_is_null":test["transaction_is_null"]}),flush=True)
    except Exception as exc:
        raise RuntimeError("JUPITER_KEYLESS_QUOTE_UNAVAILABLE: "+str(exc)[:160])
    for i,row in enumerate(rows):
        mint=row["market"]["token"]
        try:
            q=jup_order(USDC,mint,USD_IN)
            row["buy_quote"]=q
            row["buy_at"]=q["at"]
            counts["buy_routes"]+=1
        except Exception as exc:
            row["errors"].append("NO_BUY_ROUTE: "+str(exc)[:160])
            counts["buy_missing"]+=1
        if i%5==4:print("BUY_PROGRESS="+json.dumps({
            "processed":i+1,"total":len(rows),"buy_routes":counts["buy_routes"],
            "buy_missing":counts["buy_missing"]}),flush=True)
    snap_watch(rows,"t1_buy_quotes")
    if counts["buy_routes"]<4:
        raise RuntimeError("QUOTE_COVERAGE_INSUFFICIENT: <4 buy routes; no outcome claim")
    # Immediate reverse quote controls for roundtrip friction at collection
    # time, before observing any selected horizon outcomes.
    for row in rows:
        sell_mark(row,"initial_reverse")
    snap_watch(rows,"t2_initial_reverse")
    for horizon in HORIZONS:
        # We now have a fixed base amount per token and a quote timestamp.
        # Schedule reverse checks NO EARLIER than each token's actual entry
        # timestamp + horizon, preserving entry-time order for fairness.
        eligible=sorted([x for x in rows if x["buy_quote"]],
                        key=lambda x:x["buy_at"])
        for row in eligible:
            due=row["buy_at"]+horizon
            if time.time()<due:time.sleep(due-time.time())
            sell_mark(row,f"{horizon}s")
        snap_watch(rows,f"t_plus_{horizon}s")
        for arm in arms:
            print("EXECUTABLE_FORWARD="+json.dumps(summarize(rows,arm,f"{horizon}s")),flush=True)
    # Use only completed, observed time-indexed quotes; no lookahead filtering.
    summary=[summarize(rows,a,t) for t in
        ("initial_reverse",)+(tuple(f"{h}s" for h in HORIZONS)) for a in arms]
    report={
      "test":"prospective-route-quoted-survivor-holdout",
      "read_only":True,"wallet_present":False,"jupiter_api_key_used":False,
      "trades_broadcast":0,"usd_principal_per_entry":USD_IN/1e6,
      "run_start_utc":iso(started_at),"finished_utc":iso(),
      "source_bias":"ranked GeckoTerminal plus DexScreener boosts, search and profiles",
      "ranking_rule":"Predeclared momentum and pullback quality ranks, 7/arm; separate liquidity/volume/age matched controls",
      "candidate_count":len(profiles),"selected_count":len(rows),"arms_selected":arms,
      "public_api_errors":errs,"jupiter_request_counts":dict(counts),
      "route_pnl":"(Jupiter token->USDC quoted output for originally quoted token amount) - initial $100 USDC - extra fixed USD costs",
      "additional_network_priority_uncertainty_usd":{
         "base":EXTRA_USD_BASE,"stress":EXTRA_USD_STRESS},
      "caveats":[
        "Jupiter V2 /order quotes contain router/DEX fees, but NO real swap was landed",
        "Token amount from $100 USDC quote is held hypothetically between quotes",
        "Keyless Jupiter routes may change or disappear; missing is NOT zero loss",
        "No wallet-cluster, creator, smart money, or security screening yet",
        "Ranked/boosted/search discovery creates selection bias, not all Solana tokens",
        "Positions priced sequentially, not simultaneous, elapsed times are recorded",
        "Quote returns exclude actual priority tips, landing failures, and price slippage",
        "Single 6min follow-up test not evidence of profits for 15m/1h/4h",
        "No fees billed to a user's connected private API; free keyless rate limit used",
        "One observation period cannot prove an edge"],
      "summary":summary,"rows":rows
    }
    (OUTDIR/"route_quote_holdout_report.json").write_text(json.dumps(report,indent=2))
    with open(OUTDIR/"route_quote_holdout.csv","w",newline="") as f:
        w=csv.writer(f)
        w.writerow(["arm","symbol","mint","pair","dex","liquidity_usd",
            "age_hours","score_momentum","score_recovery","buy_router",
            "buy_at_utc","token_units_bought","checkpoint","elapsed_seconds",
            "sell_router","base_net_per_100_usd","stress_net_per_100_usd","status"])
        for row in rows:
            m=row["market"];b=row["buy_quote"]
            for h,o in row["exits"].items():
                w.writerow([row["arm"],m["symbol"],m["token"],m["pair"],m["dex"],
                    m["liquidity_usd"],round(m["age_hours"],2),
                    m["scores"]["momentum"],m["scores"]["recovery"],
                    b["router"] if b else None,b["at_utc"] if b else None,
                    b["outAmount"] if b else None,h,o.get("since_buy_sec"),
                    (o.get("sell_quote") or {}).get("router"),
                    o.get("base_net_usd"),o.get("stress_net_usd"),o["status"]])
    lines=["# Jupiter keyless route-quoted survivor strategy holdout",
        "No wallet, no signing or broadcasts. Quotes are not fills. Entry candidate list locked before requesting quote.",
        f"Candidate tokens: {len(profiles)}; selected: {len(rows)}; buy routes: {counts['buy_routes']}; API requests: {counts['jupiter_order_requests']}.",
        "| Group | Horizon | Selected | Buy routes | Sell routes | Wins | Losses | Missing | Mean net USD/$100 | Stress net USD/$100 |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for g in summary:
        lines.append("| {arm} | {checkpoint} | {selected} | {buy_routes} | {sell_routes} | {wins_after_base_cost} | {losses_after_base_cost} | {missing_sell_routes} | {mean_base_net_usd_per_100} | {mean_stress_net_usd_per_100} |".format(**g))
    lines.append("\n**Compare groups only with coverage and missing routes shown. Not realized P&L.**")
    (OUTDIR/"SUMMARY.md").write_text("\n".join(lines)+"\n")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write("\n".join(lines)+"\n")
    print("QUOTE_HOLDOUT_FINAL="+json.dumps({"candidates":len(profiles),
      "selected":len(rows),"counts":dict(counts),"results":summary,
      "broadcasts":0}),flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--self-test",action="store_true")
    args=parser.parse_args()
    if args.self_test:self_test()
    else:main()

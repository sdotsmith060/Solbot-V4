#!/usr/bin/env python3
"""Keyless real-time Solana crossed-quote dislocation probe (NO TRADES).

Each locked token: 100 USDC -> token -> USDC using Jupiter V2 /order.
Revisit the SAME pre-registered list in a later pass, no outcome selection.
Crossed quotes >= 1% undergo size/$250 and repeated confirmation.
Keyless no-taker GET means Jupiter returns transaction=null, no signing.
This is NOT proof of executable arbitrage, simultaneity or net profits.
"""
import argparse
import importlib.util
import json
import math
import os
from pathlib import Path
import statistics
import sys
import time
from collections import Counter,defaultdict
from datetime import datetime,timezone

def imp(path,name):
    import importlib.util
    spec=importlib.util.spec_from_file_location(name,path)
    m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m

route=imp("qa/solana_route_quote_holdout.py","base_quote")
market=route.market
USDC=route.USDC
LID=100_000_000
TRADE_SIZE_EXTRA=250_000_000
OUT=Path("results")
MIN_RECHECK_SPREAD_USD=.75
MIN_AFTER_BUFFER_USD=1.0
ASSUMED_FIXED_TIPS_NETWORK_USD=.40
ASSUMED_ADVERSE_SLIPPAGE_USD=.60
MAX_PAIR_GAP_SEC=10
MAX_BUCKET=9
DIAGNOSTICS={
  "LAURA":"CEiGQGYpAtgP6X6RSusNg17UBEAYgWBnzsNegLyTETCH",
  "INSTAR":"9pxxZhzPLxn8ANm5oYd5zeMMBnW6K6uLWqHTTwGCpump",
  "AgenC":"5yC9BM8KUsJTPbWPLfA2N8qH1s9V8DQ3Vcw1G6Jdpump"
}
counts=Counter()
def utc():return datetime.now(timezone.utc).isoformat()

def bucket(s):
    liq=s["liquidity_usd"]
    if liq<25_000:return None
    if liq<100_000:return "thin_25k_100k"
    if liq<500_000:return "middle_100k_500k"
    return "liquid_500k_plus"

def choose(profiles,pairs):
    """Predeclare fixed size bands without looking at any Jupiter prices."""
    candidates=defaultdict(list)
    for s in profiles:
        if not s["token"] or s["token"] in {USDC,route.SOL}:continue
        if s["symbol"].upper() in {
            "USDC","USDT","SOL","WSOL","USDE","USFF","CASH","DAI",
            "PYUSD","EURC","WETH","WBTC"}:continue
        if (s["age_hours"] is None or s["age_hours"]<.75 or
            s["vol_h1"]<1500 or s["cap_usd"]<30000):continue
        b=bucket(s)
        if b:
            candidates[b].append(s)
    locked=[]
    for b in ("thin_25k_100k","middle_100k_500k","liquid_500k_plus"):
        # Sorted by LIVE, PRE-quote market liquidity and turnover.
        # Not by forward performance or Jupiter quoted profitability.
        pool=sorted(candidates[b],key=lambda x:(
            -(min(x["vol_h1"]/max(x["liquidity_usd"],1),4)),
            -x["liquidity_usd"],x["pair"]))
        for s in pool[:MAX_BUCKET]:
            locked.append({"cohort":b,"market":s,"diagnostic":False})
    chosen={x["market"]["token"] for x in locked}
    for name,mint in DIAGNOSTICS.items():
        if mint in chosen:continue
        locked.append({"cohort":"historic_sentinel","market":{
            "token":mint,"symbol":name,"pair":None,
            "liquidity_usd":None,"age_hours":None},"diagnostic":True})
    for r in locked:r["observations"]=[]
    return locked,dict((b,len(candidates[b])) for b in candidates)

def list_venues(q):
    names=[];amms=[]
    for leg in q.get("routePlan") or []:
        info=leg.get("swapInfo") or {}
        names.append(info.get("label","?"))
        amms.append(info.get("ammKey","?"))
    return names,amms

def two_sided_quote(r,principal,phase):
    mint=r["market"]["token"]
    record={"phase":phase,"principal_usd":principal/1e6,
            "observed_at_utc":utc(),"valid":False}
    try:
        b=route.jup_order(USDC,mint,principal)
        s=route.jup_order(mint,USDC,int(b["outAmount"]))
        elapsed=s["at"]-b["at"]
        v1,amm1=list_venues(b)
        v2,amm2=list_venues(s)
        profit=int(s["outAmount"])/1e6-principal/1e6
        record.update({
            "buy":b,"sell":s,"elapsed_quote_gap_sec":round(elapsed,3),
            "buy_venues":v1,"sell_venues":v2,
            "overlapping_pool_ids":list(set(amm1)&set(amm2)),
            "cross_pool_route":not set(amm1).intersection(amm2),
            "quoted_pnl_before_extra_cost_usd":round(profit,6),
            "net_after_fixed_cost_usd":round(profit-ASSUMED_FIXED_TIPS_NETWORK_USD,6),
            "stress_net_usd":round(profit-ASSUMED_FIXED_TIPS_NETWORK_USD-
                ASSUMED_ADVERSE_SLIPPAGE_USD*(principal/LID),6),
            "valid":elapsed>=0 and elapsed<=MAX_PAIR_GAP_SEC and
                b.get("router")=="metis" and s.get("router")=="metis",
            "quote_not_fill":True
        })
        counts["paired_success"]+=1
    except Exception as ex:
        record.update({"error":str(ex)[:200],"status":"NO_ROUTE_OR_ERROR"})
        counts["paired_fail"]+=1
    r["observations"].append(record)
    return record

def reconfirm(r,base_phase):
    record=r["observations"][-1]
    if (not record.get("valid") or
        record.get("net_after_fixed_cost_usd",-1e8)<MIN_RECHECK_SPREAD_USD):
        return
    # Recheck exactly TWO separated quotes + scaled position to reject
    # stale markets and tiny fixed-amount artifacts.
    counts["reconfirmation_candidates"]+=1
    for seq in ("confirm1","confirm2"):
        r0=two_sided_quote(r,LID,base_phase+"_"+seq)
        if seq=="confirm1":time.sleep(7)
        if not r0.get("valid"):return
    two_sided_quote(r,TRADE_SIZE_EXTRA,base_phase+"_size250")

def summary(rows):
    results=[]
    for cohort in sorted(set(x["cohort"] for x in rows)):
        objs=[x for x in rows if x["cohort"]==cohort]
        observations=[o for x in objs for o in x["observations"]
             if o["phase"] in ("scan1","scan2") and o.get("valid")]
        pnl=[o["net_after_fixed_cost_usd"] for o in observations]
        crossed=[o for o in observations if o["net_after_fixed_cost_usd"]>MIN_AFTER_BUFFER_USD]
        results.append({
            "cohort":cohort,"tokens":len(objs),
            "initial_or_repeat_paired_quotes":len(observations),
            "positive_over_cost":len(crossed),
            "mean_after_fixed_cost_usd":round(statistics.mean(pnl),4) if pnl else None,
            "median_after_fixed_cost_usd":round(statistics.median(pnl),4) if pnl else None,
            "best_crossed_quote_usd":round(max(pnl),4) if pnl else None,
            "worst_quote_usd":round(min(pnl),4) if pnl else None})
    persisting=[]
    for r in rows:
        obs=r["observations"]
        validated=[o for o in obs if o.get("valid") and
            o.get("stress_net_usd",0)>0 and
            o.get("net_after_fixed_cost_usd",0)>=MIN_AFTER_BUFFER_USD]
        confirm_names={o["phase"].split("_")[0] for o in validated}
        # require scan1 or scan2 + confirm1 + confirm2 + size250 in SAME phase
        for scan in ("scan1","scan2"):
            names={o["phase"] for o in validated}
            if ({scan,scan+"_confirm1",scan+"_confirm2",
                 scan+"_size250"} <= names):
                persisting.append({
                    "symbol":r["market"]["symbol"],
                    "mint":r["market"]["token"],
                    "cohort":r["cohort"],
                    "sample":scan,
                    "observations":{
                        k:next(o["stress_net_usd"] for o in validated if o["phase"]==k)
                        for k in (scan,scan+"_confirm1",scan+"_confirm2",scan+"_size250")}
                })
    return results,persisting

def selftest():
    s={"liquidity_usd":90000}
    assert bucket(s)=="thin_25k_100k"
    assert bucket({"liquidity_usd":101000})=="middle_100k_500k"
    assert bucket({"liquidity_usd":500000})=="liquid_500k_plus"
    assert bucket({"liquidity_usd":1000}) is None
    assert route.net_usd({"outAmount":"102000000"},.4)==1.6
    assert LID==100_000_000
    print("ARBITRAGE_DISLOCATION_SELF_TEST_OK",flush=True)

def save(stage,rows,coverage=None):
    OUT.mkdir(exist_ok=True)
    (OUT/f"{stage}.json").write_text(json.dumps({
        "at_utc":utc(),"stage":stage,"coverage":coverage,
        "rows":rows,"no_wallet_or_broadcast":True},indent=2))

def main():
    OUT.mkdir(exist_ok=True)
    sources,errors=market.discover()
    listed,err=market.batch_pairs(sorted(sources));errors+=err
    extra,extra_src,er2=market.supplemental_pairs();errors+=er2
    listed.update(extra)
    for id,src in extra_src.items():
        sources[id]=sorted(set(sources.get(id,[])+src))
    # Deduping and eligibility fields depend on public market data, not
    # Jupiter loop returns. Keep low-liquidity pools to test crossed quotes.
    raw=[]
    seen={}
    for id,p in listed.items():
        s=market.as_snapshot(p)
        if s and s["token"] and s["price_usd"]>0 and s["age_hours"] is not None:
            if s["token"] not in seen or s["liquidity_usd"]>seen[s["token"]]["liquidity_usd"]:
                seen[s["token"]]=s
    raw=list(seen.values())
    rows,coverage=choose(raw,listed)
    print("DISLOCATION_DISCOVERY="+json.dumps({
       "market_pairs":len(listed),"unique_mints":len(raw),
       "selected":len(rows),"bucket_eligible":coverage,
       "errors":errors[:3]}),flush=True)
    if len(rows)<14 or len([r for r in rows if not r["diagnostic"]])<12:
        raise RuntimeError("INSUFFICIENT_DISLOCATION_COVERAGE")
    save("locked_universe_before_any_routes",rows,coverage)
    proof=route.jup_order(USDC,route.SOL,1_000_000)
    print("KEYLESS_PREFLIGHT="+json.dumps({
        "quote":True,"router":proof["router"],
        "transaction_null":proof.get("transaction_is_null")}),flush=True)
    # Scan all pre-selected tokens twice, never omit losers on second pass.
    for scan in ("scan1","scan2"):
        for idx,r in enumerate(rows):
            first=two_sided_quote(r,LID,scan)
            # No conditional entry or actual trading; confirm only interesting
            # quotes to minimize free API requests.
            reconfirm(r,scan)
            if (idx+1)%6==0 or idx+1==len(rows):
                print("DISLOCATION_PROGRESS="+json.dumps({
                  "scan":scan,"processed":idx+1,"total":len(rows),
                  "api_calls":route.counts["jupiter_order_requests"],
                  "paired_success":counts["paired_success"],
                  "rechecks":counts["reconfirmation_candidates"]}),flush=True)
        save(scan+"_complete",rows,coverage)
    groups,persistent=summary(rows)
    report={
        "study":"fresh_keyless_cross_pool_atomic_arbitrage_feasibility",
        "wallet_used":False,"broadcasts":0,"api_key_required":False,
        "quoted_positions_usdc":[100,250],"calls":dict(route.counts),
        "checks":dict(counts),"cohorts":groups,"reconfirmed_crossed_quotes":persistent,
        "locked_before_quote":True,
        "historic_sentinels_separated":True,
        "fixed_network_plus_tip_estimate_usd":ASSUMED_FIXED_TIPS_NETWORK_USD,
        "extra_adverse_slippage_usd_for_100":ASSUMED_ADVERSE_SLIPPAGE_USD,
        "minimum_buffer_after_fixed_usd":MIN_AFTER_BUFFER_USD,
        "missing_routes":"Included in counts, never called profitable",
        "warnings":[
          "Quotes 2.5+ seconds apart on keyless public Jupiter endpoint, NOT same-slot",
          "Even positive repeat quotes cannot guarantee atomic executable arbitration",
          "Onchain atomic/Jito construction and simulation, competitive tip and state checks still required",
          "Metis routing only qualifies; RFQ/prop AMM contracts may not be buildable atomically",
          "Multi-hop routes may conflict or change within a slot; no proof of closing both legs",
          "Network tips and slippage are scenario assumptions only",
          "Quoted sizes use token units from buy quote, no wallet or transaction executed",
          "Market sample is biased to public ranking and promotional feeds, not the entire network",
          "Historical sentinels from prior samples must not be counted as new successes",
          "High-liquidity vs thin markets are different risk groups; liquidity rug risks not screened",
          "Do not fund a bundle from this output without actual onchain route simulation"
        ],
        "source_errors":errors,"rows":rows,
    }
    (OUT/"dislocation_report.json").write_text(json.dumps(report,indent=2))
    md=["# New real-time quoted cross-pool price discrepancy probe",
        "All read-only Jupiter V2 keyless orders, no wallet, no SOL spent.",
        "Two cold predefined scans. Positive quote requires extra fixed cost buffer and two rechecks plus size scaling.",
        "| Cohort | Tokens | Paired quotes | +$1 quoted profits | Avg after fixed cost/$100 | Best |",
        "|---|---:|---:|---:|---:|---:|"]
    for g in groups:
        md.append("| {cohort} | {tokens} | {initial_or_repeat_paired_quotes} | {positive_over_cost} | {mean_after_fixed_cost_usd} | {best_crossed_quote_usd} |".format(**g))
    md.append(f"\n**Conservative repeated cross-quote candidates: {len(persistent)}.** Quotes are not executable fill evidence.")
    for p in persistent:
        md.append("- "+p["symbol"]+" "+p["mint"]+" "+str(p["observations"]))
    (OUT/"SUMMARY.md").write_text("\n".join(md)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(md)+"\n")
    print("DISLOCATION_FINAL="+json.dumps({
       "summary":groups,"reconfirmed":persistent,"counts":dict(counts),
       "api_calls":dict(route.counts),"broadcasts":0}),flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--self-test",action="store_true")
    args=parser.parse_args()
    if args.self_test:selftest()
    else:main()

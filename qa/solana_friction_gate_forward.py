#!/usr/bin/env python3
"""Prospective NO-SPEND Solana signal test: paired Jupiter quote friction.

Upgrades vs previous holdout:
  1. each $100 buy immediately followed by an exact-quantity reverse quote,
     not buying the whole list before reversing, so actual time gap is known;
  2. entry friction and precommitted 'no-chase' gates are frozen at t0,
     BEFORE 120/300 second outcomes are observed;
  3. matched controls, all-coin benchmark, missing-route penalties and
     incremental price drift over the SAME TOKEN's immediate reverse quote;
  4. all routing quotes are keyless and do not build or broadcast swaps.

No data here can prove fill price, actual landing, or realized profitability.
"""
import argparse
import datetime as dt
import importlib.util
import json
import math
import os
import pathlib
import statistics
import sys
import time
from collections import Counter

spec=importlib.util.spec_from_file_location("quote_base","qa/solana_route_quote_holdout.py")
base=importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
market=base.market

base.COHORT_LIMIT=6
TEST_HORIZONS=(120,300)
MAIN_COST=.20
STRESS_COST=1.50
OUT=pathlib.Path("results")
COUNTS=Counter()
MIN_MARK_COVERAGE=.60

def iso():
    return dt.datetime.now(dt.timezone.utc).isoformat()

def clean_pool(s):
    # These screens are fixed before the run; not optimized using outcomes.
    sym=(s.get("symbol") or "").upper()
    if any(x in sym for x in ("USD","USDT","USDC")):return False
    if sym in {"CASH","USFF","WETH","USDE","DAI","PYUSD"}:return False
    if s.get("cap_usd",0)<200_000:return False
    if s.get("age_hours",0)<6:return False
    return True

def models(row):
    """DECIDE at t0, never revisit the entry gate using forward prices."""
    m=row["market"]
    q=row.get("entry_quote")
    rev=row.get("immediate_reverse")
    if not q or not rev:
        return {"route_low_friction":False,"stabilized_pullback":False,
                "tradable":False,"why":"NO_PAIRED_QUOTE"}
    # Quote output already accounts for router swap input/output amounts.
    # This is a paired quote, NOT the hypothetical result of 2 landed tx.
    output=int(rev["outAmount"])/1e6
    friction_pct=(100-output)
    dt_sec=rev["at"]-q["at"]
    valid_timing=0<=dt_sec<=12
    valid_route=(valid_timing and -0.25 <= friction_pct <= 3.0)
    low_friction=(valid_route and friction_pct<=1.0)
    no_chase=(-4.5<=m["change_m5"]<=1.25 and
              -4<=m["change_h1"]<=40 and
              m["buy_ratio"]>=.52 and
              m["age_hours"]>=6)
    # T0 predeclared stabilization research rule - no future data.
    stabilized=(low_friction and no_chase and m["change_h1"]>=0.5
                and m["vol_h1"]>=8000 and m["liquidity_usd"]>=50000)
    return {"route_low_friction":low_friction,
        "stabilized_pullback":stabilized,
        "tradable":valid_route,
        "no_chase":no_chase,
        "roundtrip_quote_friction_usd":round(friction_pct,5),
        "paired_quote_age_seconds":round(dt_sec,3),
        "why":"PASS" if valid_route else "STALE_OR_ABNORMAL_PAIR"}

def synthetic_pnl(row,mark):
    """Floating mark from an exit route vs exact tokens from first $100 buy."""
    if not mark:return None,None
    val=int(mark["outAmount"])/1e6-100
    return round(val-MAIN_COST,5),round(val-STRESS_COST,5)

def t0_row(row):
    mint=row["market"]["token"]
    row.update(entry_quote=None,immediate_reverse=None,quotes={},errors=[],gates={})
    try:
        q=base.jup_order(base.USDC,mint,base.USD_IN)
        row["entry_quote"]=q
        COUNTS["buy_quotes"]+=1
        try:
            rev=base.jup_order(mint,base.USDC,int(q["outAmount"]))
            row["immediate_reverse"]=rev
            COUNTS["paired_reverse_quotes"]+=1
        except Exception as ex:
            row["errors"].append("PAIR_SELL_FAILED "+str(ex)[:150])
            COUNTS["paired_reverse_failure"]+=1
    except Exception as ex:
        row["errors"].append("BUY_FAILED "+str(ex)[:150])
        COUNTS["buy_failed"]+=1
    row["gates"]=models(row)
    row["quote_at_utc"]=iso()

def checkpoint(row,seconds):
    name=str(seconds)+"s"
    q=row.get("entry_quote")
    if not q:
        row["quotes"][name]={"status":"NO_BUY_ROUTE","valid_mark":False}
        return
    due=q["at"]+seconds
    if time.time()<due:time.sleep(due-time.time())
    try:
        mark=base.jup_order(row["market"]["token"],base.USDC,int(q["outAmount"]))
        elapsed=mark["at"]-q["at"]
        # The read-only quote is not guaranteed to be at the exact second;
        # reject late marks rather than selecting a favorable later price.
        if elapsed>seconds+45:
            row["quotes"][name]={"status":"STALE_MARK","elapsed":round(elapsed,2),
                                 "valid_mark":False}
            COUNTS["stale"]+=1
            return
        base_net,stress_net=synthetic_pnl(row,mark)
        initial=row["immediate_reverse"]
        drift=(int(mark["outAmount"])-int(initial["outAmount"]))/1e6 if initial else None
        row["quotes"][name]={"status":"PRICED","valid_mark":True,
            "mark":mark,"elapsed_seconds":round(elapsed,3),
            "base_net_usd":base_net,"stress_net_usd":stress_net,
            "intrinsic_mark_drift_usd":round(drift,5) if drift is not None else None}
        COUNTS["mark_priced"]+=1
    except Exception as ex:
        COUNTS["mark_no_route"]+=1
        row["quotes"][name]={"status":"NO_SELL_ROUTE","valid_mark":False,
                "reason":str(ex)[:160]}

def summarize(rows,label,match,h):
    if match=="arm":
        subset=[r for r in rows if r["arm"]==label]
    elif match=="gate":
        subset=[r for r in rows if r["gates"].get(label)]
    else:
        subset=rows[:]
    quoted=[r for r in subset if r.get("entry_quote")]
    marks=[r["quotes"].get(h,{}) for r in quoted]
    valued=[m for m in marks if m.get("valid_mark")]
    vals=[m["base_net_usd"] for m in valued]
    stress=[m["stress_net_usd"] for m in valued]
    miss=len(quoted)-len(valued)
    drift=[m["intrinsic_mark_drift_usd"] for m in valued
           if m.get("intrinsic_mark_drift_usd") is not None]
    return {"label":label,"match":match,"horizon":h,
        "candidates":len(subset),"buy_quotes":len(quoted),
        "paired_reverse":sum(bool(x.get("immediate_reverse")) for x in subset),
        "priced":len(vals),"missing":miss,
        "wins":sum(v>0 for v in vals),"losses":sum(v<=0 for v in vals),
        "mean_base_net_per_100":round(statistics.mean(vals),4) if vals else None,
        "median_base_net_per_100":round(statistics.median(vals),4) if vals else None,
        "mean_stress_net_per_100":round(statistics.mean(stress),4) if stress else None,
        "mean_friction_adjusted_drift_usd":round(statistics.mean(drift),4) if drift else None,
        "sum_base_net":round(sum(vals),4),
        "remove_biggest_winner_net":round(sum(vals)-max(vals),4) if len(vals)>1 else None,
        "missing_as_full_loss_net":round(sum(vals)-100*miss,4)}

def self_test():
    snap={"pair":"X","token":"M","liquidity_usd":200000,
        "vol_h1":100000,"age_hours":30,"change_h1":5,"change_m5":-1.5,
        "buy_ratio":.64,"cap_usd":4000000,"symbol":"AAA"}
    r={"market":snap,
       "entry_quote":{"outAmount":"1000000","at":100},
       "immediate_reverse":{"outAmount":"99500000","at":103}}
    check=models(r)
    assert check["route_low_friction"] and check["stabilized_pullback"]
    assert check["roundtrip_quote_friction_usd"]==.5
    assert not models(dict(r,immediate_reverse={"outAmount":"80000000","at":103}))["route_low_friction"]
    assert not models(dict(r,immediate_reverse={"outAmount":"99500000","at":200}))["route_low_friction"]
    assert synthetic_pnl(r,{"outAmount":"101500000"})==(1.3,0.)
    assert not clean_pool(dict(snap,symbol="USFF"))
    print("FRICTION_AWARE_SELF_TEST_OK",flush=True)

def finish(rows,sources,eligible,api_errors):
    results=[]
    for h in ("120s","300s"):
        for label in ("ranked_momentum","ranked_recovery","matched_control"):
            results.append(summarize(rows,label,"arm",h))
        for label in ("route_low_friction","stabilized_pullback"):
            results.append(summarize(rows,label,"gate",h))
        results.append(summarize(rows,"all_selected","all",h))
    report={"study":"fresh_quote_pair_friction_aware_holdout",
        "read_only":True,"wallet_used":False,"paid_api_key_used":False,"broadcasts":0,
        "candidate_universe":eligible,"selected":len(rows),"sources_unique":len(sources),
        "additional_cost_usd_per_entry":{"base":MAIN_COST,"stress":STRESS_COST},
        "initial_reverse_method":"Each $100 USDC/token buy quote immediately followed by exact output token amount sell quote",
        "initial_reverse_is_not_trade_fill":True,
        "gates_frozen_before_forward_marks":True,
        "gating_rules":{"route_low_friction":"paired reverse quote loss <=$1 with 12s maximum and no abnormal positive spread",
             "stabilized_pullback":"low friction, 5m between -4.5% and 1.25%, 1h 0.5%-40%, 5m buys >=52%, age >=6h, h1 vol >=8000, liquidity >=50000"},
        "data_limitations":[
           "Jupiter keyless no-taker quote is a price estimate, not a submitted swap",
           "No quotes contain realized network landing, mev tips, signed account balances",
           "Ranking discovery is biased (GT rankings and DexScreener search/boost)",
           "No independent buyer wallet histories or creator/insider link checks",
           "One period, overlapping token identities may recur across previous runs",
           "Not 1h or 24h continuation; only 2m and 5m future quoted exits",
           "Paired reverse quotes separated by several seconds, no slot-atomic guarantee",
           "Missing reverse routes always counted; no imputation as a profitable exit"],
        "public_api_errors":api_errors,"request_counts":dict(COUNTS),
        "jupiter_request_counts":dict(base.counts),"results":results,"rows":rows}
    OUT.joinpath("friction_forward.json").write_text(json.dumps(report,indent=2))
    md=["# Prospective Solana friction-aware quote holdout",
        f"Universe: {eligible} tokens; selected: {len(rows)}. All no-spend keyless quotes.",
        "| Cohort | Exit | Selected | Quoted | Priced | Wins | Losses | Missing | Mean net/$100 | Median net/$100 | Stress mean/$100 |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for x in results:
        md.append("| {label} | {horizon} | {candidates} | {buy_quotes} | {priced} | {wins} | {losses} | {missing} | {mean_base_net_per_100} | {median_base_net_per_100} | {mean_stress_net_per_100} |".format(**x))
    md.append("\n**No filled trades. Quote model only; missing/stale outcomes remain failures to price.**")
    OUT.joinpath("SUMMARY.md").write_text("\n".join(md)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(md)+"\n")
    print("FRICTION_FINAL="+json.dumps({"eligible":eligible,"selected":len(rows),
        "counts":dict(COUNTS),"jupiter":dict(base.counts),
        "results":results,"broadcasts":0}),flush=True)

def main():
    OUT.mkdir(exist_ok=True)
    sources,errors=market.discover()
    pairs,errs=market.batch_pairs(sorted(sources));errors+=errs
    supplement,sorig,e2=market.supplemental_pairs()
    errors+=e2;pairs.update(supplement)
    for pair,src in sorig.items():
        sources[pair]=sorted(set(sources.get(pair,[])+src))
    profiles=market.dedupe(pairs,sources)
    qualified=[p for p in profiles if clean_pool(p)]
    rows,arms=base.select(qualified)
    print("SCREEN="+json.dumps({"pairs":len(pairs),"eligible":len(profiles),
      "fresh_quality_eligible":len(qualified),"arms":arms,"errors":errors[:3]}),flush=True)
    if len(rows)<9 or min(arms.values())<2:
        raise RuntimeError("INSUFFICIENT_COHORT: no valid size-matched forward comparison")
    OUT.joinpath("cohorts_locked_before_quotes.json").write_text(json.dumps({
        "at":iso(),"candidate_count":len(qualified),"rows":rows},indent=2))
    # Preflight free keyless endpoint; no test wallet/credential.
    hello=base.jup_order(base.USDC,base.SOL,1_000_000)
    print("KEYLESS_ROUTING_VERIFIED="+str(hello["router"]),flush=True)
    for i,row in enumerate(rows):
        t0_row(row)
        if (i+1)%4==0 or i+1==len(rows):
            print("T0_PAIR_PROGRESS="+json.dumps({"done":i+1,
                "buy":COUNTS["buy_quotes"],"paired":COUNTS["paired_reverse_quotes"],
                "low_friction":sum(bool(x.get("gates",{}).get("route_low_friction")) for x in rows),
                "stabilized":sum(bool(x.get("gates",{}).get("stabilized_pullback")) for x in rows)}),flush=True)
    OUT.joinpath("entry_gate_frozen.json").write_text(json.dumps({
        "at":iso(),"rows":rows},indent=2))
    if COUNTS["buy_quotes"]<6 or COUNTS["paired_reverse_quotes"]<6:
        raise RuntimeError("INSUFFICIENT_PAIRED_ROUTE_QUOTES: not an interpretable forward test")
    # All forward marks strictly after t0 gate freeze.
    for h in TEST_HORIZONS:
        for row in sorted(rows,key=lambda x:x.get("entry_quote",{}).get("at",1e25)
                        if x.get("entry_quote") else 1e25):
            checkpoint(row,h)
        OUT.joinpath(f"after_{h}s_locked.json").write_text(json.dumps({
            "at":iso(),"rows":rows},indent=2))
        for cohort in ("ranked_momentum","ranked_recovery","matched_control"):
            print("FRICTION_PROGRESS="+json.dumps(summarize(rows,cohort,"arm",str(h)+"s")),flush=True)
        print("GATE_PROGRESS="+json.dumps(summarize(rows,"stabilized_pullback","gate",str(h)+"s")),flush=True)
    finish(rows,sources,len(qualified),errors)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--self-test",action="store_true")
    args=parser.parse_args()
    if args.self_test:self_test()
    else:main()

#!/usr/bin/env python3
"""Fresh, public-API, no-spend Solana survivor momentum confirmation experiment.

This registers watchlists BEFORE taking later prices. Rebound and continuation
signals are frozen at discovery and must independently confirm at t+90s.
Controls were selected from the same discoverable universe at t0 and enter
at the same decision time. This does NOT establish verified smart-money quality.
No GitHub Secrets, wallets, trades, order placement, or paid APIs are used.
"""
import argparse
import csv
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.request
import urllib.error
from collections import Counter
from pathlib import Path

GT = "https://api.geckoterminal.com/api/v2"
DX = "https://api.dexscreener.com/latest/dex/pairs/solana/"
HEAD = {"Accept":"application/json;version=20230302",
        "User-Agent":"Solbot-NoSpend-SurvivorHoldout/1.0"}
NOW = lambda: time.time()
DEPRIORITIZE = {"SOL","WSOL","USDC","USDT","JUP","WBTC","WETH","ETH","BTC"}
PRINCIPAL_USD=100.0
# Round trip, not per-side; these are stated cost assumptions, not fills.
COSTS = {"optimistic":(100,.10),"base":(250,.20),"stress":(400,.50)}
MAX_SELECTED_PER_ARM=24
CHECKPOINTS=(120,300)
PAGES = (("trending_pools",1),("trending_pools",2),
         ("new_pools",1),("new_pools",2),
         ("pools",1),("pools",2))

def n(value, default=0.):
    try:
        v=float(value)
        return v if math.isfinite(v) else default
    except (ValueError,TypeError,OverflowError):
        return default

def http_json(url, tries=2):
    error=None
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(
                 urllib.request.Request(url, headers=HEAD),timeout=18) as r:
                return json.load(r)
        except (urllib.error.HTTPError,urllib.error.URLError,TimeoutError,
                OSError,ValueError) as exc:
            error=str(exc)[:150]
            if attempt+1<tries:time.sleep(1.2)
    raise RuntimeError("PUBLIC_ENDPOINT_FAILED "+url.split("?")[0]+" "+str(error))

def discover():
    """Intentionally fixed bounded sampling: 6 public GT requests maximum."""
    pool_sources={}
    errors=[]
    for i,(section,page) in enumerate(PAGES):
        if i:time.sleep(7.5)
        url=f"{GT}/networks/solana/{section}?page={page}"
        try:
            response=http_json(url,tries=1)
            for p in response.get("data",[]):
                a=p.get("attributes") or {}
                address=a.get("address")
                if address and 30<=len(address)<=50:
                    source=pool_sources.setdefault(address,set())
                    source.add(f"{section}:{page}")
        except Exception as ex:
            errors.append(str(ex))
    return {k:sorted(v) for k,v in pool_sources.items()}, errors

def batch_pairs(addresses):
    result={}
    errs=[]
    for start in range(0,len(addresses),18):
        ids=addresses[start:start+18]
        if not ids:continue
        try:
            payload=http_json(DX+",".join(ids))
            for p in payload.get("pairs") or []:
                if p.get("chainId")=="solana" and p.get("pairAddress") in ids:
                    result[p["pairAddress"]]=p
        except Exception as ex:
            errs.append(str(ex))
        if start+18<len(addresses):time.sleep(.4)
    return result,errs

def supplemental_pairs():
    """Keyless DexScreener discovery, clearly label ranking/promotion bias.

    These are public API routes, NOT user-paid credits. Search queries are a
    predetermined fixed basket. New pairs are not cherry-picked by outcome.
    """
    found={}
    origins={}
    errors=[]
    token_sources={}
    for path,label in [
        ("token-boosts/top/v1","boost_top"),
        ("token-boosts/latest/v1","boost_latest"),
        ("token-profiles/latest/v1","profile_latest")
    ]:
        try:
            rows=http_json("https://api.dexscreener.com/"+path,tries=1)
            if not isinstance(rows,list):continue
            for x in rows:
                if x.get("chainId")!="solana":continue
                mint=x.get("tokenAddress")
                if mint and 30<=len(mint)<=50:
                    token_sources.setdefault(mint,set()).add(label)
        except Exception as exc:
            errors.append(str(exc))
        time.sleep(.5)
    # Batch up to 30 token mints per request to keep request counts low.
    mints=list(token_sources)[:120]
    for start in range(0,len(mints),25):
        batch=mints[start:start+25]
        if not batch:continue
        url="https://api.dexscreener.com/tokens/v1/solana/"+",".join(batch)
        try:
            rows=http_json(url,tries=1)
            if not isinstance(rows,list):continue
            for p in rows:
                if p.get("chainId")!="solana":continue
                pair=p.get("pairAddress")
                base=(p.get("baseToken") or {}).get("address")
                if pair and base in token_sources:
                    found[pair]=p
                    origins.setdefault(pair,set()).update(token_sources[base])
        except Exception as exc:
            errors.append(str(exc))
        time.sleep(.35)
    # A fixed set of searches for additional mature, active tokens. Search is
    # name/metadata biased and results must never be presented as all Solana.
    for q in ("pump","meme","ai","dog","cat","bonk"):
        url="https://api.dexscreener.com/latest/dex/search?q="+q
        try:
            payload=http_json(url,tries=1)
            for p in (payload.get("pairs") or []):
                if p.get("chainId")!="solana":continue
                pair=p.get("pairAddress")
                if pair:
                    found[pair]=p
                    origins.setdefault(pair,set()).add("dex_search_"+q)
        except Exception as exc:
            errors.append(str(exc))
        time.sleep(.45)
    return found,{k:sorted(v) for k,v in origins.items()},errors

def as_snapshot(pair):
    if not pair:return None
    liquidity=n((pair.get("liquidity") or {}).get("usd"))
    price=n(pair.get("priceUsd"))
    tx5=(pair.get("txns") or {}).get("m5") or {}
    v=pair.get("volume") or {}
    pc=pair.get("priceChange") or {}
    buys=n(tx5.get("buys"))
    sells=n(tx5.get("sells"))
    created=n(pair.get("pairCreatedAt"))
    base=pair.get("baseToken") or {}
    quote=pair.get("quoteToken") or {}
    return {
        "pair":pair.get("pairAddress"),"token":base.get("address"),
        "symbol":base.get("symbol"),
        "quote_symbol":quote.get("symbol"),
        "dex":pair.get("dexId"),
        "url":pair.get("url"),
        "created_ms":created,"age_hours":(NOW()*1000-created)/3_600_000 if created else None,
        "price_usd":price,"liquidity_usd":liquidity,
        "cap_usd":n(pair.get("marketCap")) or n(pair.get("fdv")),
        "cap_type":"marketCap" if n(pair.get("marketCap")) else "FDV proxy",
        "vol_m5":n(v.get("m5")),"vol_h1":n(v.get("h1")),
        "change_m5":n(pc.get("m5")),"change_h1":n(pc.get("h1")),
        "change_h6":n(pc.get("h6")),
        "buys_m5":buys,"sells_m5":sells,
        "buy_ratio":buys/(buys+sells) if buys+sells else 0,
        "total_tx_m5":buys+sells
    }

def universe_ok(s):
    if not s or not s["pair"] or not s["token"] or not s["price_usd"]:
        return False
    return (s["symbol"] not in DEPRIORITIZE and
            s["age_hours"] is not None and 2<=s["age_hours"]<=24*365*5 and
            25_000<=s["liquidity_usd"]<=100_000_000 and
            50_000<=s["cap_usd"]<=2_000_000_000 and
            s["vol_h1"]>=5_000 and s["total_tx_m5"]>=2 and
            s["vol_m5"]>=100 and
            -50<s["change_h1"]<100)

def arm(s):
    """Frozen PRE-entry watch classification; no future input allowed."""
    if not universe_ok(s):return "ineligible"
    if (s["change_h1"]>=2 and -8<=s["change_m5"]<=1.5
        and s["buy_ratio"]>=.50 and s["vol_h1"]>=8_000):
        return "rebound_watch"
    if (3<=s["change_h1"]<=65 and 1.5<s["change_m5"]<=12
        and s["buy_ratio"]>=.53 and s["change_h6"]>=-30
        and s["vol_h1"]>=8_000):
        return "continuation_watch"
    return "control_watch"

def discovery_diagnostics(pairs):
    counters=Counter()
    for pair in pairs.values():
        x=as_snapshot(pair)
        if not x or not x["pair"] or not x["token"] or x["price_usd"]<=0:
            counters["missing_price_or_identity"]+=1;continue
        if x["symbol"] in DEPRIORITIZE:counters["base_stable_or_major"]+=1
        if x["age_hours"] is None:counters["missing_pair_age"]+=1
        elif x["age_hours"]<2:counters["under_2h_age"]+=1
        if x["liquidity_usd"]<25000:counters["under_25k_liquidity"]+=1
        if x["cap_usd"]<50000:counters["under_50k_cap"]+=1
        if x["vol_h1"]<5000:counters["under_5k_h1_vol"]+=1
        if x["total_tx_m5"]<2:counters["under_2_5m_trades"]+=1
        if x["vol_m5"]<100:counters["under_100_m5_volume"]+=1
        if universe_ok(x):counters["eligible"]+=1
    return dict(counters)

def dedupe(pairs,source):
    # A token may have multiple venues; choose ONE best liquid pair at t0
    # without consulting any future prices.
    chosen={}
    for id,p in pairs.items():
        s=as_snapshot(p)
        if not universe_ok(s):continue
        token=s["token"]
        s["discovery_sources"]=source.get(id,[])
        if token not in chosen or (s["liquidity_usd"],s["vol_h1"]) > (
                    chosen[token]["liquidity_usd"],chosen[token]["vol_h1"]):
            chosen[token]=s
    return list(chosen.values())

def lock_watchlist(candidates):
    groups={x:[] for x in ("rebound_watch","continuation_watch","control_watch")}
    for s in candidates:groups[arm(s)].append(s)
    # Sort within arm only using pre-test liquidity, volume and pool age.
    for a in groups:
        groups[a].sort(key=lambda s:(-s["vol_h1"],-s["liquidity_usd"],s["pair"]))
    signal_pool=groups["rebound_watch"][:MAX_SELECTED_PER_ARM] + groups["continuation_watch"][:MAX_SELECTED_PER_ARM]
    # Controls matched to signal candidates by liquidity and vol; score
    # comparisons do not use future performance.
    control=groups["control_watch"]
    def distance(x,y):
        return (abs(math.log(max(1,x["liquidity_usd"])/max(1,y["liquidity_usd"])))+
                .55*abs(math.log(max(1,x["vol_h1"])/max(1,y["vol_h1"])))+
                .18*abs(math.log(max(1,x["age_hours"])/max(1,y["age_hours"]))))
    assigned=[]
    for row in signal_pool:
        if not control or len(assigned)>=MAX_SELECTED_PER_ARM:break
        best=min(range(len(control)),key=lambda j:distance(control[j],row))
        assigned.append(control.pop(best))
    if not assigned:assigned=groups["control_watch"][:MAX_SELECTED_PER_ARM]
    rows=[]
    for label,selection in (
        ("rebound_watch",groups["rebound_watch"][:MAX_SELECTED_PER_ARM]),
        ("continuation_watch",groups["continuation_watch"][:MAX_SELECTED_PER_ARM]),
        ("control_watch",assigned)):
        for x in selection:
            rows.append({"arm":label,"baseline":x,"selection_utc":dt.datetime.now(dt.timezone.utc).isoformat(),
                         "confirmed":None,"enter":None,"entry_timestamp_utc":None,"outcomes":{}})
    return rows, {k:len(v) for k,v in groups.items()}

def should_enter(row,current):
    b=row["baseline"]
    if not current or not current["price_usd"]:
        return False,"NO_MARK"
    if current["liquidity_usd"]<max(25000,b["liquidity_usd"]*.7):
        return False,"LIQUIDITY_DRAIN"
    if row["arm"]=="control_watch":
        return True,"SAME_TIME_CONTROL"
    # Confirmation is evaluated at the predeclared +90s decision time.
    move=(current["price_usd"]/b["price_usd"]-1)*100
    if row["arm"]=="rebound_watch":
        good=(current["change_m5"]>=0 and current["buy_ratio"]>=.53
              and -.8 <= move <= 7)
        return good,"CONFIRMED_RECOVERY" if good else "FAILED_RECOVERY"
    good=(current["buy_ratio"]>=.55 and current["change_m5"]>=0
          and 0.1<=move<=8)
    return good,"CONFIRMED_CONTINUATION" if good else "FAILED_CONTINUATION"

def pnl(entry,mark,scenario):
    if not entry or not mark or mark["price_usd"]<=0 or entry["price_usd"]<=0:
        return None
    if mark["liquidity_usd"]<max(25000,entry["liquidity_usd"]*.5):
        return None
    bps,fixed=COSTS[scenario]
    return round(PRINCIPAL_USD*((mark["price_usd"]/entry["price_usd"])*(1-bps/10000)-1)-fixed,5)

def summarize(rows,group,h):
    taken=[r for r in rows if r["arm"]==group and r["enter"]]
    marks=[r["outcomes"].get(h,{}).get("base_net_usd") for r in taken]
    vals=[x for x in marks if x is not None]
    stress=[r["outcomes"].get(h,{}).get("stress_net_usd") for r in taken]
    stresvals=[x for x in stress if x is not None]
    missing=len(taken)-len(vals)
    return {"arm":group,"horizon":h,
        "watches":sum(r["arm"]==group for r in rows),
        "entries":len(taken),"priced":len(vals),"missing":missing,
        "wins":sum(x>0 for x in vals),"losses":sum(x<=0 for x in vals),
        "mean_base_usd_per_100":round(sum(vals)/len(vals),4) if vals else None,
        "mean_stress_usd_per_100":round(sum(stresvals)/len(stresvals),4) if stresvals else None,
        "sum_base_usd":round(sum(vals),4),
        "missing_as_full_loss_sum":round(sum(vals)-missing*PRINCIPAL_USD,4),
        "sum_excluding_best":round(sum(vals)-max(vals),4) if len(vals)>1 else None}

def self_test():
    p=dict(pair="pool",token="mint",symbol="MEME",quote_symbol="SOL",
        age_hours=10,liquidity_usd=200000,cap_usd=2e6,vol_h1=150000,
        total_tx_m5=50,vol_m5=12000,price_usd=1.,
        change_h1=12,change_m5=-2,change_h6=20,buy_ratio=.65)
    assert arm(p)=="rebound_watch"
    assert arm(dict(p,change_m5=4))=="continuation_watch"
    assert arm(dict(p,change_m5=-20))=="control_watch"
    assert arm(dict(p,liquidity_usd=500))=="ineligible"
    row={"baseline":p,"arm":"rebound_watch"}
    confirmed,why=should_enter(row,dict(p,price_usd=1.025,change_m5=1.0))
    assert confirmed and why=="CONFIRMED_RECOVERY"
    assert not should_enter(row,dict(p,price_usd=1.15,change_m5=2))[0]
    assert round(pnl(p,dict(p,price_usd=1.1),"base"),2)==7.05
    assert pnl(p,dict(p,price_usd=1.1,liquidity_usd=100),"base") is None
    assert len({x for x in CHECKPOINTS})==2
    print("SURVIVOR_HOLDOUT_SELF_TEST_OK",flush=True)

def checkpoint(rows,offset,snapshot_pairs,errors):
    h=str(offset)+"s"
    for row in rows:
        if not row["enter"]:continue
        p=as_snapshot(snapshot_pairs.get(row["baseline"]["pair"]))
        row["outcomes"][h]={
            "observed_utc":dt.datetime.now(dt.timezone.utc).isoformat(),
            "market":p,
            "optimistic_net_usd":pnl(row["confirmed"],p,"optimistic"),
            "base_net_usd":pnl(row["confirmed"],p,"base"),
            "stress_net_usd":pnl(row["confirmed"],p,"stress")
        }
    for label in ("rebound_watch","continuation_watch","control_watch"):
        print("SURVIVOR_FORWARD="+json.dumps(summarize(rows,label,h)),flush=True)

def run(short=False):
    Path("results").mkdir(exist_ok=True)
    start=NOW()
    sources,errors=discover()
    print("DISCOVER="+json.dumps({"gt_unique_pools":len(sources),"errors":errors[:2]}),flush=True)
    if len(sources)<15:raise RuntimeError("INSUFFICIENT_PUBLIC_POOL_DISCOVERY: below 15")
    pairs,errs=batch_pairs(sorted(sources))
    errors+=errs
    extra,extra_sources,extra_errors=supplemental_pairs()
    errors+=extra_errors
    pairs.update(extra)
    for address,origins in extra_sources.items():
        sources[address]=sorted(set(sources.get(address,[])+origins))
    print("DEX_SUPPLEMENT="+json.dumps({"keyless_discovered_pairs":len(extra),
         "combined_pairs":len(pairs),"additional_errors":extra_errors[:2]}),flush=True)
    diagnostics=discovery_diagnostics(pairs)
    print("SURVIVOR_COVERAGE_DIAGNOSTICS="+json.dumps(diagnostics),flush=True)
    candidates=dedupe(pairs,sources)
    watch,counts=lock_watchlist(candidates)
    print("SURVIVOR_WATCH="+json.dumps({"discovered":len(sources),
       "available_dex":len(pairs),"universe_eligible":len(candidates),
       "arms_eligible":counts,
       "selected":Counter(x["arm"] for x in watch)}),flush=True)
    if len(watch)<2 or sum(r["arm"]!="control_watch" for r in watch)<1 or not any(r["arm"]=="control_watch" for r in watch):
        raise RuntimeError("NO_VALID_SIGNAL_OR_CONTROL_UNIVERSE: cannot claim a test")
    initial_time=NOW()
    Path("results/survivor_watch_locked.json").write_text(json.dumps({
        "selected_at_unix":initial_time,"provenance":"GeckoTerminal ranked pools; no paid feeds",
        "errors":errors,"rows":watch},indent=2))
    # Fixed decision time 90 seconds AFTER t0 watch snapshot, never earlier.
    decision_time=initial_time+(12 if short else 90)
    time.sleep(max(0,decision_time-NOW()))
    decision_pairs,errs=batch_pairs([r["baseline"]["pair"] for r in watch])
    errors+=errs
    for row in watch:
        now_snap=as_snapshot(decision_pairs.get(row["baseline"]["pair"]))
        should,reason=should_enter(row,now_snap)
        row["enter"]=should
        row["decision_reason"]=reason
        row["confirmed"]=now_snap
        row["entry_timestamp_utc"]=dt.datetime.now(dt.timezone.utc).isoformat() if should else None
    entry_time=NOW()
    Path("results/survivor_entries_locked.json").write_text(json.dumps({
        "selection_time_unix":initial_time,"confirmation_time_unix":entry_time,
        "watches":len(watch),"entries":sum(bool(r["enter"]) for r in watch),
        "rows":watch},indent=2))
    print("SURVIVOR_ENTRIES="+json.dumps({"time":entry_time,
        "counts":{a:{"watched":sum(r["arm"]==a for r in watch),
                     "entered":sum(r["arm"]==a and r["enter"] for r in watch)}
                 for a in ("rebound_watch","continuation_watch","control_watch")}}),flush=True)
    if sum(bool(r["enter"]) for r in watch)<2:
        raise RuntimeError("INSUFFICIENT_FRESH_ENTRIES: fewer than two entry marks")
    steps=(15,30) if short else CHECKPOINTS
    for secs in steps:
        time.sleep(max(0,entry_time+secs-NOW()))
        marks,errs=batch_pairs([r["baseline"]["pair"] for r in watch if r["enter"]])
        errors+=errs
        checkpoint(watch,secs,marks,errors)
    r={"study":"prospective-survivor-confirmation-v1","read_only":True,"broadcasts":0,
       "wallet_credentials_required":False,
       "initial_utc":dt.datetime.fromtimestamp(initial_time,dt.timezone.utc).isoformat(),
       "confirmation_utc":dt.datetime.fromtimestamp(entry_time,dt.timezone.utc).isoformat(),
       "hypothetical_usd_per_entry":PRINCIPAL_USD,
       "estimated_roundtrip_cost_scenarios":COSTS,
       "discovery_pool_count":len(sources),"dex_pair_count":len(pairs),
       "universe_eligible":len(candidates),"preselection_counts":counts,
       "selected_rows":len(watch),
       "data_warnings":[
          "This is a 2-to-5-minute prospective NO-SEND study, not 15m/1h/4h realized returns",
          "GeckoTerminal ranked-pool universe: discovery selection/survivorship bias",
          "DexScreener API price marks not executable swap quotes, may be cached",
          "Buyer dominance is 5-minute transaction COUNT, not $ order flow",
          "Pool age not mint age; post-graduation status not independently verified",
          "No verified smart money or distinct-wallet funding quality analysis",
          "No on-chain holder concentration checks; these are not market-quality guarantees",
          "Round-trip costs are scenario assumptions, not measured venue-specific fees",
          "Missing prices or liquidity drains are not assumed profitable or zero loss",
          "Very small and short test cannot establish positive trading expectancy"],
       "api_errors":errors,
       "results":[summarize(watch,a,str(h)+"s") for h in steps
                  for a in ("rebound_watch","continuation_watch","control_watch")],
       "rows":watch}
    Path("results/survivor_forward_report.json").write_text(json.dumps(r,indent=2))
    with open("results/survivor_forward_rows.csv","w",newline="") as f:
        writer=csv.writer(f)
        writer.writerow(["arm","pair","symbol","token","age_h","liquidity_usd",
                         "cap_usd","h1_pct","m5_pct","5m_buy_ratio","entered",
                         "reason","initial_usd","entry_usd","horizon","exit_usd",
                         "base_net_usd","stress_net_usd"])
        for x in watch:
            for h,v in x["outcomes"].items():
                b=x["baseline"]
                writer.writerow([x["arm"],b["pair"],b["symbol"],b["token"],b["age_hours"],
                   b["liquidity_usd"],b["cap_usd"],b["change_h1"],b["change_m5"],
                   b["buy_ratio"],x["enter"],x["decision_reason"],b["price_usd"],
                   x["confirmed"]["price_usd"] if x["confirmed"] else None,
                   h,(v["market"] or {}).get("price_usd"),v["base_net_usd"],v["stress_net_usd"]])
    md=["# Solana survivor momentum fresh forward validation",
        "**Read-only, no order submission.** Watchlist locked at t0; entries at t+90s.",
        f"Pools discovered: {len(sources)}; eligible: {len(candidates)}; watches: {len(watch)}.",
        "| Arm | Forward horizon | Watches | Entered | Valued | Wins | Losses | Missing | Avg net/$100 (2.5%+20c) | Avg net/$100 (4%+50c) |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for g in r["results"]:
        md.append("| {arm} | {horizon} | {watches} | {entries} | {priced} | {wins} | {losses} | {missing} | {mean_base_usd_per_100} | {mean_stress_usd_per_100} |".format(**g))
    md+=["","**Caveats:** public API marks not fills, controls matched by market size/liquidity/age, no verified wallet P&L, no long-horizon evidence."]
    Path("results/SURVIVOR_SUMMARY.md").write_text("\n".join(md)+"\n")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(md)+"\n")
    print("SURVIVOR_FINAL="+json.dumps({"results":r["results"],
           "universe":len(candidates),"errors":errors[:3],"broadcasts":0}),flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--self-test",action="store_true")
    parser.add_argument("--short",action="store_true")
    opt=parser.parse_args()
    if opt.self_test:self_test()
    else:run(opt.short)

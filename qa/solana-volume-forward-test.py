#!/usr/bin/env python3
"""No-secret, no-send prospective test of Solana pool volume-acceleration signals.

Run only against public market-data endpoints. Signals are registered BEFORE
entry marks are captured. Later observations are never used in selection.
A passing workflow is not evidence of a trading edge.
"""
import argparse
import csv
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

GT = "https://api.geckoterminal.com/api/v2"
DEX = "https://api.dexscreener.com/latest/dex/pairs/solana/"
EXCLUDED = {"SOL", "WSOL", "USDC", "USDT", "WETH", "WBTC", "JUP"}
PORTFOLIO_USD = 100.0
COSTS = {"optimistic": (150, 0.10), "base": (300, 0.25), "stress": (500, 0.75)}
HEADERS = {"User-Agent": "Solbot-ReadOnly-PaperResearch/1.0", "Accept": "application/json"}

def number(v, default=0.0):
    try:
        x = float(v)
        return x if x == x and abs(x) != float("inf") else default
    except (TypeError, ValueError, OverflowError):
        return default

def http_json(url, retries=3):
    for n in range(retries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=HEADERS), timeout=18) as resp:
                return json.load(resp)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, ValueError) as exc:
            if n == retries - 1:
                raise RuntimeError("public API fetch failed: {}: {}".format(url.split("?")[0], str(exc)[:180])) from exc
            time.sleep(2 * (n + 1))
    raise RuntimeError("unreachable")

def pool_rows():
    pools = {}
    failures = []
    for section in ("trending_pools", "new_pools", "pools"):
        for page in (1, 2):
            url = "{}/networks/solana/{}?page={}".format(GT, section, page)
            try:
                payload = http_json(url)
                for item in payload.get("data", []):
                    a = item.get("attributes") or {}
                    address = a.get("address")
                    if address and len(address) >= 30:
                        existing = pools.setdefault(address, {"address": address, "sources": []})
                        existing["sources"].append("{}:{}".format(section, page))
                        existing["attributes"] = a
            except Exception as exc:
                failures.append(str(exc))
    return list(pools.values()), failures

def profile(item, now):
    a = item["attributes"]
    tx = ((a.get("transactions") or {}).get("m5") or {})
    vol = a.get("volume_usd") or {}
    change = a.get("price_change_percentage") or {}
    timestamp = a.get("pool_created_at") or ""
    try:
        created = dt.datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError, AttributeError):
        created = 0
    buys, sells = number(tx.get("buys")), number(tx.get("sells"))
    v5, v1 = number(vol.get("m5")), number(vol.get("h1"))
    prev5 = max(1.0, (v1 - v5) / 11.0)
    age_hours = (now - created) / 3600 if created > 0 else 0
    name = a.get("name") or "?"
    base = name.split(" / ")[0].upper().strip()
    cap = number(a.get("market_cap_usd")) or number(a.get("fdv_usd"))
    cap_source = "market_cap" if number(a.get("market_cap_usd")) > 0 else "fdv_proxy"
    return {
        "address": item["address"], "name": name, "base": base,
        "sources": item["sources"], "age_hours": round(age_hours, 2),
        "liquidity_usd": number(a.get("reserve_in_usd")),
        "cap_usd": cap, "cap_source": cap_source,
        "volume_m5": v5, "volume_h1": v1,
        "acceleration": round(v5 / prev5, 4),
        "buy_count_ratio": round(buys / (buys + sells), 5) if buys+sells else 0,
        "buyers_m5": number(tx.get("buyers")), "tx_m5": int(buys + sells),
        "change_m5_pct": number(change.get("m5")),
        "change_h1_pct": number(change.get("h1")),
        "gecko_price_usd": number(a.get("base_token_price_usd")),
        "gecko_collected_unix": now,
    }

def eligible(p, strict):
    if p["base"] in EXCLUDED or p["age_hours"] < 1 or p["cap_usd"] <= 0:
        return False
    if strict:
        return (
            p["liquidity_usd"] >= 200000 and 2e6 <= p["cap_usd"] <= 100e6
            and p["volume_m5"] >= 10000 and p["acceleration"] >= 3
            and p["buy_count_ratio"] >= .60 and p["buyers_m5"] >= 20
            and 0 < p["change_m5_pct"] <= 20 and 0 < p["change_h1_pct"] <= 50
        )
    return (
        p["liquidity_usd"] >= 100000 and 1e6 <= p["cap_usd"] <= 150e6
        and p["volume_m5"] >= 3000 and p["acceleration"] >= 1.5
        and p["buy_count_ratio"] >= .55 and p["buyers_m5"] >= 10
        and 0 < p["change_m5_pct"] <= 35 and -5 < p["change_h1_pct"] <= 100
    )

def batch_dex(addresses):
    output = {}
    errors = []
    for pos in range(0, len(addresses), 18):
        batch = addresses[pos:pos+18]
        url = DEX + ",".join(batch)
        try:
            data = http_json(url)
            for p in data.get("pairs") or []:
                if p.get("chainId") == "solana":
                    output[p["pairAddress"]] = p
        except Exception as exc:
            errors.append(str(exc))
        time.sleep(.3)
    return output, errors

def quote(pair):
    if not pair:
        return None
    val = number(pair.get("priceUsd"))
    return val if val > 0 else None

def pnl(entry, exit_price, exit_liquidity, entry_liquidity, scenario):
    """A conservative mark estimate, not executable or realized P&L."""
    if not entry or not exit_price or not exit_liquidity or exit_liquidity < entry_liquidity / 2:
        return None
    bps, fixed = COSTS[scenario]
    # Fixed round-trip friction scenario, applied on top of observed price ratio.
    return round(PORTFOLIO_USD * ((exit_price / entry) * (1 - bps / 10000) - 1) - fixed, 5)

def price_book(rows):
    dex, errors = batch_dex([r["address"] for r in rows])
    for row in rows:
        pair = dex.get(row["address"])
        row["price_usd"] = quote(pair) if pair else None
        row["dex_liquidity_usd"] = number((pair or {}).get("liquidity", {}).get("usd"))
        row["pair_url"] = (pair or {}).get("url")
    return errors

def group_summary(rows, category, horizon):
    results = [r for r in rows if r["category"] == category]
    valued = [r["outcomes"][horizon]["base_usd"] for r in results
              if r["outcomes"].get(horizon, {}).get("base_usd") is not None]
    missing = len(results) - len(valued)
    return {
        "cohort": category, "horizon": horizon, "entries": len(results),
        "valued": len(valued), "missing": missing,
        "wins": sum(x > 0 for x in valued), "losses": sum(x <= 0 for x in valued),
        "mean_net_usd_per_100": round(sum(valued)/len(valued), 4) if valued else None,
        "sum_net_usd": round(sum(valued), 4) if valued else None,
        "missing_full_loss_sensitivity_usd": round(sum(valued) - missing * PORTFOLIO_USD, 4),
    }

def self_test():
    p = {"base":"ABC","age_hours":3,"cap_usd":4000000,"liquidity_usd":400000,
         "volume_m5":20000,"acceleration":4,"buy_count_ratio":.7,"buyers_m5":30,
         "change_m5_pct":6,"change_h1_pct":12}
    assert eligible(p, True)
    assert eligible(p, False)
    assert not eligible(dict(p, liquidity_usd=10000), False)
    assert abs(pnl(1, 1.1, 400000, 400000, "base") - 6.45) < 1e-6
    assert pnl(1, .8, 150000, 400000, "base") is None
    assert number("not-number") == 0
    print("SELF_TEST_OK")

def main(args):
    started = time.time()
    discovered, api_failures = pool_rows()
    profiles = [profile(x, time.time()) for x in discovered]
    strict = [p for p in profiles if eligible(p, True)]
    strict.sort(key=lambda p:p["acceleration"], reverse=True)
    relaxed = [p for p in profiles if eligible(p, False) and not eligible(p, True)]
    relaxed.sort(key=lambda p:p["acceleration"], reverse=True)
    # Controls must meet broad cap/liquidity/age requirements, but NOT relaxed signal.
    control = [p for p in profiles if p["base"] not in EXCLUDED and p["age_hours"]>=1
               and 1e6 <= p["cap_usd"] <= 150e6 and p["liquidity_usd"] >= 100000
               and not eligible(p, False)]
    control.sort(key=lambda p:(-p["liquidity_usd"], p["address"]))
    rows = []
    seen = set()
    for label, sample, limit in (("strict", strict, 20), ("relaxed", relaxed, 20), ("control", control, 20)):
        for p in sample[:limit]:
            if p["address"] in seen:
                continue
            seen.add(p["address"])
            p["category"] = label
            p["outcomes"] = {}
            rows.append(p)
    source_counts = {"total_unique_pools": len(discovered), "profiles": len(profiles),
                     "strict_available": len(strict), "relaxed_available": len(relaxed),
                     "controls_available": len(control), "selected": len(rows)}
    print("DISCOVERY=" + json.dumps(source_counts), flush=True)
    if len(discovered) < 5:
        raise RuntimeError("INSUFFICIENT_DISCOVERY: fewer than five real pools; cannot test")
    if not rows:
        raise RuntimeError("NO_VALID_COHORT: unable to select any qualifying or control pools")
    entry_failures = price_book(rows)
    timestamp_entry = time.time()
    for r in rows:
        r["entry_timestamp_utc"] = dt.datetime.fromtimestamp(timestamp_entry,dt.timezone.utc).isoformat()
        r["entry_price_usd"] = r["price_usd"]
        r["entry_liquidity_usd"] = r["dex_liquidity_usd"]
    entry_valid = sum(bool(r["entry_price_usd"]) for r in rows)
    if entry_valid < 3:
        raise RuntimeError("INSUFFICIENT_QUOTES: {} entry quotes of {} selected".format(entry_valid,len(rows)))
    Path("results").mkdir(exist_ok=True)
    Path("results/forward_entries.json").write_text(json.dumps({
        "selection_unix": timestamp_entry, "discovery": source_counts,
        "api_failures": api_failures+entry_failures,
        "entries": rows
    }, indent=2))
    print("ENTRY_REGISTERED=" + json.dumps({
        "time":timestamp_entry,"strict":sum(r["category"]=="strict" for r in rows),
        "relaxed":sum(r["category"]=="relaxed" for r in rows),
        "control":sum(r["category"]=="control" for r in rows),
        "valid_entry_quotes":entry_valid
    }), flush=True)
    checkpoints = [int(x) for x in args.checkpoints.split(",") if x.strip()]
    for horizon_sec in checkpoints:
        now = time.time()
        if now < timestamp_entry + horizon_sec:
            time.sleep(timestamp_entry + horizon_sec - now)
        marks, errs = batch_dex([r["address"] for r in rows])
        api_failures.extend(errs)
        horizon = str(horizon_sec) + "s"
        for r in rows:
            p = marks.get(r["address"]) or {}
            val = quote(p)
            liq = number(p.get("liquidity", {}).get("usd"))
            r["outcomes"][horizon] = {
                "observed_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
                "mark_price_usd": val,
                "mark_liquidity_usd": liq,
                "optimistic_usd": pnl(r["entry_price_usd"],val,liq,r["entry_liquidity_usd"],"optimistic"),
                "base_usd": pnl(r["entry_price_usd"],val,liq,r["entry_liquidity_usd"],"base"),
                "stress_usd": pnl(r["entry_price_usd"],val,liq,r["entry_liquidity_usd"],"stress"),
            }
        for group in ("strict","relaxed","control"):
            print("FORWARD_RESULT=" + json.dumps(group_summary(rows,group,horizon)), flush=True)
    results = {"study":"prospective-5min-market-signal-shadow",
               "read_only":True, "broadcasts":0, "wallet_secrets_used":False,
               "hypothetical_usd_per_entry":PORTFOLIO_USD,
               "data_limitations":["geckoterminal-ranked discovery universe; not all Solana pools",
                                   "buy pressure uses transaction COUNT fraction, not buy-dollar volume",
                                   "wallet independence, token authorities, and bundled supply not verified",
                                   "prices are API marks; NO executable quotes, fills, slippage or sellability proven",
                                   "cost scenarios are estimates; survivorship and quote caching remain",
                                   "a few minutes of forward testing cannot validate trading profitability"],
               "discovery":source_counts, "api_failures":api_failures,
               "costs_bps_and_fixed_usd":COSTS,
               "entry_registered_unix":timestamp_entry,
               "results":[group_summary(rows,g,str(s)+"s") for s in checkpoints
                          for g in ("strict","relaxed","control")],
               "rows":rows}
    Path("results/forward_report.json").write_text(json.dumps(results, indent=2))
    with open("results/forward_report.csv","w",newline="") as fp:
        w=csv.writer(fp)
        w.writerow(["category","name","pool","liquidity","cap","acceleration","buyer_ratio_count",
                    "entry_price","horizon","mark","base_pnl_usd","stress_pnl_usd"])
        for r in rows:
            for horizon, outcome in r["outcomes"].items():
                w.writerow([r["category"],r["name"],r["address"],r["liquidity_usd"],
                            r["cap_usd"],r["acceleration"],r["buy_count_ratio"],
                            r["entry_price_usd"],horizon,outcome["mark_price_usd"],
                            outcome["base_usd"],outcome["stress_usd"]])
    summary = [
        "# Read-only prospective volume-edge test",
        "This is a **no-send research test** (not a mainnet trade). Signals were registered before marks.",
        "Pools discovered: {}; selected: {}; strict: {}; relaxed: {}; controls: {}.".format(
            len(discovered),len(rows),len(strict),len(relaxed),len(control)),
        "| Cohort | Horizon | Entry | Valued | Wins | Losses | Avg net per $100 | Missing |",
        "|---|---|---:|---:|---:|---:|---:|---:|",
    ]
    for item in results["results"]:
        mean = item["mean_net_usd_per_100"]
        summary.append("| {} | {} | {} | {} | {} | {} | {} | {} |".format(
            item["cohort"],item["horizon"],item["entries"],item["valued"],
            item["wins"],item["losses"],"n/a" if mean is None else "$"+str(mean),item["missing"]))
    summary.append("\n**Do not trade from this report.** Read-only API marks; costs assumed. Not proven positive expectancy.")
    md = "\n".join(summary)+"\n"
    Path("results/SUMMARY.md").write_text(md)
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as fp:
            fp.write(md)
    print("FINAL_REPORT=" + json.dumps({"discovery":source_counts,
                                         "result_table":results["results"],
                                         "api_failures":api_failures[:5],
                                         "broadcasts":0}), flush=True)
    return 0

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--checkpoints", default="120,300")
    opts = ap.parse_args()
    if opts.self_test:
        self_test()
    else:
        sys.exit(main(opts))

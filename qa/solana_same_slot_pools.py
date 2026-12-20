#!/usr/bin/env python3
"""Read-only SAME-RPC-SLOT two-pool dislocation feasibility, Solana mainnet.

Pool and vault accounts are acquired with one getMultipleAccounts response:
all their reserves have the SAME response context.slot. Only verified on-chain
PumpSwap and Raydium CPMM accounts, not web price estimates, enter math.
Gross output uses exact constant-product reserve impact at three trade sizes;
an assumed broad fee/tip stress budget is also shown, but is not executable
P&L (no simulated transaction, swap fee tier verification or landing).

No key, no signing, no orders, no bundle, no paid API. Never claim this is
a same-slot trade; it is just a same-slot read of account state.
"""
import argparse
import base64
import importlib.util
import json
import math
import os
from pathlib import Path
import statistics
import struct
import sys
import time
import urllib.request
import urllib.error
from collections import Counter, defaultdict
from datetime import datetime,timezone

def imp(path,name):
    spec=importlib.util.spec_from_file_location(name,path)
    mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
    return mod
prior=imp("qa/solana_dislocation_probe.py","dislocation")
market=prior.market
WSOL=prior.route.SOL
PUMP="pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"
CPMM="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
PUMP_DISC=bytes([241,154,109,4,17,177,109,188])
CPMM_DISC=bytes([247,237,227,245,215,195,222,70])
TOKEN_PROGS={"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"}
ALPH="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
RPC_ENDPOINTS=[
    "https://solana-rpc.publicnode.com",
    "https://api.mainnet-beta.solana.com"
]
OUT=Path("results")
MAX_MINT_LOOKUPS=90
MAX_CANDIDATES=14
TRADE_LAMPORTS=(50_000_000,250_000_000,1_000_000_000)
ASSUMED_FEE_PER_LEG_BPS=150   # fee assumption, does not verify actual tier
ASSUMED_NETWORK_TIP_LAMPORTS=500_000
REPEATS=3
INTERVAL=12
COUNTS=Counter()
ERRORS=[]
SAMPLED={}
def clock():return datetime.now(timezone.utc).isoformat()

def b58enc(b):
    z=int.from_bytes(b,"big");out=""
    while z:
        z,r=divmod(z,58);out=ALPH[r]+out
    return "1"*(len(b)-len(b.lstrip(b"\0")))+out
def b58dec(s):
    n=0
    for c in s:n=n*58+ALPH.index(c)
    b=n.to_bytes((n.bit_length()+7)//8,"big")
    b=b"\0"*(len(s)-len(s.lstrip("1")))+b
    if len(b)!=32:raise ValueError("invalid key length")
    return b

def rpc(method,params):
    payload=json.dumps({"jsonrpc":"2.0","id":42,"method":method,
                        "params":params}).encode()
    for endpoint in RPC_ENDPOINTS:
        for trial in range(2):
            try:
                request=urllib.request.Request(endpoint,data=payload,headers={
                    "Accept":"application/json","Content-Type":"application/json",
                    "User-Agent":"Solbot-SameSlot-Arb-Readonly/1.0"},method="POST")
                with urllib.request.urlopen(request,timeout=18) as res:
                    d=json.load(res)
                if "error" in d:raise RuntimeError(str(d["error"])[:170])
                result=d.get("result")
                if result is None:raise RuntimeError("empty JSONRPC response")
                COUNTS["rpc_calls"]+=1
                return result
            except (urllib.error.URLError, urllib.error.HTTPError,TimeoutError,
                    OSError,ValueError,RuntimeError) as e:
                COUNTS["rpc_failure_attempts"]+=1
                ERRORS.append(f"{method}: {str(e)[:115]}")
                if trial==0:time.sleep(1.2)
    return None

def multi(keys):
    """One getMultipleAccounts result has one context.slot for all keys."""
    if not keys or len(keys)>100:return None,None
    out=rpc("getMultipleAccounts",[keys,{"encoding":"base64",
        "commitment":"confirmed"}])
    if not isinstance(out,dict) or "context" not in out:
        return None,None
    slot=out["context"].get("slot")
    values=out.get("value")
    if not isinstance(slot,int) or not isinstance(values,list) or len(values)!=len(keys):
        return None,None
    return slot,{k:v for k,v in zip(keys,values)}

def data(account):
    if not account:return None
    raw=account.get("data") or []
    if not isinstance(raw,list) or len(raw)<2 or raw[1]!="base64":
        return None
    try:return base64.b64decode(raw[0],validate=True)
    except (ValueError,base64.binascii.Error):return None

def pool_meta(id,owner,raw):
    if owner==PUMP:
        if len(raw)<243 or raw[:8]!=PUMP_DISC:
            return None,"INVALID_PUMP_POOL_LAYOUT"
        base=b58enc(raw[43:75]);quote=b58enc(raw[75:107])
        base_v=b58enc(raw[139:171]);quote_v=b58enc(raw[171:203])
        if len(raw)>=261:
            virt=int.from_bytes(raw[245:261],"little",signed=True)
        elif len(raw)==243:
            virt=0
        else:
            return None,"TRUNCATED_PUMP_VIRTUAL_RESERVE_FIELD"
        if len(raw)>243 and (raw[243]!=0 or raw[244] not in (0,1)):
            return None,"MAYHEM_OR_INVALID_PUMP_FLAGS"
        if quote==WSOL and base!=WSOL:
            normalized_base,normalized_base_v=base,base_v
            normalized_quote_v=quote_v
            virtual_base,virtual_sol=0,virt
            orientation="TOKEN_BASE"
        elif base==WSOL and quote!=WSOL:
            normalized_base,normalized_base_v=quote,quote_v
            normalized_quote_v=base_v
            # PumpSwap virtual reserves belong to its ORIGINAL quote side,
            # which is the token side for a reversed WSOL-base pool.
            virtual_base,virtual_sol=virt,0
            orientation="WSOL_BASE"
        else:
            return None,"POOL_NOT_TOKEN_WSOL_PAIR"
        return {
           "id":id,"program":PUMP,"base":normalized_base,"quote":WSOL,
           "base_vault":normalized_base_v,"quote_vault":normalized_quote_v,
           "virtual_base_raw":virtual_base,
           "virtual_quote_raw":virtual_sol,
           "quote_orientation":orientation,
           "base_fee_raw":0,"quote_fee_raw":0,"account_bytes":len(raw),
           "unverified_creator_fee_accumulation":False,
        },None
    if owner==CPMM:
        if len(raw)<389 or raw[:8]!=CPMM_DISC:
            return None,"INVALID_CPMM_LAYOUT"
        m0=b58enc(raw[168:200]);m1=b58enc(raw[200:232])
        v0=b58enc(raw[72:104]);v1=b58enc(raw[104:136])
        if raw[329]&4:return None,"SWAP_DISABLED"
        # For CPMM, accrued protocol+fund fees remain in raw vault but are
        # not tradable. Creator fees might also exist; unknown fee counters
        # are an explicit optimistic bias, never classify as executable.
        fees0=int.from_bytes(raw[341:349],"little")+int.from_bytes(raw[357:365],"little")
        fees1=int.from_bytes(raw[349:357],"little")+int.from_bytes(raw[365:373],"little")
        if m0==WSOL:
            return {"id":id,"program":CPMM,"base":m1,"quote":m0,
               "base_vault":v1,"quote_vault":v0,
               "base_fee_raw":fees1,"quote_fee_raw":fees0,
               "virtual_base_raw":0,"virtual_quote_raw":0,"account_bytes":len(raw),
               "unverified_creator_fee_accumulation":True},None
        if m1==WSOL:
            return {"id":id,"program":CPMM,"base":m0,"quote":m1,
               "base_vault":v0,"quote_vault":v1,
               "base_fee_raw":fees0,"quote_fee_raw":fees1,
               "virtual_base_raw":0,"virtual_quote_raw":0,"account_bytes":len(raw),
               "unverified_creator_fee_accumulation":True},None
        return None,"CPMM_NOT_WSOL_QUOTE"
    return None,"UNSUPPORTED_AMM_PROGRAM"

def vault_amount(acct,want_mint):
    if acct is None or acct.get("owner") not in TOKEN_PROGS:
        return None
    raw=data(acct)
    if not raw or len(raw)<72 or b58enc(raw[:32])!=want_mint:
        return None
    return int.from_bytes(raw[64:72],"little")

def snapshot(meta,slot,accounts):
    acct=accounts.get(meta["id"])
    if not acct or acct.get("owner")!=meta["program"]:
        return None,"POOL_CHANGED_OR_UNAVAILABLE"
    raw=data(acct)
    if raw is None:return None,"MISSING_POOL_DATA"
    updated,reason=pool_meta(meta["id"],acct["owner"],raw)
    if not updated:return None,reason
    if (updated["base"]!=meta["base"] or updated["quote"]!=WSOL
        or updated["base_vault"]!=meta["base_vault"] or
        updated["quote_vault"]!=meta["quote_vault"]):
        return None,"MINT_OR_VAULT_CHANGED"
    a=vault_amount(accounts.get(meta["base_vault"]),meta["base"])
    b=vault_amount(accounts.get(meta["quote_vault"]),WSOL)
    if a is None or b is None:return None,"VAULT_MINT_OR_OWNER_MISMATCH"
    base=a-updated["base_fee_raw"]+updated["virtual_base_raw"]
    quote=b-updated["quote_fee_raw"]+updated["virtual_quote_raw"]
    if base<=0 or quote<=0:return None,"NONPOSITIVE_EFFECTIVE_RESERVES"
    return {**updated,"slot":slot,"base_reserve":base,"sol_reserve":quote,
        "raw_base":a,"raw_quote":b,"raw_fee_base":updated["base_fee_raw"],
        "raw_fee_quote":updated["quote_fee_raw"],
        "price_raw_sol_per_token":quote/base},None

def swap_out(qin,rin,rout):
    if min(qin,rin,rout)<=0:return 0
    return rin*0+rout*qin//(rin+qin)

def simulate_buy_sell(buy,sell,sol_lamports,fee_bps):
    # Each AMM's state is independently used at SAME read context slot;
    # the two swaps are NOT executed or simulated atomically.
    after_fee=sol_lamports*(10000-fee_bps)//10000
    tokens=swap_out(after_fee,buy["sol_reserve"],buy["base_reserve"])
    token_net=tokens*(10000-fee_bps)//10000
    proceeds=swap_out(token_net,sell["base_reserve"],sell["sol_reserve"])
    return {"tokens_out_raw":tokens,"sol_out_lamports":proceeds,
       "gross_pnl_lamports":proceeds-sol_lamports}

def calculate(pools,slot):
    allrows=[]
    for a in pools:
      for b in pools:
        if a["id"]==b["id"]:continue
        if a["base"]!=b["base"] or a["quote"]!=WSOL or b["quote"]!=WSOL:
            continue
        # Ratios are comparable without decimal conversions because both
        # pools contain precisely the same token mint and WSOL mint.
        for size in TRADE_LAMPORTS:
            gross=simulate_buy_sell(a,b,size,0)
            assumed=simulate_buy_sell(a,b,size,ASSUMED_FEE_PER_LEG_BPS)
            assumed_net=(assumed["gross_pnl_lamports"]-
                         ASSUMED_NETWORK_TIP_LAMPORTS)
            allrows.append({
                "mint":a["base"],"slot":slot,
                "buy_pool":a["id"],"sell_pool":b["id"],
                "buy_program":a["program"],"sell_program":b["program"],
                "size_sol":size/1e9,
                "price_ratio_sell_vs_buy":round(
                    b["sol_reserve"]*a["base_reserve"]/
                    (a["sol_reserve"]*b["base_reserve"]),6),
                "gross_optimistic_sol":round(gross["gross_pnl_lamports"]/1e9,9),
                "gross_optimistic_pct":round(100*gross["gross_pnl_lamports"]/size,4),
                "after_illustrative_fee_tip_sol":round(assumed_net/1e9,9),
                "optimistic_price_only":True,
                "cpmm_creator_fees_unverified":any(
                  x["unverified_creator_fee_accumulation"] for x in (a,b))
            })
    return allrows

def discover_pairs():
    sources,errors=market.discover()
    pairs,errs=market.batch_pairs(sorted(sources)); errors+=errs
    extra,other,ee=market.supplemental_pairs()
    pairs.update(extra);errors+=ee
    for id,src in other.items():
        sources[id]=sorted(set(sources.get(id,[])+src))
    candidates=defaultdict(list)
    for p in pairs.values():
        s=market.as_snapshot(p)
        if (s and s["token"] and s["price_usd"]>0 and
            s["age_hours"] is not None and s["age_hours"]>=.5 and
            s["liquidity_usd"]>5000 and s["vol_h1"]>500):
            candidates[s["token"]].append(s)
    # Search token pairs for a fixed, pre-price ordered universe. Tokens with
    # multiple listed markets receive priority, not those with better spreads.
    priority=sorted(candidates, key=lambda x:(
        -(len(candidates[x])>1),-max(y["vol_h1"] for y in candidates[x]),
        -max(y["liquidity_usd"] for y in candidates[x]),x))
    result={x:list(v) for x,v in candidates.items()}
    looked=0
    for mint in priority[:MAX_MINT_LOOKUPS]:
        try:
            r=market.http_json(
              f"https://api.dexscreener.com/token-pairs/v1/solana/{mint}",tries=1)
            if isinstance(r,list):
                for p in r:
                    if p.get("chainId")!="solana":continue
                    s=market.as_snapshot(p)
                    if s and s["token"]==mint and s["pair"] and s["price_usd"]>0:
                        result.setdefault(mint,[]).append(s)
        except Exception as exc:errors.append("token_pairs "+str(exc)[:100])
        looked+=1
        if looked%20==0:print("DISCOVER_PROGRESS="+json.dumps({
          "mint_lookups":looked,"multi_mint_candidates":sum(
              len(set(x["pair"] for x in arr))>=2 for arr in result.values())}),flush=True)
        time.sleep(.18)
    mult=[]
    for mint,ps in result.items():
        unique={x["pair"]:x for x in ps if x["liquidity_usd"]>=2000}
        if len(unique)<2:continue
        ordered=sorted(unique.values(),key=lambda x:(-x["liquidity_usd"],x["pair"]))
        # fixed cap and avoid >100 accounts per atomic read
        mult.append({"mint":mint,"pairs":ordered[:6],
           "total_listed_pairs":len(unique),
           "max_liquidity_usd":ordered[0]["liquidity_usd"],
           "h1_vol":max(y["vol_h1"] for y in ordered)})
    mult.sort(key=lambda x:(-x["h1_vol"],-x["max_liquidity_usd"],x["mint"]))
    return mult,{"initial_pairs":len(pairs),"mints_with_one_or_more":len(result),
      "lookups":looked,"multi_pair_mints":len(mult),
      "errors":errors[:12]}

def validate_candidate(row):
    pids=[x["pair"] for x in row["pairs"]]
    slot,acc=multi(pids)
    if slot is None:return [],{"no_rpc_accounts":len(pids)},[]
    valid=[];excluded=Counter()
    evidence=[]
    for pid in pids:
        a=acc.get(pid)
        if not a:
            excluded["pool_account_not_found"]+=1;continue
        raw=data(a)
        if not raw:
            excluded["pool_unreadable"]+=1;continue
        meta,error=pool_meta(pid,a.get("owner"),raw)
        evidence.append({"pool":pid,"owner":a.get("owner"),
          "listed_token":row["mint"],"listed_dex":next((x["dex"] for x in row["pairs"]
                              if x["pair"]==pid),None),
          "onchain_base":meta.get("base") if meta else None,
          "onchain_quote":meta.get("quote") if meta else None,
          "error":error})
        if error:
            excluded[error]+=1;continue
        if meta["base"]!=row["mint"] or meta["quote"]!=WSOL:
            excluded["different_base_or_non_wsol_quote"]+=1;continue
        valid.append(meta)
    return valid,dict(excluded),evidence

def observed(rows,iteration):
    # Only include verified pool account IDs and their stored vaults.
    allrows=[];groups=[];errors=[]
    for x in rows:
        poollist=x["verified_pools"]
        if len(poollist)<2:continue
        ids=list(dict.fromkeys(
            [a["id"] for a in poollist]+
            [a["base_vault"] for a in poollist]+
            [a["quote_vault"] for a in poollist]))
        slot,accounts=multi(ids)
        if slot is None:
            errors.append({"mint":x["mint"],"error":"SLOT_SNAPSHOT_RPC_FAIL"});continue
        snapshots=[]
        for a in poollist:
            s,error=snapshot(a,slot,accounts)
            if s:snapshots.append(s)
            else:errors.append({"mint":x["mint"],"pool":a["id"],"error":error})
        if len(snapshots)<2:
            errors.append({"mint":x["mint"],"error":"FEWER_THAN_2_FULL_VAULT_STATES"});continue
        comparisons=calculate(snapshots,slot)
        allrows.extend(comparisons)
        groups.append({"mint":x["mint"],"slot":slot,
          "state_count":len(snapshots),
          "pools":[{"id":s["id"],"program":s["program"],
                    "raw_base":s["raw_base"],"raw_quote":s["raw_quote"],
                    "base_reserve":s["base_reserve"],"sol_reserve":s["sol_reserve"],
                    "virtual_base_raw":s["virtual_base_raw"],
                    "virtual_quote_raw":s["virtual_quote_raw"],
                    "quote_orientation":s.get("quote_orientation"),
                    "unverified_creator_fees":s["unverified_creator_fee_accumulation"],
                    "pool_size":s["account_bytes"]} for s in snapshots],
          "comparisons":comparisons})
    OUT.joinpath(f"snapshot_{iteration}.json").write_text(json.dumps({
      "sample":iteration,"at":clock(),"groups":groups,"failures":errors,
      "same_rpc_slot_context_per_group":True,"no_swap_signed":True},indent=2))
    return allrows,groups,errors

def summary(readings):
    by=defaultdict(list)
    for ix,rows in enumerate(readings):
        for row in rows:
            key=(row["mint"],row["buy_pool"],row["sell_pool"],row["size_sol"])
            by[key].append({**row,"iteration":ix})
    persistent=[];positive_gross=0;positive_cost=0
    for key,records in by.items():
        if any(x["gross_optimistic_sol"]>0 for x in records):positive_gross+=1
        if any(x["after_illustrative_fee_tip_sol"]>0 for x in records):positive_cost+=1
        if len(records)==REPEATS and len({x["slot"] for x in records})==REPEATS and all(
            x["after_illustrative_fee_tip_sol"]>0 for x in records):
            persistent.append({"mint":key[0],"buy_pool":key[1],
                "sell_pool":key[2],"size_sol":key[3],
                "slots":[x["slot"] for x in records],
                "assumed_net_sol":[x["after_illustrative_fee_tip_sol"] for x in records]})
    top=sorted([x for v in by.values() for x in v],
               key=lambda x:x["after_illustrative_fee_tip_sol"],reverse=True)[:15]
    return {"unique_direction_and_size_cases":len(by),
        "snapshots":len(readings),
        "gross_positive_case_count":positive_gross,
        "positive_with_illustrative_fee_cost_any_sample":positive_cost,
        "persistent_three_slots_assumed_positive":persistent,
        "best_samples":top}

def selftest():
    x={"id":"P","base":"T","quote":WSOL,"sol_reserve":10_000_000_000,
       "base_reserve":10_000_000_000,"program":PUMP,
       "unverified_creator_fee_accumulation":False}
    y={**x,"id":"Q","sol_reserve":12_000_000_000}
    assert swap_out(100,1000,1000)==90
    assert simulate_buy_sell(x,y,50_000_000,0)["gross_pnl_lamports"]>0
    assert simulate_buy_sell(y,x,50_000_000,0)["gross_pnl_lamports"]<0
    assert b58enc(b58dec(WSOL))==WSOL
    b=bytearray(261);b[:8]=PUMP_DISC
    b[43:75]=b58dec("11111111111111111111111111111112")
    b[75:107]=b58dec(WSOL)
    b[139:171]=b58dec("11111111111111111111111111111113")
    b[171:203]=b58dec("11111111111111111111111111111114")
    b[245:261]=(-123456).to_bytes(16,"little",signed=True)
    m,error=pool_meta("pool",PUMP,bytes(b))
    assert not error and m["virtual_quote_raw"]==-123456
    b[43:75],b[75:107]=b58dec(WSOL),b58dec("11111111111111111111111111111112")
    m,error=pool_meta("reversed",PUMP,bytes(b))
    assert not error and m["base"]=="11111111111111111111111111111112"
    assert m["virtual_base_raw"]==-123456 and m["virtual_quote_raw"]==0
    assert m["quote_orientation"]=="WSOL_BASE"
    c=bytearray(637);c[:8]=CPMM_DISC
    c[168:200]=b58dec(WSOL)
    c[200:232]=b58dec("11111111111111111111111111111112")
    c[72:104]=b58dec("11111111111111111111111111111113")
    c[104:136]=b58dec("11111111111111111111111111111114")
    r,error=pool_meta("pool",CPMM,bytes(c))
    assert not error and r["base_fee_raw"]==0 and r["quote"]==WSOL
    print("SAME_SLOT_POOL_DISLOCATION_SELF_TEST_OK",flush=True)

def main():
    OUT.mkdir(exist_ok=True)
    row,discovery=discover_pairs()
    print("CANDIDATES="+json.dumps({"discovery":discovery,
        "multi_pool_candidate_mints":len(row)}),flush=True)
    OUT.joinpath("all_discovered_multi_pool_candidates.json").write_text(
        json.dumps({"at":clock(),"discovery":discovery,"candidates":row},indent=2))
    if not row:
        raise RuntimeError("NO_MULTI_POOL_CANDIDATES: no supported overlap from keyless discovery")
    allselected=[];exclusions=Counter();owner_audit=[]
    # Lock token list before any on-chain forward sample outcome.
    for x in row[:MAX_CANDIDATES*3]:
        pools,exclude,detail=validate_candidate(x)
        owner_audit.append({"mint":x["mint"],"symbol":x["pairs"][0]["symbol"],
            "listed_pair_count":len(x["pairs"]),"pool_details":detail,
            "supported_count":len(pools)})
        exclusions.update(exclude)
        if len(pools)>=2:
            allselected.append({**x,"verified_pools":pools})
        if len(allselected)>=MAX_CANDIDATES:break
    print("VALIDATED="+json.dumps({"checked":min(len(row),MAX_CANDIDATES*3),
         "verified_multi_pool_tokens":len(allselected),
         "rejections":dict(exclusions)}),flush=True)
    OUT.joinpath("owner_and_mint_audit.json").write_text(json.dumps({
        "at":clock(),"all":owner_audit,"rejections":dict(exclusions)},indent=2))
    print("OWNER_AUDIT="+json.dumps({
        "onchain_programs":dict(Counter(
          p["owner"] for x in owner_audit for p in x["pool_details"])),
        "same_program_dual_mints":sum(len([p for p in x["pool_details"]
                        if p["owner"]==PUMP])>=2 for x in owner_audit),
        "mismatched_pairs":[
            {"mint":x["mint"][:10],"pairs":[{"owner":p["owner"],
               "base":p["onchain_base"],"quote":p["onchain_quote"]}
                        for p in x["pool_details"] if p["error"] is None]}
            for x in owner_audit if len(x["pool_details"])>=2 and
               any(p["error"] is None for p in x["pool_details"])][:10]}),flush=True)
    OUT.joinpath("locked_onchain_pool_universe.json").write_text(json.dumps({
        "at":clock(),"tokens":allselected,"rejections":dict(exclusions)},indent=2))
    if not allselected:
        raise RuntimeError("NO_VERIFIED_SAME_MINT_POOL_PAIRS: report is coverage failure, not no-arb proof")
    data_all=[];all_errors=[]
    for ix in range(REPEATS):
        now=time.time()
        comparisons,groups,errors=observed(allselected,ix)
        all_errors.extend(errors)
        data_all.append(comparisons)
        positives=sum(x["gross_optimistic_sol"]>0 for x in comparisons)
        print("ONCHAIN_SNAPSHOT="+json.dumps({
            "sample":ix+1,"tokens_read":len(groups),
            "same_slot_two_pool_directions":len(comparisons),
            "gross_positive":positives,"slot_ids":[g["slot"] for g in groups][:20],
            "errors":errors[:3]}),flush=True)
        if ix<REPEATS-1:time.sleep(max(0,INTERVAL-(time.time()-now)))
    verdict=summary(data_all)
    report={
       "study":"contemporaneous_actual_pool_account_dislocation_feasibility",
       "no_wallet":True,"no_orders":True,"no_signatures":True,"no_broadcasts":True,
       "selected_tokens":len(allselected),
       "verified_pool_accounts":sum(len(r["verified_pools"]) for r in allselected),
       "readings":REPEATS,"observed_same_slot_via_getMultipleAccounts":True,
       "discovery":discovery,"rejections":dict(exclusions),
       "rpc_requests":dict(COUNTS),"errors":ERRORS[:20],
       "account_errors":all_errors[:40],
       "fee_assumption_per_leg_bps":ASSUMED_FEE_PER_LEG_BPS,
       "network_tip_cost_assumed_sol":ASSUMED_NETWORK_TIP_LAMPORTS/1e9,
       "ranking_not_on_return":True,"verdict":verdict,
       "warnings":[
         "One getMultipleAccounts context.slot per group, NOT a live same-slot atomic trade",
         "Gross metrics are an optimistic bound; creator fee and per-pool tier not fully decoded",
         "CPMM protocol+fund accrued amounts are subtracted; creator fee may still be in vault",
         "PumpSwap signed virtual quote reserves are included, may be negative",
         "No Token2022 transfer fee validation, no bundling or actual fill",
         "Assumed 1.5% each side plus .0005 SOL cost is sensitivity only, NOT protocol fee verification",
         "Atomic route support, transaction simulation, competitors and Jito tips are unverified",
         "Public DexScreener ranked/boosted/search discovery is sample biased",
         "No guarantee of profitable execution even on persistent cross-pool quote gaps"
       ]}
    OUT.joinpath("same_slot_pool_report.json").write_text(json.dumps(report,indent=2))
    md=["# Same-RPC-slot pool-state cross-market feasibility",
        f"Validated pools: {report['verified_pool_accounts']} across {len(allselected)} token mints. {REPEATS} separate slot samples.",
        f"Gross-positive direction/size cases: {verdict['gross_positive_case_count']}.",
        f"Positive after illustrative fee/tip on any sample: {verdict['positive_with_illustrative_fee_cost_any_sample']}.",
        f"Three distinct slots with positive assumed net: {len(verdict['persistent_three_slots_assumed_positive'])}.",
        "",
        "## Highest quote-model observations (NOT real fills)",
        "| Mint prefix | Size SOL | Buy pool | Sell pool | Slot | Optimistic gross SOL | Fee+tip sensitivity SOL |",
        "|---|---:|---|---|---:|---:|---:|"]
    for x in verdict["best_samples"][:12]:
        md.append(f"| {x['mint'][:9]} | {x['size_sol']} | {x['buy_pool'][:9]} | {x['sell_pool'][:9]} | {x['slot']} | {x['gross_optimistic_sol']} | {x['after_illustrative_fee_tip_sol']} |")
    md.append("\n**No transactions sent. Model is not independently verified for exact live pool fees.**")
    OUT.joinpath("SUMMARY.md").write_text("\n".join(md)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(md)+"\n")
    print("SAME_SLOT_FINAL="+json.dumps({
        "selected":len(allselected),"verified_pools":report["verified_pool_accounts"],
        "verdict":{k:v for k,v in verdict.items() if k!="best_samples"},
        "best_samples":verdict["best_samples"][:7],
        "rpc":dict(COUNTS),"errors":ERRORS[:2],
        "no_broadcasts":True}),flush=True)

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("--self-test",action="store_true")
    opt=p.parse_args()
    if opt.self_test:selftest()
    else:main()

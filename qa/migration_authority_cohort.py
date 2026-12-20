#!/usr/bin/env python3
"""Finalized, migration-account-anchored Solana sniper feasibility cohort.

Read ONLY. No wallet, build, signing, simulation, or broadcasting.
Pump.fun migration-target account discovery (NOT trending-token/DEX index).
Every successful migration must have matching Pump migrate AND inner PumpSwap
create_pool, matched to source instruction parent. No-op attempts rejected.

First-buyer observations are valid only when migration signature occurs in the
pool address history (no truncation), and explicit PumpSwap buy instruction
touches the proven new pool. Historical capture latency is UNKNOWN; NEVER
infer achievable send speed from buyer ranks.
"""
import json,statistics,os,time,collections,hashlib,sys
from pathlib import Path
import migration_mainnet_study as mod
OUT=Path("results");OUT.mkdir(exist_ok=True)
WITHDRAW="39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg"
PUMP_BUY_TAGS={mod.ray.disc(s) for s in (
    "buy","buy_v2","buy_exact_quote_in","buy_exact_quote_in_v2",
    "buy_v3","buy_exact_quote_in_v3")}
EXTRA_BUY_TAGS={mod.ray.disc(s) for s in ("buy_exact_in","buy_exact_out")}
MAX_PUMP_TX=110
MAX_LAB_TX=55
MAX_POOL_HISTORIES=42
MAX_POOL_FOLLOWUP_TX=28
MAX_RPC_SECS=365
METRICS=collections.Counter()
def pubkeys_tx(tx):
    m=tx.get("meta") or {}
    msg=tx.get("transaction",{}).get("message",{})
    loaded=m.get("loadedAddresses") or {}
    keys=msg.get("accountKeys",[])+loaded.get("writable",[])+loaded.get("readonly",[])
    return keys
def buy_with_pool(tx,pool,venue):
    if not tx or tx.get("meta",{}).get("err") is not None:return False
    try:
        keys=pubkeys_tx(tx)
        m=tx["meta"];msg=tx["transaction"]["message"]
        if pool not in keys:return False
        instr=list(msg.get("instructions") or [])
        for g in m.get("innerInstructions") or []:instr+=g.get("instructions") or []
        for ix in instr:
            if (not isinstance(ix.get("programIdIndex"),int)
                or ix["programIdIndex"]>=len(keys)):continue
            owner=keys[ix["programIdIndex"]]
            if venue=="pump":
                if owner!=mod.PUMPSWAP:continue
                tag=mod.d58(ix["data"])[:8]
                if tag not in PUMP_BUY_TAGS:continue
            else:
                if owner!=mod.LAB:continue
                tag=mod.d58(ix["data"])[:8]
                if tag not in EXTRA_BUY_TAGS:continue
            if any(keys[i]==pool for i in ix["accounts"] if 0<=i<len(keys)):
                return True
    except (ValueError,KeyError,TypeError,IndexError):
        return False
    return False
def self_test():
    assert len(WITHDRAW)>30
    assert mod.ray.disc("buy") in PUMP_BUY_TAGS
    assert mod.ray.disc("migrate_v2")!=mod.ray.disc("migrate")
    assert not buy_with_pool({},WITHDRAW,"pump")
    print("MIGRATION_COHORT_OFFLINE_TESTS_OK",flush=True)
def cohort():
    rpc=mod.RPC();rpc.deadline=time.monotonic()+MAX_RPC_SECS
    errors=[];rows=[];candidate_counts=collections.Counter()
    pull=rpc.sigs(WITHDRAW,MAX_PUMP_TX)
    if len(pull)<5:raise RuntimeError("NOT_ENOUGH_DIRECT_MIGRATION_ACCOUNT_HISTORY")
    # This cohort is frozen before result inspection and includes ALL
    # successful and failed candidate transactions returned for the account.
    frozen=[{"signature":x["signature"],"slot":x["slot"],
        "err":x.get("err"),"block_time":x.get("blockTime")} for x in pull]
    (OUT/"historical_migration_signatures_locked.json").write_text(json.dumps({
        "at":mod.now(),"authority":WITHDRAW,"source":"getSignaturesForAddress",
        "signatures":frozen},indent=2))
    print("MIGRATION_AUTHORITY_LOCK="+json.dumps({"candidate_txs":len(frozen),
        "failure_count":sum(x["err"] is not None for x in frozen),
        "slot_min":min(x["slot"] for x in frozen),
        "slot_max":max(x["slot"] for x in frozen)}),flush=True)
    for k,c in enumerate(frozen):
        if time.monotonic()>rpc.deadline-30:METRICS["runtime_budget_exceeded"]+=1;break
        candidate_counts["candidates_checked"]+=1
        if c["err"] is not None:
            METRICS["failed_source_tx"]+=1;continue
        t=rpc.tx(c["signature"])
        if not t:
            METRICS["source_tx_unavailable"]+=1;continue
        ev,raw=mod.archive_events(t)
        METRICS["migrate_instructions"]+=raw.get("pump:migrate",0)
        METRICS["create_pool_cpis"]+=raw.get("pump:pool_create",0)
        METRICS["launchlab_migrate_instructions"]+=raw.get("launchlab:migrate",0)
        valid=[e for e in ev if e["venue"]=="pump" and e.get("confident")]
        if not valid:
            METRICS["not_proven_migration"]+=1;continue
        for e in valid:
            if any(x["migration"]["pool"]==e["pool"] for x in rows):
                METRICS["duplicate_pool"]+=1;continue
            e["source_account"]=WITHDRAW
            rows.append({"migration":e,"first_buy_status":"NOT_PROBED",
                "pool_history_complete":None,"post_migration_first_buy":None})
            METRICS["verified_new_migration_pools"]+=1
            METRICS["sol_quoted"]+=int(e["sol_quoted"])
        if (k+1)%15==0:
            print("MIGRATION_AUTHORITY_PROGRESS="+json.dumps({
              "processed":k+1,"valid_pools":METRICS["verified_new_migration_pools"],
              "invalid_noop_or_unverified":METRICS["not_proven_migration"],
              "rpc_counts":dict(rpc.count)}),flush=True)
    # Phase 2: bounded first verified BUY detection on the actual new pool.
    # Predeclared only SOL-quoted, recent verified creations; no selection by buy timing.
    sampled=[r for r in rows if r["migration"]["sol_quoted"]][:MAX_POOL_HISTORIES]
    for j,row in enumerate(sampled):
        if time.monotonic()>rpc.deadline-15:
            METRICS["followup_budget_exhausted"]+=1;break
        e=row["migration"]
        seq=[];before=None;found=None;page_count=0
        for page in range(8):
            options={"limit":1000,"commitment":"finalized"}
            if before:options["before"]=before
            batch=rpc.call("getSignaturesForAddress",[e["pool"],options]) or []
            page_count+=1
            if not batch:break
            seq+=batch
            found=next((i for i,item in enumerate(seq)
                        if item["signature"]==e["signature"]),None)
            if found is not None or len(batch)<1000:break
            before=batch[-1]["signature"]
        row["history_pages"]=page_count
        row["pool_history_length"]=len(seq)
        row["pool_history_complete"]=found is not None
        if found is None:
            row["first_buy_status"]="POOL_HISTORY_CENSORED_AFTER_8000_TRANSACTIONS"
            METRICS["truncated_history"]+=1;continue
        # newest->oldest; keep only more recent than migration.
        after=list(reversed(seq[:found]))
        row["post_migration_signatures_in_window"]=len(after)
        row["first_buy_search_limit"]=MAX_POOL_FOLLOWUP_TX
        bought=False;inspected=0
        for s in after[:MAX_POOL_FOLLOWUP_TX]:
            if s.get("err") is not None:continue
            tx=rpc.tx(s["signature"]);inspected+=1
            if buy_with_pool(tx,e["pool"],"pump"):
                row["post_migration_first_buy"]={"signature":s["signature"],
                   "slot":s["slot"],"slot_gap":s["slot"]-e["slot"],
                   "observed_buy_rank_within_probed_prefix":None,
                   "block_time":s.get("blockTime")}
                row["first_buy_status"]="VERIFIED_BUY_IN_FIRST_28_TRANSACTIONS"
                METRICS["verified_buy_followups"]+=1
                if s["slot"]==e["slot"]:METRICS["same_slot_first_observed_buy"]+=1
                bought=True;break
        row["followup_txs_inspected"]=inspected
        if not bought:
            row["first_buy_status"]="NO_VERIFIED_BUY_IN_FIRST_28_TRANSACTIONS"
            METRICS["no_buy_in_prefix"]+=1
        if j%10==9:
            print("MIGRATION_FOLLOWUP_PROGRESS="+json.dumps({
               "checked":j+1,"verified_buy":METRICS["verified_buy_followups"],
               "same_slot":METRICS["same_slot_first_observed_buy"],
               "unverifiable":METRICS["truncated_history"],
               "rpc":dict(rpc.count)}),flush=True)
    gaps=[r["post_migration_first_buy"]["slot_gap"] for r in rows
          if r.get("post_migration_first_buy")]
    stat={
        "checked_candidate_signatures":candidate_counts["candidates_checked"],
        "found_migration_transactions":METRICS["verified_new_migration_pools"],
        "sol_quoted_pools":METRICS["sol_quoted"],
        "buy_followups_verified":len(gaps),
        "same_slot_observed_buy":METRICS["same_slot_first_observed_buy"],
        "first_buy_gap_median_slots":statistics.median(gaps) if gaps else None,
        "first_buy_gap_p90_slots":sorted(gaps)[min(len(gaps)-1,int(.9*len(gaps)))] if gaps else None,
        "first_buy_gaps_all":gaps,
        "source_failures_or_noops":METRICS["failed_source_tx"]+METRICS["not_proven_migration"],
        "source_unknown":METRICS["source_tx_unavailable"]}
    result={"study":"finalized_authority_account_migration_and_first_pool_buy",
       "no_funds":True,"no_signing":True,"no_broadcast":True,
       "source_universe":"last 110 signatures touching Pump withdraw/migration account",
       "source_sampling_bias":"Account address sample, not all Pump or LaunchLab migrations; recent time range only",
       "none_of_the_observations_are_our_fills":True,
       "no_proven_user_executable_speed":True,
       "sufficient_sample_for_migration_frequency":len(rows)>=40,
       "buy_histories_max_pages":8,"buy_history_page_limit":1000,
       "sol_quoted_only_first_buy_cohort":True,
       "not_fully_verified_first_buyer_rank":True,
       "metrics":dict(METRICS),"summary":stat,
       "rpc_counts":dict(rpc.count),"rpc_errors":rpc.errors,
       "rows":rows,
       "limitations":[
         "Recent migration account signatures may include other operations",
         "Only verified Pump migrate + PumpSwap inner create_pool count",
         "No processed feed capture time in archival transactions",
         "Same-slot buy proof only if pool history includes launch signature",
         "No true purchase rank because could be more buys than 9 probed; transaction index might be absent",
         "Pools with >8000 more recent signatures are censored, not treated as late",
         "First verified buy is not necessarily independent or profitable",
         "LaunchLab protocol requires separate graduation authority, not in Pump cohort",
         "No actual spending, route preparation, Jito bundle or settled trade"
       ]}
    (OUT/"migration_authority_cohort.json").write_text(json.dumps(result,indent=2))
    lines=["# Migration sniper on-chain historical cohort",
      f"Selected {len(frozen)} signatures at Pump migration account (not trending tokens).",
      f"Verified migrated pool creations: {len(rows)} (SOL quoted {METRICS['sol_quoted']}).",
      f"Verified post-migration buy among first {MAX_POOL_FOLLOWUP_TX} pool txs: {len(gaps)}.",
      f"Within same slot: {METRICS['same_slot_first_observed_buy']}; median slot gap: {stat['first_buy_gap_median_slots']}.",
      f"Pool-history censored: {METRICS['truncated_history']}.",
      "Source account history does not prove how fast our bot can detect, sign or land.",
      f"RPC counts: {dict(rpc.count)}"]
    (OUT/"SUMMARY.md").write_text("\n".join(lines)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(lines)+"\n")
    print("MIGRATION_AUTHORITY_FINAL="+json.dumps({
       "stats":stat,"counts":dict(METRICS),"rpc":dict(rpc.count),
       "errors":rpc.errors[:3],"no_funds":True}),flush=True)
if __name__=="__main__":
    if "--self-test" in sys.argv:self_test()
    else:cohort()

#!/usr/bin/env python3
"""NO-SPEND adversarial mainnet migration stress matrix.

Hypotheses kept distinct:
- Pump pre-migration v3 synthetic buy: check prior real pump transactions and
  PostCompleteBuyEvent in the mint history. NOT execution proof.
- Pump permissionless migrate+buy Jito: test readiness/safety policy only,
  not a built/simulated bundle (must be reported as NOT IMPLEMENTED).
- PumpSwap reactive: verified migrate + exact CPI pool creation, SOL mint and
  destination identity. NOT a signed purchase or slot-rank proof.
- LaunchLab: migration signer gated. Find real migration + inner CPMM
  initialize-with-permission; never assume user controls authorized signer.

Sources: independent on-chain RPC, fixed anchors and frozen candidate order.
Every RPC rejection and missing transaction stays in denominator.
"""
import sys,os,hashlib,collections,statistics,base64,random,json,time
from pathlib import Path
import migration_mainnet_study as mod
OUT=Path("results");OUT.mkdir(exist_ok=True)
PUMP_MIGRATION_ACCOUNT="39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg"
LAB_CRANK="2RAYpQbFNq9i3mu6cKpTKKRwwHFDeK5AuZz8xvxUrCgw"
# Historic sentinel, not newly discovered: checks LaunchLab decoder readiness.
LAB_SENTINELS=(
 "3zphmsVirhesYZdiq1PXpFRiKAHiW5dhUKkLEdiaMxZUKU67trTE2wJMDEg5stXfbX3tR1HJHtg7DB7ECsPueMie",
 "WZXoMD5VyQQD7NZmHqMa7cPffF63XEXEmv7xmmenHi6Wd9NVbvKA2Hq1WfYoXUCjbEUjHD8agEWyTcN57B7gJVF",
)
V3_TAGS={mod.ray.disc(s) for s in (
 "buy_v3","buy_exact_quote_in_v3","multi_hop_swap")}
POST_EVENT=hashlib.sha256(b"event:PostCompleteBuyEvent").digest()[:8]
LAB_MIGRATE=mod.ray.disc("migrate_to_cpswap")
LAB_INIT=mod.ray.disc("initialize_with_permission")
MAX_PUMP_SIGS=110
MAX_LAB_SIGS=180
MAX_LAB_CANDIDATES=90
MAX_V3_MINTS=12
MAX_MINT_SIGS=1000
MAX_MINT_HISTORY_PAGES=8
MAX_MINT_TXS=30
MAX_RUN_SECS=340
STATS=collections.Counter()
def dump(name,obj):
    OUT.joinpath(name).write_text(json.dumps(obj,indent=2)+"\n")
def decode_tx(tx):
    if not tx or not tx.get("meta") or tx["meta"].get("err") is not None:
        return None
    try:
        m=tx["meta"];msg=tx["transaction"]["message"]
        loaded=m.get("loadedAddresses") or {}
        keys=msg["accountKeys"]+loaded.get("writable",[])+loaded.get("readonly",[])
        groups=[]
        for i,ix in enumerate(msg["instructions"]):
            pi=ix["programIdIndex"]; ac=ix["accounts"]
            if pi>=len(keys) or any(x>=len(keys) for x in ac):return None
            groups.append({"parent":i,"owner":keys[pi],"accounts":[keys[a] for a in ac],
                "tag":mod.d58(ix["data"])[:8],"inner":False})
        for g in m.get("innerInstructions") or []:
            for ix in g.get("instructions") or []:
                pi=ix["programIdIndex"];ac=ix["accounts"]
                if pi>=len(keys) or any(x>=len(keys) for x in ac):return None
                groups.append({"parent":g["index"],"owner":keys[pi],
                  "accounts":[keys[a] for a in ac],
                  "tag":mod.d58(ix["data"])[:8],"inner":True})
        return {"keys":keys,"groups":groups,"slot":tx["slot"],
          "sig":tx["transaction"]["signatures"][0],
          "logs":m.get("logMessages") or [],"index":tx.get("transactionIndex")}
    except (IndexError,ValueError,KeyError,TypeError,AttributeError):
        return None

def strict_launchlab(t):
    """Strong identity: same instruction parent, exact program IDs and
    destination pool from documented migration account index 5.
    No guessed CPMM account indices, only target pool + exact mint membership.
    """
    if not t:return []
    out=[]
    ms=[g for g in t["groups"] if g["owner"]==mod.LAB and
          g["tag"]==LAB_MIGRATE and not g["inner"]]
    for m in ms:
        a=m["accounts"]
        if len(a)<18 or a[4]!=mod.CPMM or a[2]!=mod.SOL:
            STATS["lab_invalid_migrate_account_envelope"]+=1;continue
        mint=a[1];dest=a[5];src=a[17]
        if len({mint,dest,src})!=3:
            STATS["lab_invalid_identity"]+=1;continue
        cpms=[x for x in t["groups"] if x["parent"]==m["parent"] and
          x["inner"] and x["owner"]==mod.CPMM and x["tag"]==LAB_INIT and
          dest in x["accounts"] and mint in x["accounts"] and mod.SOL in x["accounts"]]
        if cpms:
            out.append({"signature":t["sig"],"slot":t["slot"],
             "pool":dest,"mint":mint,"curve":src,"source":"FINALIZED_LAB_CPI"})
        else:STATS["lab_no_matching_cpmm_initialize"]+=1
    return out

def strict_pump(t):
    """Keep a proven event only when a success receipt contains a Pump
    migrate with matching PumpSwap create_pool in exactly one CPI parent.
    This is a provenance test, not a derivation of canonical pool PDA.
    """
    if not t:return []
    found=[]
    pump_tags={mod.ray.disc(x) for x in ("migrate","migrate_v2")}
    parent_migrations={x["parent"] for x in t["groups"]
        if x["owner"] in (mod.PUMP_OLD,mod.PUMP_NEW) and
        x["tag"] in pump_tags and not x["inner"]}
    for g in t["groups"]:
        if not (g["owner"]==mod.PUMPSWAP and g["inner"] and
                g["tag"]==mod.ray.disc("create_pool") and
                g["parent"] in parent_migrations):
            continue
        a=g["accounts"]
        if len(a)<5 or len({a[0],a[3],a[4]})<3:continue
        found.append({"signature":t["sig"],"slot":t["slot"],
            "pool":a[0],"mint":a[3],"quote":a[4],
            "sol_pair":a[4]==mod.SOL,
            "source":"FINALIZED_PUMP_CPI","parent":g["parent"]})
    return found

def v3_signal(t,mint):
    if not t or mint not in t["keys"]:return {"v3":False,"post_event":False}
    trade=[g for g in t["groups"] if g["owner"] in
        (mod.PUMP_OLD,mod.PUMP_NEW) and g["tag"] in V3_TAGS]
    post=False
    for log in t["logs"]:
        if not log.startswith("Program data: "):continue
        try:b=base64.b64decode(log[len("Program data: "):],validate=True)
        except (ValueError,base64.binascii.Error):continue
        if len(b)>=8 and b[:8]==POST_EVENT:post=True
    return {"v3":bool(trade),"post_event":post,
      "instruction_tags":[x["tag"].hex() for x in trade]}

def decision(mode,x):
    """Fail-closed safety policy: deterministic, test-only, never broadcasts.
    'eligible' means MAY continue toward a real builder, not executable now.
    """
    if x.get("signed_unknown"):return "REFUSE_UNKNOWN_SIGNED_OUTCOME"
    if x.get("already_submitted"):return "REFUSE_DUPLICATE"
    if not x.get("exact_mint") or not x.get("sol_pair"):
        return "REFUSE_MINT_OR_QUOTE"
    if not x.get("budget_ok") or not x.get("tip_cap_ok"):
        return "REFUSE_BUDGET"
    if x.get("mayhem") or x.get("token2022_fee_unverified"):
        return "REFUSE_UNSUPPORTED_TOKEN_CONDITIONS"
    if mode=="synthetic_v3":
        if not x.get("v3_supported") or x.get("curve_complete"):
            return "REFUSE_UNAVAILABLE_V3_CURVE"
        if not x.get("fresh_curve_state") or not x.get("would_complete"):
            return "REFUSE_NO_CROSSING_PROOF"
        return "ELIGIBLE_FOR_SEPARATE_SDK_BUILD_AND_SIMULATION"
    if mode=="migration_bundle":
        if not x.get("curve_complete") or x.get("pool_exists"):
            return "REFUSE_WRONG_MIGRATION_STATE"
        if not x.get("canonical_pool_verified") or not x.get("migration_idempotence_checked"):
            return "REFUSE_MIGRATION_IDENTITY"
        if not x.get("same_bundle_simulated"):
            return "NOT_READY_NO_ATOMIC_BUNDLE_SIMULATION"
        return "ELIGIBLE_FOR_SEPARATE_LANDED_BUNDLE_PROOF"
    if mode=="reactive":
        if not x.get("pool_created") or not x.get("program_verified"):
            return "REFUSE_POOL_NOT_PROVEN"
        if not x.get("liquidity_verified") or not x.get("fresh_quote"):
            return "REFUSE_NOT_TRADABLE"
        return "ELIGIBLE_FOR_SEPARATE_SIGNED_BUY"
    return "REFUSE_UNKNOWN_MODE"

def self_test():
    # 240 deterministic aggressive race, identity and spend-failure variations.
    keys=["payer","pool","TOKEN",mod.SOL]
    good=[(0,mod.PUMP_OLD,[0],mod.ray.disc("migrate"),False),
          (0,mod.PUMPSWAP,[1,0,0,2,3],mod.ray.disc("create_pool"),True)]
    ev,_=mod.parse_instructions(keys,good,{"slot":5})
    assert len(ev)==1 and ev[0]["confident"]
    assert mod.parse_instructions(keys,good[1:],{})[0]==[]
    assert mod.parse_instructions(keys,[good[0]],{})[0]==[]
    # Lab CPI proof is strict and cannot match only a similar mint.
    names=["payer","TOKEN",mod.SOL,"platform",mod.CPMM,"CPMMPOOL",
           "curve","foo","bar"]
    arr=["payer"]*18
    arr[1]="TOKEN";arr[2]=mod.SOL;arr[3]="platform";arr[4]=mod.CPMM
    arr[5]="CPMMPOOL";arr[17]="curve"
    mig={"owner":mod.LAB,"tag":LAB_MIGRATE,"accounts":arr,
          "inner":False,"parent":0}
    cpi={"owner":mod.CPMM,"tag":LAB_INIT,"accounts":["CPMMPOOL","TOKEN",mod.SOL],
          "inner":True,"parent":0}
    test={"groups":[mig,cpi],"sig":"mock","slot":5,"keys":names}
    assert len(strict_launchlab(test))==1
    for wrong in [{"parent":1},{"owner":mod.PUMPSWAP},
                  {"accounts":["OTHER","TOKEN",mod.SOL]},
                  {"tag":mod.ray.disc("initialize")}]:
        assert not strict_launchlab({**test,"groups":[mig,{**cpi,**wrong}]})
    for bad in [{"accounts":arr[:10]},
                {"accounts":arr[:2]+["NOTSOL"]+arr[3:]},
                {"accounts":arr[:5]+["curve"]+arr[6:]}]:
        assert not strict_launchlab({**test,"groups":[{**mig,**bad},cpi]})
    assert not strict_launchlab({**test,"groups":[mig]})
    pump={"groups":[{"owner":mod.PUMP_OLD,"tag":mod.ray.disc("migrate"),"inner":False,"parent":0},
          {"owner":mod.PUMPSWAP,"tag":mod.ray.disc("create_pool"),"inner":True,
           "accounts":["pool","payer","payer","TOKEN",mod.SOL],"parent":0}],
           "slot":1,"sig":"x"}
    assert len(strict_pump(pump))==1
    assert not strict_pump({**pump,"groups":[pump["groups"][0],
        {**pump["groups"][1],"parent":1}]})
    assert not strict_pump({**pump,"groups":[pump["groups"][1]]})
    ok={"exact_mint":True,"sol_pair":True,"budget_ok":True,"tip_cap_ok":True,
        "mayhem":False,"token2022_fee_unverified":False,
        "curve_complete":True,"pool_exists":False,"canonical_pool_verified":True,
        "migration_idempotence_checked":True,"same_bundle_simulated":False,
        "pool_created":True,"program_verified":True,"liquidity_verified":True,
        "fresh_quote":True,"v3_supported":True,"fresh_curve_state":True,
        "would_complete":True}
    assert decision("migration_bundle",ok)=="NOT_READY_NO_ATOMIC_BUNDLE_SIMULATION"
    assert decision("reactive",ok)=="ELIGIBLE_FOR_SEPARATE_SIGNED_BUY"
    for mode in ("synthetic_v3","migration_bundle","reactive"):
      assert decision(mode,{**ok,"signed_unknown":True})=="REFUSE_UNKNOWN_SIGNED_OUTCOME"
      assert decision(mode,{**ok,"already_submitted":True})=="REFUSE_DUPLICATE"
      assert decision(mode,{**ok,"budget_ok":False})=="REFUSE_BUDGET"
      assert decision(mode,{**ok,"tip_cap_ok":False})=="REFUSE_BUDGET"
      assert decision(mode,{**ok,"sol_pair":False})=="REFUSE_MINT_OR_QUOTE"
      assert decision(mode,{**ok,"mayhem":True})=="REFUSE_UNSUPPORTED_TOKEN_CONDITIONS"
    assert decision("synthetic_v3",{**ok,"curve_complete":False})=="ELIGIBLE_FOR_SEPARATE_SDK_BUILD_AND_SIMULATION"
    random.seed(20261220)
    counts=collections.Counter()
    for _ in range(240):
      s=dict(ok)
      for key in ("signed_unknown","already_submitted","exact_mint",
          "sol_pair","budget_ok","tip_cap_ok","mayhem","token2022_fee_unverified",
          "canonical_pool_verified","migration_idempotence_checked",
          "same_bundle_simulated","pool_created","program_verified",
          "liquidity_verified","fresh_quote","v3_supported","fresh_curve_state",
          "would_complete"):
          if random.random()<.17:s[key]=not s.get(key,False)
      for mode in ("synthetic_v3","migration_bundle","reactive"):
          verdict=decision(mode,s);counts[verdict]+=1
          if s.get("signed_unknown") or s.get("already_submitted"):
              assert verdict in ("REFUSE_UNKNOWN_SIGNED_OUTCOME","REFUSE_DUPLICATE")
          if verdict.startswith("ELIGIBLE") and not all(
               s.get(k) for k in ("exact_mint","sol_pair","budget_ok","tip_cap_ok")):
              raise AssertionError("invalid authorized candidate")
    print("MIGRATION_STRESS_OFFLINE_PASS="+json.dumps({
      "synthetic_adversarial_cases":240,"paths":3,
      "explicit_rejections":dict(counts)}),flush=True)

def run():
    rpc=mod.RPC()
    rpc.deadline=time.monotonic()+MAX_RUN_SECS
    out={"study":"migration_v3_bundle_reactive_launchlab_adversarial",
        "run_started_utc":mod.now(),"never_sends":True,"wallet_loaded":False,
        "financed":False,"jito_bundle_constructed":False,
        "jito_bundle_simulated":False,"v3_buy_built":False,
        "reactive_buy_landed":False,
        "protocol_versions":{"pump_v3":"official Pump SDK 4.x",
            "jito":"bundles 5 tx max",
            "launchlab":"authorized crank sign only"},
        "limits":{"pump_source_signatures":MAX_PUMP_SIGS,
          "launchlab_crank_signatures":MAX_LAB_SIGS,
          "pre_migration_mint_samples":MAX_V3_MINTS},}
    pump_candidates=rpc.sigs(PUMP_MIGRATION_ACCOUNT,MAX_PUMP_SIGS)
    lab_candidates=rpc.sigs(LAB_CRANK,MAX_LAB_SIGS)
    lab_source=LAB_CRANK
    if not lab_candidates:
        STATS["lab_crank_history_unavailable"]+=1
        # Official authorized crank address may have rotated. The program's
        # own recent signatures provide a wider unbiased fallback; these
        # are *program calls*, not proof that a migration occurred.
        lab_candidates=rpc.sigs(mod.LAB,MAX_LAB_SIGS)
        lab_source=mod.LAB
        STATS["lab_program_history_fallback_used"]+=1
    if not pump_candidates:raise RuntimeError("PUMP_MIGRATION_ACCOUNT_HISTORY_MISSING")
    frozen={"pump":pump_candidates,"lab":lab_candidates,
       "launchlab_historic_sentinels":LAB_SENTINELS}
    dump("source_locked_before_decode.json",frozen)
    pump=[];lab=[];counts=collections.Counter()
    for typ,candidates,limit in [("pump",pump_candidates,MAX_PUMP_SIGS),
         ("lab",lab_candidates,MAX_LAB_CANDIDATES)]:
      for idx,row in enumerate(candidates[:limit]):
        if time.monotonic()>rpc.deadline-50:
            STATS["deadline_reached"]+=1;break
        counts[typ+":examined"]+=1
        if row.get("err") is not None:
            counts[typ+":failed"]+=1;continue
        tx=rpc.tx(row["signature"])
        if not tx:
            counts[typ+":history_unavailable"]+=1;continue
        state=decode_tx(tx)
        if state is None:
            counts[typ+":decoder_rejected"]+=1;continue
        found=(strict_pump(state) if typ=="pump" else strict_launchlab(state))
        counts[typ+":strict_proven"]+=len(found)
        if typ=="pump":pump.extend(found)
        else:lab.extend(found)
        if (idx+1)%30==0:
            print("STRESS_ARCHIVE_PROGRESS="+json.dumps({
              "venue":typ,"examined":idx+1,
              "verified":counts[typ+":strict_proven"],
              "rpc":dict(rpc.count)}),flush=True)
    # Unbiased LaunchLab sentinel controls, DO NOT count toward fresh sample.
    sentinel_out=[]
    for signature in LAB_SENTINELS:
      if time.monotonic()>rpc.deadline-25:break
      tx=rpc.tx(signature)
      t=decode_tx(tx)
      found=strict_launchlab(t)
      sentinel_out.append({"signature":signature,"archived_available":bool(tx),
        "strict_launchlab_proven":len(found)>0,"proofs":found[:2]})
    # Prospective alternative evidence: prior v3 buys touching exact migration mint.
    # This cannot establish executable competitive timing, but measures observed
    # participation and whether v3 synthetic route can even apply.
    v3=[]
    checked_mints=set()
    for e in pump:
      if len(v3)>=MAX_V3_MINTS or time.monotonic()>rpc.deadline-30:break
      mint=e["mint"]
      if not e["sol_pair"] or mint in checked_mints:continue
      checked_mints.add(mint)
      sigs=[];before=None;pages=0;reached_migration_slot=False
      for page in range(MAX_MINT_HISTORY_PAGES):
          if time.monotonic()>rpc.deadline-35:break
          args={"limit":MAX_MINT_SIGS,"commitment":"finalized"}
          if before:args["before"]=before
          chunk=rpc.call("getSignaturesForAddress",[mint,args]) or []
          pages+=1
          if not chunk:break
          sigs.extend(chunk)
          if min(z["slot"] for z in chunk)<=e["slot"]:
              reached_migration_slot=True;break
          if len(chunk)<MAX_MINT_SIGS:break
          before=chunk[-1]["signature"]
      pre=[s for s in sigs if s.get("err") is None and
           e["slot"]-20<=s["slot"]<=e["slot"] and
           s["signature"]!=e["signature"]]
      inspected=0;seen_v3=0;synthetic=0;earliest=None
      for s in sorted(pre,key=lambda x:x["slot"],reverse=True)[:MAX_MINT_TXS]:
          if time.monotonic()>rpc.deadline-22:break
          t=decode_tx(rpc.tx(s["signature"]))
          checked=v3_signal(t,mint)
          inspected+=1
          if checked["v3"]:
              seen_v3+=1
              earliest=s["slot"] if earliest is None else min(earliest,s["slot"])
          if checked["post_event"]:synthetic+=1
      v3.append({"mint":mint,"migration_slot":e["slot"],
          "eligible_sig_window":len(pre),"examined":inspected,
          "v3_trades":seen_v3,"post_complete_events":synthetic,
          "nearby_v3_earliest_slot":earliest,
          "history_pages":pages,"history_signatures":len(sigs),
          "reached_migration_slot":reached_migration_slot,
          "censored":not reached_migration_slot or len(pre)>MAX_MINT_TXS,
          "unknown_if_no_match":True})
      print("STRESS_V3_SAMPLE="+json.dumps(v3[-1]),flush=True)
    reports={
       **out,"pump":{"source_tx_count":counts["pump:examined"],
         "strict_created_pools":len(pump),
         "sol_quoted":sum(x["sol_pair"] for x in pump),
         "other_quoted":sum(not x["sol_pair"] for x in pump),
         "failed":counts["pump:failed"],
         "not_proven":counts["pump:examined"]-counts["pump:failed"]-
                counts["pump:history_unavailable"]-counts["pump:decoder_rejected"]-len(pump),
         "proven":pump},
       "launchlab":{"source_tx_count":counts["lab:examined"],
         "source_crank":LAB_CRANK,"actual_history_source":lab_source,
         "verified_recent_cpmm_migrations":len(lab),
         "proven":lab,"historic_sentinels":sentinel_out},
       "synthetic_v3":{"sampled":len(v3),
           "history_reached_migration_slot":sum(x["reached_migration_slot"] for x in v3),
           "history_censored":sum(x["censored"] for x in v3),
           "any_v3_near_migration":sum(x["v3_trades"]>0 for x in v3),
           "any_synthetic_event":sum(x["post_complete_events"]>0 for x in v3),
           "rows":v3},
       "bundle":{"sdk_migration_builder_verified":False,
           "canonical_pool_id_source_checked":False,
           "post_migration_buy_simulated":False,
           "atomic_jito_simulate_bundle_passed":False,
           "landed_jito_bundle":False,
           "result":"REQUIRES_REAL_BUILDER_AND_SEQUENTIAL_SIMULATION"},
       "reactive":{"live_detector_from_prior_5min_study":True,
           "buy_built_at_migration":False,
           "buy_landed_at_migration":False},
       "counts":dict(counts),"adversarial_counts":dict(STATS),
       "rpc":dict(rpc.count),"rpc_errors":rpc.errors[:20],
       "critical_limitations":[
           "No wallet/keypair, no signed buys, no Solana transaction simulation or Jito send",
           "Pump migration source last 110 account signatures only, not all migrations",
           "v3 near-migration intent requires checking PostCompleteBuyEvent; absent observations are censored",
           "Launching a new pool is not the same as observing a tradable prepared swap",
           "No LaunchLab detection-to-land speed measurement, unless actual historical CPI proves one",
           "LaunchLab migration signer belongs to authorized Raydium crank, not sniper",
           "Jito bundle must be built for exact post-migration pool state and simulated sequentially",
           "Reaction time not inferred from finalized archive slot timestamps",
           "Time-limited free RPC prevents claim of exhaustive history coverage",
           "Stress policy only validates no-send decisions, not that a buy can execute"
       ]}
    dump("migration_stress_report.json",reports)
    summary=[
      "# Pump Synthetic vs Bundle vs Reactive and LaunchLab stress audit",
      f"Pump strict pool creations {len(pump)} / {counts['pump:examined']} checked; SOL pairs {reports['pump']['sol_quoted']}.",
      f"LaunchLab fresh crank migration CPI {len(lab)} / {counts['lab:examined']} checked; historical controls {len(sentinel_out)}.",
      f"Prior actual v3 instruction near migration {reports['synthetic_v3']['any_v3_near_migration']} / {len(v3)} sampled, ",
      f"Prior PostCompleteBuyEvent {reports['synthetic_v3']['any_synthetic_event']} / {len(v3)}.",
      f"RPC calls {dict(rpc.count)}. NO WALLET. NO SENDS. NO BUNDLE SIMULATION.",
      "Atomic migration+buy execution remains UNPROVEN, as does reactive paid execution.",
      ]
    OUT.joinpath("SUMMARY.md").write_text("\n".join(summary)+"\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
      with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:f.write("\n".join(summary)+"\n")
    print("MIGRATION_STRESS_FINAL="+json.dumps({
      "pump":{k:v for k,v in reports["pump"].items() if k!="proven"},
      "launchlab":{k:v for k,v in reports["launchlab"].items() if k not in ("proven","historic_sentinels")},
      "sentinels":sentinel_out,
      "v3_sampled":len(v3),
      "v3_history_reached_migration_slot":reports["synthetic_v3"]["history_reached_migration_slot"],
      "v3_censored":reports["synthetic_v3"]["history_censored"],
      "v3_candidates":reports["synthetic_v3"]["any_v3_near_migration"],
      "synthetic_events":reports["synthetic_v3"]["any_synthetic_event"],
      "rpc":dict(rpc.count),"errors":rpc.errors[:3]}),flush=True)
if __name__=="__main__":
  if "--self-test" in sys.argv:self_test()
  else:run()

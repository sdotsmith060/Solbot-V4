#!/usr/bin/env python3
"""Mainnet migration sniper feasibility: archival provenance + prospective Yellowstone.

NO PRIVATE KEYS, NO BUILD/SIGN/SEND, NO FUNDED TRADES.
Pump: require migrate/migrate_v2 AND PumpSwap::create_pool CPI in same
top-level instruction group; a successful no-op migration is not a pool.
LaunchLab: require migrate_to_cpswap AND CPMM::initialize_with_permission
CPI in same group. Migration events alone NEVER count as fills.
Both compiled transaction keys and loaded writable/read-only keys are resolved.
Track processed stream delay and source-slot first-swap evidence separately.
"""
import argparse,asyncio,base64,collections,datetime,hashlib,importlib.util,json,os,statistics,sys,time,urllib.request,urllib.error
from pathlib import Path
ROOT=Path(__file__).resolve().parent
OUT=Path("results");OUT.mkdir(exist_ok=True)
sys.path.insert(0,str(ROOT))
import raydium_all_market_scan as ray
ALPH="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
PUMP_OLD="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
PUMP_NEW="BQFtMNSBKP3qLsoyocazbKA7fB8313jizRCSs1R6hBma"
PUMPSWAP="pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"
LAB="LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj"
CPMM="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
SOL="So11111111111111111111111111111111111111112"
MIGRATIONS={("pump",PUMP_OLD,ray.disc("migrate")),("pump",PUMP_OLD,ray.disc("migrate_v2")),
   ("pump",PUMP_NEW,ray.disc("migrate")),("pump",PUMP_NEW,ray.disc("migrate_v2")),
   ("launchlab",LAB,ray.disc("migrate_to_cpswap"))}
CREATIONS={("pump",PUMPSWAP,ray.disc("create_pool")):(0,3,4),
    ("launchlab",CPMM,ray.disc("initialize_with_permission")):(4,5,6)}
RPC_ENDPOINT=os.environ.get("PUBLIC_RPC_URL","https://solana-rpc.publicnode.com")
COUNTS=collections.Counter()
def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def d58(x):
    n=0
    for c in x:n=n*58+ALPH.index(c)
    return b"\0"*(len(x)-len(x.lstrip("1")))+n.to_bytes((n.bit_length()+7)//8,"big")
def b58(x):
    z=int.from_bytes(x,"big");r=""
    while z:z,t=divmod(z,58);r=ALPH[t]+r
    return "1"*(len(x)-len(x.lstrip(b"\0")))+r
def parse_instructions(keys,groups,common):
    """groups: all top-level, plus actual inner CPI instructions with parent."""
    migration=collections.defaultdict(list)
    poolcreate=collections.defaultdict(list)
    other=collections.Counter()
    for parent,prog,ac,raw,inner in groups:
        if prog is None or not raw:continue
        for typ,pid,disc in MIGRATIONS:
            if prog==pid and raw[:8]==disc:
                migration[(parent,typ)].append({"program":prog,"inner":inner})
                other[typ+":migrate"]+=1
        for (typ,pid,disc),positions in CREATIONS.items():
            if prog!=pid or raw[:8]!=disc:continue
            if max(positions)>=len(ac):other[typ+":invalid_account_count"]+=1;continue
            try:
                pool,mint,quote=[keys[ac[i]] for i in positions]
                if len({pool,mint,quote})<3:raise ValueError("nonunique")
            except (IndexError,TypeError,ValueError):
                other[typ+":invalid_index"]+=1;continue
            poolcreate[(parent,typ)].append({
                "pool":pool,"mint":mint,"quote":quote,
                "inner":inner,"source_parent":parent})
            other[typ+":pool_create"]+=1
    found=[]
    for (parent,typ),items in poolcreate.items():
        if not migration.get((parent,typ)):continue
        for item in items:
            found.append({**common,**item,"venue":typ,
               "migration_program":migration[(parent,typ)][0]["program"],
               "proof":"MIGRATION_AND_INNER_DESTINATION_CREATE",
               "sol_quoted":item["quote"]==SOL or item["mint"]==SOL,
               "confident":bool(item["inner"])})
    return found,dict(other)

def stream_events(raw,p,received_ns,epoch):
    update=p.parse(raw)
    if 6 in update:return "PING",[],{}
    if 4 not in update:return "OTHER",[],{}
    u=p.parse(p.one(update,4))
    info=p.parse(p.one(u,1))
    sig=p.one(info,1)
    if len(sig)!=64 or p.one(info,2,0) or 3 not in info or 4 not in info:return "SKIP",[],{}
    meta=p.parse(p.one(info,4))
    if 1 in meta:return "SKIP",[],{}
    msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    keyraw=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    if any(len(x)!=32 for x in keyraw):return "BAD_KEYS",[],{}
    keys=[p.pubkey_text(x) for x in keyraw]
    parts=[];groups=[]
    for top,ix in enumerate(msg.get(4,[])):
        j=p.parse(ix);parts.append((top,j,False))
    for g in meta.get(5,[]):
        group=p.parse(g);parent=p.one(group,1,0)
        for ix in group.get(2,[]):
            parts.append((parent,p.parse(ix),True))
    for parent,j,inner in parts:
        pi=p.one(j,1,0);indexes=list(p.one(j,2))
        if pi>=len(keys) or any(x>=len(keys) for x in indexes):continue
        groups.append((parent,keys[pi],indexes,p.one(j,3),inner))
    slot=p.one(u,2,0);stamp=p.created_at_ms(update)
    wall_ms=time.time()*1000
    common={"signature":p.b58(sig),"slot":slot,"received_utc":now(),
            "received_wall_ms":round(wall_ms,3),
            "stream_created_ms":stamp,
            "stream_age_ms":round(wall_ms-stamp,3) if stamp else None,
            "feed_epoch":epoch}
    found,cnt=parse_instructions(keys,groups,common)
    for e in found:
        e["decode_latency_ms"]=round((time.monotonic_ns()-received_ns)/1e6,3)
    return "TX",found,cnt

def sub(p):
    # Filter by Pool/Migration target programs, not the entire Pump bonding
    # curve program: all successful migrations touch either PumpSwap or Lab.
    filt=p.field(1,0)+p.field(2,0)+p.field(3,PUMPSWAP)+p.field(3,LAB)
    return p.field(3,p.field(1,"migration")+p.field(2,filt))+p.field(6,0)

def offline():
    keys=["payer","pool","TOKEN",SOL]
    m=ray.disc("migrate");c=ray.disc("create_pool")
    good=[(0,PUMP_OLD,[0],m,False),(0,PUMPSWAP,[1,0,0,2,3],c,True)]
    got,ct=parse_instructions(keys,good,{"slot":5})
    assert len(got)==1 and got[0]["pool"]=="pool" and got[0]["mint"]=="TOKEN"
    assert got[0]["proof"]=="MIGRATION_AND_INNER_DESTINATION_CREATE"
    assert parse_instructions(keys,good[1:],{"slot":5})[0]==[]
    assert parse_instructions(keys,[good[0]],{"slot":5})[0]==[]
    good2=[(0,LAB,[0],ray.disc("migrate_to_cpswap"),False),
       (0,CPMM,[0,0,0,0,1,2,3],ray.disc("initialize_with_permission"),True)]
    got,_=parse_instructions(keys,good2,{"slot":10})
    assert len(got)==1 and got[0]["venue"]=="launchlab"
    assert parse_instructions(keys,[good[0],(1,PUMPSWAP,[1,0,0,2,3],c,True)],{})[0]==[]
    print("MIGRATION_PROVENANCE_TESTS_OK",flush=True)

async def live(seconds=290):
    import grpc
    if not os.getenv("PUBLICNODE_TOKEN","").isalnum():
        raise RuntimeError("PUBLICNODE_TOKEN_UNAVAILABLE")
    spec=importlib.util.spec_from_file_location("proto",str(ROOT/"publicnode-launch-adaptive-collector.py"))
    p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds
    stats=collections.Counter();seen=set();events=[];stream_epochs=0
    roll=[];last_report=0;errors=[]
    while time.monotonic()<deadline and stream_epochs<5:
        stream_epochs+=1
        try:
            async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),
              options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
                call=ch.stream_stream("/geyser.Geyser/Subscribe",
                   request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                   metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),
                   timeout=max(.1,deadline-time.monotonic()))
                await call.write(sub(p))
                print("MIGRATION_STREAM_CONNECTED="+json.dumps(
                    {"epoch":stream_epochs,"subscribed":now(),
                     "programs":["PumpSwap","LaunchLab"]}),flush=True)
                try:
                    async for raw in call:
                        if time.monotonic()>=deadline:break
                        received=time.monotonic_ns()
                        try:
                            typ,evs,cnt=stream_events(raw,p,received,stream_epochs)
                            stats[typ]+=1
                            stats.update(cnt)
                            for e in evs:
                                key=(e["signature"],e["pool"])
                                if key in seen:continue
                                seen.add(key);events.append(e)
                                stats[e["venue"]+":PROVEN_MIGRATION"]+=1
                                print("MIGRATION_LIVE_EVENT="+json.dumps(e),flush=True)
                        except Exception as exc:
                            stats["decode_failure"]+=1
                            if len(errors)<10:errors.append(type(exc).__name__+":"+str(exc)[:80])
                        if typ=="PING":
                            await call.write(p.field(9,p.field(1,1)))
                        if time.monotonic()-last_report>30:
                            last_report=time.monotonic()
                            print("MIGRATION_STREAM_PROGRESS="+json.dumps({
                                "elapsed_sec":round(time.monotonic()-start,1),
                                "tx_frames":stats["TX"],
                                "proven_migrations":len(events),
                                "pump_pool_creates":stats["pump:pool_create"],
                                "launchlab_cpmm_creates":stats["launchlab:pool_create"],
                                "migrate_attempts":stats["pump:migrate"]+stats["launchlab:migrate"],
                                "epochs":stream_epochs}),flush=True)
                finally:call.cancel()
        except Exception as exc:
            errors.append(type(exc).__name__+":"+str(exc)[:180])
            stats["reconnect"]+=1
            if time.monotonic()<deadline:await asyncio.sleep(.4)
    dur=time.monotonic()-start
    result={"method":"prospective_Yellowstone_processed_migration_CPI",
      "no_wallet":True,"no_sends":True,"no_simulated_first_buyer_rank":True,
      "requested_seconds":seconds,"elapsed_seconds":round(dur,2),
      "events":events,"frame_counts":dict(stats),"epochs":stream_epochs,
      "errors":errors,"false_positive_policy":"Migration alone without matching inner pool creation is not proven.",
      "absent_events_not_a_performance_success":True,
      "live_execution_not_measured":True}
    (OUT/"migration_live_results.json").write_text(json.dumps(result,indent=2))
    print("MIGRATION_LIVE_FINAL="+json.dumps({
      "elapsed_seconds":round(dur,2),"migrations":len(events),
      "venue_counts":dict(collections.Counter(e["venue"] for e in events)),
      "frames":stats["TX"],"attempts":stats["pump:migrate"]+stats["launchlab:migrate"],
      "errors":errors[:5],"epochs":stream_epochs}),flush=True)

class RPC:
    def __init__(self):
        self.count=collections.Counter();self.errors=[];self.deadline=time.monotonic()+290
    def call(self,method,params):
        if method not in {"getSignaturesForAddress","getTransaction"}:
            raise RuntimeError("READ_ONLY_RPC_METHOD_DENIED")
        if time.monotonic()>self.deadline:raise TimeoutError("budget")
        payload=json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}).encode()
        for attempt in range(2):
            try:
                req=urllib.request.Request(RPC_ENDPOINT,data=payload,method="POST",
                     headers={"Content-Type":"application/json","User-Agent":"Solbot-Migration-Readonly/1.0"})
                with urllib.request.urlopen(req,timeout=15) as response:
                    j=json.load(response)
                if "error" in j:raise ValueError(str(j["error"])[:160])
                self.count[method]+=1
                return j.get("result")
            except (ValueError,urllib.error.URLError,TimeoutError,OSError) as exc:
                self.count["failure"]+=1
                if len(self.errors)<25:self.errors.append(method+":"+str(exc)[:160])
                if attempt==0:time.sleep(.75)
        return None
    def tx(self,sig):
        return self.call("getTransaction",[sig,{"encoding":"json",
            "commitment":"finalized","maxSupportedTransactionVersion":1}])
    def sigs(self,key,limit=160):
        return self.call("getSignaturesForAddress",[key,{
            "limit":limit,"commitment":"finalized"}]) or []

def archive_events(tx):
    try:
        m=tx["meta"];msg=tx["transaction"]["message"]
        if not m or m.get("err") is not None:return [],{}
        keys=msg["accountKeys"]+m.get("loadedAddresses",{}).get("writable",[])+m.get("loadedAddresses",{}).get("readonly",[])
        if any(not isinstance(s,str) for s in keys):return [],{}
        groups=[]
        for i,ix in enumerate(msg["instructions"]):
            groups.append((i,keys[ix["programIdIndex"]],ix["accounts"],d58(ix["data"]),False))
        for g in m.get("innerInstructions") or []:
            for ix in g["instructions"]:
                groups.append((g["index"],keys[ix["programIdIndex"]],ix["accounts"],d58(ix["data"]),True))
        return parse_instructions(keys,groups,{
            "signature":tx["transaction"]["signatures"][0],
            "slot":tx["slot"],"block_time":tx.get("blockTime"),
            "transaction_index":tx.get("transactionIndex"),
            "source":"FINALIZED_ARCHIVE"})
    except (TypeError,ValueError,IndexError,KeyError,AttributeError):
        return [],{"archive_decode_failure":1}

def httpget(url):
    req=urllib.request.Request(url,headers={"Accept":"application/json",
         "User-Agent":"Solbot-Migration-Research/1.0"})
    with urllib.request.urlopen(req,timeout=13) as response:return json.load(response)

def recent_pools(pages=7):
    pools=[]
    errors=[]
    for page in range(1,pages+1):
        try:
            data=httpget(f"https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page={page}&include=dex")
            items=data.get("data",[])
            included={i["id"]:i.get("attributes",{}) for i in data.get("included",[]) if i.get("type")=="dex"}
            for r in items:
                id=r.get("attributes",{}).get("address")
                dexref=(r.get("relationships",{}).get("dex",{}).get("data") or {}).get("id","")
                dex=(included.get(dexref,{}) .get("name") or dexref).lower()
                if not isinstance(id,str) or len(id)<30:continue
                if "pumpswap" in dex or "pump amm" in dex or "raydium" in dex or "cpmm" in dex:
                    kind="pump" if "pump" in dex else "raydium"
                    pools.append({"pool":id,"dex":dex,"type":kind,
                      "created_at":r.get("attributes",{}).get("pool_created_at")})
        except Exception as e:
            errors.append(f"page {page}: {str(e)[:95]}")
        time.sleep(1)
    unique=list({p["pool"]:p for p in pools}.values())
    return unique,errors

def archive():
    rpc=RPC()
    pools,discovery_errors=recent_pools()
    pools=[p for p in pools if p["dex"] not in ("pump.fun","pumpfun","raydium launchlab")]
    # Curve listings are NOT migrated pool accounts; never use those as proof.
    print("MIGRATION_ARCHIVE_DISCOVERY="+json.dumps({
        "indexed_new_pools":len(pools),
        "by_dex":dict(collections.Counter(x["dex"] for x in pools)),
        "errors":discovery_errors}),flush=True)
    (OUT/"locked_archive_pool_candidates.json").write_text(json.dumps({
        "at":now(),"pools":pools,"indexer_selection_bias":True,
        "source":"GeckoTerminal recent pools up to 7 pages"},indent=2))
    sampled=[];confirmed=[];counts=collections.Counter()
    for i,pool in enumerate(pools[:90]):
        if time.monotonic()>rpc.deadline:counts["budget_exhausted"]+=1;break
        counts["pool_checked"]+=1
        sigs=rpc.sigs(pool["pool"],100)
        if not sigs:
            counts["pool_no_history"]+=1;continue
        # If the earliest signature has 100 entries, creation is potentially
        # truncated; treat as unverified even if pool appears in screener.
        maybe_truncated=len(sigs)>=100
        oldest=next((s for s in reversed(sigs) if s.get("err") is None),None)
        if not oldest:continue
        txn=rpc.tx(oldest["signature"])
        if not txn:
            counts["oldest_tx_unavailable"]+=1;continue
        events,rawcnt=archive_events(txn)
        counts["migration_instruction_seen"]+=rawcnt.get("pump:migrate",0)+rawcnt.get("launchlab:migrate",0)
        counts["new_pools_in_oldest_tx"]+=rawcnt.get("pump:pool_create",0)+rawcnt.get("launchlab:pool_create",0)
        match=[e for e in events if e["pool"]==pool["pool"]]
        result={"pool":pool,"history_len":len(sigs),
            "history_truncated":maybe_truncated,"oldest_signature":oldest["signature"],
            "oldest_slot":oldest["slot"],"migration":match[:1],
            "status":"VERIFIED_MIGRATION" if match else
                "NOT_VERIFIED_OR_TRUNCATED"}
        if match:
            e=match[0]
            counts[e["venue"]+":VERIFIED"]+=1
            # Inspects earliest later transaction, NOT necessarily a swap;
            # no fabricated buyer order when there are unrelated instructions.
            after=[s for s in reversed(sigs) if s.get("err") is None and
                s["signature"]!=oldest["signature"] and s["slot"]>=e["slot"]]
            result["observed_post_migration_txs"]=len(after)
            for candidate in after[:3]:
                t=rpc.tx(candidate["signature"])
                if not t:continue
                # Only claim first following transaction, NOT first buyer.
                result["earliest_history_tx"]={"slot":t["slot"],
                    "signature":candidate["signature"],
                    "slots_after_migration":t["slot"]-e["slot"],
                    "tx_program_execution_verified":t.get("meta",{}).get("err") is None}
                break
            confirmed.append(result)
        sampled.append(result)
        if i%10==9:
            print("MIGRATION_ARCHIVE_PROGRESS="+json.dumps({
                "pools_checked":counts["pool_checked"],
                "verified":len(confirmed),"rpc_calls":dict(rpc.count),
                "migration_examples":[x["migration"][0]["venue"] for x in confirmed[-3:]]}),flush=True)
        if len(confirmed)>=35:break
        time.sleep(.23)
    # Supplement one targeted unfiltered LaunchLab program scan to measure
    # program-history coverage; do NOT mislabel ordinary LaunchLab swaps as migrations.
    labhits=[]
    if time.monotonic()<rpc.deadline-20:
        history=rpc.sigs(LAB,60)
        for s in history[:min(40,len(history))]:
            if s.get("err") is not None:continue
            tx=rpc.tx(s["signature"])
            if tx:
                ev,cnt=archive_events(tx)
                if cnt.get("launchlab:migrate",0):
                    labhits.append({"signature":s["signature"],"slot":s["slot"],
                          "proof":bool(ev),"events":ev})
        counts["launchlab_program_txs_inspected"]=min(40,len(history))
    if rpc.count["getSignaturesForAddress"]==0:
        raise RuntimeError("ARCHIVE_RPC_ZERO_SUCCESSFUL_HISTORY_CALLS")
    report={"study":"bounded_recent_indexed_new_pool_migration_provenance",
       "no_funds":True,"no_signing":True,"no_wallet":True,
       "sampled_count":len(sampled),"verified_migrations":len(confirmed),
       "verified_by_venue":dict(collections.Counter(
          x["migration"][0]["venue"] for x in confirmed)),
       "cohort_source":"recent GeckoTerminal indexed pools, NOT whole-market random sample",
       "coverage_is_biased":True,"history_truncated_count":sum(x["history_truncated"] for x in sampled),
       "launched_before_first_available_sig_unknown_if_truncated":True,
       "launchlab_program_history_matches":labhits,
       "counts":dict(counts),"rpc_counts":dict(rpc.count),
       "rpc_errors":rpc.errors,"discovery_errors":discovery_errors,
       "cases":sampled,
       "limits":[
           "Recent indexer-published pools only, new pool discovery may lag real migration",
           "Oldest transaction in first 100 signatures may not be creation; no migration claimed without matching inner CPI",
           "Earliest later history transaction is not necessarily first swap or first buy",
           "No snipe buy signed, submitted, ranked or landed",
           "No available-liquidity or quote-build latency measured",
           "Zero migrated cases means insufficient verified sample, not evidence of none in market"]
    }
    (OUT/"migration_archive_results.json").write_text(json.dumps(report,indent=2))
    print("MIGRATION_ARCHIVE_FINAL="+json.dumps({
        "pools_sampled":len(sampled),"migrations_verified":len(confirmed),
        "venues":report["verified_by_venue"],
        "truncated":report["history_truncated_count"],
        "launchlab_program_history_migrates":len(labhits),
        "rpc":dict(rpc.count),"errors":rpc.errors[:4]}),flush=True)

if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("--self-test",action="store_true")
    ap.add_argument("--live-seconds",type=int)
    ap.add_argument("--archive",action="store_true")
    args=ap.parse_args()
    if args.self_test:offline()
    elif args.archive:archive()
    elif args.live_seconds:asyncio.run(live(min(420,max(30,args.live_seconds))))
    else:ap.error("choose --live-seconds, --archive, or --self-test")

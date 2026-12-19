"""Bounded finalized launch-to-first-two audit; no signer, no sends.
Distinct histories, explicit incomplete/ambiguous outcomes. Slot comparisons are
hypothetical inclusion windows, not measured bot rank."""
import collections, concurrent.futures, json, os, pathlib, time
from raydium_all_market_scan import *
from raydium_cpmm_first_buyer_profit_study import Rpc, Stop, gtfa, valid_url
OUT=pathlib.Path("results")
def decode(tx):
    es=archive_events(tx)
    msg=tx["transaction"]["message"]; keys=msg["accountKeys"]
    n=msg["header"]["numRequiredSignatures"]
    if not isinstance(n,int) or not 0<n<=len(keys):raise ValueError("SIGNERS")
    for e in es:e.update(payer=keys[0],signers=keys[:n],blockTime=tx.get("blockTime"))
    return es
def get(r,addr,asc=False,limit=100,filters=None,token=None):
    return gtfa(r,addr,asc,filters or {},limit,token)
def audit_prefix(ordered,candidate):
    fam,pool=candidate["family"],candidate["pool"];row={"family":fam,"pool":pool,"source":candidate.get("source"),"status":"NO_CREATION_ANCHOR"}
    es=[]
    if not ordered or not all(isinstance(tx.get("transactionIndex"),int) and isinstance(tx.get("slot"),int) for tx in ordered):
        row["status"]="POSITION_UNAVAILABLE";return row
    ordered=sorted(ordered,key=lambda t:(t["slot"],t["transactionIndex"]))
    signatures=[t["transaction"]["signatures"][0] for t in ordered]
    if len(set(signatures))!=len(signatures):row["status"]="DUPLICATE_HISTORY";return row
    for tx in ordered:
        es.extend(x for x in decode(tx) if x["family"]==fam and x["pool"]==pool)
    launches=[x for x in es if x["type"]=="LAUNCH"]
    if len(launches)!=1:return row
    launch=launches[0]
    if candidate["type"]=="LAUNCH" and launch["signature"]!=candidate["signature"]:return row
    row.update(creation=launch,status="FEWER_THAN_TWO_OBSERVED_BUYS")
    if not launch.get("solPair"):row["status"]="NON_SOL_PAIR_OBSERVATION_ONLY";return row
    if launch.get("requestedOpenTime",0) and launch["requestedOpenTime"]>(launch.get("blockTime") or 0):
        row["scheduled"]=True
    buys=[];allbuys=[];seen=set()
    relevant=[x for x in es if (x["slot"],x["index"])>=(launch["slot"],launch["index"])]
    for e in relevant:
        if e["type"]=="UNRESOLVED" or e["type"]=="SWAP" and (e.get("direction") in (None,"UNKNOWN") or set(e.get("mints",[]))!=set(launch["mints"])):
            if len(buys)<2:row["status"]="EARLY_SWAP_AMBIGUOUS";return row
            break
        if e["type"]!="SWAP" or e.get("direction")!="BUY_SOL":continue
        if e["signature"] in seen:continue
        seen.add(e["signature"]);allbuys.append(e)
        if e["payer"] not in launch["signers"]:buys.append(e)
        if len(buys)>=2:break
    row["allObservedPurchases"]=allbuys[:2];row["externalObservedPurchases"]=buys[:2]
    if len(buys)<2:return row
    row["status"]="TWO_FINALIZED_EXTERNAL_BUYS_OBSERVED"
    row["firstLagSlots"],row["secondLagSlots"]=[b["slot"]-launch["slot"] for b in buys[:2]]
    row["distinctPayers"]=buys[0]["payer"]!=buys[1]["payer"]
    # CLMM pool creation is not guaranteed to be tradable until liquidity is added.
    row["creationIsTradabilityAnchor"]=fam in ("CPMM","AMM","LaunchLab") and not row.get("scheduled",False)
    row["classicSPL"]=all(x==SPL for x in launch.get("tokenPrograms",[]))
    return row
def summarize(rows):
    out={}
    for fam in PROGRAMS:
        a=[x for x in rows if x["family"]==fam]
        b=[x for x in a if x.get("status")=="TWO_FINALIZED_EXTERNAL_BUYS_OBSERVED"]
        c=[x for x in b if x.get("creationIsTradabilityAnchor") and x.get("classicSPL") and x.get("distinctPayers")]
        opportunities={}
        for lag in (1,2,3):
            t=collections.Counter()
            for x in c:
                if x["firstLagSlots"]>lag:t["aheadOfFirstBuyerSlot"]+=1
                elif x["secondLagSlots"]>lag:t["aheadOfSecondBuyerSlotOnly"]+=1
                elif x["secondLagSlots"]==lag:t["sameSlotOrderUnknown"]+=1
                else:t["afterSecondBuyerSlot"]+=1
            opportunities[str(lag)]=dict(t)
        out[fam]={"audited":len(a),"verifiedCreationAnchors":sum("creation" in x for x in a),"twoExternalPurchases":len(b),"classicImmediateDistinctPayerCohort":len(c),"inclusionWindowBySlotOffset":opportunities,"statusCounts":dict(collections.Counter(x["status"] for x in a))}
    return out
def main():
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("NO_BROADCAST_REQUIRED")
    token=os.environ.get("PUBLICNODE_TOKEN","");r=Rpc(valid_url(os.environ.get("RPC_URL_2",""),"mainnet.helius-rpc.com"),"https://solana-rpc.publicnode.com/"+token if token.isalnum() else None)
    r.deadline=r.start+52
    OUT.mkdir(exist_ok=True);candidates={};controls=collections.defaultdict(dict);counts=collections.Counter()
    cutoff=int(time.time())-120
    def scan(txs,tag):
        for tx in txs:
            try:evs=decode(tx)
            except (ValueError,TypeError,IndexError,KeyError):counts["malformed"]+=1;continue
            for e in evs:
                fam=e["family"];counts[fam+":"+e["type"]]+=1
                if e["type"]=="LAUNCH":
                    candidates.setdefault((fam,e["pool"]),e)
                if e["type"]=="SWAP" and e.get("solPair") and e.get("evidence")=="VAULT_DELTA":
                    # Multiple distinct real controls; classic SPL first, other
                    # token types remain recorded, no unsafe conversion.
                    controls[fam].setdefault(e["pool"],e)
    # Fresh, deterministic fee-account discovery plus ordinary transactions across all programs.
    try:
        cursor=None
        for _ in range(3):
            data=get(r,FEE_ACCOUNT,limit=100,filters={"blockTime":{"lte":cutoff}},token=cursor)
            if not data:break
            counts["feeTransactionRows"]+=len(data["data"]);scan(data["data"],"fee")
            cursor=data.get("paginationToken")
            if not cursor or sum(k[0]=="CPMM" for k in candidates)>=105:break
    except Stop:counts["feeUnavailable"]+=1
    for fam,addr in PROGRAMS.items():
        try:
            data=get(r,addr,limit=100)
            if data:counts[fam+":historyRows"]=len(data["data"]);scan(data["data"],fam)
        except Stop:counts[fam+":unavailable"]+=1
    # Select fixed recency, no selection based on after-launch momentum.
    selected=[]
    for f in PROGRAMS:
        subset=sorted([v for (fam,_),v in candidates.items() if fam==f],key=lambda e:(-e["slot"],e["pool"]))
        selected+=subset[:105 if f=="CPMM" else 8]
        if f not in ("CPMM","Router","Stable"):
            other=[e for e in controls[f].values() if (f,e["pool"]) not in candidates]
            other.sort(key=lambda e:(not all(x==SPL for x in e["tokenPrograms"]),e["pool"]))
            selected+=other[:8]
    # Preserve archive controls for real current-state signing, separate from
    # historical initial reserve/ordering analysis.
    outcontrols={f:sorted(list(controls[f].values()),key=lambda e:(not all(x==SPL for x in e["tokenPrograms"]),e["pool"]))[:12] for f in PROGRAMS}
    # Include independently decoded historical launch candidates as controls,
    # if classic SPL; the signer must read current validated state.
    for e in selected:
        if e["type"]=="LAUNCH" and e.get("solPair") and all(x==SPL for x in e["tokenPrograms"]):
            if len(outcontrols[e["family"]])<25:outcontrols[e["family"]].append(e)
    (OUT/"top-two-controls.json").write_text(json.dumps(outcontrols))
    print("TOP_TWO_DISCOVERY="+json.dumps({"candidateLaunches":dict(collections.Counter(e["family"] for e in candidates.values())),"selectedHistories":len(selected),"controls":{f:len(x) for f,x in outcontrols.items()},"counts":dict(counts)}),flush=True)
    def work(e):
        try:
            data=get(r,e["pool"],True,50,({"slot":{"gte":e["slot"]}} if e["type"]=="LAUNCH" else {}))
            if not data:return {"family":e["family"],"pool":e["pool"],"status":"HISTORY_UNAVAILABLE"}
            a=audit_prefix(data["data"],e);a["prefixTruncated"]=bool(data.get("paginationToken"));return a
        except (Stop,ValueError,KeyError,TypeError,IndexError):return {"family":e["family"],"pool":e["pool"],"status":"HISTORY_UNAVAILABLE_OR_MALFORMED"}
    rows=[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        futures=[ex.submit(work,e) for e in selected]
        for f in concurrent.futures.as_completed(futures):
            rows.append(f.result())
            if len(rows)%20==0:print("TOP_TWO_HISTORY_PROGRESS="+json.dumps({"audited":len(rows),"verified":sum("creation" in x for x in rows)}),flush=True)
    report={"discoveryCounts":dict(counts),"selectedHistories":len(selected),"summary":summarize(rows),"rows":rows,"actualBotRankProven":False,"broadcasts":0,"elapsedSeconds":round(time.monotonic()-r.start,3),"rpcCounts":dict(r.count)}
    (OUT/"top-two-archive.json").write_text(json.dumps(report))
    print("TOP_TWO_ARCHIVE="+json.dumps({k:v for k,v in report.items() if k!="rows"}),flush=True)
if __name__=="__main__":main()

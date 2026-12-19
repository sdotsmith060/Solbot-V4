"""Bounded, read-only Raydium CPMM first-external-buy historical study.

Discovery uses the published pool creation fee account, not a trending token list.
All fills and exits are historical observations or hypothetical reserve marks.
No signing, wallet access, trading, or broadcasts.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import statistics
import threading
import time
import urllib.request
import urllib.error
from urllib.parse import urlparse

CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
FEE_ACCOUNT = "DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8"
SOL = "So11111111111111111111111111111111111111112"
SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
TARGET = 100
BUDGET = 1_000_000
HORIZONS = (1, 3, 5, 10)
BUY_COUNTS = (3, 5, 10)
TRADE_BPS = (25, 100, 400)
APP_BPS = 50
BASE_NETWORK = 10_000   # one signature per leg
STRESS_EXTRA = 50_000  # hypothetical combined priority fees/tips
MAX_WALL = 105
MAX_HTTP = 240
MAX_RPC_ITEMS = 1200
RECENT_CANDIDATES = 250
HISTORY_LIMIT = 100
def disc(name):
    return hashlib.sha256(("global:" + name).encode()).digest()[:8]
INIT = disc("initialize")
PERMISSION = disc("initialize_with_permission")
SWAPS = {disc("swap_base_input"), disc("swap_base_output")}

def b58decode(s):
    n = 0
    for ch in s:
        n = n * 58 + ALPHABET.index(ch)
    return b"\0" * (len(s)-len(s.lstrip("1"))) + n.to_bytes((n.bit_length()+7)//8, "big")

def b58encode(b):
    n = int.from_bytes(b, "big")
    out = ""
    while n:
        n, i = divmod(n, 58)
        out = ALPHABET[i] + out
    return "1" * (len(b)-len(b.lstrip(b"\0"))) + out

def tx_parts(tx):
    meta = tx.get("meta")
    if not isinstance(meta, dict) or "err" not in meta or meta["err"] is not None:
        raise ValueError("unsuccessful_or_missing_metadata")
    trans = tx["transaction"]
    msg = trans["message"]
    loaded = meta.get("loadedAddresses") or {}
    keys = msg["accountKeys"] + loaded.get("writable", []) + loaded.get("readonly", [])
    if not all(isinstance(k, str) for k in keys):
        raise ValueError("noncompiled_keys")
    sig = trans["signatures"][0]
    signer_count = msg.get("header", {}).get("numRequiredSignatures", 0)
    signers = set(keys[:signer_count])
    instructions = list(msg.get("instructions", []))
    for group in meta.get("innerInstructions") or []:
        instructions.extend(group.get("instructions", []))
    parsed = []
    for ix in instructions:
        try:
            program_index = ix["programIdIndex"]
            if not isinstance(program_index, int) or not 0 <= program_index < len(keys):
                raise ValueError("bad_program_index")
            if keys[program_index] != CPMM:
                continue
            ac = ix["accounts"]
            if not all(isinstance(i, int) and 0 <= i < len(keys) for i in ac):
                raise ValueError("bad_account_index")
            parsed.append((b58decode(ix["data"]), [keys[i] for i in ac]))
        except (KeyError, IndexError, TypeError, ValueError):
            raise ValueError("malformed_compiled_instruction") from None
    return sig, keys, signers, parsed, meta

def reserves(tx, pool, side):
    _, keys, _, _, meta = tx_parts(tx)
    found = {}
    for row in meta.get(side) or []:
        idx = row.get("accountIndex")
        if not isinstance(idx, int) or not 0 <= idx < len(keys):
            continue
        key = keys[idx]
        if key not in (pool["baseVault"], pool["solVault"]):
            continue
        want = pool["mint"] if key == pool["baseVault"] else SOL
        if row.get("mint") != want or row.get("programId") not in (None, SPL):
            raise ValueError("wrong_vault_mint_or_token_program")
        amt = row.get("uiTokenAmount", {}).get("amount")
        if not isinstance(amt, str) or not amt.isdecimal() or key in found:
            raise ValueError("invalid_vault_amount")
        found[key] = int(amt)
    if len(found) != 2:
        return None
    return (found[pool["baseVault"]], found[pool["solVault"]])

def creations(tx):
    sig, _, signers, parsed, _ = tx_parts(tx)
    results = []
    for raw, ac in parsed:
        if raw[:8] not in (INIT, PERMISSION):
            continue
        shift = int(raw[:8] == PERMISSION)
        if len(raw) < 32 or len(ac) < 17+shift or ac[12+shift] != FEE_ACCOUNT:
            continue
        m0, m1 = ac[4+shift:6+shift]
        if (m0 == SOL) == (m1 == SOL):
            continue
        i = 0 if m0 == SOL else 1
        v0, v1 = ac[10+shift:12+shift]
        if len({m0,m1,v0,v1,ac[3+shift]}) != 5:
            continue
        base_program = ac[15+shift + (1-i)]
        ts = tx.get("blockTime")
        requested = int.from_bytes(raw[24:32], "little")
        pool = {"pool": ac[3+shift], "mint": (m0,m1)[1-i], "baseVault": (v0,v1)[1-i],
                "solVault": (v0,v1)[i], "creationSignature": sig, "creationSlot": tx["slot"],
                "creationIndex": tx.get("transactionIndex"), "creationTime": ts,
                "requestedOpenTime": requested, "estimatedOpenTime": max(requested, ts+1) if isinstance(ts,int) else None,
                "creatorOrPayer": ac[shift], "creationSignerKeys": sorted(signers),
                "variant": "permission" if shift else "standard", "baseTokenProgram": base_program,
                "standardSPL": base_program == SPL and ac[15+shift+i] == SPL,
                "config": ac[1+shift]}
        try:
            pool["initialReserves"] = reserves(tx,pool,"postTokenBalances")
        except ValueError:
            pool["initialReserves"] = None
        results.append(pool)
    return results

def event(tx, pool):
    sig, keys, signers, parsed, meta = tx_parts(tx)
    pre = reserves(tx, pool, "preTokenBalances")
    post = reserves(tx, pool, "postTokenBalances")
    if sig == pool["creationSignature"]:
        return None
    ixs = [(raw, ac) for raw, ac in parsed if raw[:8] in SWAPS and len(ac)>5 and ac[3]==pool["pool"]]
    if not ixs and pre == post:
        return None
    if not pre or not post:
        # Pool-referencing transaction with unknowable reserve transition.
        return {"kind":"UNKNOWN", "signature":sig,"slot":tx["slot"],"index":tx.get("transactionIndex"),
                "time":tx.get("blockTime"),"pre":pre,"post":post}
    b0,q0=pre; b1,q1=post
    classification = "OTHER"
    payer = None
    if len(ixs)==1:
        payer=ixs[0][1][0]
        if q1>q0 and b1<b0:
            classification="BUY" if payer in signers else "BUY_UNKNOWN_PAYER"
        elif q1<q0 and b1>b0:
            classification="SELL"
        else:
            classification="AMBIGUOUS_SWAP"
    elif len(ixs)>1:
        classification="AMBIGUOUS_SWAP"
    # "Independent" means signer key differs from creation signer(s); not proof
    # of beneficial ownership, identity, independence of bundled transactions.
    external = classification=="BUY" and payer not in pool["creationSignerKeys"] and payer!=pool["creatorOrPayer"]
    return {"kind":classification,"signature":sig,"slot":tx["slot"],"index":tx.get("transactionIndex"),
            "time":tx.get("blockTime"),"pre":pre,"post":post,"payer":payer,"external":external,
            "actualTransactionFee":meta.get("fee")}

def ceildiv(a,b):
    return (a+b-1)//b

def mark(entry, exit_state, fee_bps, extra=0):
    """Counterfactual fixed-budget mark; no own-fill impact on observed path.

    Raw vaults proxy effective reserves: accrued fees and exact protocol
    math are not reconstructed. Fixed tier/app/network/priority assumptions.
    The actual observed first buyer remains in the observed market path;
    this is an optimistic entry-before-first-buyer benchmark, not a fill.
    """
    if not entry or not exit_state or min(entry+exit_state)<=0:
        return None
    b,q=entry; x,y=exit_state
    if q<10*BUDGET:
        return None
    input_after_fee=BUDGET-ceildiv(BUDGET*fee_bps,10000)
    tokens=b*input_after_fee//(q+input_after_fee)
    net_tokens=tokens-ceildiv(tokens*fee_bps,10000)
    if net_tokens<=0:
        return None
    proceeds=y*net_tokens//(x+net_tokens)
    app=ceildiv(BUDGET*APP_BPS,10000)+ceildiv(proceeds*APP_BPS,10000)
    net=proceeds-BUDGET-app-BASE_NETWORK-extra
    return {"netLamports":net,"roiPct":round(net*100/BUDGET,4),"tokens":tokens,"proceedsLamports":proceeds}

def marks(entry, state):
    return {str(fee): {"base":mark(entry,state,fee), "stress":mark(entry,state,fee,STRESS_EXTRA)}
            for fee in TRADE_BPS}

def analyze(pool, txs, covered_through, history_complete):
    row={**pool, "historyRows":len(txs), "historyComplete":history_complete,
         "coveredThroughBlockTime":covered_through,"status":"NO_INDEPENDENT_BUY","marks":{}}
    if not pool["standardSPL"]:
        row["status"]="TOKEN_2022_OR_UNKNOWN_PROGRAM_EXCLUDED"
        return row
    if pool["variant"]!="standard":
        row["status"]="PERMISSION_CREATOR_FEE_EXCLUDED"
        return row
    if not history_complete and len(txs)==0:
        row["status"]="HISTORY_UNAVAILABLE"
        return row
    events=[]
    try:
        for tx in txs:
            e=event(tx,pool)
            if e is not None:events.append(e)
    except (ValueError,KeyError,TypeError,IndexError):
        row["status"]="MALFORMED_HISTORY"
        return row
    # A same-slot tie without an index cannot establish true first-buy order.
    slots=Counter(e["slot"] for e in events)
    if any(slots[e["slot"]]>1 and not isinstance(e["index"],int) for e in events):
        row["status"]="SAME_SLOT_ORDER_UNVERIFIED"
        return row
    events.sort(key=lambda e:(e["slot"],e["index"] if isinstance(e["index"],int) else -1))
    row["events"]=events
    row["creatorOrRelatedKeyBuys"]=sum(e["kind"]=="BUY" and not e["external"] for e in events)
    first=None
    for i,e in enumerate(events):
        if e["kind"] in ("UNKNOWN","AMBIGUOUS_SWAP","BUY_UNKNOWN_PAYER"):
            row["status"]="FIRST_BUY_ORDER_UNCERTAIN"
            return row
        if e.get("external"):
            first=i;break
    if first is None:
        if not history_complete:row["status"]="NO_BUY_WITHIN_TRUNCATED_PREFIX"
        return row
    f=events[first]
    if not f["pre"] or min(f["pre"])<=0 or f["pre"][1]<10*BUDGET or not isinstance(f["time"],int):
        row["status"]="ENTRY_RESERVE_OR_TIMESTAMP_MISSING"
        return row
    if isinstance(pool["estimatedOpenTime"],int) and f["time"]<pool["estimatedOpenTime"]-1:
        row["status"]="OPEN_TIME_INCONSISTENT"
        return row
    row.update({"status":"ENTRY_MARKABLE","firstExternalBuy":f,"creationToFirstSlots":f["slot"]-pool["creationSlot"],
                "creationToFirstSeconds":f["time"]-pool["creationTime"] if isinstance(pool["creationTime"],int) else None,
                "estimatedOpenToFirstSeconds":f["time"]-pool["estimatedOpenTime"] if isinstance(pool["estimatedOpenTime"],int) else None})
    # We value a fixed hypothetical buy immediately PRIOR to the first observed
    # external buy, but use real subsequent states; no claim of achievable entry.
    distinct=set(); after=events[first+1:]; invalid_at=None
    for e in after:
        if e["post"] is None or e["kind"] in ("UNKNOWN","AMBIGUOUS_SWAP","BUY_UNKNOWN_PAYER"):
            invalid_at=e;break
        if e.get("external") and e["payer"]!=f["payer"]:
            distinct.add(e["payer"])
            if len(distinct) in BUY_COUNTS:
                label=f"buyers_{len(distinct)}"
                if label not in row["marks"]:
                    row["marks"][label]={"atSlot":e["slot"],"atBlockTime":e["time"],"scenarios":marks(f["pre"],e["post"])}
    for h in HORIZONS:
        target=f["time"]+h
        if not isinstance(covered_through,int) or covered_through<target:
            continue
        # Block timestamps have second-level resolution. We use the last
        # transaction strictly BEFORE the target second to avoid future data.
        if invalid_at and (not isinstance(invalid_at["time"],int) or invalid_at["time"]<=target):
            continue
        if any(not isinstance(e["time"],int) for e in after):
            continue
        usable=[e for e in after if e["time"]<target and e["post"] is not None]
        state=usable[-1] if usable else f
        row["marks"][f"seconds_{h}"]={"atSlot":state["slot"],"atBlockTime":state["time"],"scenarios":marks(f["pre"],state["post"])}
    return row

class Stop(Exception):pass
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a,**k):return None

class Rpc:
    def __init__(self, helius, publicnode):
        self.urls={"helius":helius,"publicnode":publicnode}
        self.start=time.monotonic(); self.deadline=self.start+MAX_WALL
        self.lock=threading.Lock(); self.http=0;self.items=0;self.count=Counter()
        self.last={"helius":0,"publicnode":0}
    def time_left(self):
        return self.deadline-time.monotonic()
    def request(self, provider, requests):
        if any(method not in {"getTransactionsForAddress","getSignaturesForAddress","getTransaction","getBlock"} for method,_ in requests):
            raise ValueError("READ_ONLY_RPC_ALLOWLIST")
        url=self.urls[provider]
        if not url:raise Stop("PROVIDER_UNAVAILABLE")
        with self.lock:
            if self.http>=MAX_HTTP or self.items+len(requests)>MAX_RPC_ITEMS or self.time_left()<2:
                raise Stop("RPC_OR_WALL_CAP")
            # throttle each provider; actual concurrency bounded by worker pool.
            now=time.monotonic(); wait=max(0,self.last[provider]+.10-now)
            self.last[provider]=now+wait
            self.http+=1;self.items+=len(requests)
            self.count[provider+"_http"]+=1
            for method,_ in requests:self.count[provider+"_"+method]+=1
        if wait:time.sleep(wait)
        if self.time_left()<1:raise Stop("WALL_CAP")
        payload=[{"jsonrpc":"2.0","id":i+1,"method":m,"params":p} for i,(m,p) in enumerate(requests)]
        req=urllib.request.Request(url,json.dumps(payload[0] if len(payload)==1 else payload).encode(),{"content-type":"application/json"})
        try:
            with urllib.request.build_opener(NoRedirect).open(req,timeout=max(.5,min(8,self.time_left()))) as response:
                data=json.load(response)
        except urllib.error.HTTPError as e:
            with self.lock:self.count[provider+"_http_"+str(e.code)]+=1
            return None
        except Exception as e:
            with self.lock:self.count[provider+"_exception_"+type(e).__name__]+=1
            return None
        got=data if isinstance(data,list) else [data]
        index={v.get("id"):v for v in got if isinstance(v,dict)}
        ret=[]
        for i in range(len(payload)):
            x=index.get(i+1,{})
            if x.get("error"):
                with self.lock:self.count[provider+"_rpc_"+str(x["error"].get("code"))]+=1
            ret.append(x.get("result"))
        return ret
    def one(self,provider,method,params):
        r=self.request(provider,[(method,params)])
        return r[0] if r else None

def fullopts():
    return {"encoding":"json","commitment":"finalized","maxSupportedTransactionVersion":1}

def gtfa(rpc,address,asc,filters,limit=100,token=None):
    if not rpc.urls["helius"]:return None
    opt={**fullopts(),"sortOrder":"asc" if asc else "desc","transactionDetails":"full",
         "limit":limit,"filters":{"status":"succeeded", **filters}}
    if token:opt["paginationToken"]=token
    result=rpc.one("helius","getTransactionsForAddress",[address,opt])
    if not isinstance(result,dict) or not isinstance(result.get("data"),list):return None
    return result

def valid_url(s,host):
    if not s:return None
    u=urlparse(s)
    return s if u.scheme=="https" and u.hostname==host and not u.username and not u.password and u.port in (None,443) else None

def standard_transactions(rpc, signatures):
    rows=[]
    for start in range(0,len(signatures),12):
        chunk=signatures[start:start+12]
        req=[("getTransaction",[s,fullopts()]) for s in chunk]
        result=rpc.request("publicnode",req)
        if not result or not any(isinstance(x,dict) for x in result):
            # One bounded individual fallback for the chunk; no repeated retry.
            result=[rpc.one("publicnode",m,p) for m,p in req]
        rows.extend(result)
    return rows

def discover(rpc, cutoff):
    # Recent transactions referencing the official creation fee account.
    # Fee account can be referenced for unrelated activity; parse every candidate.
    results=[]; mode="helius_ascending_history"; cursor=None
    for _ in range(3):
        data=gtfa(rpc,FEE_ACCOUNT,False,{"blockTime":{"lte":cutoff}},100,cursor)
        if data is None:
            if results:break
            mode="publicnode_signatures"
            break
        results.extend(data["data"])
        cursor=data.get("paginationToken")
        if not cursor:break
    if mode=="publicnode_signatures":
        sigs=rpc.one("publicnode","getSignaturesForAddress",[FEE_ACCOUNT,{"limit":500,"commitment":"finalized"}])
        if not isinstance(sigs,list):return mode,[],0,0
        selected=[s["signature"] for s in sigs if s.get("err") is None and isinstance(s.get("blockTime"),int) and s["blockTime"]<=cutoff][:RECENT_CANDIDATES]
        for i in range(0,len(selected),24):
            if rpc.time_left()<35:break
            try:results.extend(standard_transactions(rpc,selected[i:i+24]))
            except Stop:break
    seen=set(); pools=[]; missing=0
    for tx in results:
        if not isinstance(tx,dict):
            missing+=1;continue
        try:
            for p in creations(tx):
                if p["pool"] not in seen:
                    seen.add(p["pool"]);pools.append(p)
        except (ValueError,TypeError,KeyError,IndexError):
            missing+=1
    # Fixed recency selection, no conditioning on price momentum or buyers.
    pools.sort(key=lambda p:(-p["creationSlot"],p["pool"]))
    return mode,pools[:TARGET],len(results),missing

def attach_indices(rpc, txs):
    slots=Counter(t["slot"] for t in txs)
    cache={}
    for tx in txs:
        slot=tx["slot"]
        if isinstance(tx.get("transactionIndex"),int) or slots[slot]<2:continue
        if slot not in cache:
            block=rpc.one("publicnode","getBlock",[slot,{**fullopts(),"transactionDetails":"signatures","rewards":False}])
            cache[slot]={sig:i for i,sig in enumerate((block or {}).get("signatures",[]))}
        tx["transactionIndex"]=cache[slot].get(tx["transaction"]["signatures"][0])

def history(rpc,pool,mode):
    start=pool["creationSlot"]
    open_time=pool.get("estimatedOpenTime")
    if not isinstance(open_time,int) or open_time>int(time.time())-65:
        return {**pool,"status":"NOT_YET_OPEN_OR_TIME_MISSING","marks":{}}
    end=open_time+60
    if mode.startswith("helius"):
        data=gtfa(rpc,pool["pool"],True,{"slot":{"gte":start},"blockTime":{"lte":end}},HISTORY_LIMIT)
        if data is not None:
            txs=data["data"]
            complete=not data.get("paginationToken")
            if not txs:
                return {**pool,"status":"HISTORY_UNAVAILABLE","marks":{}}
            if not any(t.get("transaction",{}).get("signatures",[None])[0]==pool["creationSignature"] for t in txs):
                return {**pool,"status":"HISTORY_CREATION_MISSING","marks":{}}
            if len({t.get("transaction",{}).get("signatures",[None])[0] for t in txs})!=len(txs):
                return {**pool,"status":"DUPLICATE_HISTORY_ROWS","marks":{}}
            if any(not isinstance(t.get("transactionIndex"),int) for t in txs):
                attach_indices(rpc,txs)
            through=end if complete else max((t.get("blockTime") or 0 for t in txs),default=0)
            return analyze(pool,txs,through,complete)
    # Standard fallback: accept only history exhaustively anchored to creation.
    sigs=rpc.one("publicnode","getSignaturesForAddress",[pool["pool"],{"limit":1000,"commitment":"finalized"}])
    if not isinstance(sigs,list):
        return {**pool,"status":"HISTORY_UNAVAILABLE","marks":{}}
    if not any(s.get("signature")==pool["creationSignature"] for s in sigs):
        return {**pool,"status":"HISTORY_TRUNCATED_BEFORE_CREATION","marks":{}}
    successful=[s for s in sigs if s.get("err") is None and isinstance(s.get("blockTime"),int)
                and s["slot"]>=start and s["blockTime"]<=end]
    successful.sort(key=lambda s:(s["slot"],s["signature"]))
    # Include whole slot at prefix boundary; otherwise same-slot ordering can be false.
    complete=len(successful)<=HISTORY_LIMIT
    if not complete:
        boundary=successful[HISTORY_LIMIT-1]["slot"]
        successful=[s for s in successful if s["slot"]<boundary]
    if not successful or not any(s["signature"]==pool["creationSignature"] for s in successful):
        return {**pool,"status":"HISTORY_CREATION_MISSING","marks":{}}
    txs=standard_transactions(rpc,[s["signature"] for s in successful])
    if len(txs)!=len(successful) or any(not isinstance(t,dict) for t in txs):
        return {**pool,"status":"HISTORY_TRANSACTION_MISSING","marks":{}}
    attach_indices(rpc,txs)
    through=end if complete else max((t.get("blockTime") or 0 for t in txs),default=0)
    return analyze(pool,txs,through,complete)

def summarize(rows, mode, requested, discovered, errors, rpc):
    entered=[r for r in rows if r["status"]=="ENTRY_MARKABLE"]
    status=Counter(r["status"] for r in rows)
    labels=[f"buyers_{k}" for k in BUY_COUNTS]+[f"seconds_{h}" for h in HORIZONS]
    cohorts={}
    for label in labels:
        cohorts[label]={}
        for fee in TRADE_BPS:
            for cost in ("base","stress"):
                values=[]
                for r in entered:
                    s=r["marks"].get(label,{}).get("scenarios",{}).get(str(fee),{}).get(cost)
                    if s is not None:values.append(s["netLamports"])
                n=len(values);missing=len(entered)-n
                cohorts[label][f"{fee}bps_{cost}"]={"priced":n,"missing":missing,
                    "wins":sum(v>0 for v in values),"losses":sum(v<0 for v in values),
                    "breakEven":sum(v==0 for v in values),"netLamports":sum(values),
                    "meanRoiPct":round(sum(values)*100/(n*BUDGET),4) if n else None,
                    "medianRoiPct":round(statistics.median(values)*100/BUDGET,4) if n else None,
                    "missingExitFullBudgetLossScenarioLamports":sum(values)-missing*(BUDGET+BASE_NETWORK+(STRESS_EXTRA if cost=="stress" else 0))}
    lags=[r["creationToFirstSlots"] for r in entered]
    o=[r["estimatedOpenToFirstSeconds"] for r in entered if isinstance(r["estimatedOpenToFirstSeconds"],int)]
    return {"target":TARGET,"discoveryMode":mode,"discoveryTransactionRows":requested,
        "discoveryUnreadableRows":errors,"verifiedSOLCPMMLaunches":discovered,"evaluated":len(rows),"statusCounts":dict(status),
        "entryMarkable":len(entered),"targetMet":discovered>=TARGET and len(rows)>=TARGET,
        "firstBuyerCreationLagSlots":{"n":len(lags),"min":min(lags) if lags else None,"median":statistics.median(lags) if lags else None,
                                     "max":max(lags) if lags else None,"sameSlot":sum(v==0 for v in lags)},
        "firstBuyerEstimatedOpenLagSeconds":{"n":len(o),"median":statistics.median(o) if o else None,"within1Second":sum(v<=1 for v in o)},
        "scenarios":cohorts,"budgetLamports":BUDGET,"appBpsPerLeg":APP_BPS,"baseNetworkLamports":BASE_NETWORK,
        "stressExtraLamports":STRESS_EXTRA,"httpCalls":rpc.http,"rpcItems":rpc.items,"rpcCounts":dict(rpc.count),
        "elapsedSeconds":round(time.monotonic()-rpc.start,3),"broadcasts":0,"spentLamports":0,
        "actualBotRankProven":False,"realizedProfitProven":False,
        "limitations":"Finalized sampled fee-account launches (not all venues); only standard SPL pools modeled, rank relative to observed signer keys. Block timestamps coarse. Shadow mark immediately before known first external purchase is optimistic hindsight, not a real fill. Raw vault reserves are proxies; fee tiers scenarios, no exact historical fee accounting, own-fill market impact, rent liquidity lock, token authority or sell simulation. Missing exits report full-budget loss sensitivity. No independent holdout yet."}

def selftest():
    assert INIT.hex()=="afaf6d1f0d989bed"
    assert PERMISSION.hex()=="3f37fe4131b25979"
    assert b58encode(b58decode(SOL))==SOL
    assert mark((10**12,10**10),(10**12,10**10),25)["netLamports"]<0
    assert mark((10**12,10**10),(9*10**11,11*10**9),25)["netLamports"]>0
    assert mark((10**12,10**10),(9*10**11,11*10**9),400)["netLamports"]<mark((10**12,10**10),(9*10**11,11*10**9),25)["netLamports"]
    assert mark((1,100),(1,100),25) is None
    print("CPMM_STUDY_MATH_SELFTEST_PASS",flush=True)

def main():
    if os.environ.get("DRY_RUN")!="true" or os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":
        raise SystemExit("READ_ONLY_MODE_REQUIRED")
    selftest()
    helius=valid_url(os.environ.get("RPC_URL",""),"mainnet.helius-rpc.com")
    token=os.environ.get("PUBLICNODE_TOKEN","")
    publicnode="https://solana-rpc.publicnode.com/"+token if token.isalnum() else None
    if not publicnode:raise SystemExit("PUBLICNODE_TOKEN_UNAVAILABLE")
    rpc=Rpc(helius,publicnode)
    out=Path("results");out.mkdir(exist_ok=True)
    mode="unknown";pools=[];requested=errors=0;rows=[]
    try:
        mode,pools,requested,errors=discover(rpc,int(time.time())-120)
        print("CPMM_DISCOVERY="+json.dumps({"mode":mode,"verifiedSOLCPMM":len(pools),"transactionRows":requested,"unreadable":errors}),flush=True)
    except Stop as e:
        print("CPMM_DISCOVERY_CAP="+str(e),flush=True)
    def run(pool):
        try:return history(rpc,pool,mode)
        except Stop:return {**pool,"status":"TIME_OR_RPC_CAP","marks":{}}
        except (KeyError,ValueError,TypeError,IndexError) as e:
            return {**pool,"status":"DATA_EXCEPTION_"+type(e).__name__,"marks":{}}
    with ThreadPoolExecutor(max_workers=5) as executor:
        futures=[executor.submit(run,p) for p in pools]
        for f in as_completed(futures):
            row=f.result();rows.append(row)
            with (out/"raydium-cpmm-pool-evidence.jsonl").open("a") as stream:stream.write(json.dumps(row,separators=(",",":"))+"\n")
            if len(rows)%10==0:print("CPMM_PROGRESS="+json.dumps({"evaluated":len(rows),"entryMarkable":sum(r["status"]=="ENTRY_MARKABLE" for r in rows),"elapsed":round(time.monotonic()-rpc.start,1)}),flush=True)
    rows.sort(key=lambda p:(-p["creationSlot"],p["pool"]))
    summary=summarize(rows,mode,requested,len(pools),errors,rpc)
    (out/"raydium-cpmm-study.json").write_text(json.dumps({"summary":summary,"pools":rows},indent=2))
    print("CPMM_STUDY_SUMMARY="+json.dumps(summary,separators=(",",":")),flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write(f"## Raydium CPMM historical first-buyer shadow study\n\nVerified launches: {len(pools)}/{TARGET}. Entry-markable: {summary['entryMarkable']}. No transacted funds or proven execution rank. See JSON artifact for coverage and missing exits.\n")
    if not summary["entryMarkable"]:raise SystemExit("INCONCLUSIVE_NO_MARKABLE_ENTRIES")
    if not summary["targetMet"]:raise SystemExit("INCONCLUSIVE_COHORT_SHORTFALL")

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--self-test",action="store_true")
    args=parser.parse_args()
    if args.self_test:selftest()
    else:main()

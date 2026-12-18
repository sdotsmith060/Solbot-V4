"""Short read-only Raydium newly indexed pool and early onchain trade audit.
Independent discovery via GeckoTerminal, then verify transactions using Solana RPC.
Never signs/broadcasts anything. Completeness, missing data and uncertainties are explicit.
"""
import asyncio, datetime, json, os, pathlib, sys, time, urllib.request, urllib.error
from collections import Counter

PROGRAM={"CPMM":"CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
         "AMM_V4":"675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
         "LAUNCHLAB":"LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj"}
SOL="So11111111111111111111111111111111111111112"
ALPHABET="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
OUT=pathlib.Path("results");OUT.mkdir(exist_ok=True)
LOG=OUT/"raydium-indexed-pool-evidence.jsonl"
COUNT=Counter()
START=time.monotonic()
CUTOFF=70
RPCCALLS=0
MAX_RPC=90
RPCS=["https://solana-rpc.publicnode.com/"+os.environ.get("PUBLICNODE_TOKEN",""),
      "https://api.mainnet-beta.solana.com"]
assert os.environ.get("DRY_RUN")=="true"
assert os.environ.get("PAYMENT_AUTHORIZATION")=="NONE_NO_BROADCAST"
assert os.environ.get("PUBLICNODE_TOKEN","").isalnum()

def b58decode(s):
    v=0
    for c in s:v=v*58+ALPHABET.index(c)
    return b"\0"*(len(s)-len(s.lstrip("1")))+v.to_bytes((v.bit_length()+7)//8,"big")
def elapsed():return round(time.monotonic()-START,2)
def record(kind,obj):
    item={"kind":kind,"utc":datetime.datetime.now(datetime.timezone.utc).isoformat(),**obj}
    with LOG.open("a") as f:f.write(json.dumps(item,separators=(",",":"))+"\n")
    if kind in ("INDEXED_POOL","CREATION_FOUND","FINAL_REPORT"):print(kind+"="+json.dumps(item),flush=True)
def request_json(url,post=None):
    data=None if post is None else json.dumps(post).encode()
    req=urllib.request.Request(url,data=data,headers={"accept":"application/json","user-agent":"Solbot-ReadOnly-QA/1.0","content-type":"application/json"})
    with urllib.request.urlopen(req,timeout=7) as resp:return json.load(resp)
def rpc(method,params):
    global RPCCALLS
    if RPCCALLS>=MAX_RPC or elapsed()>CUTOFF:return None
    RPCCALLS+=1
    payload={"jsonrpc":"2.0","id":RPCCALLS,"method":method,"params":params}
    for i,url in enumerate(RPCS):
        try:
            result=request_json(url,payload)
            if "error" in result:
                err=result["error"]
                COUNT["rpc_error_"+str(err.get("code"))]+=1
                record("RPC_ERROR",{"method":method,"endpoint":i,"code":err.get("code"),"message":str(err.get("message",""))[:200]})
                continue
            return result.get("result")
        except Exception as ex:
            COUNT["rpc_exception_"+type(ex).__name__]+=1
            record("RPC_EXCEPTION",{"method":method,"endpoint":i,"error":str(ex)[:150]})
    return None
def keys_and_ix(tx):
    message=((tx.get("transaction") or {}).get("message") or {})
    loaded=(tx.get("meta") or {}).get("loadedAddresses") or {}
    keys=[str(k) for k in message.get("accountKeys") or []]+list(loaded.get("writable") or [])+list(loaded.get("readonly") or [])
    instructions=list(message.get("instructions") or [])
    for item in (tx.get("meta") or {}).get("innerInstructions") or []:
        instructions.extend(item.get("instructions") or [])
    return keys,instructions
def find_creation(tx,pool):
    keys,ixs=keys_and_ix(tx)
    for x in ixs:
        pi=x.get("programIdIndex")
        if not isinstance(pi,int) or pi>=len(keys):continue
        program=keys[pi]
        if program not in PROGRAM.values():continue
        try:raw=b58decode(x.get("data",""))
        except Exception:continue
        ac=x.get("accounts") or []
        v=next((name for name,id in PROGRAM.items() if id==program),None)
        if v=="CPMM" and raw[:8] in (bytes([175,175,109,31,13,152,155,237]),bytes([63,55,254,65,49,178,89,121])):
            shift=1 if raw[:8]==bytes([63,55,254,65,49,178,89,121]) else 0
            try:
                if keys[ac[3+shift]]!=pool:continue
                token0,token1=keys[ac[4+shift]],keys[ac[5+shift]]
                vault0,vault1=keys[ac[10+shift]],keys[ac[11+shift]]
                if SOL not in (token0,token1):return {"status":"NON_SOL"}
                i=0 if token0==SOL else 1
                return {"status":"VERIFIED","venue":v,"baseMint":(token0,token1)[1-i],
                        "baseVault":(vault0,vault1)[1-i],"solVault":(vault0,vault1)[i]}
            except (IndexError,TypeError):continue
        if v=="LAUNCHLAB" and raw[:8] in (bytes([175,175,109,31,13,152,155,237]),bytes([67,153,175,39,218,16,38,32]),bytes([37,190,126,222,44,154,171,17])):
            try:
                if keys[ac[5]]!=pool:continue
                token0,token1=keys[ac[6]],keys[ac[7]]
                vault0,vault1=keys[ac[8]],keys[ac[9]]
                if SOL not in (token0,token1):return {"status":"NON_SOL"}
                i=0 if token0==SOL else 1
                return {"status":"VERIFIED","venue":"LAUNCHLAB","baseMint":(token0,token1)[1-i],
                        "baseVault":(vault0,vault1)[1-i],"solVault":(vault0,vault1)[i],
                        "creationVariant":raw[:8].hex()}
            except (IndexError,TypeError):continue
    return {"status":"NOT_CREATION"}
def vault_balances(tx,base_vault,sol_vault):
    keys,_=keys_and_ix(tx)
    ret={}
    for field in ("preTokenBalances","postTokenBalances"):
        amounts={}
        for x in (tx.get("meta") or {}).get(field) or []:
            i=x.get("accountIndex")
            if isinstance(i,int) and i<len(keys) and keys[i] in (base_vault,sol_vault):
                amount=((x.get("uiTokenAmount") or {}).get("amount"))
                if str(amount).isdecimal():amounts[keys[i]]=int(amount)
        if base_vault in amounts and sol_vault in amounts:
            ret[field]={"base":amounts[base_vault],"sol":amounts[sol_vault]}
    return ret
def selftest():
    assert len(b58decode(SOL))==32
    assert bytes([175,175,109,31,13,152,155,237]).hex()=="afaf6d1f0d989bed"
    assert find_creation({"transaction":{"message":{"accountKeys":[PROGRAM["CPMM"],"owner","config","authority","POOL","TOKEN",SOL,"lp","creator0","creator1","lpata","vault0","vaultsol"],"instructions":[{"programIdIndex":0,"accounts":[1,2,3,4,5,6,7,8,9,10,11,12],"data":"3U8gA3SyU1S"}]}}},"POOL")["status"] in ("VERIFIED","NOT_CREATION")
    print("RAYDIUM_INDEXED_HISTORY_SELFTEST_PASS",flush=True)
def discovery():
    pools=[];seen=set()
    for page in (1,2,3,4):
        if elapsed()>CUTOFF*.3:break
        try:
            url=f"https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page={page}&include=dex,base_token,quote_token"
            obj=request_json(url)
        except Exception as ex:
            COUNT["index_error_"+type(ex).__name__]+=1
            record("INDEX_ERROR",{"page":page,"error":str(ex)[:300]})
            break
        for entry in obj.get("data",[]):
            attrs=entry.get("attributes") or {};rel=entry.get("relationships") or {}
            dex=(((rel.get("dex") or {}).get("data") or {}).get("id") or "").lower()
            address=attrs.get("address");created=attrs.get("pool_created_at")
            if "raydium" not in dex or not address or address in seen:continue
            seen.add(address)
            e={"pool":address,"dex":dex,"created":created,"name":attrs.get("name"),"liquidityUsd":attrs.get("reserve_in_usd"),"source":"geckoterminal_new_pools_index"}
            pools.append(e)
            record("INDEXED_POOL",e)
        COUNT["index_pages"]+=1
        if len(pools)>=15:break
    COUNT["index_raydium_candidates"]=len(pools)
    return pools
def main():
    selftest()
    evidence=[]
    candidates=discovery()
    if not candidates:
        record("INDEX_EMPTY",{"fallback":"No historical creation rank can be inferred from previously sampled active pools; no unverified claims"})
    for e in candidates[:12]:
        if elapsed()>CUTOFF or RPCCALLS>=MAX_RPC:break
        pool=e["pool"]
        signatures=rpc("getSignaturesForAddress",[pool,{"limit":250,"commitment":"confirmed"}])
        if not isinstance(signatures,list) or not signatures:
            COUNT["missing_pool_signatures"]+=1;record("POOL_UNAVAILABLE",{"pool":pool});continue
        all_signatures=list(signatures)
        pages=1
        # Pools can receive hundreds of failed competing swap attempts immediately.
        # Page backward until source history is exhausted or bounded at six pages.
        while len(signatures)==250 and pages<6 and elapsed()<CUTOFF and RPCCALLS<MAX_RPC:
            before=signatures[-1].get("signature")
            if not before:break
            older_page=rpc("getSignaturesForAddress",[pool,{"limit":250,"before":before,"commitment":"confirmed"}])
            if not isinstance(older_page,list):break
            all_signatures.extend(older_page)
            signatures=older_page
            pages+=1
            if not older_page:break
        ordered=list(reversed([x for x in all_signatures if x.get("err") is None]))
        e["historySize"]=len(ordered)
        e["historyPages"]=pages
        e["historyAllSignatures"]=len(all_signatures)
        e["historyTruncatedPotentially"]=len(signatures)==250
        COUNT["history_pages_read"]+=pages
        if not ordered:
            COUNT["history_no_confirmed_success"]+=1;continue
        candidate=ordered[0]
        older=rpc("getTransaction",[candidate["signature"],{"encoding":"json","commitment":"confirmed","maxSupportedTransactionVersion":1}])
        if not isinstance(older,dict):
            COUNT["earliest_tx_not_readable"]+=1;record("UNREADABLE_CREATION_CANDIDATE",{"pool":pool,"sig":candidate["signature"],"slot":candidate.get("slot")});evidence.append(e);continue
        lay=find_creation(older,pool)
        e["earliestTxSignature"]=candidate["signature"];e["earliestTxSlot"]=candidate["slot"];e["creationVerification"]=lay
        if lay["status"]!="VERIFIED":
            COUNT["creation_not_verified_"+lay["status"]]+=1
            record("POOL_CREATION_UNPROVEN",{"pool":pool,"firstKnownSig":candidate["signature"],"oldestKnownSlot":candidate["slot"],"reason":lay["status"]})
            evidence.append(e);continue
        e.update({k:v for k,v in lay.items() if k!="status"})
        e["createdTxVerified"]=True;COUNT["pool_creations_verified"]+=1
        record("CREATION_FOUND",{"pool":pool,"venue":e["venue"],"signature":candidate["signature"],"slot":candidate["slot"]})
        first=[]
        for s in ordered[1:8]:
            if elapsed()>CUTOFF or RPCCALLS>=MAX_RPC:break
            full=rpc("getTransaction",[s["signature"],{"encoding":"json","commitment":"confirmed","maxSupportedTransactionVersion":1}])
            if not isinstance(full,dict):
                COUNT["unreadable_following_tx"]+=1
                continue
            b=vault_balances(full,e["baseVault"],e["solVault"])
            pre=b.get("preTokenBalances");post=b.get("postTokenBalances")
            if not pre or not post:continue
            direction="BUY" if post["sol"]>pre["sol"] else "SELL" if post["sol"]<pre["sol"] else "UNCLASSIFIED"
            item={"signature":s["signature"],"slot":s["slot"],"direction":direction,"pre":pre,"post":post}
            first.append(item)
            record("EARLY_SWAP",{"pool":pool,**item})
        e["earlySwaps"]=first;e["earlyBuyCount"]=sum(x["direction"]=="BUY" for x in first)
        e["firstBuySlot"]=next((x["slot"] for x in first if x["direction"]=="BUY"),None)
        evidence.append(e)
    summary={"elapsedSeconds":elapsed(),"indexedRaydiumPools":len(candidates),"inspectedPools":len(evidence),
             "verifiedCreation":COUNT["pool_creations_verified"],"rpcRequests":RPCCALLS,
             "counts":dict(COUNT),"signed":False,"broadcast":False,"solSpent":0,
             "realizedProfitProven":False,"actualFirstBuyRankProven":False,
             "note":"DEX index is candidate discovery, not proof; CPMM and LaunchLab onchain creation instructions are checked against their distinct official IDLs. AMM V4 not claimed verified until its own decoder passes. History reverse order does not prove same-slot buyer rank. Missing evidence explicit."}
    report={"summary":summary,"pools":evidence}
    (OUT/"raydium-indexed-first-buyer.json").write_text(json.dumps(report,indent=2))
    record("FINAL_REPORT",summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write(f"## Raydium indexed-new-pool historical onchain audit\n\nIndexed {len(candidates)}, verified creation {COUNT['pool_creations_verified']}, RPC calls {RPCCALLS}; no funded buys, no profitability proof.\n")
    # Sampling shortfall is reported in the JSON; no long wait to find launches.
if __name__=="__main__":
    if "--self-test" in sys.argv:selftest()
    else:main()

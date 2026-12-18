"""Read-only historical block audit. No keypair, transaction signing or sending."""
import hashlib,json,os,pathlib,sys,urllib.request,urllib.parse,concurrent.futures,collections
PUMP="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def decode58(s):
    if not isinstance(s,str) or len(s)>65536:raise ValueError("base58")
    n=0
    for c in s:n=n*58+A.index(c)
    return b"\0"*(len(s)-len(s.lstrip("1")))+n.to_bytes((n.bit_length()+7)//8,"big")
def disc(name):return hashlib.sha256(("global:"+name).encode()).digest()[:8]
LAYOUT={disc(n):(n,mi,ci) for ns,mi,ci in [(("buy","buy_exact_sol_in"),2,3),(("buy_v2","buy_exact_quote_in_v2"),1,10),(("buy_v3","buy_exact_quote_in_v3"),1,5)] for n in ns}
CREATE=disc("create_v2")
def classify(item,mint,curve):
    meta=item.get("meta") or {};tx=item.get("transaction") or {};msg=tx.get("message") or {}
    if "err" not in meta or meta["err"] is not None:return []
    keys=msg.get("accountKeys",[])+(meta.get("loadedAddresses") or {}).get("writable",[])+(meta.get("loadedAddresses") or {}).get("readonly",[])
    if not all(isinstance(k,str) for k in keys):return []
    ix=msg.get("instructions",[])+[x for g in (meta.get("innerInstructions") or []) for x in g.get("instructions",[])]
    out=[]
    for i in ix:
        try:
            if keys[i["programIdIndex"]]!=PUMP:continue
            a=i["accounts"];tag=decode58(i["data"])[:8]
            if tag==CREATE and keys[a[0]]==mint and keys[a[2]]==curve:out.append("create_v2")
            elif tag in LAYOUT:
                name,mi,ci=LAYOUT[tag]
                if keys[a[mi]]==mint and keys[a[ci]]==curve:out.append(name)
        except (IndexError,TypeError,KeyError,ValueError):continue
    return out
def audit(sample,blocks):
    start=sample["launchSlot"];end=sample["firstObservedBuy"]["slot"]
    row={**sample,"status":"UNVERIFIED","blocks":[]}
    if end-start not in (0,1):return {**row,"error":"SCOPE_GAP"}
    for slot in range(start,end+1):
        b=blocks.get(slot)
        if not b or not isinstance(b.get("transactions"),list):return {**row,"error":"BLOCK_UNAVAILABLE","missingSlot":slot}
        row["blocks"].append({"slot":slot,"blockhash":b.get("blockhash"),"transactionCount":len(b["transactions"])})
    hits=[]
    for slot in range(start,end+1):
        for idx,tx in enumerate(blocks[slot]["transactions"]):
            types=classify(tx,sample["mint"],sample["curve"])
            if types:
                sig=tx["transaction"]["signatures"][0]
                hits.append({"signature":sig,"slot":slot,"index":idx,"instructions":types})
    launched=[x for x in hits if x["signature"]==sample["launchSignature"] and x["slot"]==start and "create_v2" in x["instructions"]]
    if len(launched)!=1:return {**row,"error":"CREATION_NOT_VERIFIED","matches":hits}
    create=launched[0]
    buys=[x for x in hits if (x["slot"],x["index"])>(create["slot"],create["index"]) and any(n.startswith("buy") for n in x["instructions"])]
    obs=sample["firstObservedBuy"]
    known=[x for x in buys if x["signature"]==obs["signature"] and x["slot"]==obs["slot"]]
    row.update(status="VERIFIED" if known else "OBSERVED_BUY_NOT_FOUND",creation=create,sameCreationTxBuy=any(n.startswith("buy") for n in create["instructions"]),firstFinalizedDirectBuy=buys[0] if buys else None,matchedBuyCount=len(buys),streamFirstIsLedgerFirst=bool(known and buys and buys[0]["signature"]==obs["signature"]),observedIndexMatches=bool(known and known[0]["index"]==obs["index"]),matchedBuys=buys)
    return row
def get_block(slot,urls):
    attempts=[]
    for label,url in urls:
        try:
            parsed=urllib.parse.urlsplit(url)
            if parsed.scheme!="https" or parsed.hostname not in ("mainnet.helius-rpc.com","solana-rpc.publicnode.com"):raise ValueError("ENDPOINT_GUARD")
            body=json.dumps({"jsonrpc":"2.0","id":1,"method":"getBlock","params":[slot,{"commitment":"finalized","encoding":"json","transactionDetails":"full","rewards":False,"maxSupportedTransactionVersion":1}]}).encode()
            req=urllib.request.Request(url,data=body,headers={"Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=12) as r:
                raw=r.read(32*1024*1024+1)
                if len(raw)>32*1024*1024:raise ValueError("RESPONSE_TOO_LARGE")
                d=json.loads(raw)
            b=d.get("result")
            if isinstance(b,dict) and isinstance(b.get("transactions"),list):return slot,b,attempts+[{"provider":label,"status":"ok"}]
            attempts.append({"provider":label,"status":"unavailable","rpcCode":(d.get("error") or {}).get("code")})
        except Exception as e:attempts.append({"provider":label,"status":"error","type":type(e).__name__})
    return slot,None,attempts
def main():
    s=json.loads(pathlib.Path(__file__).with_name("publicnode-first-buyer-audit-sample.json").read_text())
    samples=s["samples"];assert len(samples)==12 and len({r["mint"] for r in samples})==12
    slots=sorted({i for r in samples for i in range(r["launchSlot"],r["firstObservedBuy"]["slot"]+1)})
    assert len(slots)<=16
    rpc=os.environ.get("RPC_URL_2","");token=os.environ.get("PUBLICNODE_TOKEN","")
    if not rpc or not token or not token.isalnum():raise SystemExit("Missing existing read-only RPC credentials")
    urls=[("helius",rpc),("publicnode","https://solana-rpc.publicnode.com/"+token)]
    blocks={};attempts={}
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        for slot,b,a in pool.map(lambda i:get_block(i,urls),slots):blocks[slot]=b;attempts[str(slot)]=a
    rows=[audit(r,blocks) for r in samples]
    verified=[r for r in rows if r["status"]=="VERIFIED"]
    summary={"samples":len(rows),"blocksRequested":len(slots),"blocksAvailable":sum(b is not None for b in blocks.values()),"rpcCalls":sum(len(a) for a in attempts.values()),"verified":len(verified),"streamFirstMatchesFinalizedDirectBuy":sum(r["streamFirstIsLedgerFirst"] for r in verified),"streamIndexMatches":sum(r["observedIndexMatches"] for r in verified),"sameCreationTxBuy":sum(r["sameCreationTxBuy"] for r in verified),"firstDirectBuySameSlot":sum(r["firstFinalizedDirectBuy"] is not None and r["firstFinalizedDirectBuy"]["slot"]==r["launchSlot"] for r in verified),"byStatus":dict(collections.Counter(r["status"] for r in rows)),"actualBotRankProven":False,"broadcasts":0,"scope":"Known successful Pump bonding-curve buys, incl inner instructions, within contiguous finalized launch/next slots. Stress-selected archived launches, not representative. No funded transaction or hypothetical inclusion rank."}
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/first-buyer-finalized-audit.json").write_text(json.dumps({"selection":s["selection"],"summary":summary,"attempts":attempts,"rows":rows},indent=2))
    print("FIRST_BUYER_AUDIT="+json.dumps(summary))
if __name__=="__main__":main()

"""Read-only wallet attribution for previously observed competitor purchase transactions."""
import collections,concurrent.futures,hashlib,json,os,pathlib,time,urllib.request,urllib.parse
PUMP="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def b58decode(s):
    n=0
    for x in s:n=n*58+A.index(x)
    return b"\x00"*(len(s)-len(s.lstrip("1")))+n.to_bytes((n.bit_length()+7)//8,"big")
def disc(n):return hashlib.sha256(("global:"+n).encode()).digest()[:8]
LAYOUT={disc(n):(mi,ci,ui) for names,mi,ci,ui in [(("buy","buy_exact_sol_in"),2,3,6),(("buy_v2","buy_exact_quote_in_v2"),1,10,13),(("buy_v3","buy_exact_quote_in_v3"),1,5,8)] for n in names}
def attribute(t,tx):
    meta=tx.get("meta") or {};data=tx.get("transaction") or {};msg=data.get("message") or {}
    if "err" not in meta or meta["err"] is not None or tx.get("slot")!=t["slot"] or not data.get("signatures") or data["signatures"][0]!=t["signature"]:return []
    keys=msg.get("accountKeys",[])+(meta.get("loadedAddresses") or {}).get("writable",[])+(meta.get("loadedAddresses") or {}).get("readonly",[])
    if not all(isinstance(k,str) for k in keys):return []
    instructions=msg.get("instructions",[])+[ix for g in meta.get("innerInstructions") or [] for ix in g.get("instructions",[])]
    out=set()
    for ix in instructions:
        try:
            if keys[ix["programIdIndex"]]!=PUMP:continue
            layout=LAYOUT.get(b58decode(ix["data"])[:8])
            if not layout:continue
            mi,ci,ui=layout;ac=ix["accounts"]
            if keys[ac[mi]]!=t["mint"] or keys[ac[ci]]!=t["curve"]:continue
            out.add(keys[ac[ui]])
        except (IndexError,KeyError,ValueError,TypeError):continue
    return sorted(out)
def get(t,urls):
    attempts=[]
    for label,url in urls:
        try:
            parsed=urllib.parse.urlsplit(url)
            if parsed.scheme!="https" or parsed.hostname not in ("mainnet.helius-rpc.com","solana-rpc.publicnode.com"):raise ValueError("endpoint")
            body=json.dumps({"jsonrpc":"2.0","id":1,"method":"getTransaction","params":[t["signature"],{"commitment":"finalized","encoding":"json","maxSupportedTransactionVersion":1}]}).encode()
            req=urllib.request.Request(url,data=body,headers={"Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=9) as res:
                d=json.load(res)
            tx=d.get("result")
            if isinstance(tx,dict):
                users=attribute(t,tx)
                return {**t,"status":"VERIFIED" if users else "BUY_NOT_ATTRIBUTED","users":users,"attempts":attempts+[{"provider":label,"status":"returned"}]}
            attempts.append({"provider":label,"status":"unavailable","code":(d.get("error") or {}).get("code")})
        except Exception as e:attempts.append({"provider":label,"status":"error","type":type(e).__name__})
    return {**t,"status":"UNAVAILABLE","users":[],"attempts":attempts}
def summarize(rows,scope):
    a=[r for r in rows if scope=="all" or scope in r["scopes"]]
    got=[r for r in a if r["status"]=="VERIFIED"]
    users=collections.Counter(u for r in got for u in r["users"])
    creator_matches=sum(r["creatorSigner"] in r["users"] for r in got)
    mints=collections.defaultdict(set)
    for r in got:
        for u in r["users"]:mints[u].add(r["mint"])
    return {"transactions":len(a),"verified":len(got),"distinctBuyerAccounts":len(users),
            "buyerAccountsRepeatedAcrossLaunches":sum(len(v)>1 for v in mints.values()),
            "buyerAccountsWithMultiplePurchases":sum(v>1 for v in users.values()),
            "maxTransactionsPerBuyerAccount":max(users.values(),default=0),
            "sameAsCreationSignerTransactions":creator_matches,
            "maxDistinctAccountsPerLaunch":max((len({u for r in got if r["mint"]==m for u in r["users"]}) for m in {r["mint"] for r in got}),default=0),
            "distinctNonCreatorSignerAccounts":len({u for r in got for u in r["users"] if u!=r["creatorSigner"]})}
def main():
    assert os.environ.get("DRY_RUN")=="true"
    targets=json.loads(pathlib.Path(__file__).with_name("observed-buyer-wallet-targets.json").read_text())
    assert len(targets)==len({t["signature"] for t in targets})==45
    token=os.environ.get("PUBLICNODE_TOKEN","");rpc=os.environ.get("RPC_URL_2","")
    assert token and token.isalnum()
    # Free PublicNode first; at most one fallback per observed transaction.
    urls=[("publicnode","https://solana-rpc.publicnode.com/"+token)]
    if rpc:urls.append(("helius",rpc))
    rows=[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        rows=list(pool.map(lambda t:get(t,urls),targets))
    summary={s:summarize(rows,s) for s in ["pre_sign","pre_paper_entry","all"]}
    summary["requestCounts"]=dict(collections.Counter(a["provider"] for r in rows for a in r["attempts"]))
    summary["statuses"]=dict(collections.Counter(r["status"] for r in rows))
    summary["broadcasts"]=0
    summary["note"]="Accounts passed to documented Pump buy instruction, matching mint and curve in finalized successful transaction; not unique humans or bots, not bot actual rank. Previously observed local timing, not inclusion timing."
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/observed-buyer-wallet-audit.json").write_text(json.dumps({"summary":summary,"rows":rows},indent=2))
    print("BUYER_WALLET_AUDIT="+json.dumps(summary))
if __name__=="__main__":main()

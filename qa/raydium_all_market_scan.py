"""Read-only multi-market Raydium live/archival test. No wallet, signer or sends."""
import argparse, asyncio, collections, hashlib, importlib.util, json, os, pathlib, time
from raydium_cpmm_first_buyer_profit_study import Rpc, Stop, gtfa, valid_url, standard_transactions, fullopts, b58decode, FEE_ACCOUNT
ROOT=pathlib.Path(__file__).resolve().parent
SOL="So11111111111111111111111111111111111111112"
SPL="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
T22="TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
PROGRAMS={
 "CPMM":"CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
 "AMM":"675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
 "CLMM":"CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
 "LaunchLab":"LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj",
 "Stable":"5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h",
 "Router":"routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS",
}
BY_ID={v:k for k,v in PROGRAMS.items()}
def disc(s):return hashlib.sha256(("global:"+s).encode()).digest()[:8]
NAMES=["initialize","initialize_v2","initialize_with_permission","initialize_with_token2022",
       "create_pool","create_customizable_pool","create_customizable_pool_v2",
       "swap_base_input","swap_base_output","swap","swap_v2","buy_exact_in","buy_exact_out",
       "sell_exact_in","sell_exact_out","migrate_to_amm","migrate_to_cpswap","open_position",
       "open_position_v2","open_position_with_token22_nft","increase_liquidity","increase_liquidity_v2","deposit"]
TAGS={disc(n):n for n in NAMES}
# Freeze instruction layout sources as documented 2026-12-19. Unknown variants stay visible.
def emit(kind,**x):print(json.dumps({"kind":kind,**x},separators=(",",":")),flush=True)
def pair(e,mints,vaults,programs=None):
    if len(set(mints))!=2 or len(set(vaults))!=2 or e["pool"] in mints+vaults:raise ValueError("PAIR_IDENTITY")
    e.update(mints=mints,vaults=vaults,tokenPrograms=programs or [None,None])
    e["solPair"]=mints.count(SOL)==1
    e["mint"]=next((x for x in mints if x!=SOL),None) if e["solPair"] else None
    e["quoteScope"]="SOL" if e["solPair"] else "NON_SOL"
    return e
def read_balances(keys,entries):
    out={}
    for idx,mint,amt,program in entries:
        if not isinstance(idx,int) or not 0<=idx<len(keys) or not isinstance(amt,str) or not amt.isdecimal():continue
        addr=keys[idx]
        if addr in out:out[addr]=None
        else:out[addr]=(mint,int(amt),program)
    return out
def balance_pair(vaults,pre,post):
    a,b=[post.get(v) or pre.get(v) for v in vaults]
    if not a or not b:return None,None,None
    mints=[a[0],b[0]];programs=[a[2],b[2]]
    delta=[]
    for i,v in enumerate(vaults):
        u,w=pre.get(v),post.get(v)
        if not u or not w or u[0]!=w[0] or w[0]!=mints[i]:return mints,programs,None
        delta.append(w[1]-u[1])
    return mints,programs,delta
def classify(program,data,a,pre,post,common):
    family=BY_ID.get(program)
    if family is None:return None
    name=TAGS.get(data[:8],"unknown") if family not in ("AMM","Stable") else (str(data[0]) if data else "unknown")
    e={**common,"family":family,"program":program,"variant":name,"type":"OTHER","pool":None}
    try:
        if family=="CPMM" and name in ("initialize","initialize_v2","initialize_with_permission"):
            shift=int(name=="initialize_with_permission")
            needed=19 if name=="initialize_v2" else 20+shift
            if len(a)<max(18+shift,needed-2) or len(data)<32 or a[12+shift]!=FEE_ACCOUNT:raise ValueError("CPMM_INIT_LAYOUT")
            e.update(type="LAUNCH",pool=a[3+shift],requestedOpenTime=int.from_bytes(data[24:32],"little"))
            return pair(e,a[4+shift:6+shift],a[10+shift:12+shift],a[15+shift:17+shift])
        if family=="AMM" and name=="1":
            if len(a) not in (19,21) or len(data)!=26 or a[0]!=SPL:raise ValueError("AMM_INIT_LAYOUT")
            shift=int(len(a)==21)
            e.update(type="LAUNCH",pool=a[4],requestedOpenTime=int.from_bytes(data[2:10],"little"))
            return pair(e,a[7+shift:9+shift],a[9+shift:11+shift],[SPL,SPL])
        if family=="CLMM" and name in ("create_pool","create_customizable_pool","create_customizable_pool_v2"):
            shift=int(name=="create_customizable_pool_v2")
            if len(a)<13+shift:raise ValueError("CLMM_INIT_LAYOUT")
            e.update(type="LAUNCH",pool=a[2+shift])
            return pair(e,a[3+shift:5+shift],a[5+shift:7+shift],a[9+shift:11+shift])
        if family=="LaunchLab" and name in ("initialize","initialize_v2","initialize_with_token2022"):
            if len(a)<16:raise ValueError("LAUNCHLAB_INIT_LAYOUT")
            e.update(type="LAUNCH",pool=a[5],creator=a[1],requestedOpenTime=0)
            return pair(e,a[6:8],a[8:10],a[11:13])
        if family=="LaunchLab" and name in ("migrate_to_cpswap","migrate_to_amm"):
            # Destination pool comes from corresponding inner CPMM/AMM initialize.
            e.update(type="MIGRATION",destinationFamily="CPMM" if name.endswith("cpswap") else "AMM")
            return e
        if family=="CLMM" and name in ("open_position","open_position_v2","open_position_with_token22_nft","increase_liquidity","increase_liquidity_v2"):
            i=5 if name in ("open_position","open_position_v2") else 4 if name=="open_position_with_token22_nft" else 2
            if len(a)<=i:raise ValueError("CLMM_LIQUIDITY_LAYOUT")
            e.update(type="LIQUIDITY",pool=a[i]);return e
        mint_hint=None
        if family=="CPMM" and name in ("swap_base_input","swap_base_output") and len(a)>=13:
            pool=a[3];vaults=a[6:8];mint_hint=a[10:12]
        elif family=="CLMM" and name in ("swap","swap_v2") and len(a)>=9:
            pool=a[2];vaults=a[5:7];mint_hint=a[11:13] if name=="swap_v2" and len(a)>=13 else None
        elif family=="AMM" and name in ("9","11","16","17"):
            pool=a[1];i=3 if name in ("16","17") and len(a)==8 else 4 if len(a)==17 else 5 if len(a)==18 else -1
            if i<0:raise ValueError("AMM_SWAP_LAYOUT")
            vaults=a[i:i+2]
        elif family=="Stable" and name in ("9","11"):
            pool=a[1];i=3 if len(a)==9 else 5 if len(a)==18 else -1
            if i<0:raise ValueError("STABLE_SWAP_LAYOUT")
            vaults=a[i:i+2]
        elif family=="LaunchLab" and name in ("buy_exact_in","buy_exact_out","sell_exact_in","sell_exact_out") and len(a)>=13:
            pool=a[4];vaults=a[7:9];mint_hint=a[9:11]
        else:
            if family=="Router":e["type"]="ROUTE"
            return e
        e.update(type="SWAP",pool=pool)
        mints,progs,delta=balance_pair(vaults,pre,post)
        if mint_hint and mints and mint_hint!=mints:raise ValueError("SWAP_VAULT_MINT_MISMATCH")
        mints=mints or mint_hint
        if not mints:
            e["evidence"]="MISSING_VAULT_MINT";return e
        pair(e,mints,vaults,progs)
        e["evidence"]="VAULT_DELTA" if delta is not None else "MINT_ONLY"
        e["direction"]="UNKNOWN"
        if delta and e["solPair"]:
            i=mints.index(SOL)
            if delta[i]>0 and delta[1-i]<0:e["direction"]="BUY_SOL"
            if delta[i]<0 and delta[1-i]>0:e["direction"]="SELL_SOL"
        if delta and family=="LaunchLab":
            if delta[1]>0 and delta[0]<0:e["direction"]="BUY_QUOTE" if not e["solPair"] else "BUY_SOL"
            if delta[1]<0 and delta[0]>0:e["direction"]="SELL_QUOTE" if not e["solPair"] else "SELL_SOL"
        if delta and not e["solPair"] and delta[0]*delta[1]<0 and family!="LaunchLab":
            e["direction"]="SWAP_NON_SOL"
        return e
    except (IndexError,ValueError,TypeError):
        e.update(type="UNRESOLVED",reason="LAYOUT_OR_IDENTITY");return e
def events_from_parts(keys,ixs,pre,post,common):
    out=[]
    for pi,idxs,data in ixs:
        if not isinstance(pi,int) or not 0<=pi<len(keys) or keys[pi] not in BY_ID:continue
        if not all(isinstance(i,int) and 0<=i<len(keys) for i in idxs):continue
        e=classify(keys[pi],data,[keys[i] for i in idxs],pre,post,common)
        if e:out.append(e)
    migration=any(x["type"]=="MIGRATION" for x in out)
    for e in out:
        if e["type"]=="LAUNCH" and e["family"] in ("CPMM","AMM") and migration:e["graduation"]=True
    # Transaction/pool/type per successful transaction; multiple swap instructions
    # per pool have aggregate balances, so mark ambiguous rather than infer order.
    counts=collections.Counter((x["family"],x["pool"],x["type"]) for x in out)
    seen=set();ret=[]
    for e in out:
        key=(e["family"],e["pool"],e["type"],e["variant"])
        if key in seen:continue
        if e["type"]=="SWAP" and counts[(e["family"],e["pool"],e["type"])]>1:e["direction"]="UNKNOWN";e["evidence"]="MULTI_SWAP_AGGREGATE"
        seen.add(key);ret.append(e)
    return ret
def live_events(raw,p,received,epoch):
    d=p.parse(raw)
    if 6 in d:return "PING",[]
    if 4 not in d:return "CONTROL",[]
    u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));sig=p.one(info,1)
    if len(sig)!=64 or not any(sig) or p.one(info,2,0) or 3 not in info or 4 not in info:return "TX",[]
    meta=p.parse(p.one(info,4))
    if 1 in meta:return "TX",[]
    msg=p.parse(p.one(p.parse(p.one(info,3)),2));keys=[p.pubkey_text(v) for v in msg.get(2,[])+meta.get(12,[])+meta.get(13,[]) if len(v)==32]
    if len(keys)!=len(msg.get(2,[])+meta.get(12,[])+meta.get(13,[])):raise ValueError("BAD_KEYS")
    ixs=list(msg.get(4,[]))
    for g in meta.get(5,[]):ixs.extend(p.parse(g).get(2,[]))
    parts=[]
    for ix in ixs:
        a=p.parse(ix);parts.append((p.one(a,1,0),list(p.one(a,2)),p.one(a,3)))
    def balances(n):
        entries=[]
        for item in meta.get(n,[]):
            b=p.parse(item);amt=p.parse(p.one(b,3))
            entries.append((p.one(b,1,0),p.one(b,2).decode(),p.one(amt,3).decode(),p.one(b,5).decode() or None))
        return read_balances(keys,entries)
    slot=p.one(u,2,0)
    if not isinstance(slot,int) or slot<=0:raise ValueError("BAD_SLOT")
    common={"signature":p.b58(sig),"slot":slot,"index":p.one(info,5,None),"receiptNs":str(received),"epoch":epoch,"source":"LIVE_PROCESSED"}
    return "TX",events_from_parts(keys,parts,balances(7),balances(8),common)
def archive_events(tx):
    m=tx["meta"];msg=tx["transaction"]["message"]
    if not isinstance(m,dict) or "err" not in m or m["err"] is not None:return []
    loaded=m.get("loadedAddresses") or {}
    keys=msg["accountKeys"]+loaded.get("writable",[])+loaded.get("readonly",[])
    if not all(isinstance(k,str) for k in keys):raise ValueError("BAD_KEYS")
    ixs=list(msg.get("instructions",[]))
    for g in m.get("innerInstructions") or []:ixs.extend(g.get("instructions",[]))
    parts=[(i["programIdIndex"],i["accounts"],b58decode(i["data"])) for i in ixs]
    def balances(n):
        return read_balances(keys,[(x["accountIndex"],x["mint"],x["uiTokenAmount"]["amount"],x.get("programId")) for x in m.get(n) or []])
    common={"signature":tx["transaction"]["signatures"][0],"slot":tx["slot"],"index":tx.get("transactionIndex"),"source":"HISTORICAL_FINALIZED"}
    return events_from_parts(keys,parts,balances("preTokenBalances"),balances("postTokenBalances"),common)
def sub_all(p):
    filt=p.field(1,0)+p.field(2,0)+b"".join(p.field(3,v) for v in PROGRAMS.values())
    return p.field(3,p.field(1,"raydium_all")+p.field(2,filt))+p.field(6,0)
async def live(seconds):
    import grpc
    spec=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py")
    p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
    start=time.monotonic();deadline=start+seconds;count=collections.Counter();epochs=0
    selected=collections.Counter();seen=set();caps=collections.Counter()
    launches={};buys=collections.defaultdict(list);first_control={};buy_count=0
    while time.monotonic()<deadline and epochs<3:
        epochs+=1
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
             metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=max(.1,deadline-time.monotonic()))
            try:
                await call.write(sub_all(p));emit("SUBSCRIBED",epoch=epochs,monoNs=str(time.monotonic_ns()),programs=list(PROGRAMS))
                async for raw in call:
                    rec=time.monotonic_ns()
                    if time.monotonic()>=deadline:break
                    try:
                        typ,evs=live_events(raw,p,rec,epochs);count[typ]+=1
                        if typ=="PING":await call.write(p.field(9,p.field(1,1)));continue
                        for fam in set(e["family"] for e in evs):count[fam+":TX"]+=1
                        for e in evs:
                            key=(e["family"],e["signature"],e["pool"],e["type"],e["variant"])
                            if key in seen:continue
                            seen.add(key);fam=e["family"];kind=e["type"]
                            count[fam+":"+kind]+=1;count[fam+":variant:"+e["variant"]]+=1
                            if kind in ("LAUNCH","MIGRATION"):
                                if len(launches)<100 and kind=="LAUNCH":launches[(fam,e["pool"],e["signature"])]=e
                                elif kind=="LAUNCH":caps["launchFrames"]+=1
                                emit("EVENT",event=e)
                                if kind=="LAUNCH" and e.get("solPair"):selected[(fam,"LAUNCH")]+=1
                            elif kind=="LIQUIDITY":
                                if any(k[0]==fam and k[1]==e["pool"] for k in launches):emit("EVENT",event=e)
                            elif kind=="SWAP":
                                if e.get("direction") in ("BUY_SOL","BUY_QUOTE","SWAP_NON_SOL") and e.get("pool"):
                                    if buy_count<12000:buys[(fam,e["pool"])].append(e);buy_count+=1
                                    else:caps["buyFrames"]+=1
                                if e.get("solPair") and e.get("evidence")=="VAULT_DELTA" and fam not in first_control:
                                    first_control[fam]=e;emit("CONTROL_SAMPLE",event=e)
                    except (ValueError,TypeError,IndexError,KeyError,AttributeError,UnicodeError):count["malformed"]+=1
            except grpc.aio.AioRpcError as err:
                if time.monotonic()<deadline-.2:count["grpc_"+err.code().name]+=1
            finally:call.cancel()
        if time.monotonic()<deadline:await asyncio.sleep(.25)
    races=[]
    for (fam,pool,sig),e in launches.items():
        same=[b for b in buys[(fam,pool)] if b["epoch"]==e["epoch"] and b["slot"]>=e["slot"] and b.get("mints") and set(b["mints"])==set(e["mints"])]
        # Non-SOL arbitrary pair has no unambiguous buy orientation.
        if not e["solPair"] and fam!="LaunchLab":same=[]
        if e["solPair"]:same=[b for b in same if b["direction"]=="BUY_SOL"]
        first=min(same,key=lambda b:int(b["receiptNs"])) if same else None
        races.append({"launch":e,"firstObservedBuy":first,"validObservedBuyCount":len(same),"gap":epochs!=e["epoch"],"caps":dict(caps),"actualRankProven":False})
    emit("LIVE_SUMMARY",counts=dict(count),epochs=epochs,elapsedSeconds=round(time.monotonic()-start,3),races=races,limits=dict(caps),controls=list(first_control))
def rpc_client():
    token=os.environ.get("PUBLICNODE_TOKEN","");u=valid_url(os.environ.get("RPC_URL_2",""),"mainnet.helius-rpc.com")
    r=Rpc(u,"https://solana-rpc.publicnode.com/"+token if token.isalnum() else None);r.deadline=r.start+45;return r
def fetch_recent(r,address):
    result=gtfa(r,address,False,{},30)
    if result and result["data"]:return result["data"]
    sigs=r.one("publicnode","getSignaturesForAddress",[address,{"limit":6,"commitment":"finalized"}])
    if not isinstance(sigs,list):return []
    return [x for x in standard_transactions(r,[s["signature"] for s in sigs if s.get("err") is None]) if isinstance(x,dict)]
def historical():
    r=rpc_client();counts=collections.Counter();samples={};audits=[]
    # Program-inclusive samples + CPMM fee account targeted launch discovery.
    for fam,addr in list(PROGRAMS.items())+[("CPMM_fee",FEE_ACCOUNT)]:
        try:
            rows=fetch_recent(r,addr); counts[fam+":historyRows"]=len(rows)
            for tx in rows:
                try:es=archive_events(tx)
                except (ValueError,IndexError,KeyError,TypeError):counts[fam+":malformed"]+=1;continue
                for e in es:
                    counts[e["family"]+":"+e["type"]]+=1
                    if e["type"]=="LAUNCH" and e.get("solPair"):samples.setdefault((e["family"],"LAUNCH"),e)
                    if e["type"]=="SWAP" and e.get("solPair") and e.get("evidence")=="VAULT_DELTA":samples.setdefault((e["family"],"CONTROL"),e)
        except (Stop,ValueError,KeyError,TypeError):counts[fam+":unavailable"]+=1
    for key,e in samples.items():emit("ARCHIVE_SAMPLE",sampleKind=key[1],event=e)
    for fam in PROGRAMS:
        candidate=samples.get((fam,"LAUNCH")) or samples.get((fam,"CONTROL"))
        if not candidate:continue
        row={"family":fam,"pool":candidate["pool"],"status":"NO_CREATION_ANCHOR"}
        try:
            data=gtfa(r,candidate["pool"],True,{},50)
            if not data:raise Stop("HISTORY_UNAVAILABLE")
            evs=[]
            for tx in data["data"]:evs.extend(archive_events(tx))
            evs=[e for e in evs if e["family"]==fam and e["pool"]==candidate["pool"]]
            if not all(isinstance(x.get("index"),int) for x in evs):row["status"]="POSITION_UNAVAILABLE"
            else:
                evs.sort(key=lambda e:(e["slot"],e["index"]))
                launches=[e for e in evs if e["type"]=="LAUNCH"]
                if launches and (candidate["type"]!="LAUNCH" or candidate["signature"]==launches[0]["signature"]):
                    init=launches[0];row.update(creation=init,status="NO_VERIFIED_FIRST_BUY")
                    for e in evs:
                        if (e["slot"],e["index"])<(init["slot"],init["index"]):continue
                        if e["type"]=="UNRESOLVED" or (e["type"]=="SWAP" and e.get("direction")=="UNKNOWN"):row["status"]="FIRST_BUY_UNCERTAIN";break
                        if e.get("direction")=="BUY_SOL":
                            row.update(status="FINALIZED_FIRST_OBSERVED_BUY",firstBuy=e,creationToBuySlots=e["slot"]-init["slot"]);break
                    row["prefixTruncated"]=bool(data.get("paginationToken"))
            audits.append(row);emit("ARCHIVE_RACE",race=row)
        except (Stop,ValueError,TypeError,KeyError,IndexError):row["status"]="HISTORY_UNAVAILABLE";audits.append(row);emit("ARCHIVE_RACE",race=row)
    emit("ARCHIVE_SUMMARY",counts=dict(counts),samples=len(samples),audits=audits,rpcCounts=dict(r.count),actualRankProven=False)
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("mode",choices=("live","archive"));a.add_argument("--seconds",type=int,default=100);args=a.parse_args()
    if args.mode=="live":asyncio.run(live(min(120,max(5,args.seconds))))
    else:historical()

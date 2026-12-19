"""CLMM-only read-only Geyser transaction/account stream for the finite warmed graph."""
import argparse, asyncio, base64, collections, importlib.util, json, os, time
from raydium_all_market_scan import ROOT, PROGRAMS, SPL, SOL, emit, live_events
from raydium_stream_direct_feed import proof

def event_account(d,p,ns,keys):
    u=p.parse(p.one(d,2)); a=p.parse(p.one(u,1)); key=p.one(a,1); owner=p.one(a,3); sig=p.one(a,8)
    if len(key)!=32 or len(owner)!=32 or len(sig)!=64 or p.one(u,3,0):return None
    addr=p.b58(key)
    if addr not in keys:return None
    slot=p.one(u,2,0); ver=p.one(a,7,0)
    if not isinstance(slot,int) or slot<=0 or not isinstance(ver,int) or ver<=0:return None
    return dict(account=addr,owner=p.b58(owner),signature=p.b58(sig),slot=slot,bank=p.one(u,4,None),writeVersion=str(ver),lamports=p.one(a,2,0),executable=bool(p.one(a,4,0)),data=[base64.b64encode(p.one(a,6)).decode(),"base64"],rentEpoch=0,receiptNs=str(ns))

def writable(raw,p):
    d=p.parse(raw);u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));meta=p.parse(p.one(info,4));msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    h=p.parse(p.one(msg,1));ks=msg.get(2,[]);n=p.one(h,1,0);ro_sig=p.one(h,2,0);ro_unsig=p.one(h,3,0)
    return [p.b58(x) for x in ks[:n-ro_sig]+ks[n:len(ks)-ro_unsig]+meta.get(12,[])],p.one(u,3,None)

async def run(seconds,graph):
    import grpc
    sp=importlib.util.spec_from_file_location("proto",ROOT/"publicnode-launch-adaptive-collector.py");p=importlib.util.module_from_spec(sp);sp.loader.exec_module(p)
    keys=set(graph["keys"]);pools=set(graph["pools"]);counts=collections.Counter();seen=set();lastslot=0
    request=p.sub(PROGRAMS["CLMM"])+(p.field(1,p.field(1,"clmm_graph")+p.field(2,b"".join(p.field(2,k) for k in sorted(keys))+p.field(5,1))) if keys else b"")
    async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
        call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),timeout=seconds)
        try:
            await call.write(request);emit("SUBSCRIBED",keys=len(keys),pools=len(pools))
            async for raw in call:
                ns=time.monotonic_ns()
                try:
                    d=p.parse(raw)
                    if 6 in d:await call.write(p.field(9,p.field(1,1)));continue
                    if 2 in d:
                        a=event_account(d,p,ns,keys)
                        if a:
                            counts["writes"]+=1;emit("WRITE",state=a)
                            if not lastslot:emit("STARTED",slot=a["slot"]);lastslot=a["slot"]
                        continue
                    typ,events=live_events(raw,p,ns,1);counts[typ]+=1
                    for e in events:
                        if e["family"]!="CLMM":continue
                        k=(e["signature"],e["pool"],e["type"])
                        if k in seen:continue
                        seen.add(k);counts[e["type"]]+=1
                        if not lastslot:emit("STARTED",slot=e["slot"]);lastslot=e["slot"]
                        if e["type"]=="LAUNCH":emit("LAUNCH",event=e)
                        if e["type"]!="SWAP" or e.get("direction")!="BUY_SOL" or e.get("evidence")!="VAULT_DELTA" or not e.get("solPair") or any(x!=SPL for x in e["tokenPrograms"]):continue
                        counts["classic_sol_buy"]+=1
                        if not pools:emit("DISCOVER",pool=e["pool"],mint=e["mint"]);continue
                        if e["pool"] not in pools:counts["unprimed_buy"]+=1;continue
                        i=e["mints"].index(SOL);e.update(solVault=e["vaults"][i],baseVault=e["vaults"][1-i],receivedNs=str(ns))
                        writes,bank=writable(raw,p);e.update(writable=[k for k in writes if k in keys],bank=bank)
                        e["vaultProof"]=proof(raw,p,e);counts["seed_buy"]+=1;emit("SIGNAL",event=e)
                except (ValueError,KeyError,TypeError,IndexError,AttributeError,UnicodeError):counts["malformed"]+=1
        except grpc.aio.AioRpcError as err:counts["grpc_"+err.code().name]+=1
        finally:call.cancel()
    emit("SUMMARY",counts=dict(counts))
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    a=argparse.ArgumentParser();a.add_argument("--seconds",type=int,default=80);a.add_argument("--graph",required=True);v=a.parse_args();asyncio.run(run(min(100,max(5,v.seconds)),json.load(open(v.graph))))

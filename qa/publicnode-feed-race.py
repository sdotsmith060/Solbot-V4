"""Short read-only same-transaction feed race. No builder, signer, or transaction RPC."""
import asyncio, collections, importlib.util, json, math, os, pathlib, time, urllib.parse
from collections import Counter
DURATION=20.0
WS_CAP=8*1024*1024
GRPC_CAP=64*1024*1024
MAX_UPDATES=10000
MAX_AGE_NS=100_000_000
PROGRAM="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"

def ws_endpoint(url):
    p=urllib.parse.urlsplit(url)
    if p.scheme!="https" or p.hostname!="mainnet.helius-rpc.com" or p.port not in (None,443) or p.username is not None or p.password is not None or p.fragment or not p.query:
        raise ValueError("HELIUS_ENDPOINT_GUARD")
    return urllib.parse.urlunsplit(("wss",p.netloc,p.path,p.query,""))

def ws_event(message,subscription):
    if not isinstance(message,dict) or message.get("method")!="logsNotification":return None
    params=message.get("params") or {}
    if params.get("subscription")!=subscription:return None
    result=params.get("result") or {};value=result.get("value") or {};slot=(result.get("context") or {}).get("slot")
    sig=value.get("signature")
    if type(slot) is not int or slot<=0 or not isinstance(sig,str) or not 64<=len(sig)<=88 or "err" not in value or value["err"] is not None or not isinstance(value.get("logs"),list):return None
    if any(ch not in "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz" for ch in sig):return None
    return sig,slot

def dist(values):
    a=sorted(x for x in values if isinstance(x,(float,int)) and math.isfinite(x))
    if not a:return None
    q=lambda p:round(a[max(0,math.ceil(len(a)*p)-1)],3)
    return {"n":len(a),"min":q(0),"p50":q(.5),"p95":q(.95),"max":q(1)}

def ms(ns):return ns/1e6

def causal_ready(e,a,newest,now):
    if not a or not newest or not e.get("proof"):return False
    if e["bank"] is None or a["bank_id"]!=e["bank"]:return False
    if (a["signature"],a["curve"],a["slot"])!=(e["signature"],e["curve"],e["slot"]):return False
    if (newest["signature"],newest["slot"],newest["write_version"])!=(a["signature"],a["slot"],a["write_version"]):return False
    return 0<=now-e["grpc_ns"]<=MAX_AGE_NS and 0<=now-a["receive_ns"]<=MAX_AGE_NS

def summarize(rows,ws_hits,start,end):
    # Pair by exact signature AND slot, never by a nearest timestamp.
    # PublicNode is the denominator because it has the full transaction.
    chosen=[r for r in rows if start is not None and start<=r["grpc_ns"]<=end]
    reports={}
    for kind in ("launch","buy","all"):
        cohort=[r for r in chosen if kind=="all" or r["kind"]==kind]
        # One first observation per signature/slot for each cohort.
        unique={}
        for r in cohort:unique.setdefault((r["signature"],r["slot"]),r)
        cohort=list(unique.values());matched=[];state=[];deltas=[];ready_lags=[];created_age=[]
        for r in cohort:
            if r.get("created_to_receive_ms") is not None:created_age.append(r["created_to_receive_ms"])
            if r.get("state_ready_ns") is not None:ready_lags.append(ms(r["state_ready_ns"]-r["grpc_ns"]))
            ws=ws_hits.get((r["signature"],r["slot"]))
            if ws is not None:
                matched.append(r);deltas.append(ms(ws-r["grpc_ns"]))
                if r.get("state_ready_ns") is not None:state.append(ms(ws-r["state_ready_ns"]))
        reports[kind]={
            "grpc_eligible":len(cohort),"paired_alerts":len(matched),"unpaired_grpc":len(cohort)-len(matched),
            "helius_earlier_gt1ms":sum(d < -1 for d in deltas),"publicnode_earlier_gt1ms":sum(d > 1 for d in deltas),"within1ms":sum(-1<=d<=1 for d in deltas),
            "helius_minus_publicnode_alert_ms":dist(deltas),"state_evidence_ready":len(ready_lags),
            "publicnode_receipt_to_state_evidence_ms":dist(ready_lags),
            "helius_alert_minus_publicnode_state_evidence_ms":dist(state),
            "publicnode_created_timestamp_to_receipt_ms":dist(created_age),
            "local_decode_ms":dist([r["decode_ms"] for r in cohort]),
        }
    return reports,chosen

async def main():
    import grpc, websockets
    # Reuse the existing, pinned read-only transaction and account decoders;
    # do not import or run the signer.
    filename=pathlib.Path(__file__).with_name("publicnode-pump-execution-collector.py")
    spec=importlib.util.spec_from_file_location("pinned_collector",filename)
    collector=importlib.util.module_from_spec(spec);spec.loader.exec_module(collector)
    ws_url=ws_endpoint(os.environ.get("RPC_URL_2",""))
    token=collector.TOKEN
    stop=asyncio.Event();ws_ready=asyncio.Event();grpc_ready=asyncio.Event()
    counts=Counter();errors={};sizes=Counter();stop_reason=None
    ws_hits={};rows=[];events={};writes={};latest={}
    def request_stop(reason):
        nonlocal stop_reason
        if stop_reason is None:stop_reason=reason
        stop.set()
    def check_caps():
        if sizes["helius_bytes"]>=WS_CAP:request_stop("HELIUS_DATA_CAP")
        elif sizes["publicnode_bytes"]>=GRPC_CAP:request_stop("PUBLICNODE_DATA_CAP")
        elif counts["helius_updates"]+counts["publicnode_updates"]>=MAX_UPDATES:request_stop("UPDATE_CAP")
    def mark(e,a):
        now=time.monotonic_ns()
        if e.get("state_ready_ns") is None and causal_ready(e,a,latest.get(e["curve"]),now):e["state_ready_ns"]=now
    async def ws_feed():
        try:
            async with websockets.connect(ws_url,open_timeout=6,close_timeout=1,max_size=2*1024*1024,max_queue=256,ping_interval=10,proxy=None) as ws:
                await ws.send(json.dumps({"jsonrpc":"2.0","id":1,"method":"logsSubscribe","params":[{"mentions":[PROGRAM]},{"commitment":"processed"}]}))
                ack=json.loads(await asyncio.wait_for(ws.recv(),6))
                if type(ack.get("result")) is not int or ack.get("id")!=1:
                    errors["helius"]="SUBSCRIPTION_REJECTED";request_stop("HELIUS_SUBSCRIPTION_REJECTED");return
                subscription=ack["result"];ws_ready.set()
                while not stop.is_set():
                    raw=await ws.recv();received=time.monotonic_ns()
                    sizes["helius_bytes"]+=len(raw.encode() if isinstance(raw,str) else raw);counts["helius_updates"]+=1
                    try:
                        k=ws_event(json.loads(raw),subscription)
                        if k:ws_hits.setdefault(k,received)
                    except (ValueError,TypeError,AttributeError):counts["helius_decode_error"]+=1
                    check_caps()
        except asyncio.CancelledError:raise
        except Exception as exc:
            errors["helius"]=type(exc).__name__;request_stop("HELIUS_STREAM_ERROR")
    async def grpc_feed():
        try:
            async with grpc.aio.secure_channel(collector.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
                call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",token),),timeout=32)
                try:
                    await call.write(collector.sub(PROGRAM)+collector.account_sub())
                    async for raw in call:
                        received=time.monotonic_ns();wall=time.time_ns();grpc_ready.set()
                        sizes["publicnode_bytes"]+=len(raw);counts["publicnode_updates"]+=1;check_caps()
                        try:
                            u=collector.parse(raw)
                            if 6 in u:
                                await call.write(collector.field(9,collector.field(1,1)));continue
                            if 2 in u:
                                a=collector.get_curve(u,wall)
                                if a:
                                    a["receive_ns"]=received;k=(a["signature"],a["curve"],a["slot"])
                                    old=latest.get(a["curve"])
                                    if not old or (a["slot"],a["write_version"])>=(old["slot"],old["write_version"]):
                                        latest[a["curve"]]=a
                                    previous=writes.get(k)
                                    if not previous or a["write_version"]>=previous["write_version"]:writes[k]=a
                                    for e in events.get(k,()):mark(e,writes[k])
                                continue
                            if 4 not in u:continue
                            for e in collector.extract(raw,include_proof=True,update=u):
                                if not isinstance(e.get("slot"),int) or e["slot"]<=0:continue
                                k=(e["signature"],e["curve"],e["slot"])
                                if any(r["kind"]==e["kind"] for r in events.get(k,())):continue
                                created=collector.created_at_ms(u)
                                r={"signature":e["signature"],"curve":e["curve"],"slot":e["slot"],"kind":e["kind"],"bank":e["bank_id"],"proof":bool(e.get("mint_proof")),"grpc_ns":received,"state_ready_ns":None,"created_to_receive_ms":wall/1e6-created if created is not None else None,"decode_ms":ms(time.monotonic_ns()-received)}
                                rows.append(r);events.setdefault(k,[]).append(r);mark(r,writes.get(k))
                        except (ValueError,TypeError,KeyError,IndexError,AttributeError):counts["publicnode_decode_error"]+=1
                        if stop.is_set():break
                    if not stop.is_set():request_stop("PUBLICNODE_EOF")
                finally:call.cancel()
        except asyncio.CancelledError:raise
        except Exception as exc:
            errors["publicnode"]=type(exc).__name__;request_stop("PUBLICNODE_STREAM_ERROR")
    tasks=[asyncio.create_task(ws_feed()),asyncio.create_task(grpc_feed())]
    start=None;end=time.monotonic_ns()
    try:
        await asyncio.wait_for(asyncio.gather(ws_ready.wait(),grpc_ready.wait()),9)
        if not stop.is_set():
            # Discard connection startup and allow both connections to settle.
            await asyncio.sleep(.5)
            if not stop.is_set():
                start=time.monotonic_ns()
                try:await asyncio.wait_for(stop.wait(),DURATION)
                except asyncio.TimeoutError:request_stop("DURATION_COMPLETE")
        end=time.monotonic_ns()
    except asyncio.TimeoutError:
        request_stop("STARTUP_TIMEOUT");end=time.monotonic_ns()
    finally:
        stop.set()
        for task in tasks:task.cancel()
        await asyncio.gather(*tasks,return_exceptions=True)
    reports,chosen=summarize(rows,ws_hits,start,end)
    complete=start is not None and stop_reason in ("DURATION_COMPLETE","HELIUS_DATA_CAP","PUBLICNODE_DATA_CAP","UPDATE_CAP") and reports["all"]["paired_alerts"]>=20
    # No cross-provider clock comparison: the winner is local receipt time.
    # Provider creation timestamps are reported separately, not on-chain times.
    summary={"sufficient_matched_evidence":complete,"stop_reason":stop_reason,"sample_seconds":ms(end-start)/1000 if start is not None else 0,"reports":reports,"counts":dict(counts),"bytes":dict(sizes),"errors":errors,"broadcasts":0,"simulations":0,"notes":"Helius logs are alerts only; the PublicNode state metric is matching stream evidence, not an independently validated executable snapshot. No full-feed completeness claim. Data cap includes startup traffic."}
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/feed-race.json").write_text(json.dumps({"summary":summary,"rows":[{**r,"helius_ns":ws_hits.get((r["signature"],r["slot"]))} for r in chosen]},indent=2))
    print("FEED_RACE_AGGREGATE="+json.dumps(summary,separators=(",",":")),flush=True)
    return 0 if complete else 2
if __name__=="__main__":
    try:raise SystemExit(asyncio.run(main()))
    except Exception as exc:
        print("FEED_RACE_FAILED="+type(exc).__name__,flush=True);raise SystemExit(1)

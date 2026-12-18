"""Read-only paired observation test, no signing or transaction submission."""
import asyncio
import importlib.util
import json
import os
import pathlib
import statistics
import time
import urllib.parse

DURATION=30
MESSAGE_CAP=5000
MIN_LAUNCHES=8
PROGRAM="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"

def helius_ws_url(rpc,mode="preprocessed"):
    parsed=urllib.parse.urlsplit(rpc)
    if parsed.scheme!="https" or parsed.hostname!="mainnet.helius-rpc.com" or parsed.username or parsed.password:
        raise ValueError("Existing Helius mainnet URL required")
    key=urllib.parse.parse_qs(parsed.query).get("api-key",[])
    if len(key)!=1 or not key[0]:
        raise ValueError("Existing Helius API key required")
    host="beta.helius-rpc.com" if mode=="preprocessed" else "mainnet.helius-rpc.com"
    return "wss://"+host+"/?"+urllib.parse.urlencode({"api-key":key[0]})

def prefix(raw):
    if not isinstance(raw,bytes) or len(raw)<=73 or raw[0]!=1:
        return None
    slot=int.from_bytes(raw[1:9],"little")
    signature=raw[9:73]
    if slot<=0 or not any(signature):
        return None
    return (signature,slot)

def combine(early,launches,ready,ended,status,counts,b58,mode="preprocessed",helius_bytes=0):
    # Common observation interval only. Trim boundaries to reduce cross-feed
    # handshake or disconnect artifacts. No clock sync between providers needed.
    start=max(ready.values())+0.5 if len(ready)==2 else float("inf")
    end=min(ended.values())-0.5 if len(ended)==2 else float("-inf")
    rows=[]
    for (sig,slot,mint),t in sorted(launches.items(),key=lambda kv:kv[1]):
        if not start<=t<=end:continue
        e=early.get((sig,slot))
        if e is not None and e<start:e=None
        if e is not None and e>end+0.5:e=None
        rows.append({"signature":b58(sig),"slot":slot,"mint":mint,
                     "leadMs":None if e is None else round((t-e)*1000,3)})
    lead=[r["leadMs"] for r in rows if r["leadMs"] is not None]
    coverage=len(lead)/len(rows) if rows else None
    median=statistics.median(lead) if lead else None
    enough=len(rows)>=MIN_LAUNCHES and len(lead)>=MIN_LAUNCHES
    # Screening threshold for whether the measured signal merits further
    # evaluation; this is not a trading, inclusion, or profitability test.
    if len(ready)!=2: verdict="CAPABILITY_UNAVAILABLE"
    elif not enough:verdict="INSUFFICIENT_MATCHED_LAUNCHES"
    elif coverage>=.9 and median>=5 and sum(v>0 for v in lead)/len(lead)>=.8:
        verdict="EARLIER_SIGNAL_OBSERVED"
    else:verdict="NO_CLEAR_EARLIER_SIGNAL"
    return {"summary":{"verdict":verdict,"heliusMode":mode,"durationCapSeconds":DURATION,
            "clientMessageCap":MESSAGE_CAP,"commonObservationSeconds":round(max(0,end-start),3) if len(ready)==2 and len(ended)==2 else 0,
            "streamStatus":status,"messageCounts":counts,"processedLaunches":len(rows),
            "matchedLaunches":len(lead),"coveragePct":round(100*coverage,2) if coverage is not None else None,
            "heliusEarlier":sum(v>0 for v in lead),"publicnodeEarlier":sum(v<0 for v in lead),
            "ties":sum(v==0 for v in lead),"medianHeliusLeadMs":round(median,3) if median is not None else None,
            "minHeliusLeadMs":min(lead) if lead else None,"maxHeliusLeadMs":max(lead) if lead else None,
            "heliusReceivedPayloadBytes":helius_bytes,"estimatedHeliusCreditsForClientReceivedFrames":round(counts.get("helius",0)*.1,1) if mode=="preprocessed" else round(helius_bytes/1e6*20,1),
            "actualBotRankProven":False,"broadcasts":0,
            "note":"Same 64-byte transaction signature and slot, successful Pump create_v2 in the PublicNode processed feed, same runner monotonic clock. "+("Pre-execution frames contain no execution result." if mode=="preprocessed" else "Helius standard processed logs supply signature and execution status, not full transaction/account data; faster log arrival is not proof of usable launch readiness.")+" Client estimate excludes possible provider buffering/billing differences. No signer, wallet, or swap."},"rows":rows}

async def run():
    import grpc
    from websockets.asyncio.client import connect
    from websockets.exceptions import InvalidStatus,ConnectionClosed
    cpath=pathlib.Path(__file__).with_name("publicnode-launch-adaptive-collector.py")
    spec=importlib.util.spec_from_file_location("collector",cpath)
    c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
    mode=os.environ.get("HEL_FEED_MODE","preprocessed")
    if mode not in ("logs","preprocessed"):raise ValueError("Unsupported mode")
    url=helius_ws_url(os.environ.get("RPC_URL_2",""),mode)
    received_bytes=0
    ready={};ended={};status={};counts={"helius":0,"publicnode":0}
    early={};launches={};stop=asyncio.Event()
    def now():return time.monotonic()
    async def helius():
        nonlocal received_bytes
        try:
            async with connect(url,open_timeout=7,close_timeout=1,ping_interval=None,max_size=1024*1024,max_queue=16) as ws:
                request={"jsonrpc":"2.0","id":1,"method":"preprocessedSubscribe","params":{"accountInclude":[PROGRAM]}} if mode=="preprocessed" else {"jsonrpc":"2.0","id":1,"method":"logsSubscribe","params":[{"mentions":[PROGRAM]},{"commitment":"processed"}]}
                await ws.send(json.dumps(request))
                async with asyncio.timeout(6):
                    while "helius" not in ready:
                        msg=await ws.recv()
                        if isinstance(msg,str):
                            d=json.loads(msg)
                            if d.get("id")!=1:continue
                            if "error" in d:
                                err=d["error"]
                                status["helius"]={"status":"subscription_rejected","rpcCode":err.get("code") if isinstance(err,dict) else None}
                                return
                            if isinstance(d.get("result"),int) and not isinstance(d["result"],bool):
                                ready["helius"]=now()
                        else:
                            counts["helius"]+=1
                            if counts["helius"]>=MESSAGE_CAP:return
                while counts["helius"]<MESSAGE_CAP and received_bytes<12_000_000:
                    msg=await ws.recv();t=now()
                    received_bytes+=len(msg) if isinstance(msg,bytes) else len(msg.encode())
                    if mode=="preprocessed" and isinstance(msg,bytes):
                        counts["helius"]+=1
                        key=prefix(msg)
                        if key:early.setdefault(key,t)
                    elif mode=="logs" and isinstance(msg,str):
                        d=json.loads(msg)
                        if d.get("method")!="logsNotification":continue
                        counts["helius"]+=1
                        result=d.get("params",{}).get("result",{})
                        value=result.get("value",{});slot=result.get("context",{}).get("slot")
                        if value.get("err","unknown") is not None or not isinstance(slot,int):continue
                        sig=c.b58decode(value["signature"])
                        if len(sig)==64:early.setdefault((sig,slot),t)
                status["helius"]={"status":"message_or_byte_cap"}
        except InvalidStatus as e:status["helius"]={"status":"http_rejected","httpCode":getattr(e.response,"status_code",None)}
        except ConnectionClosed as e:status["helius"]={"status":"closed","closeCode":getattr(e.rcvd,"code",None)}
        except asyncio.CancelledError:status.setdefault("helius",{"status":"window_ended"});raise
        except Exception as e:status["helius"]={"status":"error","errorType":type(e).__name__}
        finally:
            ended["helius"]=now()
            stop.set()
    async def publicnode():
        call=None
        try:
            async with grpc.aio.secure_channel(c.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
                call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",c.TOKEN),),timeout=DURATION+5)
                await call.write(c.sub(PROGRAM))
                async for raw in call:
                    t=now();counts["publicnode"]+=1
                    u=c.parse(raw)
                    if 6 in u:
                        await call.write(c.field(9,c.field(1,1)));continue
                    if 4 not in u:continue
                    ready.setdefault("publicnode",t)
                    for e in c.extract(raw,include_proof=False,update=u):
                        if e["kind"]=="launch":
                            launches.setdefault((c.b58decode(e["signature"]),e["slot"],e["mint"]),t)
        except grpc.aio.AioRpcError as e:status["publicnode"]={"status":"rpc_end","grpcCode":e.code().name}
        except asyncio.CancelledError:status.setdefault("publicnode",{"status":"window_ended"});raise
        except Exception as e:status["publicnode"]={"status":"error","errorType":type(e).__name__}
        finally:
            if call is not None:call.cancel()
            ended["publicnode"]=now()
            stop.set()
    tasks=[asyncio.create_task(helius()),asyncio.create_task(publicnode())]
    try:
        await asyncio.wait_for(stop.wait(),timeout=DURATION)
    except asyncio.TimeoutError:pass
    finally:
        for t in tasks:
            if not t.done():t.cancel()
        await asyncio.gather(*tasks,return_exceptions=True)
    out=combine(early,launches,ready,ended,status,counts,c.b58,mode,received_bytes)
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/helius-publicnode-feed-comparison.json").write_text(json.dumps(out,indent=2))
    print("FEED_COMPARISON="+json.dumps(out["summary"]))

if __name__=="__main__":
    if os.environ.get("DRY_RUN")!="true":raise SystemExit("Read-only guard required")
    asyncio.run(run())

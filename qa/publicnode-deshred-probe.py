"""Bounded dual-stream capability probe; no transaction submission."""
import asyncio,time,json,pathlib,grpc,statistics
# Reuse the proven protobuf parsing helpers without changing the existing collector.
import importlib.util
p=pathlib.Path(__file__).with_name("publicnode-launch-adaptive-collector.py")
spec=importlib.util.spec_from_file_location("collector",p);c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
DURATION=25
def deshred_launches(raw):
    u=c.parse(raw)
    if 2 not in u:return []
    d=c.parse(c.one(u,2));info=c.parse(c.one(d,1));sig=c.one(info,1)
    if len(sig)!=64 or c.one(info,2,0):return []
    msg=c.parse(c.one(c.parse(c.one(info,3)),2));keys=msg.get(2,[])+info.get(4,[])+info.get(5,[])
    out=[]
    for ix in msg.get(4,[]):
        x=c.parse(ix);p=c.one(x,1,0);a=list(c.one(x,2));data=c.one(x,3)
        if p>=len(keys) or keys[p]!=c.PROGRAM_RAW or data[:8]!=c.CREATE_V2 or len(a)<16:continue
        if max(a[0],a[2],a[5])>=len(keys):continue
        if len(a)>16 and (a[16]>=len(keys) or keys[a[16]]!=c.SOL_RAW):continue
        out.append((c.b58(sig),c.b58(keys[a[0]]),c.one(d,2,0)))
    return out
async def watch(early,results,status):
    name="deshred" if early else "processed"
    meth="/geyser.Geyser/SubscribeDeshred" if early else "/geyser.Geyser/Subscribe"
    request=c.field(1,c.field(1,"pump")+c.field(2,c.field(1,0)+c.field(2,c.PROGRAM))) if early else c.sub(c.PROGRAM)
    count=0
    async with grpc.aio.secure_channel(c.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
        call=ch.stream_stream(meth,request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",c.TOKEN),),timeout=DURATION)
        try:
            await call.write(request)
            async for raw in call:
                now=time.monotonic_ns()/1e6;count+=1
                u=c.parse(raw)
                if (3 if early else 6) in u:
                    await call.write(c.field(2 if early else 9,c.field(1,1)));continue
                if early:els=deshred_launches(raw)
                else:els=[(e["signature"],e["mint"],e["slot"]) for e in c.extract(raw,include_proof=False,update=u) if e["kind"]=="launch"]
                for sig,mint,slot in els:results[name].setdefault((sig,mint,slot),now)
        except grpc.aio.AioRpcError as e:status[name]={"grpcCode":e.code().name,"messages":count}
        except Exception as e:status[name]={"errorType":type(e).__name__,"messages":count}
        finally:call.cancel()
async def main():
    results={"deshred":{},"processed":{}};status={}
    await asyncio.gather(watch(True,results,status),watch(False,results,status))
    common=set(results["deshred"])&set(results["processed"])
    pairs=[{"signature":k[0],"mint":k[1],"slot":k[2],"leadMs":results["processed"][k]-results["deshred"][k]} for k in sorted(common)]
    lead=[p["leadMs"] for p in pairs]
    summary={"windowSeconds":DURATION,"streamStatus":status,"deshredLaunchCandidates":len(results["deshred"]),"processedLaunches":len(results["processed"]),"matchedSignatureMintSlot":len(pairs),"deshredEarlier":sum(x>0 for x in lead),"medianDeshredLeadMs":round(statistics.median(lead),3) if lead else None,"actualBotRankProven":False,"broadcasts":0,"note":"Local monotonic arrival delta for same source signature, mint and slot. Deshred candidates are speculative before execution. Unmatched candidates are not assumed verified."}
    pathlib.Path("results").mkdir(exist_ok=True)
    pathlib.Path("results/first-buyer-deshred-probe.json").write_text(json.dumps({"summary":summary,"pairs":pairs},indent=2))
    print("DESHRED_PROBE="+json.dumps(summary))
if __name__=="__main__":asyncio.run(main())

"""Collect three distinct successful SOL-paired V3 exact-input source trades.
Read-only, no wallet, fixed 45-second discovery ceiling."""
import asyncio, importlib.util, pathlib, json, grpc
spec=importlib.util.spec_from_file_location("collector",pathlib.Path(__file__).with_name("publicnode-pump-execution-collector.py"))
c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
TAG=c.disc("buy_exact_quote_in_v3")
def extract(raw):
    u=c.parse(raw)
    if 4 not in u:return []
    update=c.parse(c.one(u,4));info=c.parse(c.one(update,1));sig=c.one(info,1)
    if len(sig)!=64 or c.one(info,2,0) or 4 not in info:return []
    meta=c.parse(c.one(info,4))
    if 1 in meta:return []
    msg=c.parse(c.one(c.parse(c.one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    signers=c.one(c.parse(c.one(msg,1)),1,0)
    events=[]
    for raw_ix in msg.get(4,[]):
        ix=c.parse(raw_ix);p=c.one(ix,1,0);data=c.one(ix,3);a=list(c.one(ix,2))
        if p>=len(keys) or keys[p]!=c.PROGRAM_RAW or data[:8]!=TAG or len(data)<24 or len(a)<17:continue
        if any(i>=len(keys) for i in a) or a[8]>=signers or keys[a[2]]!=c.SOL_RAW:continue
        events.append(dict(signature=c.b58(sig),slot=c.one(update,2,0),mint=c.b58(keys[a[1]]),curve=c.b58(keys[a[5]]),token_program=c.b58(keys[a[3]]),buyback=c.b58(keys[a[13]]),source_spend=str(int.from_bytes(data[8:16],"little")),source_min_out=str(int.from_bytes(data[16:24],"little"))))
    return events
async def main():
    seen=set();n=0
    async with grpc.aio.secure_channel(c.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
        call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",c.TOKEN),),timeout=45)
        try:
            await call.write(c.sub(c.PROGRAM))
            async for raw in call:
                try:
                    u=c.parse(raw)
                    if 6 in u:
                        await call.write(c.field(9,c.field(1,1)));continue
                    for e in extract(raw):
                        if e["mint"] in seen:continue
                        seen.add(e["mint"]);n+=1;print(json.dumps(e),flush=True)
                        if n>=3:return
                except (ValueError,TypeError,IndexError,UnicodeError):continue
        except grpc.aio.AioRpcError as e:
            print(json.dumps({"stream_status":e.code().name}),flush=True)
        finally:call.cancel()
    print(json.dumps({"collected":n,"complete":n==3}),flush=True)
if __name__=="__main__":asyncio.run(main())

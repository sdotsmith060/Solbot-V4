"""Read-only live Raydium CPMM initialization feed for a one-trade manual QA.
Streams publicly visible chain events; never accesses wallets or signs transactions.
Emits strict structured signals ONLY for successful SOL-quoted CPMM initializations.
"""
import asyncio, datetime, importlib.util, json, os, pathlib, time, grpc
ROOT=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("proto_yellowstone",ROOT/"publicnode-launch-adaptive-collector.py")
p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
CPMM="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
SOL="So11111111111111111111111111111111111111112"
RAW_CPMM=p.b58decode(CPMM)
RAW_SOL=p.b58decode(SOL)
INIT=bytes([175,175,109,31,13,152,155,237])
PERMISSION=bytes([63,55,254,65,49,178,89,121])
assert os.environ.get("PUBLICNODE_TOKEN","").isalnum()
OUT=pathlib.Path("results");OUT.mkdir(exist_ok=True)
LEDGER=OUT/"raydium-cpmm-live-pool-signals.jsonl"
def evt(data):
    with LEDGER.open("a") as f:f.write(json.dumps(data,separators=(",",":"))+"\n")
    print("CPMM_POOL_SIGNAL="+json.dumps(data,separators=(",",":")),flush=True)
def valid_ix(ix,keys):
    """Reject structurally invalid instruction evidence without emitting a signal."""
    try:
        a=p.parse(ix); i=p.one(a,1,0)
        if not isinstance(i,int) or not 0<=i<len(keys) or keys[i]!=RAW_CPMM:return None
        dat=p.one(a,3);tag=dat[:8]
        if tag not in (INIT,PERMISSION):return None
        ac=list(p.one(a,2));shift=1 if tag==PERMISSION else 0
        pool,m0,m1,v0,v1,creator=(keys[ac[j]] for j in (3+shift,4+shift,5+shift,10+shift,11+shift,shift))
        if any(not isinstance(x,bytes) or len(x)!=32 or not any(x) for x in (pool,m0,m1,v0,v1,creator)):return None
        if RAW_SOL not in (m0,m1) or len({pool,m0,m1,v0,v1})!=5:return None
        i=0 if m0==RAW_SOL else 1
        return {"pool":p.b58(pool),"baseMint":p.b58((m0,m1)[1-i]),
                "solVault":p.b58((v0,v1)[i]),"baseVault":p.b58((v0,v1)[1-i]),
                "creatorOrPayer":p.b58(creator)}
    except (IndexError,ValueError,TypeError,AttributeError):return None

def parse_new_strict(raw):
    d=p.parse(raw)
    if 4 not in d:return []
    update=p.parse(p.one(d,4));info=p.parse(p.one(update,1))
    sig=p.one(info,1);slot=p.one(update,2,0)
    if not isinstance(sig,bytes) or len(sig)!=64 or not any(sig) or not isinstance(slot,int) or slot<=0:return []
    if p.one(info,2,0) or 4 not in info or 3 not in info:return []
    meta=p.parse(p.one(info,4))
    if 1 in meta:return []
    msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    if not keys or any(not isinstance(k,bytes) or len(k)!=32 for k in keys):return []
    ixs=list(msg.get(4,[]))
    for group in meta.get(5,[]):ixs+=p.parse(group).get(2,[])
    ret=[];seen=set()
    for ix in ixs:
        e=valid_ix(ix,keys)
        if not e or e["pool"] in seen:continue
        seen.add(e["pool"])
        e.update({"slot":slot,"signature":p.b58(sig),
                  "seenAtUnixMs":round(time.time()*1000),
                  "observedCommitment":"processed","program":CPMM,
                  "schema":"raydium_cp_swap.initialize"})
        ret.append(e)
    return ret

def parse_new(raw):
    """Public offline decoder API: malformed frames fail closed."""
    try:return parse_new_strict(raw)
    except (ValueError,TypeError,IndexError,AttributeError):return []

def evidence_status(transaction_updates,observed):
    if observed>0 and transaction_updates>0:return "PROCESSED_INITIALIZATION_OBSERVED"
    if transaction_updates>0:return "TRANSACTION_STREAM_ONLY"
    return "NO_TRANSACTION_STREAM_EVIDENCE"

def offline():
    assert len(RAW_SOL)==32
    assert len(RAW_CPMM)==32
    assert INIT.hex()=="afaf6d1f0d989bed"
    # Synthetic initialize instruction with an actual SOL mint and matching
    # pool-vault account indices exercises the production event decoder.
    raw_keys=[bytes([70+i])*32 for i in range(13)]
    raw_keys[0]=RAW_CPMM;raw_keys[6]=RAW_SOL
    ix=p.field(1,0)+p.field(2,bytes(range(1,13)))+p.field(3,INIT)
    event=valid_ix(ix,raw_keys)
    assert event and event["pool"]==p.b58(raw_keys[4])
    assert event["baseMint"]==p.b58(raw_keys[5])
    assert event["solVault"]==p.b58(raw_keys[12])
    assert valid_ix(p.field(1,0)+p.field(2,bytes(range(1,13)))+p.field(3,b"not_init"),raw_keys) is None
    print("CPMM_SIGNAL_DECODER_SELFTEST_PASS",flush=True)
async def main():
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST" or os.environ.get("DRY_RUN")!="true":
        raise SystemExit("READ_ONLY_MODE_REQUIRED")
    offline()
    started=time.monotonic();max_seconds=min(115,max(3,int(os.environ.get("MAX_SIGNAL_SECONDS","115"))))
    seen=set();fail=0;received=0;transactions=0;controls=0;malformed=0;duplicates=0;grpc_codes={}
    while time.monotonic()-started<max_seconds and fail<3 and len(seen)<14:
        async with grpc.aio.secure_channel(p.HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as channel:
            call=channel.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                metadata=(("x-token",os.environ["PUBLICNODE_TOKEN"]),),
                timeout=max(1,max_seconds-(time.monotonic()-started)))
            try:
                await call.write(p.sub(CPMM))
                async for raw in call:
                    received+=1
                    if time.monotonic()-started>=max_seconds or len(seen)>=14:break
                    try:
                        d=p.parse(raw)
                        if 6 in d:
                            controls+=1
                            await call.write(p.field(9,p.field(1,1)));continue
                        if 4 not in d:
                            controls+=1;continue
                        events=parse_new_strict(raw)
                    except (ValueError,TypeError,IndexError,AttributeError):
                        malformed+=1;continue
                    transactions+=1
                    for event in events:
                        if event["pool"] in seen:
                            duplicates+=1;continue
                        seen.add(event["pool"]);evt(event)
                        if len(seen)>=14:break
            except grpc.aio.AioRpcError as exc:
                code=exc.code().name
                if code!="DEADLINE_EXCEEDED" or time.monotonic()-started<max_seconds-.1:
                    fail+=1;grpc_codes[code]=grpc_codes.get(code,0)+1
                else:break
            finally:call.cancel()
        if time.monotonic()-started<max_seconds:await asyncio.sleep(.25)
    summary={"observed":len(seen),"receivedStreamUpdates":received,
             "transactionUpdates":transactions,"controlUpdates":controls,
             "malformedUpdates":malformed,"duplicatePools":duplicates,
             "grpcErrors":fail,"grpcErrorCodes":grpc_codes,
             "seconds":round(time.monotonic()-started,3),
             "evidenceStatus":evidence_status(transactions,len(seen)),
             "finalizedGroundTruthVerified":False,"broadcasts":0}
    print("CPMM_SIGNAL_COLLECTION_END="+json.dumps(summary),flush=True)
    if transactions==0:raise SystemExit("CPMM_STREAM_NOT_PROVEN_NO_TRANSACTION_UPDATES")
if __name__=="__main__":
    import sys
    if "--self-test" in sys.argv:offline()
    else:asyncio.run(main())

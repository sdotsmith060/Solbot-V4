"""Read-only sample collector for mainnet Pump QA; no signing or submission."""
import asyncio, grpc, time, os, json, hashlib, sys
from collections import defaultdict, Counter
TOKEN=os.environ.get("PUBLICNODE_TOKEN","")
if not TOKEN or not TOKEN.isalnum():raise SystemExit("PUBLICNODE_TOKEN missing or malformed")
HOST="solana-yellowstone-grpc.publicnode.com:443"
PROGRAM="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
SOL="So11111111111111111111111111111111111111112"
alphabet="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def b58(raw):
    n=int.from_bytes(raw,"big"); s=""
    while n:
        n,r=divmod(n,58); s=alphabet[r]+s
    return "1"*(len(raw)-len(raw.lstrip(b"\0")))+s
def var(n):
    out=bytearray()
    while n>=128:
        out.append((n&127)|128); n>>=7
    out.append(n); return bytes(out)
def rv(b,i):
    n=0
    for shift in range(0,70,7):
        if i>=len(b): raise ValueError("truncated protobuf")
        v=b[i]; i+=1; n|=(v&127)<<shift
        if v<128:return n,i
    raise ValueError("invalid varint")
def field(n,v):
    if isinstance(v,int):return var(n<<3)+var(v)
    if isinstance(v,str):v=v.encode()
    return var(n<<3|2)+var(len(v))+v
def parse(b):
    d=defaultdict(list); i=0
    while i<len(b):
        tag,i=rv(b,i); n,w=tag>>3,tag&7
        if not n:raise ValueError("invalid field")
        if w==0:v,i=rv(b,i)
        elif w==2:
            l,i=rv(b,i)
            if i+l>len(b):raise ValueError("truncated bytes")
            v=b[i:i+l]; i+=l
        elif w in (1,5):
            l=8 if w==1 else 4
            if i+l>len(b):raise ValueError("truncated fixed")
            v=b[i:i+l]; i+=l
        else:raise ValueError("unknown wire type")
        d[n].append(v)
    return d
def one(d,n,default=b""):return d.get(n,[default])[0]
def disc(n):return hashlib.sha256(("global:"+n).encode()).digest()[:8]
def sub(p):return field(3,field(1,"venue")+field(2,field(1,0)+field(2,0)+field(3,p)))+field(6,0)

# Restrict the sample to documented create_v2 and buy_v2 account layouts.
def extract(raw):
    update=parse(raw)
    if 6 in update:return "ping"
    if 4 not in update:return []
    u=parse(one(update,4)); info=parse(one(u,1)); sig=one(info,1)
    if len(sig)!=64 or one(info,2,0) or 4 not in info:return []
    meta=parse(one(info,4))
    if 1 in meta:return []
    msg=parse(one(parse(one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    signer_count=one(parse(one(msg,1)),1,0)
    ix=list(msg.get(4,[]))
    for g in meta.get(5,[]):ix.extend(parse(g).get(2,[]))
    out=[]
    for x in ix:
        a=parse(x); p=one(a,1,0)
        if p>=len(keys) or b58(keys[p])!=PROGRAM:continue
        data=one(a,3); accounts=list(one(a,2))
        tag=data[:8]
        if tag==disc("create_v2"):
            kind="launch"; mint_index=0; user_index=5
            if len(accounts)<16:continue
            if len(accounts)>16 and (accounts[16]>=len(keys) or b58(keys[accounts[16]])!=SOL):continue
        elif tag==disc("buy_v2") or tag==disc("buy_exact_quote_in_v2"):
            kind="buy";mint_index=1;user_index=13
            if len(accounts)<27 or accounts[2]>=len(keys) or b58(keys[accounts[2]])!=SOL:continue
        else:continue
        m=accounts[mint_index];w=accounts[user_index]
        if m>=len(keys) or w>=signer_count or w>=len(keys):continue
        out.append({"kind":kind,"mint":b58(keys[m]),"wallet":b58(keys[w]),"signature":b58(sig),"slot":one(u,2,0)})
    return out
async def main():
    limit=int(os.environ.get("QA_SAMPLE_LIMIT","4"))
    if not 1<=limit<=24:raise ValueError("sample limit outside 1..24")
    duration=int(os.environ.get("QA_SAMPLE_DURATION","120"))
    if not 30<=duration<=240:raise ValueError("duration outside 30..240")
    spacing=float(os.environ.get("QA_SAMPLE_SPACING","0"))
    if not 0<=spacing<=10:raise ValueError("sample spacing outside 0..10")
    last_emitted=-1e9
    seen=set(); buyers=Counter(); watched=set(); counts=Counter(); chosen_mints=set()
    started=time.monotonic()
    async with grpc.aio.secure_channel(HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
        call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",TOKEN),),timeout=duration)
        await call.write(sub(PROGRAM))
        try:
            async for raw in call:
                t=time.monotonic_ns(); wall=time.time_ns()
                try:events=extract(raw)
                except Exception:counts["decode_error"]+=1;continue
                if events=="ping":
                    await call.write(field(9,field(1,1)));continue
                for e in events:
                    key=(e["signature"],e["kind"],e["mint"])
                    if key in seen:continue
                    seen.add(key)
                    if e["kind"]=="buy" and time.monotonic()-started<12:
                        buyers[e["wallet"]]+=1
                        continue
                    if time.monotonic()-started>=12 and not watched:
                        watched.update(w for w,_ in buyers.most_common(30))
                    if e["kind"]=="buy" and e["wallet"] not in watched:continue
                    if counts[e["kind"]]>=limit or e["mint"] in chosen_mints:continue
                    if time.monotonic()-last_emitted<spacing:
                        counts["spacing_excluded_"+e["kind"]]+=1
                        continue
                    last_emitted=time.monotonic()
                    counts[e["kind"]]+=1;chosen_mints.add(e["mint"])
                    e.update({"arrival_wall_ms":wall/1e6,"decode_ms":(time.monotonic_ns()-t)/1e6})
                    print(json.dumps(e),flush=True)
                if counts["launch"]>=limit and counts["buy"]>=limit:break
        except grpc.aio.AioRpcError as exc:
            if exc.code()!=grpc.StatusCode.DEADLINE_EXCEEDED:raise
        finally:call.cancel()
    print(json.dumps({"kind":"collector_summary","counts":dict(counts),"watched_wallets":len(watched)}),flush=True)
if __name__=="__main__":asyncio.run(main())

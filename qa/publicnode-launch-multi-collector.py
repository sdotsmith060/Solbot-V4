"""Read-only sample collector for mainnet Pump QA; no signing or submission."""
import asyncio, grpc, time, os, json, hashlib, sys, base64, threading
from functools import lru_cache
from collections import OrderedDict
from collections import defaultdict, Counter
TOKEN=os.environ.get("PUBLICNODE_TOKEN","")
if not TOKEN or not TOKEN.isalnum():raise SystemExit("PUBLICNODE_TOKEN missing or malformed")
HOST="solana-yellowstone-grpc.publicnode.com:443"
PROGRAM="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
SOL="So11111111111111111111111111111111111111112"
TOKEN_PROGRAMS={"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA","TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"}
alphabet="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def b58(raw):
    n=int.from_bytes(raw,"big"); s=""
    while n:
        n,r=divmod(n,58); s=alphabet[r]+s
    return "1"*(len(raw)-len(raw.lstrip(b"\0")))+s
@lru_cache(maxsize=32768)
def pubkey_text(raw):return b58(raw)
def b58decode(s):
    n=0
    for ch in s:n=n*58+alphabet.index(ch)
    return b"\0"*(len(s)-len(s.lstrip("1")))+n.to_bytes((n.bit_length()+7)//8,"big")
PROGRAM_RAW=b58decode(PROGRAM);SOL_RAW=b58decode(SOL)
class Watermark:
    def __init__(self):self.latest=None;self.behind=0
    def update(self,slot,wall_ms):
        if isinstance(slot,int) and slot>0 and isinstance(wall_ms,(int,float)):
            self.latest=(slot,wall_ms)
    def observe(self,slot,wall_ms):
        w=self.latest
        if not w or not 0<=wall_ms-w[1]<=6500:
            self.behind=0;return None,False
        lag=w[0]-slot
        self.behind=self.behind+1 if lag>12 else 0
        return lag,lag>24 or self.behind>=3
    def reset(self):self.behind=0
def update_watermark(watermark):
    for line in sys.stdin:
        try:
            m=json.loads(line)
            if m.get("kind")=="rpc_watermark":watermark.update(m["slot"],m["wall_ms"])
        except (ValueError,TypeError,KeyError,AttributeError):continue
def created_at_ms(update):
    try:
        stamp=parse(one(update,11))
        sec=one(stamp,1,0);ns=one(stamp,2,0)
        return sec*1000+ns/1e6 if sec>0 and 0<=ns<1_000_000_000 else None
    except (ValueError,TypeError):return None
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
CREATE_V2=disc("create_v2");BUY_V2=disc("buy_v2");BUY_EXACT_V2=disc("buy_exact_quote_in_v2")
def sub(p):return field(3,field(1,"venue")+field(2,field(1,0)+field(2,0)+field(3,p)))+field(6,0)

# A successful source transaction supplies the token program and decimals
# through its actual post-token balance at the bonding curve's base ATA.
# Missing evidence must NOT filter out benchmark samples.
def mint_proof(meta,keys,m,c,program_index,curve_ata_index):
    try:
        if any(i>=len(keys) for i in (m,c,program_index,curve_ata_index)):return None
        mint=b58(keys[m]);curve=b58(keys[c]);program=b58(keys[program_index]);ata=b58(keys[curve_ata_index])
        if program not in TOKEN_PROGRAMS:return None
        matches=[]
        for raw in meta.get(8,[]):
            b=parse(raw)
            if one(b,1,0)!=curve_ata_index:continue
            if one(b,2).decode()!=mint or one(b,4).decode()!=curve or one(b,5).decode()!=program:continue
            amt=parse(one(b,3));dec=one(amt,2,0);amount=one(amt,3).decode()
            if not isinstance(dec,int) or not 0<=dec<=18 or not amount.isdecimal():continue
            matches.append({"mint":mint,"curve":curve,"program":program,"decimals":dec,"curve_ata":ata,"account_index":curve_ata_index,"balance_amount":amount})
        return matches[0] if len(matches)==1 else None
    except (ValueError,TypeError,UnicodeError,IndexError,AttributeError):return None

# Restrict the sample to documented create_v2 and buy_v2 account layouts.
def extract(raw,include_proof=True,update=None):
    if update is None:update=parse(raw)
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
        if p>=len(keys) or keys[p]!=PROGRAM_RAW:continue
        data=one(a,3); accounts=list(one(a,2))
        tag=data[:8]
        if tag==CREATE_V2:
            kind="launch"; mint_index=0; user_index=5; curve_index=2;token_index=7;ata_index=3
            if len(accounts)<16:continue
            if len(accounts)>16 and (accounts[16]>=len(keys) or keys[accounts[16]]!=SOL_RAW):continue
        elif tag==BUY_V2 or tag==BUY_EXACT_V2:
            kind="buy";mint_index=1;user_index=13;curve_index=10;token_index=3;ata_index=11
            if len(accounts)<27 or accounts[2]>=len(keys) or keys[accounts[2]]!=SOL_RAW:continue
        else:continue
        m=accounts[mint_index];w=accounts[user_index];c=accounts[curve_index]
        if m>=len(keys) or w>=signer_count or w>=len(keys) or c>=len(keys):continue
        e={"kind":kind,"mint":pubkey_text(keys[m]),"wallet":pubkey_text(keys[w]),"signature":b58(sig),"slot":one(u,2,0),"curve":pubkey_text(keys[c]),"bank_id":one(u,3,None)}
        args=(meta,keys,m,c,accounts[token_index],accounts[ata_index])
        if include_proof:e["mint_proof"]=mint_proof(*args)
        else:e["_proof_args"]=args
        out.append(e)
    return out

# Read-only observed Pump bonding-curve trade events, not a ranking claim.
TRADE_LAYOUT={}
for name in ("buy","buy_exact_sol_in","sell"):
    TRADE_LAYOUT[disc(name)]=(name,2,3)
for name in ("buy_v2","buy_exact_quote_in_v2","sell_v2"):
    TRADE_LAYOUT[disc(name)]=(name,1,10)
for name in ("buy_v3","buy_exact_quote_in_v3","sell_v3"):
    TRADE_LAYOUT[disc(name)]=(name,1,5)

def tracked_trades(update,tracking,wall_ms):
    if not tracking or 4 not in update:return []
    u=parse(one(update,4));info=parse(one(u,1));sig=one(info,1)
    if len(sig)!=64 or one(info,2,0) or 4 not in info:return []
    meta=parse(one(info,4))
    if 1 in meta:return []
    msg=parse(one(parse(one(info,3)),2))
    keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
    if not any(k in tracking for k in keys):return []
    ix=list(msg.get(4,[]))
    for g in meta.get(5,[]):ix.extend(parse(g).get(2,[]))
    result=[]
    for x in ix:
        a=parse(x);p=one(a,1,0)
        if p>=len(keys) or keys[p]!=PROGRAM_RAW:continue
        layout=TRADE_LAYOUT.get(one(a,3)[:8]);ac=list(one(a,2))
        if not layout:continue
        name,mi,ci=layout
        if max(mi,ci)>=len(ac) or max(ac[mi],ac[ci])>=len(keys):continue
        raw=keys[ac[mi]];t=tracking.get(raw)
        if not t or keys[ac[ci]]!=t["curve_raw"] or not -5<=wall_ms-t["wall_ms"]<=125000:continue
        result.append({"kind":"observed_trade","mint":t["mint"],"signature":b58(sig),"slot":one(u,2,0),"transaction_index":one(info,5,None),"trade":name,"observed_wall_ms":wall_ms,"same_launch_transaction":b58(sig)==t["signature"]})
    return result

# Account filter: Pump owner + Anchor BondingCurve discriminator.
# Only transaction-associated updates; never rely on startup state or unmatched writes.
CURVE_TAG=hashlib.sha256(b"account:BondingCurve").digest()[:8]
def account_sub():
    memcmp=field(2,CURVE_TAG)
    filt=field(3,PROGRAM)+field(4,field(1,memcmp))+field(5,1)
    return field(1,field(1,"curves")+field(2,filt))
def get_curve(update,t):
    u=parse(one(update,2)); a=parse(one(u,1))
    key=one(a,1); owner=one(a,3); sig=one(a,8); data=one(a,6)
    if len(key)!=32 or len(owner)!=32 or len(sig)!=64 or one(u,3,0):return None
    if owner!=PROGRAM_RAW or not data.startswith(CURVE_TAG):return None
    return {"curve":pubkey_text(key),"owner":PROGRAM,"signature":b58(sig),"slot":one(u,2,0),
            "bank_id":one(u,4,None),"write_version":one(a,7,0),"lamports":one(a,2,0),
            "executable":bool(one(a,4,0)),"data_b64":base64.b64encode(data).decode(),
            "arrival_wall_ms":t/1e6}
class CohortSpacing:
    """Separate sample cadence for launch and purchase cohorts."""
    def __init__(self,seconds):
        self.seconds=seconds;self.last={}
    def take(self,kind,now):
        if now-self.last.get(kind,-1e9)<self.seconds:return False
        self.last[kind]=now
        return True

def newer_same_bank(exact,newest):
    """Only a strictly later write to the same curve in the same known bank."""
    return bool(exact and newest and exact["curve"]==newest["curve"]
        and exact["slot"]==newest["slot"] and exact["bank_id"] is not None
        and newest["bank_id"]==exact["bank_id"]
        and exact["stream_epoch"]==newest["stream_epoch"]
        and newest["signature"]!=exact["signature"]
        and newest["write_version"]>exact["write_version"])

async def main():
    limit=int(os.environ.get("QA_SAMPLE_LIMIT","50"));duration=int(os.environ.get("QA_COLLECTION_SECONDS","480"));spacing=3.0;wait_ns=100_000_000
    if (limit,duration)!=(50,360):raise SystemExit("Invalid two-session acceptance sample policy")
    seen=set(); buyers=Counter(); watched=set(); counts=Counter(); chosen=set();tracking={};curve_tracking={};last_pick=None;seen_trades=set()
    watermark=Watermark();threading.Thread(target=update_watermark,args=(watermark,),daemon=True).start()
    writes=OrderedDict();latest=OrderedDict();pending={};cadence=CohortSpacing(spacing);started=time.monotonic();epoch=0
    def key(e):return (e["signature"],e["curve"],e["slot"])
    def emit(e,a):
        if a and e["bank_id"] is not None and a["bank_id"] is not None and e["bank_id"]!=a["bank_id"]:
            counts["bank_mismatch"]+=1;a=None
        if a:
            newest=latest.get(a["curve"])
            # Keep the exact signal evidence. A newer same-bank state is a
            # separate candidate, never a replacement for source causality.
            e["stream_superseded"]=not newest or key(newest)!=key(a) or newest["write_version"]!=a["write_version"]
            if e["stream_superseded"]:
                counts["superseded_curve"]+=1
                if newest:
                    e["latest_curve_meta"]={k:newest[k] for k in ("slot","bank_id","signature","write_version","stream_epoch","arrival_wall_ms")}
                    if newer_same_bank(a,newest):
                        e["stream_newer_curve"]=newest
                        counts["superseded_same_bank_candidate"]+=1
            e["curve_delta_ms"]=a["arrival_wall_ms"]-e["arrival_wall_ms"]
            counts["matched_"+e["kind"]]+=1
        else:counts["missing_"+e["kind"]]+=1
        e["stream_curve"]=a
        e["stream_epoch"]=epoch
        if e.get("mint_proof"):counts["mint_proof_"+e["kind"]]+=1
        print(json.dumps(e),flush=True)
    def flush(now,all_pending=False):
        for k,(e,deadline) in list(pending.items()):
            if all_pending or now>=deadline:
                pending.pop(k);emit(e,None)
    # Reconnect only transient stream failures; retain the sample counts, dedup,
    # watchlist and deadline. Old pending events are emitted once, without
    # claiming replay or coverage during any disconnect.
    discovery_deadline=started+duration;deadline=discovery_deadline+125
    transient={"UNAVAILABLE","DEADLINE_EXCEEDED","INTERNAL","RESOURCE_EXHAUSTED","CANCELLED","UNKNOWN","EOF","STALE_STREAM"}
    max_reconnects=8
    def complete():return counts["launch"]>=limit and not pending
    def observation_done():
        return (complete() or time.monotonic()>=discovery_deadline) and not pending and (last_pick is None or time.monotonic()>=last_pick+125)
    while not observation_done() and time.monotonic()<deadline:
        failure=None
        epoch+=1;writes.clear();latest.clear();watermark.reset()
        async with grpc.aio.secure_channel(HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
            call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",TOKEN),),timeout=max(0.01,deadline-time.monotonic()))
            try:
                await call.write(sub(PROGRAM)+account_sub())
                async for raw in call:
                    t=time.monotonic_ns();wall=time.time_ns();flush(t)
                    try:
                        u=parse(raw)
                        if 6 in u:
                            await call.write(field(9,field(1,1)));continue
                        if 2 in u:
                            counts["account_updates"]+=1
                            a=get_curve(u,wall)
                            if a:
                                counts["curve_updates"]+=1
                                a["stream_epoch"]=epoch
                                k=key(a);old=writes.get(k)
                                newest=latest.get(a["curve"])
                                if not newest or (a["slot"],a["write_version"])>=(newest["slot"],newest["write_version"]):
                                    latest[a["curve"]]=a;latest.move_to_end(a["curve"])
                                while len(latest)>12000:latest.popitem(last=False)
                                if not old or a["write_version"]>=old["write_version"]:
                                    writes[k]=a;writes.move_to_end(k)
                                while len(writes)>12000:writes.popitem(last=False)
                                if k in pending:
                                    e,_=pending.pop(k);emit(e,writes[k])
                                track=curve_tracking.get(a["curve"])
                                if track and 0<=wall/1e6-track["wall_ms"]<=125000:
                                    print(json.dumps({"kind":"observed_curve","mint":track["mint"],"account":a}),flush=True)
                                    counts["tracked_curve_updates"]+=1
                            continue
                        if 4 not in u:continue
                        counts["transaction_updates"]+=1
                        tx_update=parse(one(u,4));feed_slot=one(tx_update,2,0)
                        lag,reconnect=watermark.observe(feed_slot,wall/1e6)
                        if lag is not None and lag>12:
                            counts["lagged_tx_updates"]+=1
                            counts["max_watermark_lag_slots"]=max(counts["max_watermark_lag_slots"],lag)
                        events=extract(raw,include_proof=False,update=u)
                        for e in events:
                            if e["kind"]!="launch":continue
                            k=key(e)
                            if k in seen:continue
                            seen.add(k)
                            if e["kind"]=="buy" and time.monotonic()-started<12:
                                buyers[e["wallet"]]+=1;continue
                            if time.monotonic()-started>=12 and not watched:
                                watched.update(w for w,_ in buyers.most_common(30))
                            if e["kind"]=="buy" and e["wallet"] not in watched:continue
                            if counts[e["kind"]]>=limit or e["mint"] in chosen or time.monotonic()>=discovery_deadline:continue
                            if not cadence.take(e["kind"],time.monotonic()):
                                counts["spacing_excluded_"+e["kind"]]+=1;continue
                            counts[e["kind"]]+=1;chosen.add(e["mint"]);last_pick=time.monotonic()
                            track={"mint":e["mint"],"curve_raw":b58decode(e["curve"]),"wall_ms":wall/1e6,"signature":e["signature"]}
                            tracking[b58decode(e["mint"])]=track;curve_tracking[e["curve"]]=track
                            e["mint_proof"]=mint_proof(*e.pop("_proof_args"))
                            e.update({"arrival_wall_ms":wall/1e6,"stream_created_ms":created_at_ms(u),"watermark_lag_slots":lag,"decode_ms":(time.monotonic_ns()-t)/1e6})
                            if k in writes:emit(e,writes[k])
                            else:pending[k]=(e,t+wait_ns)
                        for t_event in tracked_trades(u,tracking,wall/1e6):
                            tk=(t_event["mint"],t_event["signature"],t_event["trade"])
                            if tk in seen_trades:continue
                            seen_trades.add(tk)
                            print(json.dumps(t_event),flush=True);counts["tracked_trades"]+=1
                        if observation_done():break
                        if reconnect:
                            failure="STALE_STREAM";counts["freshness_reconnects"]+=1;break
                    except grpc.aio.AioRpcError:raise
                    except Exception:counts["decode_error"]+=1
                if not observation_done() and failure is None:failure="EOF"
            except grpc.aio.AioRpcError as exc:
                failure=exc.code().name
            finally:
                flush(time.monotonic_ns(),True);call.cancel()
        if observation_done():break
        if failure is not None:counts["grpc_"+failure]+=1
        if failure not in transient or counts["reconnects"]>=max_reconnects or time.monotonic()>=deadline:break
        counts["reconnects"]+=1
        await asyncio.sleep(min(0.25*2**(counts["reconnects"]-1),4.0,max(0,deadline-time.monotonic())))
    print(json.dumps({"kind":"collector_summary","counts":dict(counts),"watched_wallets":len(watched),"curve_wait_budget_ms":100,"completed":complete(),"observation_tail_complete":observation_done(),"deadline_seconds":duration,"tail_seconds":125}),flush=True)
if __name__=="__main__":asyncio.run(main())

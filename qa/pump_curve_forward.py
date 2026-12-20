#!/usr/bin/env python3
"""Pump.fun real-time BONDING CURVE forward research, READ ONLY.

No keypairs, transaction building or broadcasting. Real stream events are
recorded in arrival order and evaluated only on later observed curve states.
Progress uses published STANDARD SOL-curve initial real token reserves.
Fee/slippage estimates are hypothetical: never characterize marks as fills.
"""
import asyncio
import base64
from collections import defaultdict, Counter, deque
import hashlib
import json
import os
import runpy
import struct
import sys
import time

# Import the already-validated protobuf and Yellowstone helpers from the
# existing Solbot pump mainnet research collector without running its main.
# The reused collector validates its stream token at import time. Unit tests
# never open a network connection, so a dummy value is safe there only.
if "--self-test" in sys.argv:
    os.environ.setdefault("PUBLICNODE_TOKEN","SELFTEST")
source = runpy.run_path("qa/pump-profit-collector.py")
for sym in ("parse","one","sub","account_sub","get_curve","b58","b58decode","field","disc","PROGRAM_RAW"):
    globals()[sym] = source[sym]

import grpc

STANDARD_REAL_TOKENS = 793_100_000_000_000
STANDARD_TOTAL = 1_000_000_000_000_000
SOL_RAW = b58decode("So11111111111111111111111111111111111111112")
BUY_BPS = 125
SELL_BPS = 125
FIXED_LAMPORTS = 50_000
SPEND_LAMPORTS = 10_000_000
WINDOW_SECONDS = 30.0
AFTER_SECONDS = (15, 60, 180)
BANDS = (30, 50, 70, 90)
ALPH = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
LAYOUT = {}
for kind in ("buy_v2","buy_exact_quote_in_v2","sell_v2"):
    LAYOUT[disc(kind)] = (kind,1,10)
for kind in ("buy_v3","buy_exact_quote_in_v3","sell_v3"):
    LAYOUT[disc(kind)] = (kind,1,5)
for kind in ("buy","sell"):
    LAYOUT[disc(kind)] = (kind,2,3)

def curve_state(b64):
    try:
        raw = base64.b64decode(b64,validate=True)
        if len(raw) < 115 or raw[:8] != source["CURVE_TAG"]:
            return None
        vt, vs, rt, rs, supply = struct.unpack_from("<QQQQQ",raw,8)
        complete = raw[48] != 0
        mayhem = raw[81] == 1
        cashback = raw[82] == 1
        quote_mint = raw[83:115]
        if supply != STANDARD_TOTAL or rt > STANDARD_REAL_TOKENS or vt<=0 or vs<=0:
            return None
        if mayhem or cashback or any(quote_mint):
            return {"exclude": "mayhem" if mayhem else "cashback" if cashback else "custom_quote"}
        progress = 100*(1-rt/STANDARD_REAL_TOKENS)
        return {"progress":round(progress,5),"vt":vt,"vs":vs,"rt":rt,"rs":rs,
                "complete":complete or rt==0,"creator":b58(raw[49:81])}
    except (ValueError,TypeError,struct.error,IndexError):
        return None

def estimate_tokens(s):
    available = SPEND_LAMPORTS*(10000-BUY_BPS)//10000
    return s["vt"]*available//(s["vs"]+available)

def sale_proceeds(s,tokens):
    if s["complete"]:
        return None
    gross=s["vs"]*tokens//(s["vt"]+tokens)
    return gross*(10000-SELL_BPS)//10000

def evaluate(entry, mark):
    tokens=estimate_tokens(entry)
    proceeds=sale_proceeds(mark,tokens)
    return round((proceeds-SPEND_LAMPORTS-FIXED_LAMPORTS)/1e9,8) if proceeds is not None else None

def trade_events(raw):
    """Signer's first key is a buyer/seller proxy; do not call it independent."""
    try:
        update=parse(raw) if isinstance(raw,(bytes,bytearray)) else raw
        u=parse(one(update,4)); info=parse(one(u,1))
        if one(info,2,0) or 4 not in info:return []
        sig=one(info,1)
        if len(sig)!=64:return []
        meta=parse(one(info,4))
        if 1 in meta:return []
        msg=parse(one(parse(one(info,3)),2))
        keys=msg.get(2,[])+meta.get(12,[])+meta.get(13,[])
        signers=one(parse(one(msg,1)),1,0)
        if not signers or not keys:return []
        # Anchor CPI buys and sells may appear as inner instructions.
        ins=list(msg.get(4,[]))
        for group in meta.get(5,[]):ins.extend(parse(group).get(2,[]))
        out=[]
        for ix in ins:
            p=parse(ix);pid=one(p,1,0)
            if pid>=len(keys) or keys[pid]!=PROGRAM_RAW:continue
            layout=LAYOUT.get(one(p,3)[:8])
            if not layout:continue
            kind,mi,ci=layout; ac=list(one(p,2))
            if max(mi,ci)>=len(ac) or max(ac[mi],ac[ci])>=len(keys):continue
            mint=b58(keys[ac[mi]]);curve=b58(keys[ac[ci]])
            out.append((mint,curve,"buy" if "buy" in kind else "sell",b58(keys[0]),b58(sig)))
        return out
    except (ValueError,IndexError,struct.error,KeyError,AttributeError):
        return []

class Study:
    def __init__(self,max_curves):
        self.max_curves=max_curves
        self.tracked={}
        self.mints={}
        self.metrics=Counter()
        self.signals={}
        self.rows=[]
        self.seen_tx=set()
        self.checkpoints=[]
        self.locked=0

    def track(self,mint,curve,at):
        # Track pools discovered via real successful trade txs; no lookahead.
        if curve in self.tracked:return self.tracked[curve]
        if len(self.tracked)>=self.max_curves:return None
        record={"mint":mint,"curve":curve,"first_trade_wall":at,
                "trades":deque(maxlen=500),"states":deque(maxlen=2000),"bands":set()}
        self.tracked[curve]=record
        self.mints[mint]=curve
        self.metrics["tracked_curves"]+=1
        return record

    def on_trade(self,tx,when):
        for mint,curve,side,wallet,signature in trade_events(tx):
            key=(signature,curve,side)
            if key in self.seen_tx:continue
            self.seen_tx.add(key)
            if len(self.seen_tx)>100000:self.seen_tx.clear()
            r=self.track(mint,curve,when)
            if not r:continue
            r["trades"].append((when,side,wallet,signature))
            self.metrics["matched_trade_events"]+=1

    def select(self,r,s,when):
        if s["complete"]:return
        while r["trades"] and when-r["trades"][0][0]>WINDOW_SECONDS:
            r["trades"].popleft()
        tx=[t for t in r["trades"] if 0 <= when-t[0] <= WINDOW_SECONDS]
        buys=[t for t in tx if t[1]=="buy" and t[2]!=s["creator"]]
        sells=[t for t in tx if t[1]=="sell"]
        unique=len({t[2] for t in buys})
        ratio=len(buys)/(len(buys)+len(sells)) if buys or sells else 0
        # First-seen baseline only; never register a signal using future states.
        for threshold in BANDS:
            if threshold in r["bands"] or not threshold<=s["progress"]<min(threshold+20,100):
                continue
            if len(buys)<5 or unique<4 or ratio<0.65:
                self.metrics["rejected_weak_buying"]+=1
                continue
            prior=[x for t,x in r["states"] if 0<=when-t<=30 and t<when-4]
            growth=s["rs"]-(prior[0]["rs"] if prior else s["rs"])
            if growth<300_000_000:
                self.metrics["rejected_no_net_sol"]+=1
                continue
            r["bands"].add(threshold)
            key=(r["curve"],threshold)
            event={"mint":r["mint"],"curve":r["curve"],"signal_wall":when,
                   "band":threshold,"progress":s["progress"],"prior_sol_delta":growth/1e9,
                   "buy_events_30s":len(buys),"sell_events_30s":len(sells),
                   "distinct_buy_signers_proxy":unique,
                   "buy_count_ratio":round(ratio,4),
                   "entry":None,"entry_wall":None,"marks":{},"status":"AWAITING_FUTURE_UPDATE"}
            self.signals[key]=event
            self.metrics["signals"]+=1
            print("PUMP_SIGNAL="+json.dumps({k:v for k,v in event.items() if k not in ("marks","entry")}),flush=True)

    def on_state(self,curve,raw,when):
        r=self.tracked.get(curve)
        if not r:return
        s=curve_state(raw)
        if s is None:
            self.metrics["unparsed_state"]+=1;return
        if s.get("exclude"):
            self.metrics["excluded_"+s["exclude"]]+=1
            # Stop tracking bad modes in this analysis.
            del self.tracked[curve]
            return
        # Record first state, and later states for prospective entry and exit.
        prev=r["states"][-1] if r["states"] else None
        r["states"].append((when,s))
        self.metrics["observed_curve_states"]+=1
        if prev and s["rt"]>prev[1]["rt"] and not s["complete"]:
            self.metrics["reversal_sell_states"]+=1

        for k,e in list(self.signals.items()):
            if e["curve"]!=curve:continue
            if e["entry"] is None and when>e["signal_wall"]+.01:
                if when-e["signal_wall"]>20 or s["complete"]:
                    e["status"]="NO_ENTRY_OR_GRADUATED"
                else:
                    e["entry"]=s.copy();e["entry_wall"]=when
                    e["status"]="ENTRY_MARK_NOT_FILL"
                continue
            if e["entry"] is None:continue
            for seconds in AFTER_SECONDS:
                label=str(seconds)+"s"
                if label not in e["marks"] and when>=e["entry_wall"]+seconds:
                    age=when-e["entry_wall"]-seconds
                    if age<=30:
                        e["marks"][label]={"elapsed":round(when-e["entry_wall"],3),
                            "progress":s["progress"],"complete":s["complete"],
                            "net_sol":evaluate(e["entry"],s)}
                    else:
                        e["marks"][label]={"status":"STALE_MARK"}
            if s["complete"] and not e.get("graduated"):
                e["graduated"]=True
        self.select(r,s,when)

    def finish(self):
        groups={}
        for band in BANDS:
            selected=[x for x in self.signals.values() if x["band"]==band]
            for seconds in AFTER_SECONDS:
                label=str(seconds)+"s"
                outcomes=[x["marks"].get(label,{}).get("net_sol") for x in selected]
                vals=[v for v in outcomes if v is not None]
                missing=len(selected)-len(vals)
                groups[(band,seconds)]={"band":band,"horizon":label,
                    "signals":len(selected),"valued":len(vals),"missing":missing,
                    "wins":sum(v>0 for v in vals),
                    "losses":sum(v<=0 for v in vals),
                    "mean_net_sol":round(sum(vals)/len(vals),9) if vals else None,
                    "sum_net_sol":round(sum(vals),9) if vals else None,
                    "full_principal_loss_sensitivity_sol":round(sum(vals)-missing*.01,9)}
        report={"read_only":True,"broadcasts":0,"principal_sol":SPEND_LAMPORTS/1e9,
             "roundtrip_protocol_bps":BUY_BPS+SELL_BPS,"fixed_roundtrip_fee_lamports":FIXED_LAMPORTS,
             "price_math":"virtual reserve constant product; hypothetical entry at next observed state",
             "warnings":["Not actual executable swap quotes or realized P&L",
                         "Selection is from streamed active trades, not all launched coins",
                         "Signer proxies do not establish independently funded wallets",
                         "Curve completion cannot be sold on curve; such results are missing",
                         "Missing exit marks must not be dropped in investment decisions",
                         "Unknown future slippage and fee structure; results optimistic",
                         "One bounded run cannot validate positive expectancy"],
             "metrics":dict(self.metrics),"groups":list(groups.values()),
             "signals":[{k:v for k,v in e.items() if k!="entry"} for e in self.signals.values()]}
        with open("results/pump_curve_forward.json","w") as f:json.dump(report,f,indent=2)
        with open("results/pump_curve_summary.md","w") as f:
            f.write("# Pump bonding-curve prospective no-send test\n\n")
            f.write("Tracked pools: **{}**; signals: **{}**.\n\n".format(len(self.tracked),len(self.signals)))
            f.write("| Curve band | Exit | Signals | Valued | Wins | Losses | Missing | Mean SOL net on 0.01 SOL |\n")
            f.write("|---|---|---:|---:|---:|---:|---:|---:|\n")
            for row in groups.values():
                f.write("| {band}% | {horizon} | {signals} | {valued} | {wins} | {losses} | {missing} | {mean_net_sol} |\n".format(**row))
            f.write("\n**NO BROADCASTS. NO FUNDED TRADES. Quote model only; missing outcomes matter.**\n")
        print("PUMP_CURVE_FINAL="+json.dumps({"metrics":dict(self.metrics),"groups":list(groups.values()),"broadcasts":0}),flush=True)

async def stream(max_curves,duration,tail):
    token=os.environ.get("PUBLICNODE_TOKEN","")
    if not token or not token.isalnum():
        raise SystemExit("PUBLICNODE_TOKEN missing")
    study=Study(max_curves)
    start=time.monotonic()
    end=start+duration+tail
    stop_discovery=start+duration
    last_summary=0
    failures=Counter()
    while time.monotonic()<end and sum(failures.values())<9:
        try:
            async with grpc.aio.secure_channel(source["HOST"],grpc.ssl_channel_credentials(),
               options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
                call=ch.stream_stream("/geyser.Geyser/Subscribe",
                    request_serializer=lambda x:x,response_deserializer=lambda x:x)(
                        metadata=(("x-token",token),),timeout=max(.1,end-time.monotonic()))
                await call.write(sub(source["PROGRAM"])+account_sub())
                async for raw in call:
                    now=time.monotonic()
                    try:
                        obj=parse(raw)
                        if 6 in obj:
                            await call.write(field(9,field(1,1)))
                            continue
                        if 4 in obj:
                            if now<=stop_discovery:
                                study.on_trade(raw,now)
                            elif len(study.tracked):
                                # Continue observing tracked pools but do not discover new ones.
                                study.on_trade_existing(raw,now)
                        if 2 in obj:
                            a=get_curve(obj,time.time_ns())
                            if a:study.on_state(a["curve"],a["data_b64"],now)
                        if now-last_summary>=60:
                            print("PUMP_CURVE_PROGRESS="+json.dumps({
                                "tracked":len(study.tracked),"signals":len(study.signals),
                                "states":study.metrics["observed_curve_states"],
                                "elapsed":round(now-start)}),flush=True)
                            last_summary=now
                    except Exception:
                        study.metrics["decode_error"]+=1
                    if time.monotonic()>=end:break
        except grpc.aio.AioRpcError as exc:
            failures[exc.code().name]+=1
            if exc.code().name not in ("UNAVAILABLE","DEADLINE_EXCEEDED","INTERNAL","RESOURCE_EXHAUSTED","CANCELLED","UNKNOWN"):
                break
            await asyncio.sleep(min(3.0,end-time.monotonic()))
        except Exception as exc:
            failures[type(exc).__name__]+=1
            await asyncio.sleep(min(3.0,max(0,end-time.monotonic())))
    study.metrics["stream_failures"]=sum(failures.values())
    study.finish()

def on_trade_existing(self,raw,when):
    for mint,curve,side,wallet,signature in trade_events(raw):
        r=self.tracked.get(curve)
        if not r:continue
        key=(signature,curve,side)
        if key in self.seen_tx:continue
        self.seen_tx.add(key)
        r["trades"].append((when,side,wallet,signature))
        self.metrics["matched_trade_events"]+=1
Study.on_trade_existing=on_trade_existing

def self_test():
    raw=(source["CURVE_TAG"]+struct.pack("<QQQQQ",1073000000000000,30000000000,
         STANDARD_REAL_TOKENS,0,STANDARD_TOTAL)+b"\x00"+(b"\x02"*32)+
         b"\x00\x00"+b"\x00"*32)
    s=curve_state(base64.b64encode(raw).decode())
    assert s and s["progress"]==0 and not s["complete"]
    assert s["rs"]==0 and s["vt"]>0
    assert curve_state(base64.b64encode(raw[:81]+b"\x01"+raw[82:]).decode())["exclude"]=="mayhem"
    changed=bytearray(raw)
    struct.pack_into("<Q",changed,8+16,STANDARD_REAL_TOKENS//2)
    sn=curve_state(base64.b64encode(changed).decode())
    assert abs(sn["progress"]-50)<.000001
    assert estimate_tokens(s)>0
    assert evaluate(s,s)<0
    assert sale_proceeds({"complete":True},1) is None
    print("CURVE_SELF_TEST_OK",flush=True)

if __name__=="__main__":
    if "--self-test" in sys.argv:self_test()
    else:
        os.makedirs("results",exist_ok=True)
        asyncio.run(stream(int(os.environ.get("CURVE_MAX_POOLS","220")),
                           int(os.environ.get("CURVE_DISCOVERY_SECONDS","240")),
                           int(os.environ.get("CURVE_TAIL_SECONDS","190"))))

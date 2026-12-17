"""Passive account coverage experiment. No signing keys, orders, or submission."""
import asyncio, base64, hashlib, json, os, runpy, time, urllib.request
from collections import Counter, OrderedDict
from pathlib import Path
from urllib.parse import urlparse
import grpc
from solders.pubkey import Pubkey
from account_cache_policy_qa import classify
GENERATION=int(os.environ.get('QA_GENERATION','1'))
if GENERATION not in (1,2):raise SystemExit('INVALID_GENERATION')
LIMIT=25

p=runpy.run_path(str(Path(__file__).with_name("publicnode-pump-account-stream.py")))
field,parse,one,b58=p["field"],p["parse"],p["one"],p["b58"]
PROGRAM,HOST,TOKEN=p["PROGRAM"],p["HOST"],p["TOKEN"]
LEGACY="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
T22="TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
OWNER="DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs"
GENESIS="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
RPC=os.environ.get("RPC_URL_2","")
if urlparse(RPC).scheme!="https" or urlparse(RPC).hostname!="mainnet.helius-rpc.com":
    raise SystemExit("MISSING_EXISTING_READ_ONLY_RPC")
if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":
    raise SystemExit("READ_ONLY_GUARD")
allowed={"getGenesisHash","getTokenAccountsByOwner","getMultipleAccounts","getTransaction"}
def rpc(method,params):
    if method not in allowed:raise ValueError("READ_ONLY_METHOD_GUARD")
    body=json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}).encode()
    for attempt in range(3):
        try:
            req=urllib.request.Request(RPC,data=body,headers={"Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=8) as response:
                x=json.load(response)
            if x.get("result") is not None:return x["result"]
        except Exception:pass
        time.sleep(.4*(attempt+1))
    return None
def wallet_snapshot(minslot=0):
    results=[]
    for program in (LEGACY,T22):
        cfg={"encoding":"base64","commitment":"confirmed"}
        if minslot:cfg["minContextSlot"]=minslot
        x=rpc("getTokenAccountsByOwner",[OWNER,{"programId":program},cfg])
        if x is None:return None
        entries={}
        for a in x["value"]:
            info=a["account"];raw=base64.b64decode(info["data"][0])
            if info["owner"]!=program or len(raw)<165 or b58(raw[32:64])!=OWNER:
                raise ValueError("WALLET_SNAPSHOT_VALIDATION")
            entries[a["pubkey"]]={"mint":b58(raw[:32]),"program":program,"hash":hashlib.sha256(raw).hexdigest()}
        results.append({"slot":x["context"]["slot"],"accounts":entries})
    return results
def inventory(snapshot):
    return {key:v for item in snapshot for key,v in item["accounts"].items()}
def filt(name,owners,conditions):
    body=b"".join(field(3,o) for o in owners)+b"".join(field(4,c) for c in conditions)
    return field(1,field(1,name)+field(2,body))
def subscription():
    # Extended Token-2022 mints: byte 165 = Mint. Plain mints: exact 82 bytes.
    ext=filt("extended_mints",[T22],[field(1,field(1,165)+field(2,b"\x01"))])
    plain=filt("plain_mints",[LEGACY,T22],[field(2,82)])
    wallet=filt("test_wallet",[LEGACY,T22],[field(1,field(1,32)+field(3,OWNER)),field(3,1)])
    return p["sub"](PROGRAM)+p["account_sub"]()+ext+plain+wallet
def mint_update(update,wall):
    u=parse(one(update,2));a=parse(one(u,1))
    k=one(a,1);o=one(a,3);data=one(a,6);sig=one(a,8)
    if len(k)!=32 or len(o)!=32 or one(u,3,0):return None
    owner=b58(o)
    if owner not in (LEGACY,T22) or not (len(data)==82 or (owner==T22 and len(data)>165 and data[165]==1)):return None
    if data[45]!=1 or one(a,4,0) or not one(a,2,0):return None
    return {"mint":b58(k),"program":owner,"slot":one(u,2,0),
            "signature":b58(sig) if len(sig)==64 else None,
            "bank_id":one(u,4,None),"write_version":one(a,7,0),
            "hash":hashlib.sha256(data).hexdigest(),"decimals":data[44],"arrival_wall_ms":wall}
def wallet_update(update):
    u=parse(one(update,2));a=parse(one(u,1))
    key=one(a,1);owner=one(a,3);data=one(a,6)
    if len(key)!=32 or len(owner)!=32 or len(data)<165:return None
    if b58(owner) not in (LEGACY,T22) or b58(data[32:64])!=OWNER:return None
    return b58(key)

# Independent read-only full-account snapshot. Do not substitute cached absence
# for actual wallet-account state. All four addresses are fetched in one RPC.
ATA_PROGRAM=Pubkey.from_string("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
PUMP=Pubkey.from_string(PROGRAM)
TEST_OWNER=Pubkey.from_string(OWNER)
def decoded(a):
    return base64.b64decode(a["data"][0],validate=True)
def snapshot_audit(row):
    start=time.monotonic_ns()
    result={"valid":False,"reason":"UNVERIFIED"}
    try:
        mint=Pubkey.from_string(row["mint"])
        curve=Pubkey.find_program_address([b"bonding-curve",bytes(mint)],PUMP)[0]
        if str(curve)!=row["curve"]:raise ValueError("CURVE_PDA_MISMATCH")
        atas=[Pubkey.find_program_address([bytes(TEST_OWNER),bytes(Pubkey.from_string(program)),bytes(mint)],ATA_PROGRAM)[0] for program in (LEGACY,T22)]
        keys=[str(mint),str(curve),*(str(x) for x in atas)]
        x=rpc("getMultipleAccounts",[keys,{"encoding":"base64","commitment":"processed","minContextSlot":row["slot"]}])
        if not x:raise ValueError("RPC_SNAPSHOT_UNAVAILABLE")
        slot=x["context"]["slot"];result["slot"]=slot;result["slot_delta"]=slot-row["slot"]
        if slot<row["slot"]:raise ValueError("RPC_CONTEXT_TOO_OLD")
        ma,ca,legacy,extended=x["value"]
        if not ma or not ca:raise ValueError("MARKET_ACCOUNT_MISSING")
        md,cd=decoded(ma),decoded(ca)
        if ma["owner"] not in (LEGACY,T22) or ma["executable"] or not ma["lamports"] or not (len(md)==82 or (ma["owner"]==T22 and len(md)>165 and md[165]==1)) or md[45]!=1:
            raise ValueError("MINT_ACCOUNT_INVALID")
        if ca["owner"]!=PROGRAM or ca["executable"] or not ca["lamports"] or not cd.startswith(p["CURVE_TAG"]):
            raise ValueError("CURVE_ACCOUNT_INVALID")
        for account,program in ((legacy,LEGACY),(extended,T22)):
            if account is not None:
                ad=decoded(account)
                if account["owner"]!=program or account["executable"] or len(ad)<165 or ad[:32]!=bytes(mint) or ad[32:64]!=bytes(TEST_OWNER) or ad[108] not in (1,2):
                    raise ValueError("WALLET_TOKEN_ACCOUNT_INVALID")
        candidate=row["mint_candidate"]
        result.update({"valid":True,"reason":"VALID_RPC_SNAPSHOT","mint_program":ma["owner"],
                       "curve_bytes_match":None if row["curve_candidate_hash"] is None else hashlib.sha256(cd).hexdigest()==row["curve_candidate_hash"],
                       "mint_bytes_match":None if not candidate else hashlib.sha256(md).hexdigest()==candidate["hash"] and ma["owner"]==candidate["program"],
                       "wallet_ata_present":bool(legacy if ma["owner"]==LEGACY else extended),
                       "wallet_both_atas_read":True})
    except ValueError as e:
        m=str(e)
        result["reason"]=m if m.isupper() and m.replace("_","").isalnum() else "INVALID_SNAPSHOT_DATA"
    except Exception as e:result["reason"]=type(e).__name__
    result["rpc_ms"]=(time.monotonic_ns()-start)/1e6
    return result
async def audit_worker(queue):
    while True:
        item=await queue.get()
        if item is None:return
        row,enqueued=item
        q=(time.monotonic_ns()-enqueued)/1e6
        result=await asyncio.to_thread(snapshot_audit,row)
        result["queue_ms"]=q
        result["total_ms"]=(time.monotonic_ns()-enqueued)/1e6
        row["rpc_snapshot"]=result
def audit_stats(rows):
    groups={}
    for row in rows:
        key=row["cache_decision"]
        groups.setdefault(key,[]).append(row.get("rpc_snapshot",{}))
    def dist(values):
        values=sorted(values)
        if not values:return None
        import math
        return {"min":values[0],"p50":values[math.ceil(.5*len(values))-1],"p95":values[math.ceil(.95*len(values))-1],"max":values[-1]}
    return {key:{"samples":len(rs),"valid":sum(bool(r.get("valid")) for r in rs),
                 "rpc_ms":dist([r["rpc_ms"] for r in rs if "rpc_ms" in r]),
                 "total_ms":dist([r["total_ms"] for r in rs if "total_ms" in r]),
                 "slot_delta":dist([r["slot_delta"] for r in rs if "slot_delta" in r]),
                 "curve_hash_matches":sum(r.get("curve_bytes_match") is True for r in rs),
                 "mint_hash_matches":sum(r.get("mint_bytes_match") is True for r in rs),
                 "reasons":dict(Counter(r.get("reason","MISSING") for r in rs))} for key,rs in groups.items()}
async def main():
    if rpc("getGenesisHash",[])!=GENESIS:raise SystemExit("MAINNET_VERIFICATION_FAILED")
    before=wallet_snapshot()
    if before is None:raise SystemExit("INITIAL_WALLET_SNAPSHOT_UNAVAILABLE")
    inv=inventory(before)
    counts=Counter();rows=[];mints=OrderedDict();curves=OrderedDict()
    fallback_queue=asyncio.Queue(maxsize=100)
    worker=asyncio.create_task(audit_worker(fallback_queue))
    seen=set();chosen=set();watched=set();buyers=Counter();wallet_writes=set()
    started=time.monotonic();last=-1e9;stream_error=None
    async with grpc.aio.secure_channel(HOST,grpc.ssl_channel_credentials(),options=[("grpc.max_receive_message_length",32*1024*1024)]) as ch:
        call=ch.stream_stream("/geyser.Geyser/Subscribe",request_serializer=lambda x:x,response_deserializer=lambda x:x)(metadata=(("x-token",TOKEN),),timeout=360)
        await call.write(subscription())
        try:
            async for raw in call:
                wall=time.time_ns()/1e6;t=time.monotonic_ns()
                try:
                    u=parse(raw)
                    if 6 in u:
                        await call.write(field(9,field(1,1)));continue
                    if 2 in u:
                        counts["account_updates"]+=1
                        if counts["account_updates"]>120000:
                            counts["account_update_cap"]=1;break
                        a=p["get_curve"](u,int(wall*1e6))
                        if a:
                            k=(a["signature"],a["curve"],a["slot"])
                            # Save only metadata for passive analysis.
                            curves[k]={**{k2:v for k2,v in a.items() if k2!="data_b64"},"generation":GENERATION,"hash":hashlib.sha256(base64.b64decode(a["data_b64"])).hexdigest()}
                            curves.move_to_end(k)
                            while len(curves)>12000:curves.popitem(last=False)
                            counts["curve_updates"]+=1
                        m=mint_update(u,wall)
                        if m:
                            m["generation"]=GENERATION
                            old=mints.get(m["mint"])
                            if old is None or (m["slot"],m["write_version"])>=(old["slot"],old["write_version"]):
                                mints[m["mint"]]=m;mints.move_to_end(m["mint"])
                            while len(mints)>12000:mints.popitem(last=False)
                            counts["mint_updates"]+=1
                        w=wallet_update(u)
                        if w:wallet_writes.add(w);counts["wallet_updates"]+=1
                        continue
                    if 4 not in u:continue
                    counts["transaction_updates"]+=1
                    for e in p["extract"](raw):
                        k=(e["signature"],e["curve"],e["slot"])
                        if k in seen:continue
                        seen.add(k)
                        if time.monotonic()-started<15:
                            if e["kind"]=="buy":buyers[e["wallet"]]+=1
                            continue
                        if not watched:watched.update(w for w,_ in buyers.most_common(30))
                        if e["kind"]=="buy" and e["wallet"] not in watched:continue
                        if counts[e["kind"]]>=LIMIT or (e["kind"],e["mint"]) in chosen:continue
                        if time.monotonic()-last<2:
                            counts["spacing_excluded_"+e["kind"]]+=1;continue
                        last=time.monotonic();counts[e["kind"]]+=1;chosen.add((e["kind"],e["mint"]))
                        a=curves.get(k);m=mints.get(e["mint"])
                        curve_match=bool(a and (e["bank_id"] is None or a["bank_id"] is None or e["bank_id"]==a["bank_id"]))
                        mint_exact=bool(m and m["signature"]==e["signature"] and m["slot"]==e["slot"] and (e["bank_id"] is None or m["bank_id"] is None or e["bank_id"]==m["bank_id"]))
                        mint_prior=bool(m and m["slot"]<e["slot"])
                        # Later writes are not evidence of availability at this event.
                        candidate=m if mint_exact or mint_prior else None
                        decision=classify(e,a,m,generation=GENERATION,stream_ready=True,now_ms=wall)
                        row={"kind":e["kind"],"mint":e["mint"],"curve":e["curve"],"signature":e["signature"],"slot":e["slot"],"cache_decision":decision,
                             "curve_candidate_hash":a["hash"] if curve_match else None,
                             "curve_available":curve_match,"mint_same_transaction":mint_exact,"mint_prior_slot_candidate":mint_prior,
                             "mint_candidate":candidate,"lookup_and_decode_ms":(time.monotonic_ns()-t)/1e6,
                             "mint_arrival_delta_ms":candidate["arrival_wall_ms"]-wall if candidate else None,
                             "wallet_mint_present_initially":any(v["mint"]==e["mint"] for v in inv.values())}
                        rows.append(row)
                        fallback_queue.put_nowait((row,time.monotonic_ns()))
                    if counts["launch"]>=LIMIT and counts["buy"]>=LIMIT:break
                except Exception:counts["decode_errors"]+=1
        except grpc.aio.AioRpcError as exc:
            stream_error=exc.code().name
        finally:call.cancel()
    await fallback_queue.put(None)
    await worker
    maxslot=max((r["slot"] for r in rows),default=0)
    after=wallet_snapshot(maxslot)
    final_inventory=inventory(after) if after is not None else None
    # Post-collection RPC validation. Never treat a later match as proof of
    # exact state at signal time, or the absence of a stream update as proof of absence.
    keys=list(dict.fromkeys(r["mint"] for r in rows))
    current={}
    if keys:
        x=rpc("getMultipleAccounts",[keys,{"encoding":"base64","commitment":"confirmed","minContextSlot":maxslot}])
        if x:
            for key,a in zip(keys,x["value"]):
                if a:
                    data=base64.b64decode(a["data"][0])
                    current[key]={"program":a["owner"],"hash":hashlib.sha256(data).hexdigest(),"slot":x["context"]["slot"]}
    for r in rows:
        m=r["mint_candidate"];now=current.get(r["mint"])
        r["later_mint_bytes_match"]=bool(m and now and m["hash"]==now["hash"] and m["program"]==now["program"])
        tx=rpc("getTransaction",[r["signature"],{"encoding":"json","commitment":"confirmed","maxSupportedTransactionVersion":1}])
        time.sleep(.2)
        r["source_verified"]=bool(tx and tx["slot"]==r["slot"] and tx.get("meta",{}).get("err") is None and r["signature"] in tx["transaction"]["signatures"])
        r["wallet_mint_present_afterwards"]=None if final_inventory is None else any(v["mint"]==r["mint"] for v in final_inventory.values())
        print(json.dumps({"kind":"sample",**r}),flush=True)
    report={}
    for kind in ("launch","buy"):
        rr=[r for r in rows if r["kind"]==kind]
        report[kind]={"samples":len(rr),"curve_available":sum(r["curve_available"] for r in rr),
                      "mint_same_transaction":sum(r["mint_same_transaction"] for r in rr),
                      "mint_prior_slot_candidate":sum(r["mint_prior_slot_candidate"] for r in rr),
                      "mint_later_bytes_match":sum(r["later_mint_bytes_match"] for r in rr),
                      "source_verified":sum(r["source_verified"] for r in rr),
                      "wallet_absent_both_snapshots":sum(not r["wallet_mint_present_initially"] and r["wallet_mint_present_afterwards"] is False for r in rr)}
    summary={"generation":GENERATION,"report":report,"rpc_snapshot_audit":audit_stats(rows),"cache_decisions":dict(Counter(r["cache_decision"] for r in rows)),"counts":dict(counts),"stream_error":stream_error,"wallet_start_count":len(inv),
             "wallet_end_count":None if final_inventory is None else len(final_inventory),"wallet_update_count":len(wallet_writes),
             "wallet_inventory_unchanged":final_inventory==inv if final_inventory is not None else None,
             "wallet_snapshot_slots_before":[x["slot"] for x in before],
             "wallet_snapshot_slots_after":[x["slot"] for x in after] if after else None,
             "signed":0,"broadcasts":0,"notes":"Passive cache evidence and independent full RPC snapshot audit. No cache-only execution, signing or submission. RPC state can be newer than source; hash differences are recorded, not treated as proof of a bad stream. Timings include queue and retries; no signed-latency claim."}
    Path("results").mkdir(exist_ok=True)
    Path(f"results/account-fallback-{GENERATION}.json").write_text(json.dumps({"summary":summary,"rows":rows},indent=2))
    print("ACCOUNT_FALLBACK_SUMMARY="+json.dumps(summary),flush=True)
    with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
        f.write("## Passive account-state coverage\n\n| Signal | Samples | Curve available | Same-transaction mint | Prior-slot mint | Later mint bytes match | Verified source |\n|---|---:|---:|---:|---:|---:|---:|\n")
        for kind,r in report.items():
            f.write("| "+" | ".join(map(str,[kind,r["samples"],r["curve_available"],r["mint_same_transaction"],r["mint_prior_slot_candidate"],r["mint_later_bytes_match"],r["source_verified"]]))+" |\n")
        f.write("\nNo signing, submission or execution. Coverage is not a latency or trading acceptance test.\n")
    if final_inventory is None or not all(r["samples"]==LIMIT and r["source_verified"]==LIMIT for r in report.values()):raise SystemExit(2)
    if not all(r.get("rpc_snapshot",{}).get("valid") for r in rows):raise SystemExit(5)
    if stream_error and stream_error!="DEADLINE_EXCEEDED":raise SystemExit(3)
    if any(r["cache_decision"] not in {"STREAM_UNAVAILABLE","CURVE_MISSING","MINT_MISSING","GENERATION_MISMATCH","STALE_OR_FUTURE_DATA","FUTURE_SLOT","ACCOUNT_IDENTITY_MISMATCH","CURVE_TRANSACTION_MISMATCH","MINT_NOT_EXACT_EVENT","BANK_ID_UNAVAILABLE","BANK_MISMATCH","MARKET_CANDIDATE_WALLET_RPC_REQUIRED"} for r in rows):raise SystemExit(4)
if __name__=="__main__":asyncio.run(main())

"""Independent bounded finalized history audit, never signs/sends."""
import argparse
import json
import os
from pathlib import Path
from raydium_cpmm_first_buyer_profit_study import (
    Rpc, Stop, gtfa, valid_url, creations, event, tx_parts, SWAPS, SOL, SPL
)

def first_observed_buy(rows, launch):
    if not all(isinstance(t.get("transactionIndex"),int) and isinstance(t.get("slot"),int) for t in rows):
        return "BLOCK_POSITION_UNAVAILABLE",None
    rows=sorted(rows,key=lambda t:(t["slot"],t["transactionIndex"]))
    anchor=next((t for t in rows if t.get("transaction",{}).get("signatures",[None])[0]==launch["signature"]),None)
    if not anchor:
        return "FINALIZED_CREATION_NOT_AVAILABLE",None
    if anchor["slot"]!=launch["slot"]:
        return "FINALIZED_CREATION_SLOT_MISMATCH",None
    pool=next((p for p in creations(anchor) if all(p[k]==launch[k] for k in ("pool","mint","solVault","baseVault"))),None)
    if not pool or not pool["standardSPL"] or pool["variant"]!="standard":
        return "FINALIZED_CREATION_IDENTITY_MISMATCH",None
    # A successful composite launch+buy is already a race in the creation transaction.
    # Mark it unresolved because historical pre-vault state is absent.
    _,_,_,ixs,_=tx_parts(anchor)
    if any(raw[:8] in SWAPS and len(ac)>3 and ac[3]==pool["pool"] for raw,ac in ixs):
        return "COMPOSITE_CREATION_SWAP_UNRESOLVED",None
    if len({(t["slot"],t["transactionIndex"]) for t in rows})!=len(rows):
        return "DUPLICATE_POSITION",None
    for t in rows:
        if (t["slot"],t["transactionIndex"]) < (anchor["slot"],anchor["transactionIndex"]):
            continue
        e=event(t,pool)
        if not e:continue
        if e["kind"] in ("UNKNOWN","AMBIGUOUS_SWAP"):
            return "EARLIEST_PURCHASE_UNCERTAIN",None
        if e["kind"] in ("BUY","BUY_UNKNOWN_PAYER"):
            return "FINALIZED_FIRST_OBSERVED_BUY",{k:e[k] for k in ("kind","signature","slot","index","payer","external")}
    return "NO_BUY_IN_FINALIZED_PREFIX",None

def main(path,out):
    d=json.loads(Path(path).read_text())
    r=Rpc(valid_url(os.environ.get("RPC_URL_2",""),"mainnet.helius-rpc.com"),None)
    r.deadline=r.start+20
    results=[]
    for race in d.get("races",[])[:12]:
        launch=race["launch"]
        row={"pool":launch["pool"],"creationSignature":launch["signature"],"creationSlot":launch["slot"]}
        try:
            data=gtfa(r,launch["pool"],True,{"slot":{"gte":launch["slot"]}},100)
            if not data:
                row["status"]="FINALIZED_HISTORY_UNAVAILABLE"
            else:
                row["status"],row["firstBuy"]=first_observed_buy(data["data"],launch)
                row["prefixTruncated"]=bool(data.get("paginationToken"))
                if row["firstBuy"]:
                    row["firstBuySlotOffset"]=row["firstBuy"]["slot"]-launch["slot"]
                    row["matchesFirstReceipt"]=(race.get("firstReceipt") or {}).get("signature")==row["firstBuy"]["signature"]
                    row["matchesEarliestObservedChainPosition"]=(race.get("earliestObservedChainPosition") or {}).get("signature")==row["firstBuy"]["signature"]
        except (Stop,ValueError,KeyError,IndexError,TypeError) as e:
            row["status"]="AUDIT_UNAVAILABLE_"+type(e).__name__
        results.append(row)
    report={"races":results,"rpcCounts":dict(r.count),"broadcasts":0,"actualRankProven":False}
    print("CPMM_RACE_FINALIZED="+json.dumps(report,separators=(",",":")),flush=True)
    Path(out).write_text(json.dumps(report,indent=2))

if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("READ_ONLY_REQUIRED")
    p=argparse.ArgumentParser();p.add_argument("input");p.add_argument("output");a=p.parse_args();main(a.input,a.output)

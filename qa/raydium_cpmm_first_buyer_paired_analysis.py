"""Reproduce paired before/after first observed buy and liquidity sensitivity.

Input: raydium-cpmm-study.json from the workflow artifact. Offline only.
No selection based on profit; liquidity thresholds are exploratory sensitivities.
"""
import argparse
from collections import Counter
import json
from pathlib import Path
import statistics
from raydium_cpmm_first_buyer_profit_study import mark

LABELS = ["buyers_3","buyers_5","buyers_10","seconds_1","seconds_3","seconds_5","seconds_10"]
THRESHOLDS = (0,0.1,0.5,1,5)

def exit_state(row,label):
    first=row["firstExternalBuy"]
    events=row["events"]
    i=next(i for i,e in enumerate(events) if e["signature"]==first["signature"])
    after=events[i+1:]
    if label.startswith("buyers"):
        target=int(label.split("_")[1]);seen=set()
        for e in after:
            if e["post"] is None or e["kind"] in ("UNKNOWN","AMBIGUOUS_SWAP","BUY_UNKNOWN_PAYER"):
                return None
            if e.get("external") and e["payer"]!=first["payer"]:
                seen.add(e["payer"])
                if len(seen)==target:return e["post"]
    else:
        target=first["time"]+int(label.split("_")[1])
        usable=[e for e in after if isinstance(e["time"],int) and e["time"]<target and e["post"] is not None]
        return (usable[-1] if usable else first)["post"]
    return None

def stats(vals):
    return {"n":len(vals),"wins":sum(v>0 for v in vals),"losses":sum(v<0 for v in vals),
            "medianRoiPct":round(statistics.median(vals),4) if vals else None,
            "meanRoiPct":round(statistics.mean(vals),4) if vals else None,
            "above100Pct":sum(v>100 for v in vals)}

def compare(document):
    entries=[p for p in document["pools"] if p["status"]=="ENTRY_MARKABLE"]
    reports={}
    for label in LABELS:
        pairs=[]
        for row in entries:
            if label not in row["marks"]:continue
            first=row["firstExternalBuy"];state=exit_state(row,label)
            if state is None:continue
            for mode,extra in (("base",0),("stress",50_000)):
                before=mark(tuple(first["pre"]),tuple(state),25,extra)
                after=mark(tuple(first["post"]),tuple(state),25,extra)
                stored=row["marks"][label]["scenarios"]["25"][mode]
                if before!=stored:raise ValueError("REPLAY_MARK_MISMATCH")
                if before is not None and after is not None:
                    pairs.append((mode,before["roiPct"],after["roiPct"],first["pre"][1]/1e9))
        reports[label]={}
        for mode in ("base","stress"):
            reports[label][mode]={}
            for threshold in THRESHOLDS:
                relevant=[(a,b) for m,a,b,q in pairs if m==mode and q>=threshold]
                reports[label][mode][str(threshold)]={"before":stats([a for a,b in relevant]),"after":stats([b for a,b in relevant])}
    return {"sourceLaunches":len(document["pools"]),"entries":len(entries),
            "firstBuyerBlockIndexAvailable":sum(isinstance(p["firstExternalBuy"]["index"],int) for p in entries),
            "estimatedOpenLagSeconds":dict(Counter(p["estimatedOpenToFirstSeconds"] for p in entries)),
            "scheduledOpenLaterThanCreationPlus1":sum(p["requestedOpenTime"]>p["creationTime"]+1 for p in entries),
            "fullPrefixHistory":sum(p["historyComplete"] for p in entries),
            "distinctCreatorKeys":len({p["creatorOrPayer"] for p in entries}),
            "distinctFirstBuyerKeys":len({p["firstExternalBuy"]["payer"] for p in entries}),
            "liquidityThresholdsExploratory":True,"reports":reports,"broadcasts":0,"realizedProfitProven":False}

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("artifact_json",type=Path)
    args=parser.parse_args()
    print(json.dumps(compare(json.loads(args.artifact_json.read_text())),indent=2))

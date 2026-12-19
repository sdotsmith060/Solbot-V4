"""Finalized, read-only audit of the single authorized buy. No signer or sends."""
import json, os, pathlib, collections
from raydium_top_two_archive import decode, get
from raydium_cpmm_first_buyer_profit_study import Rpc, valid_url, Stop

def rank(rows,selected,own):
    if not rows or not all(isinstance(r.get("transactionIndex"),int) and isinstance(r.get("slot"),int) for r in rows):return {"status":"POSITION_UNAVAILABLE"}
    rows=sorted(rows,key=lambda r:(r["slot"],r["transactionIndex"]))
    positions=[(r["slot"],r["transactionIndex"]) for r in rows]
    sigs=[r["transaction"]["signatures"][0] for r in rows]
    if len(set(positions))!=len(rows) or len(set(sigs))!=len(rows):return {"status":"DUPLICATE_HISTORY"}
    events=[]
    for row in rows:events.extend(e for e in decode(row) if e["family"]==selected["family"] and e["pool"]==selected["pool"])
    anchors=[e for e in events if e["type"]=="LAUNCH"]
    if len(anchors)!=1 or anchors[0]["signature"]!=selected["signature"] or anchors[0]["slot"]!=selected["slot"]:return {"status":"CREATION_UNVERIFIED"}
    anchor=anchors[0];buys=[];seen=set()
    for e in events:
        if (e["slot"],e["index"])<(anchor["slot"],anchor["index"]):continue
        if e["type"]=="UNRESOLVED" or e["type"]=="SWAP" and (e.get("direction") in (None,"UNKNOWN") or set(e.get("mints",[]))!=set(anchor["mints"])):return {"status":"EARLY_HISTORY_AMBIGUOUS"}
        if e["type"]!="SWAP" or e.get("direction")!="BUY_SOL" or e["signature"] in seen:continue
        seen.add(e["signature"]);buys.append(e)
        if e["signature"]==own:
            prior=buys[:-1];return {"status":"FINALIZED_BUY_RANK","rank":len(buys),"priorPurchases":len(prior),
              "distinctPriorPayers":len(set(b["payer"] for b in prior)),"slotOffset":e["slot"]-anchor["slot"],"ownSlot":e["slot"],"ownIndex":e["index"],
              "firstTwo":[{k:b[k] for k in ("signature","slot","index","payer")} for b in buys[:2]],"ownSignature":own}
    return {"status":"OWN_BUY_NOT_IN_AVAILABLE_PREFIX"}
def main():
    p=pathlib.Path("results/funded-pilot.json")
    if not p.exists():return
    d=json.loads(p.read_text());selected=d.get("selected");buy=d.get("buy",{});own=buy.get("signature")
    if not selected or not own or buy.get("status")!="FINALIZED_SUCCESS":r={"status":"NO_FINALIZED_BUY_TO_RANK"}
    else:
        token=os.environ.get("PUBLICNODE_TOKEN","")
        rpc=Rpc(valid_url(os.environ.get("RPC_URL_2",""),"mainnet.helius-rpc.com"),"https://solana-rpc.publicnode.com/"+token if token.isalnum() else None)
        rpc.deadline=rpc.start+22
        try:
            rows=[];cursor=None
            for _ in range(3):
                x=get(rpc,selected["pool"],True,100,{"slot":{"gte":selected["slot"]}},cursor)
                if not x:break
                rows+=x["data"];cursor=x.get("paginationToken")
                if any(t["transaction"]["signatures"][0]==own for t in rows) or not cursor:break
            r=rank(rows,selected,own)
        except (Stop,ValueError,KeyError,TypeError,IndexError) as e:r={"status":"AUDIT_UNAVAILABLE_"+type(e).__name__}
    r["actualRankProven"]=r["status"]=="FINALIZED_BUY_RANK";print("PILOT_ACTUAL_RANK="+json.dumps(r),flush=True)
    pathlib.Path("results/funded-pilot-rank.json").write_text(json.dumps(r,indent=2))
if __name__=="__main__":
    if os.environ.get("PAYMENT_AUTHORIZATION")!="NONE_NO_BROADCAST":raise SystemExit("AUDIT_READ_ONLY_REQUIRED")
    main()

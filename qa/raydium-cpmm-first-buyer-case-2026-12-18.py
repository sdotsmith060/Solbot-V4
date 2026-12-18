"""One real Raydium CPMM creation-to-first-buy case study, local evidence.
Onchain confirmed transactions, block-index ordering; NO trade broadcast or secret keys.
"""
import datetime,json,os,pathlib,time,urllib.request
BASE=pathlib.Path("results");BASE.mkdir(exist_ok=True)
POOL="EAqrN4FAYuK7GK8n69uwx3d8mLzRmsLN9GMm2sMDyrPo"
CREATE="NCZmfuWzLTDUzdpraQbyoizAR2emwtJepM75xjNboGuGT9Ynpf7rFZLEjfTFb7Zx1WQx1nSYGxpR9jg4V9SA41W"
BUY_SIGS=[
"2NWQpHiq9MiMpjZLz1ZL12k6niASR6wFyqnN9gNRM7jBkZRYzrLqWC51L8ZGMxe89FCjVDgRtmxMQnbAwTz8xdkF",
"2jaS7qRCtg34T19pcqprEckPtRiD18wJ4YuB6UQgt6vaHzr3NBuDXzov9syg9nRikf7FWB7rWrkWZYyvqRRJNXa3",
"5UJezknTWEfokaMs9d6CA87h4UXAEA4G5iVt3YQbpXeufauqsckS4So6dF12KH7zymhX3FbUW7kP1tapzWdcUHAN",
"3AXZqQpMh3NBzPc3ZHVANxNfCieYLpce1NupunCW7SD3XgLFs3rPGJa2jbvxpmbegPBZhnPSd6sYuoS2PiMEZWV5",
"2TpDBHcGEeGqYuNk4MmxCqGvPMxr8Fttj6875uzdwKDVBCE2NTTFqvV5DR7zMeCXmNZX9fLPJU11GoANDevodHJF",
"4SYQ2mmQxbngho8trokiQpXXRDH9S4bndV8HvqRTFGTeLbK6gKyyjcs5S9Ew6j4ufKc4erEo2hzc8XEryn1Ctfty",
"4uhsZqsYnhprMU4yXqbdvXGMebfELBjDr17D1RtSGT6ZYJ5pn1fMzpft5KeaU3RiEmwqxacdSRc5KEzzq8qP7vVq"]
BASE_VAULT="H2LSaGuC3aTkuAVb6BaDzch7xkDjT65tKnkFzamaYa2j"
SOL_VAULT="HyFQjQWQ3hBs2KC9fH3n8psVRMz8ZTBisrQ7Bqns6dZ1"
RPC=["https://solana-rpc.publicnode.com/"+os.environ.get("PUBLICNODE_TOKEN",""),
     "https://api.mainnet-beta.solana.com"]
assert os.environ.get("DRY_RUN")=="true"
assert os.environ.get("PAYMENT_AUTHORIZATION")=="NONE_NO_BROADCAST"
assert os.environ.get("PUBLICNODE_TOKEN","").isalnum()
reqs=0;errs=[]
def rpc(method,params):
    global reqs
    reqs+=1
    payload=json.dumps({"jsonrpc":"2.0","id":reqs,"method":method,"params":params}).encode()
    for endpoint in RPC:
        try:
            request=urllib.request.Request(endpoint,data=payload,headers={"content-type":"application/json"})
            with urllib.request.urlopen(request,timeout=8) as conn:obj=json.load(conn)
            if obj.get("error"):
                errs.append({"method":method,"code":obj["error"].get("code"),"message":str(obj["error"].get("message"))[:180]})
                continue
            if obj.get("result") is not None:return obj.get("result")
        except Exception as exc:errs.append({"method":method,"kind":type(exc).__name__})
    return None
def get_tx(sig):
    return rpc("getTransaction",[sig,{"encoding":"json","commitment":"confirmed","maxSupportedTransactionVersion":1}])
def token_balances(tx):
    keys=(tx["transaction"]["message"].get("accountKeys") or [])
    addrs=(tx.get("meta") or {}).get("loadedAddresses") or {}
    keys=keys+list(addrs.get("writable") or [])+list(addrs.get("readonly") or [])
    out={}
    for field in ("preTokenBalances","postTokenBalances"):
        amounts={}
        for obj in (tx.get("meta") or {}).get(field) or []:
            index=obj.get("accountIndex")
            if isinstance(index,int) and index<len(keys) and keys[index] in (BASE_VAULT,SOL_VAULT):
                amt=(obj.get("uiTokenAmount") or {}).get("amount")
                if str(amt).isdecimal():amounts[keys[index]]=int(amt)
        if BASE_VAULT in amounts and SOL_VAULT in amounts:out[field]={"base":amounts[BASE_VAULT],"sol":amounts[SOL_VAULT]}
    return out
def main():
    create=get_tx(CREATE)
    buy_txs=[get_tx(sig) for sig in BUY_SIGS]
    blocks={}
    for slot in (483149187,483149192,483149193):
        blocks[str(slot)]=rpc("getBlock",[slot,{"commitment":"confirmed","transactionDetails":"signatures","rewards":False,"maxSupportedTransactionVersion":1}])
    rows=[]
    for sig,tx in zip(BUY_SIGS,buy_txs):
        if not tx or (tx.get("meta") or {}).get("err") is not None:continue
        slot=tx.get("slot")
        block=blocks.get(str(slot)) or {}
        signatures=block.get("signatures") or []
        pos=signatures.index(sig) if sig in signatures else None
        before=token_balances(tx)
        pre=before.get("preTokenBalances");post=before.get("postTokenBalances")
        if not pre or not post:continue
        payer=(tx["transaction"]["message"].get("accountKeys") or [None])[0]
        payer_pre=(tx.get("meta") or {}).get("preBalances") or []
        payer_post=(tx.get("meta") or {}).get("postBalances") or []
        payer_net=(payer_pre[0]-payer_post[0]) if payer_pre and payer_post else None
        row={"signature":sig,"slot":slot,"blockIndex":pos,"payer":payer,"transactionFeeLamports":(tx.get("meta") or {}).get("fee"),
             "payerWalletSpendLamports":payer_net,"poolSolInLamports":post["sol"]-pre["sol"],
             "tokensOutBaseUnits":pre["base"]-post["base"],"postPoolReserves":post}
        rows.append(row)
    ordered=sorted(rows,key=lambda x:(x["slot"],x["blockIndex"] if x["blockIndex"] is not None else 1e9))
    exact_rank=bool(rows) and all(r["blockIndex"] is not None for r in rows)
    first=ordered[0] if ordered else None
    last=ordered[-1] if ordered else None
    scenarios={}
    if first and last and first["tokensOutBaseUnits"]>0:
        token=first["tokensOutBaseUnits"];paid=first["poolSolInLamports"];B=last["postPoolReserves"]["base"];Q=last["postPoolReserves"]["sol"]
        for pool_bps in (0,25,100,400):
            net_token=token*(10000-pool_bps)//10000
            out=Q*net_token//(B+net_token)
            # Pool quote delta is not total buyer wallet cost, and this is no executed sale.
            scenarios[str(pool_bps)]={"hypotheticalExitSolLamports":out,
                  "grossVersusPoolSolDeltaLamports":out-paid,
                  "grossVsPoolSolDeltaPct":round((out-paid)*100/paid,3)}
    report={"pool":POOL,"creationSignature":CREATE,"creationTxAvailable":bool(create),
            "creationSlot":create.get("slot") if create else None,
            "firstObservedBuySlot":first["slot"] if first else None,
            "firstObservedBuySignature":first["signature"] if first else None,
            "observedSwaps":ordered,"blockIndicesVerified":exact_rank,
            "firstBuyBlockIndex":first["blockIndex"] if first else None,
            "firstBuyPayer":first["payer"] if first else None,
            "scenariosAfterSeventhBuy":scenarios,
            "rpcCalls":reqs,"errors":errs,"actualSellExecuted":False,
            "actualWalletProfitProven":False,
            "disclaimer":"Observed other wallets' actual buys; per-trade reserve deltas real. Hypothetical sale assumes 0 to 400bps pool sell fee; ignores buyer fee/priority/app/rent and any subsequent competition. Does not verify bot would be included first."}
    (BASE/"raydium-cpmm-first-buyer-case.json").write_text(json.dumps(report,indent=2))
    print("RAYDIUM_ACTUAL_FIRST_BUY_CASE="+json.dumps({k:v for k,v in report.items() if k not in ("observedSwaps","errors","disclaimer")}),flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
            f.write(f"## Verified real Raydium CPMM first-buyer slot ordering\n\nPool {POOL}, creation slot {report['creationSlot']}; first observed buy slot {report['firstObservedBuySlot']}; block index confirmed {exact_rank}; actual sale **not** executed.\n")
if __name__=="__main__":main()

# Raydium CPMM buyer-placement comparison — 2026-12-19 UTC

Reanalyzed the actual archived `raydium-cpmm-study.json` from [historical first-buyer study run 50416362457](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50416362457), artifact 17279727397. No new Actions run, transactions, funds, or production edits. Recent QA observations are [115-second signing run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50425078182) and [300-second signing run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50426215501). These measure runner receipt to signed/verified packet, not actual detection from chain creation or delivery/inclusion.

## Cohort and denominator

100 verified SOL CPMM pools; 78 entry-markable, standard SPL pools with verified first external-buy position. Restrict to 56 where requestedOpenTime <= creationTime (including zero requested time). Exclude all 22 future requested openings, including one with a one-second delay; the stricter exclusion avoids conflating scheduled openings with immediate creation races. Seven permissioned and 15 Token-2022/unknown pools already excluded by original study. All 56 initially had at least 0.01 SOL in the raw initial SOL vault (not proof the current signing guard would accept these states). Six entire early-window histories, 50 bounded creation-anchored prefixes. In all 78 entry-markable cases the first observed BUY including creator-related purchases and BUY_UNKNOWN_PAYER was identical to the first external-buy signature. No observed same-slot first purchase in the immediate group. Slots after creation for 56 immediate group: 1→17, 2→13, 3→7, 4→13, 5→6. Median 2 slots, block-time granularity 0–1 whole seconds, not individual signing or arrival timestamps.

## Conditional placement by actual execution slot

Assume a successful valid counterfactual purchase (pool open, state and floor valid, fees and validator included) at exactly creation slot + K, and historical competitor ordering otherwise unchanged. Earlier slot is ahead of first observed purchase by slot order; same slot is unresolved; after is not first. These are empirical scenario fractions, NOT win probabilities, confidence intervals, bot fill/viability statistics or a guarantee. Same slot cannot be resolved using signing latency. Do not equate packet readiness with execution or assume every immediate launch can execute in creation slot.

| Execution slot after creation | Earlier | Same slot | After | Conditional observed-first fraction range |
|---:|---:|---:|---:|---:|
| 1 | 39/56 | 17/56 | 0/56 | 69.64%–100% |
| 2 | 26/56 | 13/56 | 17/56 | 46.43%–69.64% |
| 3 | 19/56 | 7/56 | 30/56 | 33.93%–46.43% |
| 4 | 6/56 | 13/56 | 37/56 | 10.71%–33.93% |
| 5 | 0/56 | 6/56 | 50/56 | 0%–10.71% |
| 6 | 0/56 | 0/56 | 56/56 | 0% |

Reproduce from original artifact:

```python
import json
from collections import Counter
d=json.load(open("raydium-cpmm-study.json"))
ps=[p for p in d["pools"] if p["status"]=="ENTRY_MARKABLE"
    and p["requestedOpenTime"]<=p["creationTime"]]
lags=[]
for p in ps:
    first=min((e for e in p["events"] if e["kind"] in ("BUY","BUY_UNKNOWN_PAYER")),
              key=lambda e:(e["slot"],e["index"]))
    assert first["signature"]==p["firstExternalBuy"]["signature"]
    lags.append(first["slot"]-p["creationSlot"])
print(len(ps),Counter(lags))
for k in range(1,7):
    earlier=sum(x>k for x in lags)
    tie=sum(x==k for x in lags)
    print(k, earlier, tie, len(lags)-earlier-tie,
          100*earlier/len(lags),100*(earlier+tie)/len(lags))
```

## Measured QA versus this counterfactual

Prior 115s no-send pilot: 5/6 sampled ordinary controls signed, all five verified <15 ms; no fresh launch. 300s no-send pilot: 5/6 ordinary controls signed, 4/6 verified <15 ms, 5 dual-simulation passes; one fresh launch detected and refused at 5.607 ms on reserve protection; no fresh signed fill. Actual first buyer frequency **unknown**. No observation of bot delivery/validator inclusion, individual competitor sign/send timing, fresh launch detection-to-sign latency distribution or actual competition rank. A useful next no-send comparison would record first eligible launch receipt, packet readiness, first observed external BUY receipt on the same monotonic clock, and confirmed slot/index. This gives the packet-ready lead vs competitors' observed purchases, not actual rank. Actual inclusion rank needs a separately authorized capped execution test; no such transaction sent. Preserve all safeguards. Cohort was historic, selected for entry-markability and bounded history; do not generalize to all launches or profitability.

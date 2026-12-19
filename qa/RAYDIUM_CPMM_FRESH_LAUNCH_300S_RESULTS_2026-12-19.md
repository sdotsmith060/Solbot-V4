# Raydium CPMM fresh launch, 300-second no-send pilot — 2026-12-19 UTC

[Actions run 50426215501](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50426215501), job 155588314581, QA commit `d9328c9e0e7d5e930651f5f030e7724f86656bd2`. Pinned production dependency c3435aa256c3b864a05d5b350d9aba55f1f5fd77. Only test time limits changed from prior pilot. Local offline policy, hedge, stream and parser tests passed; CI offline guards passed. Five-minute collection, single seven-minute-capped Actions job; no deployment, broadcast or real spend.

## Fresh launch

300.002 seconds, one stream epoch; 1159 transaction frames, 1360 pool writes, 149 ordinary BUY-shaped events, one qualifying standard SOL CPMM LAUNCH. The launch had exact correlated pool state and post-vault proof, same slot/bank/signature/stream epoch. Pool `6yZN6iuvZGDc9T4LTnhNCLAMHupKHaa75K1Najzz8BGH`, slot 483222260, creation signature `2L6Z5FBsr9LnfoWBfGpBpbRT64d8wBPdzdq1ocMZEugDyajY9K4sseNmcAHKhMELsuFYozmM8NW4ghs21uPGfks9` (requestedOpenTime=0). Pool write preceded transaction frame by 0.234 ms. Receipt-to-Node 1.348 ms. **5.607 ms receipt-to-rejection** because stream-derived net SOL reserve below existing 1,000,000 lamport (0.001 SOL) floor. No signing, simulation or independent reserve audit on this rejected event. Do not count this as a signed launch or reduce reserve protections to pass the test.

## Ordinary BUY controls

| Selected event | Receipt→signature (ms) | Receipt→verified packet (ms) | Outcome |
|---|---:|---:|---|
| 1 | 16.532 | 18.684 | Dual simulation passed; over target |
| 2 | 9.545 | 10.780 | Dual simulation passed |
| 3 | 12.034 | 13.369 | Dual simulation passed |
| 4 | 8.908 | 10.682 | Dual simulation passed |
| 5 | 10.955 | 11.906 | Dual simulation passed |
| 6 | — | — | Context mismatch; refused at 3.273 ms |

5/6 control signals signed; 4/6 met verified packet <15 ms plus dual simulation; all five signed controls passed processed and confirmed simulations and had same audited reserves. Median signed 10.955 ms; median verified 11.906 ms; slowest verified 18.684 ms. First ordinary event was the over-target sample; cause unproven (first-use/JIT/runner scheduling are hypotheses, not measurements). The context mismatch guard rejects when cached hash slot differs by >12 slots. Rate-limit responses 0, blocked submission attempts 0, broadcasts 0, spent lamports 0.

Fresh launch strict gate **not passed**: one actual creation observed but none signed; requires at least three eligible immediate launches and all under target and dual-simulated. All selected cases counted. Starting clock is runner receipt, not creation wall time, network propagation, or validator inclusion. No buyer rank or profitability proof. Next investigate first-event timing variance with stage-level clocks and collect eligible fresh events on an independently approved, bounded no-send runner without repeatedly consuming Actions minutes. Maintain all existing safety guards.
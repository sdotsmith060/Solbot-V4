# Raydium CPMM cache-fed signing feasibility (2026-12-19 UTC)

**RESULT: sub-15 ms verified packet construction demonstrated on 11 distinct archived CPMM pools with current validated state. Strict 12-per-cohort coverage gate not passed; actual fresh-pool detection, pre-submit delivery, inclusion/rank, exits and profitability not demonstrated. No broadcast capability.**

Source engine pinned at `c3435aa256c3b864a05d5b350d9aba55f1f5fd77`; Raydium SDK dependency lock unchanged. Locked Pump V3 baseline remains `2a88ab010b30e12dc89287567d5a68d4484bd6bf` on `baseline/fixed-sol-stream-2026-12-18`. Exact locked independent RPC helper reused, with bounded 12 ms hedge and slower retry spacing. Historical pool fixtures selected from study 50416362457, no return selection.

| Cohort | Screened | Signed/verified <15ms | Dual simulations passed | No eligible liquidity | RPC 429 |
|---|---:|---:|---:|---:|---:|
| Original deterministic 12-pool replay [50423098355](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50423098355) | 12 | 5 | 5 | 7 | 0 |
| Non-overlapping holdout [50423408757](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50423408757) | 24 | 6 | 6 | 18 | 0 |
| Combined | 36 | 11 | 11 | 25 | 0 |

Holdout on 24 remaining standard SPL entry-markable pools with >=1 SOL initial vault, deterministic hash order; screened on current effective SOL reserve >=0.001 SOL; first 12 eligible planned, only six eligible. No liquidity filter was relaxed. Both workflow runs intentionally exit nonzero because their strict coverage gate required 12 complete passing samples. All eligible attempted samples passed; 11/11 conditional feasibility, not 36/36 unconditional success.

| Stage | Min ms | Median (nearest rank) ms | Max ms |
|---|---:|---:|---:|
| Synthetic signal -> signed | 2.173 | 3.585 | 7.039 |
| Synthetic signal -> verified serialized packet | 2.841 | 4.464 | 9.198 |
| Initial state/blockhash prep, excluding initial discovery | 9.139 | 18.788 | 42.900 |
| Prep + verified packet (per-row sum) | 11.980 | 25.563 | 51.054 |
| Processed simulation (RPC response) | 8.578 | 12.275 | 34.270 |
| Confirmed simulation (RPC response) | 21.320 | 283.432 | 291.614 |

All 22 simulations verified output token delta at or above the on-message output floor. Fixed 1,000,000 lamports, ceil quote/1.01 floor, pinned production CPMM fee quote, exact SDK swap instruction, one signer, verified v0 718-byte packet. Idempotent WSOL/output ATA setup and explicit budget transfer are QA-only, do not replace production account lifecycle or send path. No fee payer secrets, signed bytes, or broadcast path in artifacts. Five of 11 passing pools had active mint authority; no freeze authority in these 11. This benchmark does not establish investment suitability. Do not execute these candidates or deploy this harness.

First attempt [50422963127](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50422963127) failed closed at genesis check because of a truncated constant in the new QA harness; corrected to exact locked baseline. First holdout workflow definition [50423370456](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50423370456) was rejected at YAML parse before any job, corrected and parsed locally. Offline policy tests and exact locked independent provider retry tests passed. All successful trials: zero broadcasts, zero SOL spent, zero blocked submission attempts. No changes made to production or baseline branch.

**Next milestone**: actual processed launch event with coherent same-bank pool/vault account data, cached config and valid blockhash; count cache misses and any state read inside live timing, account freshness/ownership checks, verified packet latency distribution plus independently audited simulation. Include all eligible observed launches, no selection by speed; do not infer buyer rank from cache-fed benchmark. Require sufficient independent samples and a separate approval before any funded verification.

# Live CPMM packet readiness vs first observed purchase — 2026-12-19 UTC

[Actions run 50429073428](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50429073428), job 155597719253, QA commit `f460cf647aabfd5676e6ecf24658cf09ef7a61bb`. User selected 5-minute no-spend window. Pinned production code c3435aa256c3b864a05d5b350d9aba55f1f5fd77. QA only, no deployment, no runtime production changes, no submissions or real funds used. Existing safeguards unchanged.

New local and CI tests verified race tracking, comparison and independent finalized first-purchase history audit (13 Python tracker tests, 6 Python audit tests, 11 Node comparison assertions plus existing guards). Tracked all observed BUY frames, regardless of six ordinary-control cap, including pre-launch receipt, receipt order vs slot/index order, same-transaction swaps, and creator/CPI payer cases. Reconnect, conflicting evidence, no observed buy and unsigned launch are not wins. The clock compares verified packet readiness with arrival of the competitor's *processed* purchase frame, not competitor send time or actual execution rank. The independent finalized audit is read-only, explicitly bounded.

## Run results

- 300.004 s collection, one stream epoch, 1241 transaction updates, 1378 pool writes, 274 buy-shaped signals, 19 control frames.
- 274 buy frames tracked; 0 dropped buys or launch frames.
- **Zero qualifying standard SOL CPMM launch signals; zero eligible fresh-launch races; zero packet-ready comparisons.** First-buyer win rate cannot be calculated from zero eligible fresh-launch samples.
- Finalized audit completed with empty cohort and zero RPC calls; no first-purchase order to verify.
- Zero RPC 429 responses, blocked submission attempts, broadcasts, and SOL spent.
- Strict fresh-launch and readiness-race gates did not pass because neither had required fresh sample coverage. GitHub conclusion failure is intentional.

| Ordinary control | Receipt→signature (ms) | Receipt→verified packet (ms) | Outcome |
|---|---:|---:|---|
| 1 | — | — | MISSING_VAULT_PROOF (1.013 ms refusal) |
| 2 | — | — | MISSING_VAULT_PROOF (0.709 ms refusal) |
| 3 | — | — | CONFIG_CACHE_MISS (3.664 ms refusal) |
| 4 | 11.006 | 12.604 | DUAL_SIM_PASS |
| 5 | 10.410 | 11.334 | DUAL_SIM_PASS |
| 6 | — | — | CONTEXT_MISMATCH (2.298 ms refusal) |

2/6 sampled existing-pool controls signed and verified under 15 ms; both passed independent processed and confirmed simulation and reserve audits. Four refusals, not latency successes. The config miss and blockhash context mismatch warrant investigative diagnostics; do not relax protections. Missing vault proof remains a no-sign guard.

Across the 115s, 300s, 300s observations, approximately 715 seconds total, one standard fresh launch was observed and correctly refused for insufficient SOL reserve; no fresh launch has been signed and no actual buyer rank measured. The historical immediate-opening cohort suggests good conditional opportunity *if* the bot executes in the next slot (39/56 ahead by slot; 17/56 same-slot race), but is not a measured probability of achieving next-slot execution or first place. Avoid repeatedly burning Actions minutes on sparse windows; collect multiple eligible launches using an independently approved read-only runner, and preserve strict no-broadcast mode unless separately approved. No subsequent Actions run started.

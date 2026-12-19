# Raydium CPMM actual stream detection-to-verified-packet pilot — 2026-12-19 UTC

[Run 50425078182](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50425078182), job 155584528754, QA commit `f2e24a9c3c7d3ae0dcc01f3b550441d88911a2e9`. Production dependency pinned `c3435aa256c3b864a05d5b350d9aba55f1f5fd77`. No production edits, deployments, real trades or broadcast capability.

**Actual live ordinary-buy-signal sub-15 ms feasibility demonstrated. Fresh-launch target remains unproven because no qualifying standard SOL CPMM creation was observed.** The Actions conclusion is failed because its preregistered fresh-launch pilot required at least three immediate launches and all eligible launches to pass. This is not a fresh-launch pass.

Collection: 115.002 seconds, one stream epoch, 291 transaction frames, 286 matching-program pool-account writes, 86 observed buy-shaped events, zero qualifying standard SOL CPMM launch signals. First six qualifying ordinary-buy controls were selected by observation order (not speed). Five exact transaction/slot/bank-matched state+vault proofs, one missing vault-proof refusal before sign. Five signed/verified and independently dual-simulated successfully (10 simulations), all under 15 ms. Four distinct pools; two separate signals from one pool, six independent observed source signatures. No 429 responses; zero SOL spent, zero blocked submission attempts.

| Selected event (in receive order) | Detection→signature ms | Detection→verified serialized packet ms | State |
|---|---:|---:|---|
| 1 | 10.476 | 12.206 | DUAL_SIM_PASS |
| 2 | — | — | UNSIGNED (MISSING_VAULT_PROOF) |
| 3 | 10.755 | 11.920 | DUAL_SIM_PASS |
| 4 | 7.925 | 8.854 | DUAL_SIM_PASS |
| 5 | 6.316 | 7.011 | DUAL_SIM_PASS |
| 6 | 6.122 | 6.863 | DUAL_SIM_PASS |

Median successful detection→signature 7.925 ms, successful range 6.122–10.755 ms. Median verified packet 8.854 ms, range 6.863–12.206 ms. Data includes collection receive timestamp, decoder, exact bank/slot/signature matching, IPC, reserve and fee validation, construction, signing and verification. Pool writes were observed 0.194–8.277 ms before their associated successful transaction frames; no state-wait time for these successful controls. The clock begins at QA runner receipt of processed transaction data (not chain creation, provider transmission/propagation, or global event time). Independent audits/simulations *follow* signing; all five had equal audited reserve state and output over the encoded floor. The simulation time is separate; no pre-send network forwarding, actual inclusion or competition rank measured.

Architecture: prewarmed config (10 verified fee config accounts from earlier historical cohort), continuously refreshed validated blockhash, exact same-bank pool-write and source transaction post-vault balance proof; reject missing/ambiguous/stale/superseded evidence. No hot path RPC or relaxed protection. Scope standard SPL SOL CPMM; other launch types not tested. Scheduled not-yet-open pools would be separately marked; none observed. Active buy controls are not first-buyer scenarios. Strict freshness pilot gate failed due no launch samples; remain on QA-only branch. Next gate is collect actual eligible creation/opening frames, count all attempted, and verify detection-to-packet under 15 ms and independent simulations. No funded test authorized or run. Do not promote this harness or infer profitable execution.

# CPMM shadow race: measured results (2026-12-19)

## Fresh race

[Run 50418539320](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50418539320): 85.002 seconds, 349 transaction frames, 42 buy-shaped events, no qualifying fresh pool or soon-opening seed. Fresh-race proof inconclusive. Archived known-pool control: 68.27 ms real build, 70 ms signature, 80 ms ready, 89 ms to successful simulation. No transaction submitted.

## Historical replay

[Run 50419016489, attempt 2](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50419016489/attempts/2); job 155565858349. Attempt 1 timed out during checkout of the pinned production commit, before tests. Attempt 2 checked out and ran. Pinned production commit `c3435aa256c3b864a05d5b350d9aba55f1f5fd77`. Deterministic 12 archived launch pools: four each one-slot, 2–5 slots and scheduled opening, not selected by returns. Executed against current on-chain state rather than historical state. One production builder and existing QA signer were used in-memory with explicit no-broadcast enforcement.

| Attempt | Pool | Status | Build (ms) | Ready (ms) | Error |
|---|---|---|---:|---:|---|
| 1 | CYUtG98b1Ds1f6jmT4KiNSTeVrk9x1ni14r4CJytiT9Z | SIGNED_VALIDATED_SIMULATED | 74.54 | 92 | — |
| 2 | j9MEaXfAna5DHAsqdUnmay3JJPPgJa6H1rHkfTGCQiy | SIGNED_VALIDATED_SIMULATED | 38.22 | 54 | — |
| 3 | 5WCLCc8eJ2rgkB9XbiusgAkgyFPztiSCRaDXmxAraeWr | SIGNED_VALIDATED_SIMULATED | 38.42 | 54 | — |
| 4 | G8sM6gLaApa9Azn4higorabc7paK6fTopPf9XQCBWsJa | PRE_SEND_OR_SIM_FAILED | 52.63 | — | 429 Too Many Requests: Too Many Requests |
| 5 | 7UzCrBB28Cs5sDe2eNNphHDhiVhMWoGGidfYBDfK8Ea3 | BUILD_FAILED | — | — | failed to get info for multiple accounts, RPC_ERROR, 429 Too Many Requests: Too Many Requests |
| 6 | 8mNDimAKrm2uRWxmGLPqJsuNRcG9NQS1UR6A9J6fL3Ni | BUILD_FAILED | — | — | failed to get recent blockhash: Error: 429 Too Many Requests: Too Many Requests |
| 7 | 27UQ7tRHY4WUst52fYDJcW8utCDHgPt297C26xfTKkw2 | BUILD_FAILED | — | — | failed to get info for multiple accounts, RPC_ERROR, 429 Too Many Requests: Too Many Requests |
| 8 | 7Z1uD4Xs1DhtHKXHEZTp1qzXXt9VEXFqjd24uM341B19 | BUILD_FAILED | — | — | failed to get recent blockhash: Error: 429 Too Many Requests: Too Many Requests |
| 9 | Fqo7rFTCtPdFLHYvFCAMdfduNH8R8Qk2ujKJDRuuo5a4 | BUILD_FAILED | — | — | failed to get info for multiple accounts, RPC_ERROR, 429 Too Many Requests: Too Many Requests |
| 10 | DMeK5ksqraNdLxXSrLRs9SJgFxhtArsdCoNBHuMhS3kh | BUILD_FAILED | — | — | failed to get info about account DQeSuTR5MnvYNXEdoU5vtnY6x6BoA1mxJFyKuxvN7ibs: Error: 429 Too Many Requests: Too Many Requests |
| 11 | 8arLqnZqtXPNtuNFc7vm8QCiL8RvLUSLpRPFf83mmM9Y | BUILD_FAILED | — | — | failed to get info for multiple accounts, RPC_ERROR, 429 Too Many Requests: Too Many Requests |
| 12 | 8mLXd9ioqQFUfvBrN6ac7hTUxF9qLwYqprxTsaQZGGB3 | BUILD_FAILED | — | — | failed to get info for multiple accounts, RPC_ERROR, 429 Too Many Requests: Too Many Requests |

**12 attempted, 4 signed, 3 simulated successfully; 9 HTTP 429 failures** (1 after signing, 8 build failures). For the three successful cases: median readiness 54 ms, range 54–92 ms, nearest-rank p95 92 ms (only three samples). All three successful cases were one-slot historical races. With assumed 200/400 ms slots and 0/50/100 ms added detection lag, all 3 readiness intervals overlap the historical first buyer slot; none is unambiguously before/after. Historically observed external purchases through first buyer slot: 6, 3, 5, respectively. These are **not** bot ranks or predictions of successful inclusion. Network forwarding, validator ordering, state conflicts, actual detection latency and peer competition remain unmeasured. No 2–5 slot or scheduled-opening cases passed simulation due to 429s.

Signed message quotes on the successful cases: 35,000 lamports each; classic account rent quote: 754,475 lamports. No broadcasts, no SOL spent, no blocked submission attempts.

GitHub marked the second attempt successful because its workflow exit gate only requires all attempts to run and at least one passing simulation. **This is not a reliability pass**; future promotion needs zero 429, all required sample coverage and no-send fresh-opening evidence; no promotions or deployments now. The 500 ms attempt spacing is an artificial burst (not a measurement of ordinary isolated trade traffic), so this establishes a real rate-limit failure in the QA path, not that the production bot is always rate-limited. Measure per-method request load, use a separately authorized and appropriate trading RPC configuration, avoid blind retries, and repeat isolated and burst trials before any funded test.

Actual rank has not been proven. See the separately documented funding gate (no authorization to send). No production changes.


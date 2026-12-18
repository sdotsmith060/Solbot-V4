# Raydium CPMM detector — next-level QA

Baseline: Solbot-V4 main at `82e721cd975bcf1e46b53bded702604554473379`.
This branch is QA-only. Do not merge or deploy on the basis of offline tests.
No wallet secret, signing, transaction broadcast, or real SOL is needed.

## Baseline evidence

- Actions 50402082721: 58 total stream frames, 0 pool signals in 15.002 s; cannot
  establish that the frames were transaction updates or that fresh pools were detected.
- Actions 50396840207 and 50398135943: two signed simulations of a historical
  CPMM pool, 101.24/110.40 ms build, 11.45/11.49 ms simulation; no broadcasts.
- Actions 50390030154: archived creation slot 483149187 and earliest observed
  buy slot 483149192 with block index 0. This is not a bot inclusion result.
- Actions 50301719213: 100/100 Pump technical and fixed-input protection checks,
  85/100 executable simulations, 15 safe price refusals; combined gate false.
- Previous Pump paper test 50307655524: 42 of 50 entries accepted;
  -3,032,661 modeled net lamports. Adaptive holdout 50317896777: 45 entries,
  -2,433,282 modeled net lamports. PumpSwap active 50 sample 50374103150:
  all 30-second exits priced; mean modeled ROI -7.957%. No realized P&L.

## Offline test

```sh
python -m unittest discover -s qa -p test_raydium_cpmm_detector_offline.py -v
```

13 named tests including 16 synthetic valid layout combinations (both SOL
orientations, permission/standard, inner/outer, loaded/static keys), 2,000 seeded
malformed frames, 10,000 mixed replay frames, negative instruction/transaction
cases, mocked disconnect/control/duplicate handling, and a synthetic test of the
historical RPC JSON adapter. Grpc is stubbed; no external connection.
Original parser against the initial 8-test suite: 6 failures, 1,997 exception
subtests. Updated parser: all 13 tests passed locally in under one second.
The fixtures are synthetic; they do not establish real protobuf layout coverage
or live throughput. Permissioned initialization layout is not independently verified.

## Bounded live acceptance

Select the QA branch in the existing manual Raydium detector workflow.
Default: 60 seconds; choices 15/60/115, job maximum 3 minutes.
One historical finalized getTransaction call tests real compiled instruction
layout by re-encoding the response; it is not a raw captured Yellowstone packet.
Live stream uses PublicNode, no wallet, no signer, no sends.
Only the RPC step receives RPC URL; only the live subscription step receives
the PublicNode token. No funded payment-authorization string is used.

The summary distinguishes total frames, control messages, transaction envelopes,
malformed frames, duplicate pools and gRPC error codes. A normal deadline is not
a reconnect failure. If no transaction frames arrive, the job fails. With
require_pool on, a zero-pool sample is explicitly inconclusive (non-green).
Even a nonzero processed pool count does not prove finalized event recall.

## Further acceptance gates (not yet implemented or proven)

1. Independently enumerate finalized creation events over the exact live slot
   interval, including inner instructions and address lookups; compare set of
   signature + pool IDs, false positives, misses and coverage gaps. No launches
   or unavailable history: inconclusive, not pass.
2. On actual fresh signals, collect a bounded no-send trace of detector arrival,
   build, signing and simulation latency per event (report p50/p95/p99, sample
   count and rate-limit errors). Separate protective refusals from defects.
3. Replay multiple independently selected launch windows and adverse conditions:
   expired blockhash, stale context, missing account state, RPC 429, dropped
   websocket, duplicate delivery, low liquidity and failed exit. Keep complete
   denominators; no retry loops without a hard deadline.
4. For paper evaluation, freeze rules before independent holdout, account for
   venue/network/app fees, priority charges, slippage, locked rent, failed exits,
   and missing prices. Report downside and drawdown rather than equating speed
   or simulation with return.
5. Use regression and no-spend evidence to review readiness. Actual transaction
   inclusion or realized profit cannot be claimed from a simulated transaction.

A green offline run proves only the specified synthetic cases. No funded test,
automatic deployment, production configuration or live trading code is changed.

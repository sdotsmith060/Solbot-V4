# Raydium CPMM first-buyer economics — exploratory historical test

Run: [50416362457](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50416362457).
Commit: `61a5e59f979ef7918993eb0830abebc8894560e5`.
Artifact: `raydium-cpmm-first-buyer-economics-50416362457` (ID 17279727397).
Study wall time 17.648 s, 208 HTTP requests / 324 logical RPC items, seven
Helius HTTP 429s recovered with standard PublicNode history. Zero signing,
broadcasts, funds spent, deployment or production modifications.

Discovery via official CPMM creation fee account, 300 finalized transaction rows,
100 verified SOL pools. 78 standard SPL pools entry-markable; 15 unknown/Token-2022
programs and 7 permissioned pools excluded. Launch times of cohort: 2026-12-17
22:41:24 to 2026-12-18 23:09:14 UTC. Entry-markable creation-to-first observed
external purchase lag 1–277 slots (median 4); all 78 first buy block indices
available in the provider history. Only six had full early-window history
rather than a bounded chronological prefix. 21 requested future opening times.
Estimated open lag: 61 at 0 whole seconds, 17 at -1 second (coarse block time
versus estimated opening; not evidence of pre-open execution).

## Paired results

Fixed 0.001 SOL size, 25 bps pool fee each leg, 50 bps app fee each leg,
10,000 lamports network and additional 50,000 lamports modeled priority/tips.
Immediate pre-first versus immediate post-first observed external buy, same
historically marked exit. All values are hypothetical (not actual fills).
Run locally on downloaded JSON:

```sh
python qa/raydium_cpmm_first_buyer_paired_analysis.py raydium-cpmm-study.json
```

| Exit | Paired n | Before median ROI | After median ROI | Before wins | After wins |
|---|---:|---:|---:|---:|---:|
| 1s | 78 | 17.1744% | -7.7839% | 55 | 14 |
| 3s | 77 | 15.2569% | -7.6917% | 55 | 18 |
| 5s | 69 | 14.8319% | -7.7357% | 49 | 14 |
| 3 further distinct buyers | 77 | 10.3512% | -7.8768% | 49 | 4 |
| 5 further distinct buyers | 76 | 15.8612% | -7.7839% | 54 | 10 |
| 10s | 63 | 31.0056% | -7.7968% | 48 | 11 |

Extreme outliers dominate means, particularly entries into very thin pools.
Median initial SOL vault balance just 0.3 SOL; 47 of 78 below 1 SOL.
Only 58 creator keys and 49 earliest buyer keys; related beneficial ownership
and independence of observations cannot be inferred.

Exploratory liquidity sensitivity, 3-second exit, stress fees:

| Minimum initial SOL vault | n | Before median | After median | Before wins | After wins |
|---|---:|---:|---:|---:|---:|
| No additional threshold | 77 | 15.26% | -7.69% | 55 | 18 |
| 0.1 SOL | 67 | 14.30% | -7.63% | 49 | 15 |
| 0.5 SOL | 32 | 2.67% | -5.40% | 22 | 10 |
| 1 SOL | 30 | 2.46% | -5.40% | 20 | 9 |
| 5 SOL | 21 | 1.33% | -5.96% | 12 | 4 |

These thresholds are sensitivity analyses, not trading rules. No out-of-sample
validation. Raw pool vaults are approximate reserves; accumulated fees, actual
fee tier, effects of our own order, sell feasibility, rent and token risks
not fully reconstructed. The pre-first mark is hindsight and not an attainable
execution guarantee. Missing exits and chronological prefix truncation matter.
The large mean ROI is not credible as a return expectation.

Next gate: independent non-overlapping cohorts and actual fresh-event
detection-to-signed latency measured from a production-like runner, with
protocol-accurate entry and exit simulation. Preserve guards and no-send mode.

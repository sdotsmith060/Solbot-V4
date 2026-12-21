# Venue speed benchmark

[Native unsigned simulation run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50911502484) and [paced aggregator run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50912854309) used v081i. 89/89 tests passed. No transactions were signed or broadcast.

| Native route | Build + authorization/simulation |
| --- | --- |
| PumpSwap | 257.5–353.9 ms |
| Raydium CPMM | 255.1 ms |
| Raydium AMM V4 | 215.3–226.2 ms |
| Meteora DBC | 395.7–439.5 ms |
| Meteora DAMM V2 | 809.3–1812.8 ms |

Pump curve and DLMM did not produce an eligible native sample in this scan. LaunchLab, CLMM, DAMM V1 and Orca have no native builder in this candidate.

| Jupiter path | Buy build/order response |
| --- | --- |
| Pump.fun | 44.1–127 ms |
| LaunchLab | 126.8 ms |
| DLMM | 43.9–161.3 ms |
| Orca V2 | 128.4 ms |
| Metis | 259.8 ms |
| JupiterZ | 323.7 ms |
| DFlow | 286.7 ms |
| OKX | 375.5 ms |

Other exact venue builds returned no routes for sampled mints. Router sell responses lacked executable transactions due to wallet balance or associated account requirements. Quote times exclude signing and landing. Rate limits affected the first unpaced run.

These are individual unsigned samples, not end-to-end speed guarantees. Live landing, copy latency and same-slot performance for v081i remain unproven. Previous funded PumpSwap results are in the separate live speed report.

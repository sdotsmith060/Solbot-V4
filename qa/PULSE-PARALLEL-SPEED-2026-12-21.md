# Pulse v081k parallel validation

Source: qa/pulse-v081k-source.zip.b64
SHA-256 of decoded ZIP: 6551e7a9e0e354a28c1bea56d5d7abbfec2a9ace885835751c6adaeb44c810e2

[Benchmark run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50917831866) passed 92 tests. Account reads and unsigned simulation run concurrently; both must pass before signing. This is a staged source archive.

## Observations

| Venue | Successful unsigned build + authorization | Notes |
| --- | --- | --- |
| PumpSwap | 162–185 ms | 3 passes |
| Raydium CPMM | 131 ms | 1 pass; RPC rate limit |
| Meteora DBC | 257–2350 ms | 3 passes; large latency variation |
| Meteora DAMM V2 | 131–672 ms | 2 passes |
| Pump curve | None | Completed/unsupported curve |
| Raydium AMM V4 | None | Pair mismatch |
| Meteora DLMM | None | Blockhash expired and RPC rate limits |
| LaunchLab, CLMM, DAMM V1, Orca | No native simulation proof | Aggregator quote coverage varies |

Aggregator quotes succeeded for Pump.fun, Raydium CLMM, LaunchLab, DLMM and Orca. Quote discovery alone does not prove execution. No transactions were broadcast. Timings include native build and authorization, exclude discovery, and are not paired baseline comparisons. The run does not prove a speedup magnitude or live landing latency. Copy detection retains the v081j hedged receipt reads.

# Pulse Sniper mainnet acceptance — 2026-12-21

Candidate source: [v081g archive, base64](pulse-v081g-source.zip.b64). Decode and verify SHA-256 `29e638509666822e77979013b622399617a5d5e7071e941b15864f430ca430c6`. The candidate passed 85 automated tests. The funded runs below use the dedicated test wallet with a combined 0.12 SOL gross cap and buys at most 0.001 SOL. Each run records signatures and checks finalized inventory.

| Route | Evidence |
| --- | --- |
| PumpSwap direct, copy, fresh Pump migration | [50836337399](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50836337399) |
| Raydium CPMM | [50844241117](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50844241117) |
| Raydium AMM V4, Meteora DBC | [50854512758](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50854512758) |
| Meteora DAMM V2 | [50854087529](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50854087529) |
| Pump bonding curve | [50858944729](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50858944729) |
| Meteora DLMM | [50859368034](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50859368034) |
| Jupiter Metis | [50855111758](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50855111758) |
| DFlow | [50858073437](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50858073437) |
| OKX | [50857581310](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50857581310) |
| Jupiter Build: Raydium CLMM, Meteora DAMM V1 | [50858341867](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50858341867) |
| JupiterZ RFQ buy, Metis exit | [50860424800](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50860424800) |
| Jito submission and Orca V2 | [50860570301](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50860570301) |
| Raydium LaunchLab, Jito submission | [50861591174](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50861591174) |

## Limits

JupiterZ sell was unavailable in the tested quotes. The holdings were exited through Metis, including the earlier RFQ position [50860302178](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50860302178). A fresh LaunchLab-to-CPMM migration has not been demonstrated end to end. The read-only LaunchLab scan [50861143750](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50861143750) found no matching migration signal in its sample. Venue swaps through Jupiter Build establish the tested venue path, not independent native adapters for every venue.

Some transactions incurred fees and price losses. These results establish execution for the listed examples, not profitability or guaranteed latency. Expired submissions were reconciled before retrying. Empty token account rent recovery and final inventory are tracked in the [cleanup runs](https://github.com/sdotsmith060/Solbot-V4/actions/workflows/pulse-cleanup.yml).

## Final wallet reconciliation

[Final cleanup run](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50863041103) reported **zero nonzero token balances** and **0.120750824 SOL** in the wallet at finalized commitment. The last two empty accounts were closed in signature `5dpc5PhYLZvwP5L5dapomb9GZ6RW1j22XABnkr1BS3pnvCDkUCE5gszThzs2A5SsXpHthCGNXJT4ghNs4hpmzr`. Earlier cleanup runs [50861870274](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50861870274) and [50862190611](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50862190611) also recovered account rent. The final guard used a conservative 0.0901 SOL gross allowance against the 0.12 SOL cap. This is an allowance, not an exact on-chain spend total. Fees and trading losses cannot be recovered.

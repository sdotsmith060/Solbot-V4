# Live speed acceptance — December 21

[Run 50903118301](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50903118301) used the v081h candidate and the production engine's network migration watcher, restricted to PumpSwap. Two live buy/exit round trips finalized in a 15-minute window. Four signals were skipped. No uncertain submissions or residual token balances remained.

| Sample | Quote | Prepare | Source slot | Buy slot | Slot gap | Confirmation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 122 ms | 247 ms | 484350494 | 484350499 | 5 | 1379 ms |
| 2 | 124 ms | 223 ms | 484352452 | 484352480 | 28 | 5713 ms |

Confirmation is measured from engine observation. Detection before the callback and exact buyer rank were not measured. Block transaction indexes are 233 and 157, respectively, and include non-buy transactions. Two samples cannot establish a reliable percentile or first-buyer performance.

Buy 1: L16ixbGXV86XJ8vNpzwgBtZ4TfDdReuxe7497mYdZFpKP7ZDFiDfvqVeibGYwjhWuQ2ACAmXCvdHJnpsryRkEf
Sell 1: 34hSe96NSSDiZX16Vo8RUAEr7yZoGnRm5JQq8TbmxpKb7bBnYrxRwDsPKajrC8iwEWvuGy4QyBwTS9EuvZ1YijFS
Buy 2: 5VGJTv876fSsr7FvXiZhtV9BGuiGn1AkZKPMAokwRcszq7tniVkjbcNiS7kjfESjjX2M317ctHYcN5YDKBf1pqH9
Sell 2: 33h7TQcqw6ZdRaCxrgpfs7iYoLjpanb7ekxDJp6NnKiWGN8ReLJQuU2PTpzRfVXZ3guUGnwNVowow8eui7zdj9Bv

87/87 regression tests passed. [Cleanup](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50907005917) recovered 0.00230205 SOL in rent, leaving 0.119402777 SOL and zero nonzero token balances.

The 15 ms end-to-end and same-slot targets were not met in these samples. Further optimization and broader measurement remain necessary. This test covers PumpSwap migration, not every venue or copy trading latency.

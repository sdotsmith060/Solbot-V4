# Proposed one-time funded CPMM race — approval NOT granted

This is a specification only; it creates **no executable funded workflow**.
The shadow workflow stays no-broadcast. Do not run a live test until the user
separately approves the exact cost breakdown and risk cap, the fresh-race
safety gate is verified, and a guarded implementation passes offline tests.

## Evidence from the no-send production control

[Actions 50418539320](https://github.com/sdotsmith060/Solbot-V4/actions/runs/50418539320):
85.002 s stream, 349 transaction frames and 42 observed external-buy-shaped
swap frames, no qualifying new pool or soon-to-open scheduled pool.
The fresh-race gate is inconclusive; archived control passed.
Pinned production commit `c3435aa256c3b864a05d5b350d9aba55f1f5fd77`.
Warmed SDK 44.3 ms; production build 68.27 ms; signature verified at 70 ms;
pre-send context/blockhash checks 9.09 ms; readiness 80 ms; simulation 8.82 ms,
successful at 89 ms. Measured on an existing pool, not live-opening latency.
Signed message fee quote 35,000 lamports; classic 165-byte account rent quote
754,475 lamports. No broadcasts and zero SOL spent.

## Draft funding envelope for later explicit approval

All units below are SOL. Not a transaction authorization.

| Line | Illustrative amount | Evidence / limitation |
|---|---:|---|
| Single exact-input buy principal | 0.001000000 | Test notional, not guaranteed fill |
| Buy fee | 0.000035000 | Actual control message quote, fresh message must be re-quoted |
| Sell fee | 0.000035000 | Planning allowance, actual sell message unknown until built |
| One classic token account | 0.000754475 | Actual read-only rent quote; may remain locked |
| Second classic token account / wrapped SOL rent | 0.000754475 | Conservative reserve for temporary account; inspect real instructions |
| Separate application fee reserve | 0.000020000 | Planning allowance only; actual applicability must be determined |
| Subtotal, including both rent reserves | 0.002598950 | Not an executable quote |
| Proposed absolute cumulative outflow ceiling | 0.003000000 | User must approve; safe to lose entire cap, including locked rent |

No Jito tip or additional priority supplement in this first proposal.
Production pinned builder uses 600,000 CU limit and 50,000 micro-lamports per
CU, implying 30,000 lamports of priority plus 5,000 lamports for one signature;
the actual control fee returned 35,000 lamports. Fees can be charged even
for failed executed transactions. Exact fresh assembled-message fee, venue
fee, separate app fee, account funding and all other SOL transfers must
be inspected before an approved execution. No third transaction, wallet top-up,
fee escalation, second buy or new-signature retry. If an exit is infeasible,
preserve the receipt and stop; the token and rent may remain unrecoverable.
A successful sale is not guaranteed. Gross temporary outflows count against
the cap even if returned in the same transaction.

## Gates before broadcast

1. User approves fixed maximum cumulative wallet outflow and loss under a
   separately reviewed exact cost quote; approval is not implicit.
2. Use existing authorized isolated QA signer only; no private key in logs,
   artifacts, repository, or child-process environments. Do not use a platform
   or production custody wallet.
3. Only a verified SOL-paired standard SPL CPMM pool; exact program, pool and
   mint/vault match; check pool open/status, token authority and transfer
   restrictions, liquidity, size, actual fee configuration, available exit
   liquidity, price guard and maximum debit. Fail closed on ambiguity.
4. Keep real production build, signature verification, price and blockhash
   guards, restrictive RPC policy, journal before the only authorized send,
   receipt reconciliation; no execution if any guard or spend cap is absent.
5. One buy, then at most one sell of precisely the acquired inventory if
   verified and within remaining cap; no automatic resend of a *different*
   signature; any unknown outcome halts until finalized reconciliation.
6. Finalized creation-to-buy ordering from complete same-pool history (including
   inner instructions and loaded keys), verified transaction indices. Record
   own successful swap signature and actual index, count qualifying prior
   external purchases. Distinct signer keys do not prove beneficial independence.
7. Report actual wallet-level balance/token changes, fees, locked account
   balances, actual buy rank and actual net realized return only if the exit
   is finalized; otherwise report open position or failure and unknown P&L.

Before authorizing a one-time test, the full signed instruction set must
be verified against the cap and simulated, with the actual fresh pool and
exact cost quote (including any setup accounts). A bounded no-send race
looks at readiness rather than guaranteed on-chain rank. Do not deploy or merge
this QA specification.

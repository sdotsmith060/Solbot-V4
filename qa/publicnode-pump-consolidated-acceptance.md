# Consolidated read-only Pump acceptance

This isolated QA branch builds on the 10-event execution pilot and the previous 100-event stream benchmark. It checks a pinned source commit in the runner only; it does not modify or deploy production code. The workflow has no transaction-submission method. It uses the established test signer for exact signed RPC simulation and checks the unchanged confirmed SOL balance; no live trades or tips are requested.

One run samples 50 unique Pump launch signals and 50 unique observed purchase signals (watchlist selected from the first 12 seconds, 1-second independent spacing per cohort; not a complete feed or throughput test). Collection ends after at most eight minutes. The four-task pool keeps slow verification from holding up new signals, counts overload as explicit failures, and drains before evaluation. Launches cannot consume the purchase cohort’s sampling timer. A superseded source write is never used as current state: a strictly newer write in the same known slot, bank, stream epoch and curve may be quoted only with the original causal proof retained. Its transaction must independently verify the same signature/slot, success, writable curve and Pump invocation along with the original mint proof; otherwise the sample cannot pass. Cross-bank, later-slot, unverifiable and stale candidates are rejected or use the existing coherent RPC fallback. Source proof, independent account audit and both processed and confirmed exact signed simulations remain mandatory. A failed or unavailable RPC can be retried on either existing endpoint, but a valid rejection cannot be replaced merely to obtain a pass.

Recovery may rebuild once against fresh coherent state; fixed-input QA uses the official legacy buy_exact_sol_in instruction, a 1,000,000-lamport trade input, and ceil(99% of the initial SDK token quote) as minimum token output. It must keep the signed spend, original output floor and instruction discriminator unchanged. SDK-generated accounts are preserved, and partial-fill bypasses are rejected. Fees and rent for account creation or network fees are separate from trade input; no broadcast is authorized. No enlarged slippage or new subscriptions. Prior exact-output runs are not directly equivalent economic tests.

The separate gates are:
- Initial signing: all 100 signed, nearest-rank cohort medians <15 ms and at least 99/100 initial packets signed <50 ms.
- Technical: all 100 independently verified and at least 99 verified executions or evidence-backed safe price refusals; the latter require both initial responses and a fresh quote strictly above the original cap.
- Execution: at least 99/100 verified and successful exact signed simulations at both commitments, with independent proof for all 100.
- Combined (workflow success): execution gate, initial speed gate and at least 99/100 **eventually executable packets** signed <50 ms, with cohort medians <15 ms. A recovered packet is measured at its own signing time.
- Every success gate requires complete unique sampling where applicable; no-broadcast invariant and unchanged balance are required for the execution gates. Price refusals never count toward the execution target.

Successful simulation is not actual network submission, inclusion, confirmation or realized profit. Provider receipt timestamp latency and source-to-receipt are different from local arrival-to-signing. A small/live sample is not a guarantee of future behavior at 99% or any particular market acceptance rate.

Offline preflight exercises stream evidence, parser freshness watchdog, independent bounded retries, fixed-bound recovery, strict acceptance and bounded asynchronous task handling, and verifies that the source transformation precisely applies to the pinned builder. The actual pinned SDK integration and live-data results are evaluated in the separate workflow; no prior benchmark is claimed to prove the consolidated candidate.

## Evidence from run 50214828575

The original consolidated run collected 50 launches and 42 purchases. All 92 were independently verified, 83 executed in exact signed simulation, nine correctly refused a price above the signed cap. Five superseded curve writes forced RPC fallback and four took over 50 ms to sign. The revised collector and same-bank-state validation target those issues without changing the economic constraints. The archived evidence still fails the combined gate. New live-data validation is pending; no rerun was triggered by this targeted patch.

## Fixed-budget follow-up

Run 50217809364 signed all 96 observed events within 50 ms and independently verified all 96; 83 passed simulation, 13 refused the economic bound. The maximum initial signing latency was 18.55 ms. This variant changes the purchase semantics in isolated QA only and uses a narrower fixed nominal trade spend than the previous approximately 1,009,998-lamport maximum; maintaining 1% minimum-output protection cannot guarantee executions when prices move much further. The acceptance target is unchanged. No price-limit refusal is counted as execution.

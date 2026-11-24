# Performance

How long ICM's own work takes on acf-opencode, against ICM 2.x on OpenCode v1. The README's
[Performance](../README.md#performance) section gives the summary; this page gives the method and the
fuller figures.

## How it was measured

- **Builds.** ICM 3.x inside acf-opencode's context subsystem, measured on November 8, 2026, and again
  in the final check before ICM 3.x went into daily use, on November 9. ICM 2.x on OpenCode v1, which
  applied its decisions by rewriting each request's messages in a plugin hook, was replayed on the same
  machine in the same measurement sessions for comparison.
- **Sessions.** Synthetic sessions of 1,000, 5,000 and 20,000 messages, driven by a mock model, so no
  provider was called and no provider time is included.
- **Machine.** One Windows machine with 24 logical processors. The November 9 check ran while the machine
  was busy with other work, so its tail figures (95th percentiles) could not be qualified as quiet-run
  results.
- **What a figure means.** Unless marked otherwise, a figure is the elapsed milliseconds of ICM's own part
  of the request: for ICM 3.x, its work in the functions acf-opencode calls; for ICM 2.x, its plugin
  hooks (for ordinary requests in the November 9 check, its message transform hook). It is not total
  request latency, and it is not CPU time. The first-request-after-restart figures are marked separately
  below.

## Request by request

Medians, with 95th percentiles where given. From the November 8 measurement unless marked.

| Request | 5,000 messages: ICM 3.x | 5,000: ICM 2.x | 20,000 messages: ICM 3.x | 20,000: ICM 2.x |
|---|---|---|---|---|
| An ordinary request | 12 (p95 21) | 144 (p95 251) | 12 (p95 18) | 624 (p95 941) |
| An ordinary request, final check on November 9 (two runs) | 14, 17 | 178, 161 | 21, 19 | 834, 804 |
| A request that opens a management phase | 313 (p95 428) | 260 (p95 272) | 754 (p95 844) | 655 (p95 762) |
| A request while output withheld by overflow protection stays withheld | 320 (p95 375) | 250 (p95 301) | 668 (p95 842) | 649 (p95 855) |
| The request after the agent applies its staged queue | 340 (p95 679) | 293 (p95 422) | 765 (p95 1,668) | 654 (p95 711) |
| A request on which overflow protection acts | 1,283 | 499 | 2,193 | 929 |

- **Ordinary requests.** At 1,000 messages, the November 9 check gave 9 and 7 ms against ICM 2.x's 52.6
  and 47.2. In that check, ICM 3.x's 95th percentiles at 5,000 and 20,000 messages (192–430 ms) came
  from the two requests immediately after the separately timed cold first request; after those, the
  slowest ordinary request in each run was 18–41 ms.
- **Overflow protection.** Within the request on which it acts, the overflow step itself took 313 ms at
  5,000 messages and 319–353 ms at 20,000. acf-opencode allows that step 100 ms. The overrun is an
  accepted, disclosed residual, not a passed check.
- **The November 9 check** compared 55 metrics with the November 8 baseline. Sixteen remained over their
  raw comparison bars on repeat; adjusting for the busier machine, by how much slower ICM 2.x's replay
  ran in the same run, brought most of them near baseline. The exceptions were cold-start costs (the
  ordinary 95th percentiles described under *Ordinary requests*, and the first request's own time at
  5,000 messages, 18–20% higher) and two small residuals: the 95th percentile after applying a staged
  queue at 5,000 messages (7–12% higher) and the ordinary median at 20,000 messages (about 3 ms). The
  adjustment assumes ICM 3.x slows with load as ICM 2.x does; that is an inference, made from one run
  per figure and one repeat.

## The first request after a restart

After a restart, acf-opencode resumes eligible suspended tool loops by itself. OpenCode v1 did not
resume interrupted work on its own. ICM 3.x's preparation for the first request after a restart is the
same whether a user's message or a resumed tool loop starts it, so it is compared with two baselines
from the same replay of ICM 2.x's hooks: its request hooks plus its handling of the user's message, for work that
a user's message starts, and the request hooks alone, for a resumed tool loop. ICM 3.x's figure is
wall-clock time from the start of the request until it was ready to send.

| Messages | ICM 3.x (median) | ICM 2.x: request hooks plus user-message handling | ICM 2.x: request hooks alone |
|---|---|---|---|
| 5,000 | 1,038 | 741 (ICM 3.x about 1.4×) | 268 (about 3.9×) |
| 20,000 | 2,913 | 2,459 (about 1.2×) | 554 (about 5.3×) |

These are not matched end-to-end restart runs: the ICM 3.x figures restate the November 8 cold-start
measurements as wall-clock time, and the ICM 2.x figures are replayed hook times. In the November 9 check
the two ratios were 1.01–1.39 and 3.17–5.39 across both sizes and two runs. Both met their size-specific
bars, set 10% above the reference ratios; one 20,000-message tool-loop run, at 5.39, exceeded its 5.26
reference but stayed within its 5.79 bar. Sean accepted these restart costs as a trade-off and later
judged ICM 3.x's performance good enough for daily use; he did not separately approve these exact
ratios.

## Many sessions at once

- **Restart bursts.** In one synthetic restart of 100 sessions at once, with a warmed OS file cache, the
  median first request took 42.7 seconds (95th percentile 96.4) with ICM, against 11.2 seconds (12.5)
  for the same sessions with a context-management plugin whose hooks do nothing. Profiling of such
  bursts points to history restoration running on OpenCode's single main thread; that attribution is
  inferred from samples, not isolated. Sean has deferred making simultaneous resumes fast to future work on
  multi-core execution in OpenCode.
- **Steady load.** In one OpenCode process serving 50 synthetic sessions with a mock model, offered 5
  requests per second, ICM completed 5.0 per second, and no session was reported inactive. That is not a
  capacity test with live agents.

## Why the trade is worth it

The slower figures are for particular events, not every request. What the subsystem provides is what
lets ICM's decisions persist and apply everywhere: OpenCode's core keeps each decision as a record
over the unchanged session history, applies it wherever history is loaded for the model, keeps it
consistent through undo, forks and restarts, and checks the assembled model request for overflow
before it is encoded (changes a later HTTP hook makes to the encoded request are outside that check).
Sean accepted the slower events for those benefits and has
since judged ICM 3.x's performance good enough for daily use. He expects further gains from multi-core
execution in OpenCode and from implementing OpenCode and ICM in Rust; those are expectations, not
commitments.

## Sources

ICM's internal measurement reports of November 8 and 9, 2026, and the cold-start and restart-burst report
of November 8. They are not published in this repository.

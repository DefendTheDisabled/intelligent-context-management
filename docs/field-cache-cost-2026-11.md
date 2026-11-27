# Cache cost in our own use, November 2026

How the prompt-cache figures under [What it costs](../README.md#what-it-costs) in the README were
measured. This is a census of how we, ICM's developers, used ICM in our own daily work, not a controlled
study. It shows what the near-full cache writes that followed ICM's applications of staged queues cost in
that use, as a share of the whole estimated input cost. It does not show whether ICM costs more or less
than compaction.

> **Scope note (2026-11-27).** These figures were measured before CP-ctx-099's cache anchor existed.
> - **What changes, where it applies.** On a host that advertises the `cache-anchor` feature, the request after an
>   application can read the unchanged history up to the row ICM names from cache, on Anthropic routes
>   ([acf-opencode](acf-opencode.md)).
> - **What does not change.** The measurements below are unchanged; they describe the layout without it.

## Why an application can cost cache writes

Prompt caching lets a request read, at a reduced price, a prefix of its input that an earlier request
wrote to the cache. A cache breakpoint marks the end of a prefix to be cached. On Anthropic's API, for
each breakpoint a request checks for an earlier write at up to 20 positions, counting the breakpoint
itself; a position is a content block, except that a run of consecutive tool-call blocks, or of
tool-result blocks, counts as one
([prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)). By default
acf-opencode places breakpoints at the last tool definition, the first and last system prompt parts and
the end of the conversation (`packages/ai/src/cache-policy.ts`).

An applied staged queue changes content earlier in the conversation. If no prefix of the conversation
that the lookback reaches still matches an earlier write, but the prefix ending with the tool definitions
and system prompt does (it was written earlier and has not expired), the request can reuse that prefix
and write the changed input through a later breakpoint. The read sizes reported below are consistent
with this mechanism; we did not capture the final encoded requests.

## Window and sample

- **Service.** One OpenCode v2 service running acf-opencode with ICM 3.x, used for our own work, most of
  it multi-agent work with ACF.
- **Window.** Requests created from November 13, 2026, 15:04 to November 22, 20:28 US Central time
  (21:04 UTC on November 13 to 02:28 UTC on November 23). The first and last days are partial.
- **Requests.** 101,169 model responses on Anthropic's API that OpenCode stored with provider usage, from
  633 sessions: 38 top-level sessions, the rest subagents. This counts stored responses, not every HTTP
  attempt.
- **Models.** Responses and applications by model: Claude Opus 5.5, 89,690 and 598; Claude Sonnet 5.5,
  9,198 and 11; Claude Fable 5.2, 2,224 and 30; Claude Fable 5.1, 55 and none; Claude Opus 5, 2 and none.
- **Applications.** 639, in 110 sessions, every one in `compact`.
- **Sources.** For each response, the cache reads, cache writes and uncached input the provider reported,
  as OpenCode stored them in its session database, which was read read-only. For applications, ICM's
  debug logs.

## How applications and near-full writes were detected

The near-full tests compare token counts the provider reported; they do not verify which tokens were
reused or replaced. Pairing and exclusions also use timing and metadata. A request's input is the sum of its cache reads, cache writes and uncached input. A
matching route means the same provider, model and agent. The previous request, for writes linked to an
application, is the immediately preceding stored response in the same session; for other writes, it is
the most recent response in the session with input figures.

- **Application.** One applied staged queue, by `execute-management` or by overflow protection,
  however many operations it held. Each was linked to the first request prepared after it, by message
  identity. No application by overflow protection was found on a Claude model in this window.
- **Near-full write.** At least 10,000 tokens written to the cache, with the cache read at most 30% of
  the request's input. A write that meets this is instead classified as added input, not a near-full
  write, when the previous request had a matching route and this request's cache read is at least 85% of
  that previous request's input.
- **Large reductions.** For the first request after an application, the detector also counts a write of
  at least 10,000 tokens if the previous request, on a matching route, read at least 70% of its input
  from the cache, the new input is at most half the previous input, and the new read is at most 100,000
  tokens and at most a quarter of the previous input.
- **First and second.** A first rewrite is a near-full write on the first request after an
  application, provided that request has usable input figures, no more than one recorded preparation and
  no retry flag. The immediately next stored response in the same session is a comparable follow-up
  when all of the following hold, whatever it writes; a second rewrite is a comparable follow-up that is
  also a near-full write:
  - the first request was a counted first rewrite, with no competing event (as defined in the final
    condition below) between it and the request before it; such an event does not by itself exclude the
    first rewrite;
  - the next response had usable input figures, no more than one recorded preparation and no retry flag,
    was prepared before the next application (or, with no recorded preparation, created before it), and
    was not itself the first request after another application;
  - it was on a matching route and, for Claude requests, started within the first request's expected
    cache lifetime, measured from the first request's start;
  - no competing event lay between the two: a change of route, for Claude requests an idle gap from the
    earlier request's completion at least as long as the expected lifetime, a stored restart notice, or
    an observed service start within the 15 minutes before the later request.
- **Check.** A near-full write with changed tool definitions and no application before it was correctly
  excluded from the application categories.

Each request's cost is split by token type. On a request classified as a rewrite, only its cache writes
go into that rewrite category; its cache reads and uncached input are counted under reads and uncached
input.

## Pricing

Anthropic's published list prices, read on November 22, 2026
([pricing](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing)), in US dollars per
million tokens:

| Model | Input | Cache read | 5-minute cache write | 1-hour cache write |
|---|---:|---:|---:|---:|
| Claude Opus 5.5 | 4 | 0.20 | 5 | 8 |
| Claude Sonnet 5.5 | 2 | 0.10 | 2.50 | 4 |
| Claude Fable 5.2 | 8 | 0.20 | 10 | 16 |
| Claude Fable 5.1 | 10 | 0.25 | 12.50 | 20 |
| Claude Opus 5 | 5 | 0.50 | 6.25 | 10 |

When one-hour caching is enabled and no five-minute override applies, the harness requests a one-hour
lifetime for primary agents that are not hidden and for agents with a positive subagent task budget, and
five minutes otherwise. For this estimate, writes by ACF's Principal and Partner agents were priced at
one hour and all other writes at five minutes. The stored counters give total write tokens, so they do
not verify the lifetime of individual writes. Standard global API rates are used, with no
batch, fast-mode or data-residency pricing. Output tokens are left out of the shares; at list prices
they would add $2,691, and the near-full writes after applications would then be 7.4% of input and
output together.

These are estimates at API list prices, not billed amounts.

## Results

| Component | Estimated $ | Share | Tokens (millions) |
|---|---:|---:|---:|
| Cache reads | 7,172.98 | 51.8% | 37,621.5 |
| Other cache writes, including added context and partial rewrites | 2,055.70 | 14.8% | 307.2 |
| Near-full cache writes on the first request after an application | 986.35 | 7.1% | 120.2 |
| Repeat near-full cache writes on comparable follow-up requests | 235.96 | 1.7% | 29.3 |
| Near-full cache writes after a gap at least as long as the expected cache lifetime | 1,889.09 | 13.6% | 283.6 |
| Other near-full cache writes | 1,508.12 | 10.9% | 218.6 |
| Uncached input | 3.86 | <0.1% | 0.9 |
| **Total** | **13,852.06** | **100%** | |

Shares are rounded. The write categories are gross write costs, not the extra cost relative to a warm
cache. A comparable follow-up request is one that passes the eligibility conditions above, whatever it
writes; it counts as a repeat rewrite only if it is also a near-full write. The gap is
measured from the completion of the most recent earlier response with input figures. The other near-full
writes, by the best-supported label for each, in estimated dollars:
- first requests of new sessions, sessions with no earlier request in the window, and changes of model
  or agent: 374.77;
- restarts (a recorded recovery notice, or the first request after an observed service start within 15
  minutes): 247.21;
- changed tool definitions: 199.50, from 60 changes found in 126 checked pairs, so a found minimum;
- gaps at least as long as the expected lifetime when measured from the earlier response's start but
  not from its completion: 147.98;
- unresolved: 538.66.

**Cache-read share.** Cache reads were 97.51% of input tokens: 37,621,542,843 of 38,581,412,665, where
input tokens are cache reads plus cache writes (958,921,857) plus uncached input (947,965), summed over
all 101,169 responses, the requests right after applications included. By model: Claude Opus 5.5,
97.61%; Claude Sonnet 5.5, 96.95%; Claude Fable 5.1 and 5.2 together, 96.12%; Claude Opus 5's two
responses read nothing from the cache. Computed for each response
and weighted equally, the median share was 99.54%. This is a share of tokens, not the fraction of
requests that read anything from the cache, and its denominator includes cache writes. Reads are 51.8%
of the estimated cost but 97.5% of the tokens because a cache read is priced at a small fraction of a
cache write (on Claude Opus 5.5, $0.20 per million tokens against $5 or $8).

**Applications.** 601 of the 639 (94.1%) were followed by a first rewrite. On those requests the cache
read had a median of 64,473 tokens (10th to 90th percentile 61,736 to 68,879; at most 71,599), about
the size of the tool definitions and system prompt, and the median write about 183,000 tokens. By ICM's
own count, the median application freed 46.6% of the context before it (10th to 90th percentile 16.3%
to 69.7%); the median amount freed was about 240,000 tokens. Among the 601 applications with a first
rewrite, ICM's count of tokens freed divided by the tokens written in the first rewrite and any second
rewrite had a median of 1.26 (10th to 90th percentile 0.19 to 4.94). The 26 applications that freed less
than 10% of the context accounted for 0.8% of the input cost ($106) and freed about one token for every
17 they wrote. ICM's system prompt tells the agent that applying a queue can make the next request
reprocess the whole conversation, and in `compact` asks it to stage the operations of one plan for one
application rather than several closely spaced ones.

## The second rewrite

Of the 601 first rewrites, 571 had a comparable follow-up. 98 of those (17.2%) rewrote again, and 97
of the 98 read exactly as many tokens from the cache as the first. By model: Claude Opus 5.5, 97 of 535;
Claude Fable 5.2, 1 of 26; Claude Sonnet 5.5, 0 of 10. On the native OpenAI route for GPT and Codex
models in the same service, the same pairing rules, without the Claude-only lifetime conditions, gave
705 comparable follow-ups to a near-full first request; 5 of them (0.7%) met the analogous near-full
rule, which counts uncached input in place of cache writes because that route reports none. The cohorts
were not matched, and the providers report caching differently. For 45 of the 98, and for 163 compared
pairs without a second rewrite, ICM had captured both prepared requests: in all of them the tool
definitions and system prompt were unchanged, and the earlier messages were an exact prefix of the next
request's. Those captures are taken before the request
is finally encoded and sent, so they do not establish what the provider received. The cause remains
unexplained and has been referred to acf-opencode's maintainers for follow-up. Its cost is reported
separately rather than attributed to ICM's design.

## Sensitivity

- **Detector threshold.** Counting a near-full write when the cache read is at most 20% of the input,
  instead of 30%, gives 491 first rewrites and about $942 in near-full writes after applications; at 40%,
  keeping the original cohort of comparable follow-ups, about $1,246.
- **Cache lifetime.** Pricing every write at the five-minute rate gives $11,874 of input, with near-full
  writes after applications at $773 (6.5%).
- **Competing events.** Five first requests after an application also followed a restart or an
  instruction refresh. Leaving them out changes the $1,222 of near-full writes after applications by
  $6.42.

## Limits

- **One workload.** Our own heavy multi-agent use, mostly on Claude Opus 5.5, with every application in
  `compact`. It is not a sample of other users, models or modes.
- **No comparison.** There is no measurement of what the same work would have cost without ICM, or under
  compaction. OpenCode's default compaction also changes the conversation after the system prompt, so the
  request after it can need to write the condensed conversation to the cache. If the compacted context
  no longer contains something the agent needs, the agent must recover it elsewhere, for example by
  re-reading a file or repeating a search, or work without it, and recovery can spend more tokens. An
  agent using ICM can face the same choice if it releases something it later needs. None of these costs
  was measured here, and the replay study under [Benchmarks](../README.md#benchmarks) did not measure
  whether agents would re-read or what it would cost.
- **Estimates, not bills.** List prices at the expected lifetime for each agent role, as above.
- **Classification, not causes.** The categories classify each write by cache counts, timing and the
  metadata available. A gap at least as long as the expected cache lifetime is consistent with expiry,
  not proof of it. A restart label does not
  claim that restarting invalidates the provider's cache. Several causes can coincide; each write carries
  one label.
- **ICM's count.** The context an application freed is ICM's own estimate, not tokens the provider
  observed as saved.
- **Coverage.** Only responses OpenCode stored with provider usage are counted. HTTP attempts that were
  not stored, auxiliary calls not stored as model responses, and other clients and accounts are left
  out.
- **No content published.** The census used token counts and request metadata. No conversation content
  is published here.

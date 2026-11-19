# Intelligent Context Management (ICM)

[[PREMISE: opening. What ICM is and why a reader should keep reading.]]

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from,
and in the sessions it manages it replaces OpenCode's built-in compaction. It runs on
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a build of OpenCode 2.x that adds
the context subsystem ICM is built on.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework).
It needs acf-opencode, but none of ACF's other parts.

> **Status:** ICM 3.x, the line for acf-opencode, has been in our daily use since November 2026.

**Contents:** [Core concepts](#core-concepts) ·
[Context optimization versus compaction](#context-optimization-versus-compaction) ·
[Design philosophy](#design-philosophy) · [Benchmarks](#benchmarks) · [Get started](#get-started) ·
[Roadmap](#roadmap) · [Acknowledgements](#acknowledgements) · [Contributing](#contributing) ·
[For agents](#for-agents) · [Licence](#licence) · [Contact](#contact)

## Core concepts

[[PREMISE: core concepts. What ICM enables agents to do, and the ideas it is built on.]]

## Context optimization versus compaction

[[PREMISE: why context optimization is better than compaction, and how ICM supersedes automatic compaction.]]

[[PREMISE: where ICM stands: the author's state-of-the-art claim, with an invitation to challenge it.]]

## Design philosophy

[[PREMISE: design philosophy. The principles that decide what ICM does now and will do next.]]

## Benchmarks

**What ICM keeps.** With ICM, the agent decides what serves its work and keeps it, verbatim or as extracts and summaries, and compresses, distills or prunes what it judges spent. OpenCode's built-in compaction works differently. On the build we tested, a separate pass summarizes older history, cutting each tool output it is given at 2,000 characters, and keeps a recent tail verbatim; each later compaction rewrites the previous summary. We tested whether that difference shows up in what the agent still holds after several management cycles.

**How we tested it.** We replayed four recorded harness-development sessions, chosen deliberately rather than at random: two by Claude Opus 5.5 in ICM's compact mode and two by GPT-6.1-Sol in optimize mode. At each of the six points where the agent managed its context with ICM, we also ran stock-prompt compaction on a reasoning-free text-and-tool reconstruction of the same history, once with production settings and once with its verbatim tail enlarged toward ICM's size. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered selected questions about pertinent session material from each context.

**What we found.** After three and after six management cycles, the agent using ICM held markedly more of the pertinent material in context, answerable without re-reading, in all four sessions and against both compaction variants. The table gives frozen scores as family means; sizes are thousands of estimated tokens (characters ÷ 4), including a shared 33–46K session-start block.

| Family | Point | Agent using ICM | Compaction, production settings | Compaction, tail enlarged toward ICM's size |
|---|---|---|---|---|
| Claude | 3rd of 6 | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| Claude | 6th of 6 | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 3rd of 6 | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| GPT | 6th of 6 | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

Every one of those session-level leads held under blind, arm-masked re-adjudication of edge-case answers, and under a scoring bound deliberately tilted toward compaction; the smallest was 19.4 percentage points. Two independent methods audits, one by a GPT model and one by a Claude model, found no invalidating defect in this bounded replay, and an independent verification checked the revised analysis.

**What we expect it means for your work.** With ICM, what the agent judges it needs can stay in its context instead of being summarized away, and in this study the pertinent material largely did. So we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference from the mechanism and these results; this study did not measure task performance directly. The trade-off is size: ICM's contexts were larger, and context size has a cost.

**Scope:**
- **Exploratory.** Four purposively selected sessions, two per family; there is no inference across sessions.
- **The comparator.** Compaction was forced at ICM's management points, using the stock prompt, on a reconstruction without the session's reasoning, with each session's start block held outside it, on the OpenCode build tested at the time. These are production settings, not the production pipeline; naturally triggered compaction was not tested.
- **A targeted question mix.** The questions deliberately favoured early material and values past compaction's 2,000-character cut, so the magnitudes depend on that mix. On recent visible material at the 6th point, the Claude lead over the enlarged-tail variant was about 5 points, and it reversed in one session.
- **Size.** Larger contexts may explain some of the lead. At the first point, in the three cases within the ±15% size tolerance, the enlarged tail won once, tied once and nearly tied once. The enlarged-tail variant met the tolerance in both Claude sessions at the 3rd point, and ICM led it by 27–49 percentage points; at the 6th it was just outside the tolerance. The later GPT comparisons are confounded with size.
- **No tools.** The reader had no tools, so this measures what each context holds. Material missing from a compacted context might be re-read, at a cost not measured here. In a hypothetical at the 6th point, where every valid pointer to a missing answer led to perfect retrieval and answering, the lead stayed positive in all four sessions against both variants, the smallest falling to 1.3 percentage points.

A separate case study compared end-to-end results on one long SWE-Marathon task, with three scored runs per configuration, all configured for Claude Opus 5.5. On that near-ceiling task, 11 of 12 runs passed every test, so pass/fail did not separate the configurations, and Claude Code was the fastest configuration in every round. Retained code from two of the three ICM configurations passed more beyond-test behaviour probes than code from the third or from Claude Code, across six unevenly distributed codebases. That was associated with more observed investigation by those agents; these outcomes do not isolate the effect of retaining context.

Methods, sensitivities, costs and what a formal benchmark would need: [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).

## Get started

- **acf-opencode** release
  [`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1)
  ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)). ICM runs only on
  acf-opencode; on stock OpenCode 2.x it reports itself inactive.
- **Tested with:** [[TESTED-BUILD]] <!-- fill at cut time from the acf-opencode build ICM was actually run and tested on; live now: Core 8c4b46df, 9a91fc34 after the Nov 19 update -->
- **To build it:** Git, Node.js with npm, and Bun 1.4.2 or later. ICM installs as a self-contained
  *packet*, built from source for now.
- **Platforms:** developed and used daily on Windows. Linux coverage is bounded, and macOS has not
  been qualified.
- **Models:** in daily use with Claude Opus, Sonnet and Fable 5.x, GPT-6.x and DeepSeek V4.1 Flash.
  Gemini is not supported. See [Supported models](docs/models.md).

[INSTALL.md](INSTALL.md) walks through building the packet, adding it to OpenCode, the two OpenCode
settings that matter (set `compaction.buffer`; leave `compaction.auto` on), and checking, upgrading and
removing it. ICM needs no settings of its own, and
its diagnostics are off by default.

**Documentation:**
- [Modes, thresholds and phases](docs/modes.md): when the agent manages its context.
- [Management tools](docs/tools.md): what the agent manages with, and what it sees.
- [Commands](docs/commands.md): the operator's `/icm` commands and the agents' `icm-cmd`.
- [Configuration](docs/configuration.md): settings, protection, diagnostics and log retention.
- [Supported models](docs/models.md): how each model's text is counted, and what counting costs.
- [ICM on acf-opencode](docs/acf-opencode.md): how ICM runs in its host, how it replaces native
  compaction, and switching between them.
- [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).
- [CHANGELOG](CHANGELOG.md).

## Roadmap

[[PREMISE: ICM as a federated component of ACF, and its loop with state systems.]]

ICM is the first released part of a larger plan:

- **acf-opencode**, the OpenCode build ACF runs on: delegation budgets, a session tree view, native
  Interlink between sessions, and the context API ICM relies on. It is released as pinned versions,
  and ICM names the one it requires.
- **ICM**, this repository.
- **SAMS**, the Stateful Agentic Modeling System, ACF's state system. Its README is published now at
  [stateful-agentic-modeling-system](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system);
  its code follows in a later release.
- **Interlink**, messaging between sessions. Native Interlink is part of acf-opencode; the client for
  sessions on another OpenCode instance comes with a later release of the hub.
- **ACF itself**, the [hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework): its
  system protocols, role prompts, skills and onboarding.
- **Kbase_Prime**, a knowledge base that can evolve into a memory system. Planned, with no date yet.

This roadmap is updated as each part is released.

## Acknowledgements

ICM began as a fork of [Dynamic Context Pruning (DCP)](https://github.com/Tarquinen/opencode-dynamic-context-pruning)
v2.0.0 by Daniel Smolsky ([tarquinen](https://github.com/Tarquinen)) and contributors. DCP's tools,
command system, configuration infrastructure and plugin architecture are the foundation ICM was built
on. ICM's redesign added the conservation-first approach, management phases and modes, extraction,
overflow protection and cache-aware placement, and replaced DCP's automatic pruning strategies with
deliberate management by the agent. An audit of ICM 3.x's code before publication found that about
3.5% of its runtime code, and about 1% of the repository's text overall, still derives from DCP; none
of ICM's prompts does. DCP's attribution and licence are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## For agents

[[PREMISE: for agents. What ICM changes for an agent that uses it.]]

To report a problem or contribute, load ACF's
[`contributing-to-acf`](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md)
skill and read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

ICM is released under the MIT licence: see [LICENSE](LICENSE). Its token counters ship tokenizer data
and engines derived from third-party work, each under its own licence; see
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

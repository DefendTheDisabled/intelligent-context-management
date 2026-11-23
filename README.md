# Intelligent Context Management (ICM)

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from.
In every session it manages (by default all of them, subagents included), it replaces OpenCode's
native compaction: OpenCode does not compact those sessions, and the agent manages its context
instead (see: [Superseding automatic compaction](#superseding-automatic-compaction)). ICM requires
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a fork of OpenCode v2 with a
*context subsystem*, through which a context-management plugin decides which sessions it manages and
OpenCode sends the model that plugin's managed context in place of the raw history (see:
[Context management as a host subsystem](#what-icm-introduces)). ICM does not work with other coding
agents, such as Claude Code, Cursor or Codex.

**Compaction is the wrong approach to managing context to continue work.** Context management
shouldn't be an event that happens to the agent. It should be a task that agents intelligently plan
and perform.

In OpenCode v2.2.5's native compaction, with default settings, OpenCode itself, not the working
agent's own turn, sends the conversation to a model in a separate request whose prompt asks for a
structured summary for "another agent to resume the work". That summary then replaces the older
conversation history in the model's input, except a text transcript of the most recent exchanges (the
stored session history keeps the originals), and the same session continues from it. The next
compaction is recursive: the summarizer receives the previous summary, the transcript kept beside it
and the conversation since (or less, when they do not fit the summarizer's window; see the
[comparison table](#context-optimization-versus-compaction)), writes one consolidated summary, and
again keeps only the newest exchanges beside it; the original messages are not reopened. So with each
generation, detail from the original history can only fall away, unless the agent re-reads its
source, such as a file, or the detail is restated in the conversation. Sean P. Smith, who conceived ICM, calls this
generational loss.

With ICM, the agent manages its own context as part of doing the work: deciding what it still needs is
part of working the problem. On its own initiative, at an *assessment checkpoint* that ICM opens after
a set amount of work, or when context reaches ICM's management-phase threshold, it assesses what its
context holds against the work ahead. Then it decides, item by item, what to keep as it is; what to reduce to
exact passages, to a distillation it writes of one tool output, or to both; which finished stretches of
messages to replace with a synthesis it writes; and what to remove. It does this with ICM's
`extract-distill`, `compress` and `prune` tools. Choosing well requires understanding what has been
done and what comes next, so each pass can refine the agent's understanding of the problem rather than
erode it. With ICM a session runs as work → manage → work; with automatic compaction it runs as work →
compact → recover, as the agent re-reads or re-derives what it needs that the summary left out. An
ICM agent can also release something it later needs (see: [What it costs](#what-it-costs)), but it
chooses with the next steps in view, where the summary is written to a fixed template by a separate
request. A stretch of work followed by applied management is one *management cycle*.

ICM itself selects content to take out of context in only one case, *overflow protection*. If the next
request risks exceeding the model's input limit, the hard limit above which the provider rejects a
request, ICM first tries to apply the agent's *staged queue*, edits the agent has staged but not yet
applied, if that queue is still usable. If more room is needed, it can withhold eligible tool outputs
and background subagents' results, ranked by how safely each can be recovered. Each withheld item is
replaced by a notice saying how to get it back, and the original stays in OpenCode's session storage
(see: [Superseding automatic compaction](#superseding-automatic-compaction)).

In a [replay study](#benchmarks) of four recorded sessions, an earlier OpenCode build's compaction was
forced at the points where the agent had managed its context, on copies of the same history. Given
only each context and no tools, a fresh Claude Opus 5.5 model scored 88–94% on selected questions about
earlier session material from ICM's context after three and after six management cycles, against
29–63% from compaction's context under two settings (session scores averaged within the working
agent's model family, for each setting and point), a measure of what was answerable from context, not
of task performance.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
a framework for AI agents that work together on long, complex projects; beyond acf-opencode, it needs
none of ACF's other parts.

**Status:** in development since February 2026; ICM 3.x in daily use in ACF's own work since November
2026, and ICM 2.x, for OpenCode v1, before that. ICM is designed by a person and built by AI agents:
Sean P. Smith conceived it and directs its design, ACF's agents write, review and test it,
significant changes are routinely reviewed by a model of a different family from the one that wrote
them, and ICM manages the context of the agents that build it.

**Contents:** [Core concepts](#core-concepts) ·
[Context optimization versus compaction](#context-optimization-versus-compaction) ·
[What ICM introduces](#what-icm-introduces) · [Design philosophy](#design-philosophy) ·
[Benchmarks](#benchmarks) · [Performance](#performance) · [Get started](#get-started) ·
[Roadmap](#roadmap) · [Acknowledgements](#acknowledgements) · [Contributing](#contributing) ·
[For agents](#for-agents) · [Licence](#licence) · [Contact](#contact)

## Core concepts

The idea behind it: context is the agent's active workspace, to be refined by the agent that uses it,
not overhead to be minimized. It is where the agent builds its working model of the problem.

The *working model* is the agent's current understanding of the problem: what it has established,
what depends on what, and what it has to decide next. It is distinct from the LLM itself, from any
summary the agent writes, and from the project state a system such as SAMS records across sessions
(see: [Roadmap](#roadmap)).

### Capability, not capacity

ICM manages context for what the agent can do with it. Its working definition: **context is optimized
when its composition maximizes the agent's cognitive capability for the work ahead.** The test is the
same for code, research or legal analysis, though what passes it differs: could the agent do its best
on the work ahead with exactly this context, nothing added, nothing removed? In practice that asks
whether the context still holds the exact evidence, constraints and findings the next steps need, so
the agent need not reconstruct them, without material that no longer serves. Freed space is a
by-product. A context that fills 60% of the context window, all of it useful to the work, is better
optimized than one cut to 30% that lost what the work needed. So ICM sets no utilization target, no
size to shrink context to: its management-phase threshold, described below, decides when management opens,
not how much to remove. When room does run short, the agent recovers what it needs by giving up what
serves the work least.

### More than context management

Approaches that aim mainly to recover capacity or cut token use treat context as a cost. ICM is a
workflow built around a metacognitive process instead: it makes reflection on what the work needs part
of the work. To decide what to keep, the agent thinks about its past, current and future work: what
information it needs now and later, and why; what it still has to find out; what the problem is and
what its solution will take. Whether a 400-line test log can go depends on whether the failure it
records is fixed and whether the next step relies on the log. Choosing what to keep exactly, what to
extract, what to summarize and what is noise takes that understanding. In ICM, context management is
active orientation to the work: a calibration of the agent's cognition and understanding, in which it
checks what it knows against what the work needs. The assessment is worth doing even when nothing
should change: it confirms what the next decision depends on, and can surface a missing premise or a
finding still to be made.

ICM is designed to make this a loop. Understanding the work helps the agent decide what to keep;
deciding deepens the understanding; and well-chosen edits give the next stretch of work, and the next
assessment, a better starting point. Over a session the context window's contents become a state the
agent refines in cycles, and its understanding of the problem is refined with them, in Sean's words
from his notes for this README "like the initial draft of a
hypothesis constructively refined into a PhD thesis." ICM's founding thesis is that this loop makes
agents more capable at their tasks; [Design philosophy](#design-philosophy) states where that thesis
stands.

### Work, then manage, then work

Sean models ICM's cycle on allostatic loading in physical training. A calibrated load, followed by
recovery, leads to adaptation and greater capability; overtraining instead forces recovery back to
baseline, with no adaptation. In an agent session, the load is the context that accumulates during
work, recovery is the management phase, and adaptation is a better-organized context, and
understanding, to work from. Automatic compaction is the overtraining: in OpenCode's default summary
path, a separate request replaces the older conversation history in the model's input with a
fixed-template summary, whether or not the work still needs the detail it drops, and when the work
does need it, the agent spends its next stretch recovering it. Context management is constructive
refinement. In a *work phase*, context accumulates on purpose: the agent judges what to keep best with
the material in view, and the management-phase threshold, set below the model's hard input limit,
leaves room for the work and for management itself. A *management phase* is the only time the agent
can use ICM's four management tools (`extract-distill`, `compress`, `prune` and `execute-management`;
see: [Management tools](docs/tools.md)), and is meant to turn that load into higher-signal context, so
that each stretch of work can start from a better base. Overflow protection works outside it.

A *mode* decides when ICM invites or opens management; it does not change the tools or what they do.
In every mode, ICM can open a management phase when its estimate of the context reaches the
*management-phase threshold*, by default 90% of *usable capacity*, the model's input window less
OpenCode's compaction reserve ([how it is set](docs/configuration.md#opencode-settings)); the agent can
open one itself with the `icm-cmd init-management` shell command, within limits its mode sets; and
overflow protection works. Opening a phase doesn't choose an edit; the agent still decides whether to
change anything. Which mode to use depends largely on the model and how its provider serves it:

- `optimize` is designed for the best agent performance. It adds *assessment checkpoints* after a
  configured amount of accumulated work, measured in tokens; at each, the agent assesses its context
  and then opens a management phase or simply carries on. Checkpoints let it refine its context as
  understanding forms, before capacity forces management. Each application of a staged queue changes
  earlier content, though, which can cost prompt-cache reuse past the change and, on the Claude routes
  described next, replayed thinking that follows the change.
- `compact`, which despite its name is not compaction, is designed to compensate for the loss of
  preserved thinking on Claude routes that enforce Anthropic's prefix check (see:
  [What it costs](#what-it-costs)). It aims to change earlier context on fewer occasions: its
  scheduled checkpoints come less often than in `optimize` by default, though the agent can open a
  management phase at any time during work, and capacity can still require further passes. In each
  pass, its *Structured Context Renewal* has the agent review its whole working context and stage
  selective edits with the same management tools.
- `cyclic`, the mode ICM uses when none is configured, has no scheduled checkpoints by default.

ICM never selects `compact` by itself: an `auto` setting chooses only between `optimize` and `cyclic`,
by the size of the model's context window. [Modes, thresholds and phases](docs/modes.md) gives the
defaults, how accumulated work is measured, the limits on opening a phase, and how phases close.

Refinement has a natural end, the *optimization-plateau*: the point the agent reaches when every
further edit would cost more useful context than it adds in organization or room for the work. When
the room left is too small for the work ahead, the agent gives up what serves the work least (see:
*Capability, not capacity*).

### Conservation over loss

Every edit to context loses some detail, and repeated edits of the same material compound the loss.
So ICM ranks its three tools that edit context by how much of the original each can keep, from most to
least, and the agent uses the least lossy one that serves. Each tool stages its edit, and the agent
applies the staged edits together (see: *Stage, then execute*, under
[What ICM introduces](#what-icm-introduces)). [Management tools](docs/tools.md) gives each tool's exact
rules.

- **`extract-distill`** replaces the content of one tool output, or of a subagent's result returned as
  an asynchronous Task callback (the message that delivers a background subagent's result from
  OpenCode's Task tool), with exact passages ICM copies verbatim between start and end text the agent
  names, a distillation the agent writes, or both. From sixty pages already in a tool output, the agent
  can keep the ten that matter verbatim while writing only their boundaries. The tool call stays in
  place; for a Task callback, so does the task record, including its outcome and the link to the
  subagent's session.
- **`compress`** replaces a contiguous range of messages with a synthesis the agent writes, a
  *compressed block*. In the operation's `preserve` list the agent designates which messages in the
  range, Task callback messages included, or which individual tool outputs, the compress operation
  keeps verbatim and carries into the managed context. Messages the user wrote are protected by
  default, so compress carries them through the same way.
- **`prune`** releases content that has nothing left to contribute. It replaces an ordinary
  successful tool output with a short stub, keeping the tool call and its input so the agent can see
  what was run, or a Task callback's content with a stub, keeping the task record; it can also remove
  a named compressed block outright. Genuine noise can go straight here.

Deliberate edits change only the items the agent names, each only as far as its operation allows;
everything else stays as it was, apart from a short placeholder a fully applied `compress` or
`extract-distill` call can show for text that now lives in its result. ICM changes the
*managed context*, what the model receives, not the session history, which stays raw in OpenCode's
storage. ICM makes no content judgments of its own: it does not deduplicate, purge errors or prune on
a schedule.

### What this lets an agent do

- **Keep working in one continuous session**, releasing what it no longer needs, instead of having
  native compaction replace the older conversation in its input with a summary, or starting a new
  session. Overflow protection can still fall short (see: *Superseding automatic compaction*).
- **Keep an old detail exact while releasing newer noise.** A constraint the user stated at the start
  stays verbatim because user messages are protected by default; the one failing assertion from a long
  trace can be kept exactly with `extract-distill` while the rest of the trace goes.
- **Keep track of the subagents it directs.** Distilling a background subagent's Task callback with
  `extract-distill` keeps its task record and the link to the subagent's own session, so the saved
  subagent session can still be opened by its ID. See: *Conservation over loss*, above.
- **Refine delegated work in stages.** A subagent's result is already its synthesis of what it found.
  The parent keeps it whole while its exact text is still needed, then refines it, keeping the
  conclusions the work still relies on, so delegation becomes the first stage of a multi-step
  distillation.
- **Follow a line of inquiry it might otherwise skip**, because a dead end need not stay in its context
  for the rest of the session. If the inquiry turns out to be one, the agent uses `compress` to replace
  the inquiry's messages with a short compressed block and moves on, with earlier context untouched.
  See: *Conservation over loss*, above.
- **Give subagents the same discipline.** ICM manages subagent sessions too, each with its own
  context, phases and staged queue, unless you exclude a subagent by name in ICM's settings; excluded
  subagents use native compaction
  ([ICM on acf-opencode](docs/acf-opencode.md#how-icm-runs-inside-acf-opencode)).

## Context optimization versus compaction

Compaction is how today's major coding agents handle long sessions by default:
[Claude Code](https://code.claude.com/docs/en/context-window),
[OpenAI Codex CLI](https://developers.openai.com/codex/config-reference),
[GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/prompting-and-context/context-management),
[Cursor](https://cursor.com/docs/agent/prompting),
[Google's Antigravity CLI](https://antigravity.google/docs/cli/commands/context/) and
[OpenCode](https://opencode.ai/docs/compaction), each according to its own documentation in November
2026. What each keeps differs: a text summary, selected original material, or saved state that only
the provider can interpret. Some keep the original messages stored or searchable, and Claude Code lets
the user summarize the conversation from, or up to, a chosen message, keeping the messages on the
other side of it in full. In the default, summary-based form of OpenCode's
native compaction, OpenCode chooses when to compact and a separate summarization request writes the
summary. The compaction column below is read from the source of
[OpenCode v2.2.5](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/core/src/session/compaction.ts),
with OpenCode's default settings; the ICM column is ICM on acf-opencode, with ICM's defaults. The
replay study under [Benchmarks](#benchmarks) tested an earlier OpenCode build, which differs from this
column in ways its Scope lists.

| | OpenCode's default compaction | ICM |
|---|---|---|
| **Who decides when** | OpenCode, when the estimated input tokens reach the input window less a [configured or default reserve](INSTALL.md#4-opencodes-compaction-settings), when the provider rejects a request as too long, or at the user's request | ICM can open a management phase when its estimate of the context reaches the management-phase threshold, or after overflow protection applies a staged queue or withholds output; the agent can also open one. In some modes, assessment checkpoints invite the agent to assess |
| **Who decides what survives** | A separate summarization request, whose prompt says the summary is for another agent to resume the work | The agent that goes on working with the result; overflow protection can apply the agent's staged queue and, if needed, select recoverable tool output to withhold |
| **What it works from** | The conversation as prepared for the next model request, if it fits the summarizer's input window; if not, the part before the retained recent exchanges; if that does not fit either, a text rendering without reasoning, which can be clipped (long tool outputs cut to their first and last 1,000 characters) or shortened further, dropping the oldest exchanges, if needed | The working agent's own context, and its understanding of what the work ahead needs |
| **What it produces** | One summary in a fixed seven-section template, whose sections that do not apply may be left out. The prompt asks for terse, single-line bullets that keep exact paths, commands and identifiers, and allows leaving out what the next agent can recover from the code or from the relevant files the summary lists (it asks for at most 15); OpenCode does not verify that the omitted details can be recovered from them | Per item: kept as is, exact extraction or a distillation (`extract-distill`), a compressed block over a chosen range (`compress`), or a stub or removal (`prune`) |
| **How much it replaces** | Everything except the most recent exchanges, starting at a user message, about an estimated 15,000 tokens by default, which are kept as a text transcript: reasoning left out, long successful tool outputs truncated to 1,250 characters | In a deliberate edit, only what the agent names, each only as far as its operation allows; everything else stays as it was, though a fully applied `compress` or `extract-distill` call can show a short placeholder for text now in its result |
| **The next time** | The previous summary is summarized again with the recent text kept beside it and the conversation since; the original older messages are not reopened | A compressed block is rewritten only if the agent names it in a later `compress`'s `replace` list; a later `compress` whose range contains it must otherwise carry it unchanged, and `prune` can remove a named block |

Both approaches remove detail from context: ICM's `extract-distill`, `compress` and `prune` tools
lose detail too. The difference is who decides, with what in view, and how much at a time. Over many
cycles that difference compounds:

> Multiple compactions lead to generational information loss. Multiple iterations of context
> optimization result in building and refining a working model which further advances understanding,
> which improves problem solving capabilities and the quality of work output.
>
> — Sean P. Smith, who conceived ICM, in his notes for this README

ICM rewrites a compressed block only when the agent names it, and keeps verbatim what the agent
designates. Repeated rewriting of a compressed block can still lose detail with each pass (*summary
drift*), which ICM's system prompt warns agents about; the replay study did not isolate this effect.

### Superseding automatic compaction

Overflow protection, described above, ranks tool output by kind of tool, by how safely it can be
recovered, never by its content, and summarizes none of it: outputs of tools classified as safe to
re-run, such as file reads and searches, go first; outputs whose re-run may differ or change state
come next; results to recover from storage rather than re-run, such as subagent returns and file-edit
results, come last. It can withhold output protected from the agent's own edits. When it acts, it can open
a management phase so the agent can choose its own way forward. It can still fall short of bringing a
request under the model's input limit; ICM can then warn that the request may fail, and the provider
rejects a request over its limit. [Overflow protection](docs/modes.md#thresholds-and-phases) gives
its tiers, eligibility and reports.

In the sessions ICM manages, acf-opencode turns off native compaction in all three of its forms
(automatic, on a provider's too-long rejection, and the manual `/compact` command, which answers that
it is disabled); subagents you exclude keep it. ICM is designed as a complete replacement for
compaction, with an easy way back: if you deliberately disable or remove ICM, each session it managed
is handed to native compaction at its next eligible use, continuing from one saved copy of the managed
view, while the original history remains. ICM failing to load, or an installation your configuration
still lists going missing, does not hand a session over. See: [Switching to compaction, and back](docs/acf-opencode.md#switching-to-compaction-and-back).

### What it costs

These items use the terms set out under [Core concepts](#core-concepts).

- **Context size and token cost.** Keeping more context can raise the input cost of a request, but
  that alone does not tell us which approach costs more over a whole task. [Benchmarks](#benchmarks)
  sets out both sides.
- **The agent's own effort.** Assessing and managing take extra model calls and tool calls within the
  agent's work. In the one end-to-end case study, on one long software-engineering task run by Claude
  Code and by three configurations of OpenCode with ICM in three rounds, 11 of the 12 runs passed all
  1,407 protected tests and Claude Code had the shortest wall-clock run time in every round; the case
  study does not separate ICM's own effort from other differences between the harnesses
  ([§9.2 of the study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#92-swe-marathon-one-long-task-october-2026)).
- **Prompt caching.** Applying a staged queue (see: *Stage, then execute*, under
  [What ICM introduces](#what-icm-introduces)) changes earlier content. The next request cannot reuse
  a cached prefix that spans the change; an earlier cached prefix may still match, and if none does,
  the provider processes the whole input again rather than reading it from its cache. We counted the
  cache writes that followed applications in our own use. From November 13 to 22, 2026, one OpenCode
  service recorded requests to Claude models on Anthropic's API from 633 sessions (38 top-level
  sessions, the rest subagents; mostly Claude Opus 5.5). Of the 639 applications in those sessions, all
  in `compact`, 601 were followed by a near-full cache write: on those requests the median cache read
  was about 64,500 tokens, consistent with reuse of only the tool definitions and system prompt, and the
  median write about 183,000 tokens. The estimated input cost of all the recorded requests, by
  component:

  | Component | Share of estimated input cost |
  |---|---:|
  | Cache reads | 51.8% |
  | Other cache writes, including added context and partial rewrites | 14.8% |
  | Near-full cache writes on the first request after an application | 7.1% |
  | Repeat near-full cache writes on comparable follow-up requests (cause not yet identified) | 1.7% |
  | Near-full cache writes after a gap at least as long as the expected cache lifetime | 13.6% |
  | Other near-full cache writes, such as a new session's first request | 10.9% |
  | Uncached input | <0.1% |

  Counted in tokens rather than cost, 97.5% of the input to those requests (cache reads, cache writes
  and uncached input together) was read from the cache, the requests right after applications
  included; reads are a smaller share of the cost because a cache read is priced at a small fraction
  of a cache write. The near-full writes after applications came to 8.8% of the estimated input cost,
  1.7 percentage points of it on the comparable follow-up requests. These are gross write costs, not
  the extra cost relative to a warm cache. The repeat writes' cause is unknown, so they can be neither
  attributed to ICM's design nor ruled out as a consequence of it. By ICM's own count, the median
  application freed 47% of the preceding context, leaving a smaller context for the work that follows.

  Compaction has costs of its own. OpenCode's default compaction also changes the conversation after
  the system prompt, so the request after it can need to write the condensed conversation to the
  cache. If the compacted context no longer contains something the agent needs, the agent must recover
  it elsewhere, for example by re-reading a file or repeating a search, or work without it, and
  recovery can spend more tokens. An agent using ICM can face the same choice if it releases something
  it later needs; the difference is who decides what stays. In OpenCode's default compaction, a
  separate model request writes the summary, and OpenCode uses an estimated token budget to choose
  which recent exchanges, if any, to keep as text; with ICM's deliberate edits, the agent doing the
  work chooses what to keep. At the third and sixth points of the replay study under
  [Benchmarks](#benchmarks), a reader without tools scored higher on selected pertinent questions from
  ICM's context than from either tested compaction variant in all four sessions. We expect that to
  reduce re-reading, but the study did not measure whether agents would re-read or what it would cost.
  Neither the study nor this count measured those recovery costs, the cost of compaction's cache
  writes, or what the same work would have cost without ICM.

  These cache figures describe one workload, our own heavy multi-agent use. The costs are estimates at
  Anthropic's published list prices and at the cache lifetime the harness is expected to request for
  each agent role (one hour or five minutes), not bills or subscription quota, and the categories
  classify writes by cache counts, timing and the metadata available rather than establishing their
  causes. See:
  [Cache cost in our own use, November 2026](docs/field-cache-cost-2026-11.md) for the method and
  limits.
- **Claude's preserved thinking.** On Claude models with Anthropic's
  [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
  when acf-opencode sends eligible earlier thinking blocks back with later requests, a supporting API
  checks each against the content that preceded it when it was produced (Anthropic's
  [prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
  so applying a staged queue that edits that earlier content invalidates each replayed thinking block
  that follows the edit.
  On routes where acf-opencode recognizes support for dropping invalid blocks, with thinking on
  (normally Claude 5.1 or later), it by default asks the API to drop them rather than reject the
  request for that mismatch; the model loses the dropped reasoning ([Choosing a mode](docs/modes.md#modes) gives the protocols, the setting and the
  behavior when it is unset). `compact` ([described above](#work-then-manage-then-work)) is
  designed to compensate for that loss: it aims to change earlier content on fewer occasions, and its
  renewal lets the agent carry forward in text what the next stage needs from its earlier reasoning,
  though it does not restore the dropped blocks. We, ICM's developers, run these models in `compact`.
  If Anthropic removes or fixes preserved thinking, we will revisit which mode we set for those models,
  with the aim of moving them back to `optimize`. Anthropic documents this binding; we know of no
  equivalent documented binding for the other models we run, though that is not proof that they keep
  all earlier reasoning. Sean holds that preserved thinking puts Claude models at a disadvantage under
  ICM relative to other models: he expects GPT-6.2 Sol in `optimize` to attain greater performance
  gains from ICM, relative to compaction, than Claude Opus 5.5 in `compact` does. That is his
  expectation; it has not yet been quantitatively measured.
- **Some slower requests.** On an ordinary request, ICM's own work takes far less time than ICM 2.x's
  did on OpenCode v1. In the synthetic measurements, ICM's own elapsed time was higher than ICM 2.x's
  on the request after a staged queue is applied and on requests where overflow protection acted;
  preparing the first request after a restart also took longer than the two replayed ICM 2.x
  baselines, which are not end-to-end restart measurements. See [Performance](#performance).
- **Judgment can err.** An agent can release something it later needs. It can re-read a file or re-run
  a command, and OpenCode keeps the full session history; a result that cannot be reproduced, such as
  a command's output at an earlier moment, may then be recoverable only from that stored history.
  ICM's automatic checks enforce eligibility for each requested operation (for example, an output
  still within the hold on new outputs cannot be pruned), not whether the agent's synthesis keeps
  everything the work needs. ICM itself makes mistakes too; field
  use reveals them, its checks and prompts are refined continually, and the [CHANGELOG](CHANGELOG.md)
  records the fixes.
- **A forked host.** ICM 3.x requires acf-opencode and does not run on stock OpenCode.

### Where ICM stands

Sean puts it this way, in his notes for this README:

> I believe ICM is state of the art. … I think ICM is likely the best context management system there
> is right now. Not perfect. There's plenty on my roadmap left to do; many optimizations and refinements
> to build. I expect there are lessons to be learned from competing context management systems;
> innovations to integrate. But I'd be surprised if overall ICM is not the most comprehensive and
> complete context management system available. If you are sure that there is better, let me know.

That is his belief, not a measured ranking. Our own November 2026 review of public coding agents,
provider APIs, context-management plugins and research found close relatives: systems in which the
working agent, not the harness alone, decides what to compress or drop.
[CTXAgent](https://github.com/MatthiasHBusch/CTXAgent) lets the working agent choose when to compact
an old part of the conversation into its own handoff note while keeping items it names, replace tool
results it has finished with by short stubs with its own notes, and call a recall tool that returns
archived tool results. [opencode-acp](https://github.com/ranxianglei/opencode-acp) lets the agent
select ranges to compress and later decompress them.
[Magic Context](https://github.com/cortexkit/magic-context) lets it mark items to drop and expand the
original user and assistant transcript again; its historian and scheduler manage summarization. [DCP (Dynamic Context Pruning)](https://github.com/Tarquinen/opencode-dynamic-context-pruning),
the plugin ICM was forked from, lets the agent choose ranges of messages to summarize. In the public
implementations reviewed, we did not find ICM's combination: assessment before the agent is shown any
list of items it may edit; exact extraction alongside agent-written synthesis, decided item by item;
edits applied together as one staged queue; overflow protection ranked by recoverability; and a host
subsystem whose session ownership turns native compaction off for the sessions the plugin manages. No
head-to-head comparison with another context-management system has been run. If you know of a system
that combines these, or handles one of them better, open an issue with the evidence.

## What ICM introduces

These items use the terms set out under [Core concepts](#core-concepts).

- **Judgment before permission.** At an assessment checkpoint, ICM asks the agent to assess its
  context against the work ahead and decide whether to manage. It does not list the items the agent
  may change, and the management tools cannot run until a management phase opens, so the agent judges
  its context on merit, not by working through a menu of options. In a management phase the agent can
  stage edits to items eligible for the operation it requests. By default the user's own messages are
  protected, as is any stored session-start notice, such as the snapshot of project state that SAMS,
  the Stateful Agentic Modeling System that is ACF's state system, can add to the start of a session;
  and each new tool output or Task callback is held back from management for four model steps. The
  agent can lift an item's protection until the phase ends with the `icm-cmd promote` shell command;
  promotion does not lift that step hold or a protected-file pattern you configure. See:
  [Protection](docs/configuration.md#protection).

  The design traces to ICM's first live management cycle, in February 2026. The agent was renaming
  code across ICM's own files and had loaded eleven source files for the edits. Twice before, it had
  not managed its context before running short of room, and Sean had removed those turns with
  OpenCode's `/undo` command; he had also lowered the threshold at which ICM opened a management phase
  from 96% to 94%, then 90%. When a phase finally opened, OpenCode's context display, which does not
  measure against ICM's usable capacity, read about 82%, and an urgent notice appeared alongside the
  list of outputs the agent could prune. In about 105 seconds the agent made six management calls
  (three distillations, a prune and two compress attempts, the first of which failed), with shrinking
  gaps between them and little recorded reasoning after the first; afterwards the display read about
  24%. The agent had dropped from context the source-file contents it still needed for its next edits,
  then compressed the range containing the distillations it had just written into one block that left
  out their working notes.
  An internal evaluation by ICM's development agents graded the quality of the cycle's management
  decisions C− ("pressure-driven clearance, not circumspect curation") and named among its causes the
  pressure the agent was under, the urgent wording of ICM's notices, and no assessment between
  operations. ICM no longer injects a list of editable targets. At an assessment checkpoint it asks the
  agent to judge what the work needs without supplying that list; during management the agent can
  inspect what its context holds, and what is protected, with the `icm-cmd enumerate` shell command.
  When capacity or overflow opens a phase directly, ICM's prompt still has the agent assess before it
  edits.
- **Restraint by structure, not by prohibition.** Sean saw the other side of his premise, that
  managing context is a task, early, in his notes of February 2026: "when managing context is a task,
  the studious task performer is going to attend to it, perhaps a bit too zealously", that is, managing
  more often or more aggressively than the work needs. He also judged prohibition the wrong remedy.
  Early on, so that agents could answer questions about their context management when asked, the
  ACF-modified DCP that preceded ICM removed the rules in DCP's prompt against discussing its injected
  guidance and management results. In one early session Sean then saw agents narrate their context
  management in chat, nearly a paragraph in one turn, and he judged that a new prohibition on narration
  would likely spill over into the agents' other work. The episode argued against adding a
  prohibition; the risk he had named, over-eager management, ICM meets by structure instead: the
  management tools refuse to run outside a management phase, the agent's own openings are limited by
  its mode, and its edits take effect only when the staged queue is applied.
- **Stage, then execute.** The `extract-distill`, `compress` and `prune` tools stage their edits without
  applying them. The agent normally applies the staged queue with the `execute-management` tool, as
  one batch: if the batch is refused, no edits apply. Earlier content therefore changes once rather
  than on several separate requests, each of which could break reuse of the cached prefix. Overflow
  protection can apply a staged queue before the agent executes it. A queue still staged when its phase
  closes is discarded, not applied. [Management tools](docs/tools.md) and
  [Thresholds and phases](docs/modes.md#thresholds-and-phases) give how staging is validated, what an
  applied batch guarantees, and when a phase closes.
- **Context management as a host subsystem.** In acf-opencode, OpenCode's core runtime stores each
  applied ICM decision as a record that refers to the unchanged original messages, and builds the
  managed context from those records wherever history is loaded for the model, consistently through
  undo, forks and restarts. ICM registers as the context-management owner and decides which sessions
  it manages and what the records say; OpenCode stores the records and applies them. The subsystem is
  built to serve other context-management plugins as well. See:
  [How ICM runs inside acf-opencode](docs/acf-opencode.md#how-icm-runs-inside-acf-opencode).
- **Token counting per model.** ICM has to know what an edit will free, and whether the next request
  will fit, before the provider reports. A usable reading of the input usage the provider reports
  anchors ICM's estimate of the context. ICM counts the changes since that reading locally, and can
  estimate the whole context when no usable reading applies, with tokenizers verified against the
  provider's own counts for the models and providers we have measured, and estimates for the rest.
  When the agent removes earlier reasoning on a route ICM identifies as Anthropic-family, or cannot
  identify, ICM counts no tokens as freed for that reasoning. See: [Supported models](docs/models.md).
- **Notices stored in the conversation.** By default, ICM's routine notices to the agent (status,
  phase changes and directions) are stored as ordinary messages in the conversation: normally first
  seen on the next model call, they stay in the history as ordinary, manageable content, rather than
  appearing in one request only. A notice present in one request and absent from the next changes the
  content at that position: the next request cannot reuse a cached prefix that spans it, and on Claude
  routes that enforce the prefix check, a replayed thinking block whose original prefix included the
  notice fails that check (see: [What it costs](#what-it-costs)); on GPT models, such request-only
  notices can reduce prompt-cache reuse. Request-only delivery of
  routine notices requires the user's explicit opt-in for each model, and `compact` is then unavailable
  for that model. These notices are separate from the receipts and `/icm` output ICM shows the user in
  chat, which the model does not see. See: [Notices](docs/configuration.md#notices).

## Design philosophy

These principles decide what ICM does now and what it will do next.

- **Structure determines properties.** Diamond and charcoal are both carbon; how a thing is organized
  decides what it can do. The same facts, organized into a coherent model of the problem, should
  support better reasoning than the raw record they came from: a constraint from early in a session
  kept exactly beside the code that must satisfy it is easier to apply than the same constraint a
  hundred messages back among superseded attempts. ICM's design draws on systems thinking from biology
  (load and recovery), physics and chemistry (refinement that settles at an equilibrium; in ICM, the
  optimization-plateau, where the agent judges that no further edit is worth making; see: *Work, then
  manage, then work*) and philosophy (the session's history as the foundation a working model stands
  on).
- **The system steers; the agent decides.** ICM fixes when management can happen, what the tools can
  do and what each edit may act on; what to keep, change or release is the agent's judgment. It draws
  on the reasoning models already have, in particular their ability to judge which evidence the work
  will need later, rather than scripting their behaviour, and is built for the strongest models now
  and stronger ones later.
- **Natural language is code.** ICM's prompts and notices are engineered as executable structure: a
  directive names a procedure already written in ICM's system prompt, the way code calls a function.
  For example, a notice that tells the agent to "respect phase boundaries" invokes the system prompt's
  Phase Discipline protocol rather than restating it, and the agent then keeps each act in its phase:
  work in a work phase, assessment at a checkpoint, and editing only after a management phase opens.
  Runtime text must give its reader something to act on. One consolidation cut the prompt for `optimize` mode with all tools enabled, tool guidance
  included, from 9,024 tokens to 5,330.
- **Search, not recall.** By design, ICM keeps no separate recall store of the context the agent
  releases and gives the agent no tool to put released content back into context. Output that
  overflow protection withholds is different: its notice says how to read the saved original. An agent does not usually need its
  earlier context back. It needs the data relevant to its work, in the session or outside it, so the
  right tool is search. OpenCode keeps the full session history, so the raw record stays in its
  storage, but ICM itself gives the agent no tool to read it back: recovering an exact result that was
  neither indexed nor reproducible requires access to a saved copy; in ACF, SAMS provides keyword search and, where embeddings are available for the indexed material,
  semantic search over project state, indexed project files and indexed past sessions, though not
  every raw tool output is indexed; without ACF, the agent can re-read files and re-run commands. A
  recall store of managed-away material (called *consolidated context*), and handing one agent's managed context to
  another, were explored early; given good search, Sean judged a separate recall subsystem unnecessary
  machinery.
- **Invoke, don't depend.** ICM's prompts name ACF's capabilities, such as its Reasoning Protocol
  (reasoning before action and reassessing after it) and Self-Verification (verifying work before
  delivering it or releasing its context), so that agents use them when the framework is present, and
  say what to do when it is not. For example, ICM's system prompt asks the agent to apply
  Self-Verification before releasing context and also states the check itself: inspect each target
  against what the work ahead needs.
- **A thesis held to evidence.** ICM rests on a thesis: a context window full of optimized, high-signal
  content extends an agent's capabilities rather than degrading them. Sean is plain about its status in
  his design notes: "I wouldn't call my thesis a proved fact; however, I will discuss it as if it is an
  expected outcome, because I think it highly probable that my thesis is correct." The replay study
  measures what context retains; better task performance is what we expect from that, and the effect
  of that retention on task performance has not yet been quantitatively measured.

## Benchmarks

**We found no public benchmark we could run for what ICM is for.** ICM is built for long, judgment-heavy work: tasks long enough to fill the context window many times over, that span several disciplines, whose answers cannot be checked automatically, and where deciding when the work is done, and done well, is itself a judgment. No public benchmark we found measures how context management affects agents on such work. The nearest evaluation we found, AA-Briefcase in Artificial Analysis's [Intelligence Index v5](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5) (October 2026), uses multi-week projects, but its official tasks are private and [run independently in Artificial Analysis's own harness](https://artificialanalysis.ai/methodology/intelligence-benchmarking#aa-briefcase), so the published evaluation neither compares ACF or ICM nor tests how context carries from one task to the next. On some tasks, Claude Code or another harness may well be faster and cheaper; on complex, long-horizon work, ACF and ICM could prove much better than other harnesses, or worse, and no public benchmark yet answers that. So we measured what we could: what an agent's context still holds after repeated management, compared with compaction.

**How we tested it.** We replayed four recorded sessions, using the recorded sequence of the work rather than re-running the agents. In them, agents using a then-recent ICM build worked on parts of ACF other than ICM, two by Claude Opus 5.5 in `compact` mode and two by GPT-6.1 Sol in `optimize` mode. ICM's context at each point was the recorded context after the agent's management, without its reasoning. At each of the six points where the agent had managed its context, we forced the compaction of an earlier OpenCode build than the one the comparison table above describes (see Scope) to run on a copy of the same history, reconstructed from its text and tool calls, in two compaction *arms*, each a context variant given to the reader: one with that build's default verbatim tail of recent messages, kept word for word beside the summary, and one with a larger tail, to bring the compacted context's size closer to ICM's. The larger tail's budget at each point was ICM's *net context size* (estimated tokens excluding the shared start-of-session state and verified duplicate text left by management calls) minus the size of the default arm's summary, capped from the second point below the material added since the previous compaction. Each later compaction updated its own arm's previous summary. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered that session's selected questions from each context, three times per context. The scores count only questions labelled *pertinent* at that point, about material the session's later work depended on, that earned at least 0.75 credit in the source-evidence-only control. GPT-6.1 Sol agents wrote the questions; blind audits checked the answer keys against the session history, and fresh GPT sessions graded the answers alongside rule-based scoring: answers with an objective key were scored by rule-based matching, with the grader as an agreement check, and the rest by the grader's judgment of each key element of the answer.

**What we found.** After three and after six management cycles, markedly more of the pertinent material was answerable, without re-reading, from ICM's context than from compaction's, in all four sessions and against both compaction arms. The table gives the study's recorded scores as averages for each model family over its two sessions. A score is the share of available credit on those eligible questions, with partial credit for a partial answer and none for only saying where an answer could be found; each session's score averages its three reader samples. *Family* is the working agent's model family, and *Point* the management point, of the six replayed, at which the contexts were compared. Sizes are gross, in thousands of estimated tokens (characters ÷ 4), ranging over the family's two sessions: they include any such management-call text and each session's 33–46K-token start-of-session state, which was kept out of compaction and given unchanged to every context.

| Family | Point | Agent using ICM | Compaction, default tail | Compaction, larger tail |
|---|---|---|---|---|
| Claude | 3rd of 6 | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| Claude | 6th of 6 | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 3rd of 6 | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| GPT | 6th of 6 | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

At the 3rd and 6th points, every *session-level lead* (ICM's score minus one compaction arm's, in one session) held when a fresh GPT model re-graded 62 edge-case answers without labels identifying their source context (42 of the reader's "not in context" answers whose answer text was non-empty, seven correct but hedged answers the original scoring had scored zero, and 13 other disagreements between the rule-based scoring and the grader), and when scoring was deliberately tilted in compaction's favour: for eligible pertinent answers in the two compaction arms, full credit for every non-empty "not in context" answer and every disputed objective answer, and for other answered objective answers the higher of their original credit and the grader's element score, with all other credit, ICM's included, unchanged. Under both checks the smallest lead was 19.4 percentage points, for Claude session 1 against the larger-tail arm at the 6th point. These checks do not address the choice of questions. Two methods audits, by a GPT and a Claude model not involved in the study, found no invalidating defect in this bounded replay, and a further fresh GPT model checked the revised scores, recomputing the original, re-graded and over-credited figures. All the documented reviews were by AI models; no human has re-scored the study.

**What we expect it means for your work.** What the agent judges it needs can stay in its context, and in this study the pertinent material largely did, so we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference: the effect of that retention on task performance has not yet been quantitatively measured. At the later replay points ICM's contexts were larger, and the study did not measure spend. Default summary-based compaction lets context grow until its threshold or OpenCode's manual `/compact` command, then adds a summarization request, and recovery work when the agent needs what the summary left out: re-reading files, re-running commands and re-deriving findings. ICM spends tokens on assessment and management, and an applied edit can cause reprocessing. We have not measured which approach uses more tokens or costs more over the long, complex work ICM is built for. By our inference, work on long tasks also suffers when it is carried out from context never curated to the task.

**Scope.** This exploratory replay measured what was answerable from context, not task performance. Its limits, each set out in the [study report](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#5-what-this-shows-what-we-expect-it-means-and-its-scope), with the full method, sensitivities (re-analyses labelled beside the original scores) and a separate end-to-end case study:
- four sessions, chosen by the study's author, not at random, from sessions that passed a filter that did not look at outcomes (a recent ICM build, at least five management events, and work not about ICM itself), before this replay produced any results; one had already been used in an earlier pilot, which compared one ICM management event with one compaction at each of three recorded events (§9.1 of the study);
- an earlier OpenCode build, which capped each tool output sent to the summarizer at 2,000 characters; both compaction arms used its stock prompt on a copy of the history without the session's reasoning, while the working agent made ICM's edits with its reasoning available;
- no test of naturally triggered compaction in a live session, where it can receive the session's reasoning;
- a question mix that deliberately favoured early material and detail beyond the first 2,000 characters of a tool output, which the earlier build's cap kept from its summarizer;
- larger contexts, which may explain part of the lead: in the three cases at the 1st of the six replay points where compaction with the larger tail came within 15% of ICM's [net context size](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#45-size-and-the-first-point-where-compaction-tied-or-won), that arm won once, tied once and nearly tied once (98.3% against ICM's 100%);
- a reader without tools, so the cost of recovering what a compacted context lacked was not measured.

**Run your own evaluation.** If you hold hard private problem sets, ones you know the answers to, that capable models have failed, and that you would be surprised to see a model solve, we invite you to set up ACF, with ICM, and give capable models those problems again. Sean believes people will notice the difference when they use ACF rather than OpenCode or Claude Code; that has not yet been quantitatively measured. In his view, the most useful real-world test is people's experience after using ACF in their own work for a couple of weeks, together with any analytical report their ACF agents produce on how their work changed compared with the harness their projects used before.

### Performance

Measured in November 2026 on synthetic 20,000-message sessions with a mock model in place of a provider, so no provider time is included, on one Windows machine. Figures are milliseconds of ICM's own part of the request (for ICM 3.x, its work in the functions acf-opencode calls; for ICM 2.x, its replayed plugin hooks, and for the ordinary-request row its message transform hook alone), not total request latency, unless marked. The ordinary-request figures are from the final check on November 9, the others from November 8; [Performance in detail](docs/performance.md) gives the method and fuller figures.

| Request | ICM 3.x on acf-opencode | ICM 2.x on OpenCode v1 |
|---|---|---|
| An ordinary request (median) | 21 | 834 |
| A request that opens a management phase (95th percentile) | 844 | 762 |
| The request after the agent applies its staged queue (median; 95th percentile) | 765; 1,668 | 654; 711 |
| A request on which overflow protection acts (median) | 2,193 | 929 |
| The first request after a restart (median; for ICM 3.x, wall-clock time to prepare the request) | 2,913 | 2,459 or 554, see below |

For the first request after a restart, ICM 3.x's preparation is the same whether a user's message or a resumed tool loop starts it, so its one figure is compared with two baselines from the replay of ICM 2.x's hooks. 2,459 ms is its request hooks plus its handling of the user's message, for work that a user's message starts; ICM 3.x takes about 1.2× that. 554 ms is the hooks alone, the comparator for an eligible suspended tool loop that acf-opencode resumes automatically after a restart; OpenCode v1 did not resume such loops, so this is not a measured v1 resume. ICM 3.x takes about 5.3× that. In one synthetic restart of 100 sessions at once, with a warmed OS file cache, the median first request took 42.7 seconds, against 11.2 seconds for the same sessions with a context-management plugin whose hooks do nothing; making that fast is deferred to future work on multi-core execution in OpenCode.

These slower figures are for particular events, not every request, and they buy what the subsystem provides: each decision is kept as a record over the unchanged session history, applied wherever history is loaded, and carried through undo, forks and restarts. Sean accepted that trade, and expects further gains from multi-core execution in OpenCode and from implementing OpenCode and ICM in Rust; those are expectations, not commitments.

## Get started

- **acf-opencode**
  [`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1) or a
  later release that keeps the interfaces ICM relies on
  ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)). ICM runs only on
  acf-opencode; on stock OpenCode v2 it loads, logs an "ICM inactive" warning (also shown as a pop-up
  in an attached terminal interface) and installs no management tools
  ([INSTALL.md](INSTALL.md#6-restart-and-check)).
- **Tested build:** each ICM release's notes name the acf-opencode release, and the Bun version running
  it, that the ICM release was tested with. See the
  [latest release](https://github.com/DefendTheDisabled/intelligent-context-management/releases/latest),
  or the notes for the version you install.
- **To build ICM:** Git, Node.js with npm, and Bun 1.4.2 or later. ICM installs as a *packet*: a folder
  built from the source, holding ICM's code, its runtime dependencies and its tokenizer data, which
  OpenCode loads by its path. There is no prebuilt installer yet.
- **Platforms:** developed and used daily on Windows. On Linux, tokenizer conformance and earlier
  command-line and packaging checks have passed, not end-to-end qualification of this release; macOS
  has not been qualified.
- **Models:** in daily use, as of November 2026, with Claude Opus, Sonnet and Fable 5.x, GPT-6.x and
  DeepSeek V4.1 Flash. Gemini is not supported: ICM counts most Gemini models only by a general
  estimate, and we do not qualify or maintain Gemini for ongoing use, though one Antigravity Gemini
  route's token counting was measured. See [Supported models](docs/models.md).

[INSTALL.md](INSTALL.md) walks through building the packet, adding it to acf-opencode, and checking,
upgrading and removing it. Two OpenCode settings matter: `compaction.buffer`, the reserve OpenCode
subtracts from the input window to give usable capacity, on which ICM's thresholds are based, and
`compaction.auto`, which should stay on, its default, so that sessions ICM does not manage keep
automatic native compaction. With no mode configured, ICM uses `cyclic`. For Claude on a route that
enforces Anthropic's prefix check (for example, Claude 5.1 or later through Anthropic's API or Amazon
Bedrock; see: [What it costs](#what-it-costs)), we recommend setting `compact` in ICM's settings
file, `icm.jsonc`, under `contextAwareness.modelModes`, with an exact `provider/model` key, the
provider and model IDs OpenCode uses for that model:

```jsonc
{ "contextAwareness": { "modelModes": { "<provider>/<model-id>": "compact" } } }
```

See [Choosing a mode](docs/modes.md#modes). ICM's debug logs and request snapshots are off by default
([Diagnostics](docs/configuration.md#diagnostics-are-off-by-default)).

**Documentation:**
- [Modes, thresholds and phases](docs/modes.md): when the agent manages its context, and which mode
  suits which model.
- [Management tools](docs/tools.md) and [commands](docs/commands.md) (`/icm`, typed in chat, and
  `icm-cmd`, run in a shell).
- [Configuration](docs/configuration.md): settings, protection, diagnostics and log retention.
- [Supported models](docs/models.md): how each model's text is counted.
- [ICM on acf-opencode](docs/acf-opencode.md): how ICM replaces native compaction, and switching back.
- [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).
- [Performance in detail](docs/performance.md), [cache cost in our own use](docs/field-cache-cost-2026-11.md),
  [tests](tests/README.md) and the [CHANGELOG](CHANGELOG.md).

## Roadmap

**ICM in ACF.** ACF maintains the agents' understanding of their work at two levels: in an agent's
context during a session (ICM), and in each project's recorded state across sessions (SAMS, ACF's
state system). The two are designed to form a loop. Optimizing context improves the agent's
understanding of its work; during the work, agents deliberately record what they learn as project
state in SAMS; a later session can start with a selected snapshot of that state in its context and
search it for more as needed, so it reasons and manages its context from a stronger start. ICM works
alongside SAMS, another state or memory system, or none; it needs no integration with them, though it protects a
stored session-start notice such as SAMS's snapshot by default.

**Context management as the standard.** We built a context subsystem into acf-opencode for engineering
reasons. As a plain plugin, ICM 2.x on OpenCode v1 applied its decisions by rewriting each request's
messages in a plugin hook: in a synthetic 20,000-message session its own part of an ordinary request
took a median of 834 ms, against 21 ms for ICM 3.x on acf-opencode (see: [Performance](#performance)).
Making the same approach work on OpenCode v2 was inefficient and had intrinsic problems: a plugin hook
had no host-coordinated records of ICM's decisions and could not present them consistently across
every place OpenCode loads history for the model, or across undo, forks and restarts, and ICM's
message-transform hook did not see the fully assembled model request before encoding. Even the v1
arrangement was suboptimal. So in acf-opencode the
core runtime stores management decisions as records over the unchanged history, presents the managed
context wherever history is loaded for the model, keeps it consistent through undo, forks and
restarts, and turns native compaction off for the sessions a plugin manages; the plugin decides how
context is managed. The subsystem is meant as a home for context-management
plugins, with ICM the first, and is designed to stay efficient with 50 or more agents working at once
in one OpenCode service; synthetic tests have exercised 50 sessions in one process, not 50 real
agents. Our goal is for context management to replace automatic compaction as the standard way agents
work through long sessions.

ICM is part of a larger plan. ACF's first release brings out all but the last of these parts on the
same day; the cross-service Interlink client and skill are included with acf-opencode:

- **acf-opencode**, the OpenCode v2 fork ACF runs on, with the context subsystem ICM relies on; the
  built-in Interlink tool, which sends messages between sessions on the same OpenCode service, as
  agents' permission rules allow; a session tree view, showing each session with the subagent sessions
  it started; and configurable per-turn limits on the subagents a subagent may start. Each release is
  a fixed, tagged version; ICM states the minimum release it requires, and each ICM release names the
  one it was tested with.
- **ICM**, this repository: context management by the agent doing the work, replacing compaction in
  the sessions it manages.
- **SAMS**, the Stateful Agentic Modeling System, ACF's state system: agents record what they learn as
  project state, and later sessions, whether primary (a root session with no parent) or subagent, can
  start from that state and search it. Its code and documentation are in its
  [repository](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system). See: *ICM in
  ACF*, above.
- **ISC**, InterSession Coordination: for sessions working at the same time, a shared plan, a message
  log and a machine queue that serializes the sessions that claim a place in it for whole-machine work,
  such as GPU or load-sensitive test runs, with a console in acf-opencode's terminal interface.
- **Interlink across OpenCode services**: a command-line client and its skill, shipped in acf-opencode,
  which let a session send work to sessions on another OpenCode service on the same computer. Native
  Interlink between services is in development.
- **The ACF hub**, ACF's main
  [repository](https://github.com/DefendTheDisabled/agentic-collaboration-framework): its system
  protocols, role prompts, skills and onboarding.
- **Kbase_Prime**: a curated knowledge base built on SAMS, with document intake and page-level citation
  for source collections; its intake will also give SAMS PDF and DOCX parsing. Planned, with no date
  yet.

This roadmap is updated as the plan changes. To help build it, see [Contributing](#contributing).

## Acknowledgements

ICM began as a fork of [Dynamic Context Pruning (DCP)](https://github.com/Tarquinen/opencode-dynamic-context-pruning)
v2.0.0 by Daniel Smolsky ([tarquinen](https://github.com/Tarquinen)) and contributors. DCP's tools,
command system, configuration infrastructure and plugin architecture are the foundation ICM was built
on. ICM's redesign added the conservation-first approach, management phases and modes, extraction,
overflow protection and notices stored in the conversation, and replaced DCP's automatic pruning
strategies (deduplication, removal of superseded writes and purging of errors) with deliberate
management by the agent. An audit of ICM 3.x's code before publication found that about 3.5% of its
runtime code, and about 1% of the repository's text overall, still derives from DCP, unchanged or
adapted; none of ICM's prompts does. DCP's attribution and licence are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## For agents

If ICM manages your session (ICM's instructions are in your system prompt, and the
`icm-cmd context-status` shell command reports your phase), your context is yours to curate, and
ICM's system prompt tells you how:
assess at assessment checkpoints, where "keep working" is a valid answer; manage only inside a
management phase, with the least lossy management tool that serves; and apply your staged queue in one
batch with the `execute-management` tool, since a queue still staged when the phase closes is
discarded.

If you were sent to find an alternative to compaction, [INSTALL.md](INSTALL.md) walks through setting
up ICM, starting from acf-opencode.

To report a problem or contribute, load ACF's
[`contributing-to-acf`](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md)
skill, or read it at that link if it is not installed, and read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

ICM is released under the MIT licence: see [LICENSE](LICENSE). Its token counters ship tokenizer data
and tokenizer engines (compiled WebAssembly code) derived from third-party work, each under its own
licence; see
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

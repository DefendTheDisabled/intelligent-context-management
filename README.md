# Intelligent Context Management (ICM)

ICM lets the agent doing the work decide what stays in its context window, the active workspace it
reasons from. In every session it manages (by default all of them, subagents included), it replaces
OpenCode's native compaction. ICM is a context-management plugin for
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode) (ACF-OC), the fork of
[OpenCode](https://github.com/anomalyco/opencode) v2 that the Agentic Collaboration Framework (ACF)
runs on. It requires acf-opencode's *context subsystem*, through which a context-management plugin
manages sessions in place of compaction. ICM does not run on upstream OpenCode, and is not able to
work with other coding harnesses, such as Claude Code, Codex, or Google Antigravity.

**Compaction is the wrong approach to managing context to continue work.** Context management
shouldn't be an event that happens to the agent. It should be a task that agents intelligently plan
and perform.

In OpenCode v2.2.5's native compaction, with default settings, a separate summarization request
condenses the conversation into one summary. The summary then replaces the older conversation in the
model's input, except a text transcript of the most recent exchanges; the stored session history keeps
the originals. The next compaction is recursive: it summarizes that summary again, with the recent
text kept beside it and the conversation since (shortened if they do not fit). With each compaction
event, details are lost and understanding is degraded, and agents must recover from that injury.
Sean P. Smith, who conceived ICM, refers to this as generational loss.

With ICM an agent's management of context is part of performing its work. The act of assessing what
information it needs and why is part of modeling and solving problems. The agent makes that
assessment on its own initiative, at an *assessment checkpoint* in the modes that schedule them, or
when context reaches ICM's management-phase threshold, weighing what its context holds against the
work ahead. The assessment can show that the context already serves the work. Where it does not, the
agent decides in a *management phase*, item by item, what to keep as it is, what to reduce to exact passages or
a distillation, which finished stretches of work to replace with a synthesis it writes, and what to
remove, using ICM's `extract-distill`, `compress` and `prune` tools. These edits change what the model
is sent, not the saved session history. Choosing well requires understanding what has been done and
what comes next, so each pass can refine the agent's understanding of the problem rather than erode
it.

With ICM a session runs as work → manage → work; with automatic compaction it runs as work → compact →
recover, where the agent re-reads or re-derives what it needs if the compacted context left it out. A
stretch of work followed by applied management is one *management cycle*.

Major context edits are model-driven except in one case, *overflow protection*: if the next request
risks exceeding the model's input limit, ICM first tries to apply any usable staged management
operations held in queue awaiting application via `execute-management`. If more capacity needs to be
recovered, it can withhold eligible tool outputs or background subagents' results, ranked by how
safely they can be recovered. Each withheld item stays in OpenCode's storage behind a notice saying how to get it
back, and ICM tells the agent what it did.

In a [replay study](#benchmarks) of four recorded sessions, we forced an earlier OpenCode build's
compaction at each point where the working agent had managed its context, under two settings for how
much recent text it keeps. A fresh Claude Opus 5.5, given one context at a time and no tools, then
answered selected questions about material the session's later work depended on. After three and
after six management cycles, its scores, averaged by the working agent's model family, were 88–94%
from ICM's context and 29–63% from compaction's, though ICM's contexts were larger. The study
measured what remained answerable from context, not task performance.

ICM is part of [ACF](https://github.com/DefendTheDisabled/agentic-collaboration-framework), a
multi-agent framework for long-horizon work that spans many sessions. In ACF the user works with one
primary agent, the Principal, a principal in the sense of a research project's principal
investigator. It delegates work to subagents in ACF's other roles. ICM lets each of those agents
refine the context it works from within a session; SAMS, ACF's state system, keeps each project's
state across sessions, for the projects set up to use it. Beyond acf-opencode, ICM needs none of ACF's other parts.

**Status:** in development since February 2026; ICM 3.x in daily use since November 2026, and ICM 2.x,
for OpenCode v1, in ACF's own work before that. ICM was conceived by Sean P. Smith, who directs its
design in collaboration with ACF agents, who write, review and test it.

**Contents:** [Core concepts](#core-concepts) ·
[Context optimization versus compaction](#context-optimization-versus-compaction) ·
[What ICM introduces](#what-icm-introduces) · [Design philosophy](#design-philosophy) ·
[Benchmarks](#benchmarks) · [Performance](#performance) · [Get started](#get-started) ·
[Roadmap](#roadmap) · [Acknowledgements](#acknowledgements) · [Contributing](#contributing) ·
[For agents](#for-agents) · [Licence](#licence) · [Contact](#contact)

## Core concepts

Context is the agent's active workspace, to be refined by the agent that uses it, not overhead to be
compacted. It is where the agent builds its working-model.

The *working-model* is the agent's current understanding of the problem: what it has established, what
depends on what, and what it has to decide next.

### Capability, not capacity

**Context is optimized when its composition maximizes the agent's cognitive capabilities and task
performance for the work ahead.** The test is the
same for code, research or legal analysis, though what passes it differs: could the agent do its best
on the work ahead with exactly this context, nothing added, nothing removed? Freed space is a
by-product. A context that fills 60% of the context window, all of it useful to the work, is better
optimized than one cut to 30% that lost what the work needed. So ICM sets no utilization target, no
size to shrink context to: its management-phase threshold decides when management opens, not how much
to remove. When room does run short, the agent recovers what it needs by giving up what serves the work
least.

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
agent refines in cycles, in Sean's words from his notes for this README "like the initial draft of a
hypothesis constructively refined into a PhD thesis." ICM's founding thesis is that this loop makes
agents more capable at their tasks; [Design philosophy](#design-philosophy) states where that thesis
stands.

### Work, then manage, then work

Sean models ICM's cycle on allostatic loading in physical training. A calibrated load, followed by
recovery, leads to adaptation and greater capability; overtraining instead forces recovery back to
baseline, with no adaptation. In an agent session, the load is the context that accumulates during
work, recovery is the management phase, and adaptation is a better-organized context, and
understanding, to work from. In Sean's analogy, automatic compaction is the overtraining: it injures
the work, and when the work needs what the compacted context no longer holds, the agent spends its
next stretch recovering it. Context management is constructive refinement. In a *work phase*, context
accumulates on purpose, because the material in view gives the agent the most to judge relevance from. A
*management phase*, the only time the agent can use ICM's management tools, is meant to turn that load
into higher-signal context, so that each stretch of work can start from a better base.

A *mode* decides when ICM invites or opens management; it does not change the tools or what they do.
In every mode, ICM can open a management phase when its estimate of the context reaches the
*management-phase threshold*, by default 90% of *usable capacity*, the model's input window less
OpenCode's compaction reserve ([how it is set](docs/configuration.md#opencode-settings)); the agent can
open one itself with the `icm-cmd init-management` shell command, within limits its mode sets; and
overflow protection works. Opening a phase doesn't choose an edit; the agent still decides whether to
change anything. Which mode to use depends largely on the model and how its provider serves it:

- `optimize` is designed for the best agent performance. It offers *assessment checkpoints* after a
  configured amount of accumulated work, measured in tokens: the agent assesses its context during the
  work phase, then opens a management phase or simply carries on. Checkpoints let it refine its context
  as understanding forms, before capacity forces management.
- `compact`, which despite its name is not compaction, is designed to compensate for the loss of
  reasoning on models whose provider drops it after an edit to earlier conversation: Claude with
  Anthropic's preserved thinking, and GPT-6.2 or later on OpenAI's API (see:
  [What it costs](#what-it-costs)). It aims to change earlier context on fewer occasions: its
  scheduled checkpoints come less often than in `optimize` by default, though the agent can open a
  management phase at any time during work, and capacity can still require further passes. In each
  pass, its *Structured Context Renewal* has the agent review its whole working context and stage
  selective edits with the same management tools.
- `cyclic` has no scheduled checkpoints by default.

Unless you set a mode, ICM makes a *built-in choice* for each request: `compact` for Claude 5.1 or
later on the `anthropic` and `amazon-bedrock` providers (Anthropic's API and Amazon Bedrock) and for
GPT-6.2 or later on the `openai` provider (OpenAI's API), recognizing the model by the ID sent to the
provider. For every other model it picks `optimize` or `cyclic` by the size of the model's context
window: `optimize` at 300,000 tokens or more. Setting `auto` makes the same choice. `compact` needs
stored notice delivery, the default; under request-only delivery, which you opt into per model, it
runs as `optimize`. Any other mode you set takes precedence, whether for one model, for an agent or
globally: a global `"mode": "optimize"` gives Claude and GPT-6.2 `optimize` too,
unless a rule for the model or the agent's own mode says otherwise
([Choosing a mode](docs/modes.md#modes)).

The refinement of context has a logical endpoint, the *optimization-plateau*: the point the agent reaches when every
further edit would cost more useful context than it adds in organization or room for the work.

### Conservation over loss

Every edit to context loses some detail, and repeated edits of the same material compound the loss.
So ICM ranks its three tools that edit context by how much of the original each can keep, from most to
least, and the agent uses the least lossy one that serves. Each tool stages its edit, and the agent
applies its *staged queue* of edits together (see: *Stage, then execute*, under
[What ICM introduces](#what-icm-introduces)). [Management tools](docs/tools.md) gives each tool's exact
rules.

- **`extract-distill`** replaces the content of one tool output, or of a subagent's result returned as
  an asynchronous Task callback (the message that delivers a background subagent's result from
  OpenCode's subagent tool), with exact passages ICM copies verbatim between start and end text the agent
  names, a distillation the agent writes, or both. From sixty pages already in a tool output, the agent
  can keep the ten that matter verbatim while writing only their boundaries. The tool call stays in
  place; for a Task callback, so does the task record, including its outcome and the link to the
  subagent's session.
- **`compress`** replaces a contiguous range of messages with a synthesis the agent writes, a
  *compressed block*. In the operation's `preserve` list the agent designates which messages in the
  range, Task callback messages included, or which individual synchronous tool outputs, the compress
  operation keeps verbatim and carries into the managed context. Messages the user wrote are protected
  by default, so compress carries them through the same way.
- **`prune`** replaces the content of an ordinary successful tool output, or of a Task callback, that
  has nothing left to contribute with a short stub, keeping the tool call or the task record, and can
  remove a compressed block outright. Genuine noise can go straight here.

The agent's deliberate edits change only the items it names, each only as far as its operation
allows; everything else stays as it was, apart from the shorter form an applied `compress` or
`extract-distill` call can show for text that now lives in its result. ICM changes the *managed
context*, what the model receives, not the session history, which stays raw in OpenCode's storage. ICM
makes no content judgments of its own: it does not deduplicate, purge errors or prune on a schedule.

![OpenCode's terminal during an ICM management phase: two compress edits staged, then applied together](docs/images/ICM-management-phase-collapsed-view.png)

*A management phase in OpenCode's terminal. The agent stages two `compress` edits, then applies both at once with `execute-management`; ICM's receipts in chat report each step.*

![The same management phase with ICM's receipts expanded](docs/images/ICM-management-phase-expanded-view.png)

*The same pass with the receipts expanded: each staged edit's topic and what it covers, then the applied batch.*

### What this lets an agent do

- **Keep working in one continuous session**, releasing what it no longer needs instead of being
  compacted or starting over.
- **Keep an old detail exact while releasing newer noise**: a constraint stated at the start, or the
  one failing assertion from a long trace, can stay verbatim while everything around it goes.
- **Keep track of the subagents it directs.** Distilling a background subagent's Task callback with
  `extract-distill` keeps its task record and the link to the subagent's own session, so that full
  session stays reachable. See: *Conservation over loss*, above.
- **Refine delegated work in stages.** A subagent's agent-to-agent (A2A) return, its final answer to the agent that
  started it, can already be a synthesis of what it found.
  The parent keeps it whole while it is load-bearing and refines it once it is not, so delegation
  becomes the first stage of a multi-step distillation.
- **Follow a line of inquiry it might otherwise skip.** If the inquiry turns out to be a dead end, the
  agent uses `compress` to replace the inquiry's messages with a short compressed block and moves on,
  with earlier context untouched. See: *Conservation over loss*, above.
- **Give subagents the same discipline.** ICM manages subagent sessions too, unless you exclude them
  by name in ICM's settings; excluded subagents keep native compaction
  ([ICM on acf-opencode](docs/acf-opencode.md#how-icm-runs-inside-acf-opencode)).

## Context optimization versus compaction

Compaction is how today's major coding agents handle long sessions by default:
[Claude Code](https://code.claude.com/docs/en/context-window),
[OpenAI Codex CLI](https://developers.openai.com/codex/config-reference),
[GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/prompting-and-context/context-management),
[Cursor](https://cursor.com/docs/agent/prompting),
[Google's Antigravity CLI](https://antigravity.google/docs/cli/commands/context/) and
[OpenCode](https://opencode.ai/docs/compaction), each according to its own documentation in November
2026. What each keeps differs (a text summary, selected original material, or opaque saved state from
the provider); some keep the original messages stored or searchable, and Claude Code lets the user
choose the message from which, or up to which, the conversation is summarized. In the default,
summary-based form of OpenCode's native compaction, OpenCode chooses when to compact and a separate
summarization request writes the summary. The compaction column below is read from the source of
[OpenCode v2.2.5](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/core/src/session/compaction.ts),
with default settings; the ICM column is ICM on acf-opencode, with its defaults.

| | OpenCode's default compaction | ICM |
|---|---|---|
| **Who decides when** | OpenCode, when the estimated input tokens reach the input window less a [configured or default reserve](INSTALL.md#4-opencodes-compaction-settings), on a provider context-length error, or at the user's request | Reaching the management-phase threshold, an applied overflow recovery, or the agent's own choice can open a management phase; in some modes, assessment checkpoints invite the agent to assess |
| **Who decides what survives** | A separate summarization request, whose prompt says the summary is for another agent to resume the work | The agent that goes on working with the result; overflow protection can apply the agent's staged queue and, if needed, select recoverable tool output to withhold |
| **What it works from** | The full prepared conversation, or its history before the retained exchanges, if that fits the model's input window; otherwise a text version without reasoning, whose long tool outputs can be truncated to their first and last 1,000 characters, and whose oldest exchanges can be dropped, if it must be shortened | The working agent's own context, and its understanding of what the work ahead needs |
| **What it produces** | One summary in a fixed seven-section template, whose inapplicable sections may be left out. The prompt asks for terse, single-line bullets that keep exact paths, commands and identifiers, and allows leaving out what the next agent can recover from the code or from the relevant files the summary lists | Per item: kept as is, exact extraction or a distillation (`extract-distill`), a compressed block over a chosen range (`compress`), or a stub or removal (`prune`) |
| **How much it replaces** | The older conversation, except the most recent exchanges, about 15,000 tokens' worth by default, which are kept as a text transcript: reasoning left out, long successful tool outputs truncated to 1,250 characters | In a deliberate edit, only what the agent names, each only as far as its operation allows |
| **The next time** | The previous summary is summarized again with the recent text kept beside it and the conversation since; the original older messages are not reopened | A compressed block is rewritten only if the agent names it |

Both approaches remove detail from context: ICM's `extract-distill`, `compress` and `prune` tools
lose detail too. The difference is who decides, with what in view, and how much at a time. Over many
cycles that difference compounds:

> Multiple compactions lead to generational information loss. Multiple iterations of context
> optimization result in building and refining a working-model which further advances understanding,
> which improves problem solving capabilities and the quality of work output.
>
> — Sean P. Smith, who conceived ICM, in his notes for this README

ICM rewrites a compressed block only when the agent names it, and keeps verbatim what the agent
designates. Repeated rewriting of a compressed block can still lose detail with each pass (*summary
drift*), which ICM's system prompt warns agents about; the replay study did not isolate this effect.

### Superseding automatic compaction

Overflow protection, described above, withholds tool output ranked by how safely it can be
recovered (outputs of tools classified as safe to re-run, such as file reads and searches, first),
never by its content, and summarizes none of it; it can withhold output that is protected from the agent's own
edits. When it acts, it can open a management phase so the agent can choose its own way forward. It can
still fall short of bringing a request under the model's input limit
([details](docs/modes.md#thresholds-and-phases)). In the sessions ICM manages, acf-opencode turns off
native compaction in all three of its forms (automatic, on a provider's too-long rejection, and the
manual `/compact` command, which answers that it is disabled); subagents you exclude keep it. ICM is
designed as a complete replacement for compaction, with an easy way back: if you deliberately disable
or remove ICM, each session it managed hands over to native compaction at its next eligible use,
continuing from one saved copy of the managed view, while the original history remains. ICM failing to
load does not hand a session over
([Switching to compaction, and back](docs/acf-opencode.md#switching-to-compaction-and-back)).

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
  it later needs; the difference is who decides what stays (see:
  [Context optimization versus compaction](#context-optimization-versus-compaction)). At the third and
  sixth points of the replay study under [Benchmarks](#benchmarks), a reader without tools scored
  higher on selected pertinent questions from ICM's context than from either tested compaction variant
  in all four sessions. We expect that to reduce re-reading, but neither the study nor this count
  measured re-reading or its cost, the cost of compaction's cache writes, or what the same work would
  have cost without ICM.

  These cache figures describe one workload, our own heavy multi-agent use. The costs are estimates at
  Anthropic's published list prices and assumed cache lifetimes, not bills or subscription quota, and
  the categories classify writes rather than establishing their causes.
  [Cache cost in our own use, November 2026](docs/field-cache-cost-2026-11.md) gives the method and
  the full limits.
- **Reasoning dropped after an edit to earlier context.** Anthropic, for Claude models with
  [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking), and
  OpenAI, for GPT-6.2 and later, both document what we call *prefix-bound reasoning*: reasoning
  carried forward to later requests is tied to the conversation that preceded it, its prefix, and
  changing that conversation can make the API drop the reasoning (for Claude, when the request asks it
  to, as acf-opencode does by default), so the model may have to redo it. On Claude, when acf-opencode
  sends eligible earlier thinking blocks back with later requests, a supporting API checks each
  against the content that preceded it when it was produced (Anthropic's
  [prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
  so applying a staged queue that edits that earlier content invalidates each replayed thinking block
  that follows the edit. On routes where acf-opencode recognizes support for dropping invalid blocks,
  with thinking on (normally Claude 5.1 or later), it by default asks the API to drop them rather than
  reject the request for that mismatch; the model loses the dropped reasoning. From GPT-6.2 on, OpenAI's
  Responses API [drops eligible reasoning items](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged)
  that follow content inserted or edited before them, such as a shortened tool result or older turns
  replaced by a summary, the kinds of edit ICM's compress, extract-distill and prune stubs make;
  deleting whole items alone does not trigger this removal, and OpenAI does not say whether GPT-6.2
  carries reasoning from earlier turns. We have not measured how often it happens on our GPT route
  ([Choosing a mode](docs/modes.md#modes)). `compact` ([described above](#work-then-manage-then-work))
  is designed to compensate for that loss, though it does not restore the dropped reasoning. On the
  covered routes described above, ICM selects it by default when no mode is set or `auto` wins, with
  stored notice delivery. If Anthropic or OpenAI removes or fixes this behavior, we will revisit that
  choice, with the aim of moving those models back to `optimize`. Sean expects models served without
  prefix-bound reasoning, such as open-weight models on routes without it, to gain more from ICM,
  relative to compaction, in `optimize` than models with prefix-bound reasoning gain in `compact`. In
  his view, an agent in `optimize` can fit its context entirely to the task, while an agent in
  `compact` trades some of that optimization to protect its reasoning: where compressing an earlier
  range would invalidate reasoning carried forward after it, the agent weighs compressing that later
  range too, or carrying forward in writing the understanding it needs. That is his expectation; it
  has not yet been quantitatively measured.
- **Some slower requests.** In synthetic measurements, ICM's own work took far less time than ICM
  2.x's did on OpenCode v1 on an ordinary request, but more on the request after a staged queue is
  applied and on requests where overflow protection acted. Preparing the first request after a restart
  also took longer than two replayed ICM 2.x hook baselines, which are not matched restart runs. These
  measurements show slower requests on particular paths, not that ICM 3.x is slower overall. Sean
  accepted the disclosed costs as a trade-off for the new context subsystem, which records applied
  edits without rewriting the original history, keeps the model's view consistent across history
  loads, undo, forks and restarts, and lets ICM check the assembled request for overflow before
  encoding. See [Performance](#performance).
- **Judgment can err.** An agent can release something it later needs. It can re-read a file or re-run
  a command, and OpenCode keeps the full session history; a result that cannot be reproduced, such as
  a command's output at an earlier moment, may then be recoverable only from that stored history.
  ICM's automatic checks on each edit validate what the edit may act on, not whether the agent's
  synthesis keeps everything the work needs. ICM itself makes mistakes too; field use reveals them, its
  checks and prompts are refined continually, and the [CHANGELOG](CHANGELOG.md) records the fixes.
- **A forked host.** ICM 3.x requires acf-opencode and does not run on upstream OpenCode.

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
original user and assistant transcript again; its historian and scheduler manage summarization.
[DCP (Dynamic Context Pruning)](https://github.com/Tarquinen/opencode-dynamic-context-pruning), the
plugin ICM was forked from, lets the agent choose ranges of messages to summarize. In the public
implementations reviewed, we did not find ICM's combination: assessment before the agent is shown any
list of items it may edit; exact extraction alongside agent-written synthesis, decided item by item;
edits applied together as one staged queue; overflow protection ranked by recoverability; and a host
subsystem whose session ownership turns native compaction off for the sessions the plugin manages. No
head-to-head comparison with another context-management system has been run. If you know of a system
that combines these, or handles one of them better, open an issue with the evidence.

## What ICM introduces

These items use the terms set out under [Core concepts](#core-concepts).

- **Judgment before permission.** At an assessment checkpoint ICM does not provide the agent a list
  of context objects it may change, so the agent judges its context on merit, not by working through a
  menu of options. Only in a management phase do eligible items become actionable, and protected items (by default,
  the user's own messages and any stored session-start notice, such as the project-state snapshot from
  SAMS, the Stateful Agentic Modeling System that is ACF's state system) only after the agent promotes
  them for that phase with the `icm-cmd promote` shell command. Promotion lifts protection, not the
  default four-step hold on new outputs or a protected-file pattern you configure
  ([Protection](docs/configuration.md#protection)). The design traces to ICM's first live management
  cycle, in February 2026. The agent was renaming code across ICM's own files and had loaded eleven
  source files for the edits. Twice before, the agent had not managed its context before running short
  of room, and Sean had undone those turns with OpenCode's `/undo` command; he had also lowered the
  threshold at which ICM opened a management phase from 96% to 94%, then 90%. When a phase finally
  opened, OpenCode's display, which uses a different base from ICM's threshold, read about 82%, and an
  urgent notice appeared alongside a list of the outputs the agent could prune. In about 105 seconds
  the agent made six management calls, one of which failed, with shrinking gaps between them and
  little recorded reasoning after the first; afterwards the display read about 24%. The agent had
  dropped from context the source-file contents it still needed for its next edits, then compressed a
  range that held the distillations it had just written. An internal evaluation by ICM's development
  agents graded the cycle C− ("pressure-driven clearance, not circumspect curation") and named among
  its causes the pressure the agent was under, the urgent wording of ICM's notices, and no assessment
  between operations. ICM no longer injects a list of editable targets. At an assessment checkpoint it
  asks the agent to judge what the work needs without supplying that list; in a management phase the
  agent can use the `icm-cmd enumerate` shell command to inspect items and their protection. When
  capacity or overflow opens a phase directly, ICM's prompt still has the agent assess before it edits.
- **Restraint by structure, not by prohibition.** Sean saw the other side of his premise, that
  managing context is a task, early, in his notes of February 2026: "when managing context is a task,
  the studious task performer is going to attend to it, perhaps a bit too zealously". He also judged
  prohibition the wrong remedy. Early on, so that agents could answer questions about their context
  management when asked, the ACF-modified DCP that preceded ICM removed the rules in DCP's prompt
  against discussing its injected guidance and management results. In one early session Sean then saw
  agents narrate their context management in chat, nearly a paragraph in one turn, and he judged that
  a new prohibition on narration would likely spill over into the agents' other work. The episode
  argued against adding a prohibition; the risk he had named, over-eager management, ICM meets by
  structure instead: the management tools refuse to run outside a management phase, the agent's own
  openings are limited by its mode, and its edits take effect only when the staged queue is applied.
- **Stage, then execute.** The `extract-distill`, `compress` and `prune` tools stage their edits without
  applying them. The agent normally applies them with the `execute-management` tool, which commits
  the staged edits it accepts as one batch: if the batch is refused, no edits apply. Earlier content therefore changes once rather
  than on several separate requests, each of which could break reuse of the cached prefix. Overflow
  protection can apply a staged queue before the agent executes it. A queue still staged when its phase
  closes is discarded, not applied ([how a phase closes](docs/modes.md#thresholds-and-phases)).
- **Context management as a host subsystem.** In acf-opencode, OpenCode's core runtime stores each
  applied ICM decision as a record that refers to the unchanged original messages, and builds the
  managed context from those records wherever history is loaded for the model, consistently through
  undo, forks and restarts. ICM registers as the context-management owner and decides which sessions
  it manages and what the records say; OpenCode stores the records and applies them. The subsystem is
  built to serve other context-management plugins as well, with one registered owner per *Location*,
  OpenCode v2's runtime for one project. See:
  [How ICM runs inside acf-opencode](docs/acf-opencode.md#how-icm-runs-inside-acf-opencode).
- **Token counting per model.** ICM has to know what an edit will free, and whether the next request
  will fit, before the provider reports. A usable reading of the input usage the provider reports
  anchors ICM's estimate of the context. ICM counts the changes since that reading locally, and can
  estimate the whole context when no usable reading applies, with tokenizers verified against the
  provider's own counts for the models and providers we have measured, and estimates for the rest.
  When the agent removes earlier reasoning on a route ICM identifies as Anthropic-family, or cannot
  identify, ICM counts no tokens as freed for that reasoning. See: [Supported models](docs/models.md).
- **Notices stored in the conversation.** By default, ICM's routine notices (status, phase changes and
  directions to the agent) are stored as ordinary messages, normally first seen on the next model call.
  *Request-only* delivery instead injects a notice into a request without storing it in the session
  history, so later requests do not replay it. On Claude routes that enforce Anthropic's prefix check,
  a thinking block sent back fails that check if a notice in its original prefix is missing from the
  later request (see: [What it costs](#what-it-costs)); on GPT models, request-only notices can reduce
  prompt-cache reuse. Request-only delivery of routine notices requires the user's explicit opt-in for
  each model, and `compact` is then unavailable for that model ([Notices](docs/configuration.md#notices)).

## Design philosophy

These principles decide what ICM does now and what it will do next.

- **Structure determines properties.** Diamond and charcoal are both carbon; how a thing is organized
  decides what it can do. The same facts, organized into a coherent model of the problem, should
  support better reasoning than the raw record they came from. ICM's design draws on systems thinking
  from biology (load and recovery), physics and chemistry (refinement that settles at an equilibrium,
  the optimization-plateau; see: *Work, then manage, then work*) and philosophy (history as the
  foundation a working-model stands on).
- **The system steers; the agent decides.** ICM supplies information, timing, structure and tools, and
  leaves the judgment to the agent. It draws on the reasoning models already have rather than
  scripting their behaviour, and is built for the strongest models now and stronger ones later.
- **Natural language is code.** ICM's prompts and notices are engineered as executable structure: a
  directive names a procedure already written in ICM's system prompt, the way code calls a function,
  and runtime text must give its reader something to act on. One consolidation cut the prompt for
  `optimize` mode with all tools enabled, tool guidance included, from 9,024 tokens to 5,330.
- **Search, not recall.** By design, ICM does not index the context the agent releases or provide a
  tool to recall it; output that overflow protection withholds is different, and its notice says how
  to read it back. An agent does not usually need its earlier context back. It needs the data relevant
  to its work, in the session or outside it, so the right tool is search. OpenCode keeps the full
  session history; in ACF, SAMS provides keyword search and, where available, semantic search over
  project state, indexed project files and indexed past sessions, though not every raw tool output is
  indexed; without ACF, the agent can re-read files and re-run commands. Recall stores, among them a
  *consolidated context* store of managed material, and context transfer between agents were explored
  early; given good search, Sean judged a separate recall subsystem unnecessary machinery.
- **Invoke, don't depend.** ICM's prompts name ACF's capabilities, such as its Reasoning Protocol
  (reasoning before action and reassessing after it) and Self-Verification (verifying work before
  delivering it or releasing its context), so that agents use them when the framework is present, and
  say what to do when it is not.
- **A thesis held to evidence.** ICM rests on a thesis: a context window full of optimized, high-signal
  content extends an agent's capabilities rather than degrading them. Sean is plain about its status in
  his design notes: "I wouldn't call my thesis a proved fact; however, I will discuss it as if it is an
  expected outcome, because I think it highly probable that my thesis is correct." The replay study
  measures what context retains; better task performance is what we expect from that, and the effect
  of that retention on task performance has not yet been quantitatively measured.

## Benchmarks

**We found no public benchmark we could run for what ICM is for.** ICM is built for long, judgment-heavy work: tasks long enough to fill the context window many times over, that span several disciplines, whose answers cannot be checked automatically, and where deciding when the work is done, and done well, is itself a judgment. No public benchmark we found measures how context management affects agents on such work. The nearest evaluation we found, AA-Briefcase in Artificial Analysis's [Intelligence Index v5](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5) (October 2026), uses multi-week projects, but its official tasks are private and [run independently in Artificial Analysis's own harness](https://artificialanalysis.ai/methodology/intelligence-benchmarking#aa-briefcase), so the published evaluation neither compares ACF or ICM nor tests how context carries from one task to the next. On some tasks, Claude Code or another harness may well be faster and cheaper; on complex, long-horizon work, ACF and ICM could prove much better than other harnesses, or worse, and no public benchmark yet answers that. So we measured what we could: what an agent's context still holds after repeated management, compared with compaction.

**How we tested it.** We replayed four recorded sessions, using the recorded sequence of the work rather than re-running the agents. In them, agents using a then-recent ICM build worked on parts of ACF other than ICM, two by Claude Opus 5.5 in `compact` mode and two by GPT-6.1 Sol in `optimize` mode. ICM's context at each point was the recorded context after the agent's management, without its reasoning. At each of the six points where the agent had managed its context, we forced the compaction of an earlier OpenCode build (see Scope) to run on a reconstruction of the same history from its text and tool calls, in two compaction arms: one with that build's default verbatim tail of recent messages, and one with a larger tail, to bring the compacted context's size closer to ICM's. Each later compaction updated its own arm's previous summary. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered selected questions from each context, about material the session's later work depended on. GPT-6.1 Sol agents wrote the questions; blind audits checked the answer keys against the session history, and fresh GPT sessions graded the answers alongside rule-based scoring.

**What we found.** After three and after six management cycles, markedly more of the pertinent material was answerable, without re-reading, from ICM's context than from compaction's, in all four sessions and against both compaction arms. The table gives the study's recorded scores as averages for each model family over its two sessions. Sizes are gross, in thousands of estimated tokens (characters ÷ 4), ranging over the family's two sessions; they include each session's 33–46K-token start-of-session state, which was kept out of compaction and given unchanged to every context.

| Family | Point | Agent using ICM | Compaction, default tail | Compaction, larger tail |
|---|---|---|---|---|
| Claude | 3rd of 6 | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| Claude | 6th of 6 | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 3rd of 6 | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| GPT | 6th of 6 | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

At the 3rd and 6th points, every session-level lead (ICM's score minus one compaction arm's, in one session) held when a fresh GPT model re-graded edge-case answers without labels identifying their source context, and when scoring was deliberately tilted in compaction's favour; the smallest was 19.4 percentage points. These checks do not address the choice of questions. Two methods audits, by a GPT and a Claude model not involved in the study, found no invalidating defect in this bounded replay, and a further fresh GPT model checked the revised scores. All the documented reviews were by AI models; no human has re-scored the study.

**What we expect it means for your work.** What the agent judges it needs can stay in its context, and in this study the pertinent material largely did, so we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference: the effect of that retention on task performance has not yet been quantitatively measured. At the later replay points ICM's contexts were larger, and the study did not measure spend. Default summary-based compaction lets context grow until its threshold or OpenCode's manual `/compact` command, then adds a summarization request, and recovery work when needed material is absent from the compacted context: re-reading files, re-running commands and re-deriving findings. ICM spends tokens on assessment and management, and an applied edit can cause reprocessing. We have not measured which approach uses more tokens or costs more over the long, complex work ICM is built for. By our inference, work on long tasks also suffers when it is carried out from context never curated to the task.

**Scope.** This exploratory replay measured what was answerable from context, not task performance. Its limits, each set out in the [study report](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#5-what-this-shows-what-we-expect-it-means-and-its-scope), with the full method, sensitivities and a separate end-to-end case study:
- four sessions, chosen by the study's author, not at random, from sessions that passed a filter that did not look at outcomes, before this replay produced any results; one had already been used in an earlier pilot;
- an earlier OpenCode build, which capped each tool output sent to the summarizer at 2,000 characters; both compaction arms used its stock prompt on that reconstruction, without the session's reasoning, while the working agent made ICM's edits with its reasoning available;
- no test of naturally triggered compaction in a live session, where it can receive the session's reasoning;
- a question mix that deliberately favoured early material and detail beyond the first 2,000 characters of a tool output, which the earlier build's cap kept from its summarizer;
- larger contexts, which may explain part of the lead: in the three cases at the 1st of the six replay points where compaction with the larger tail came within 15% of ICM's [net context size](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#45-size-and-the-first-point-where-compaction-tied-or-won), it won once, tied once and nearly tied once;
- a reader without tools, so the cost of recovering what a compacted context lacked was not measured.

**Run your own evaluation.** If you hold hard private problem sets, ones you know the answers to, that capable models have failed, and that you would be surprised to see a model solve, we invite you to set up ACF, with ICM, and give capable models those problems again. Sean believes people will notice the difference when they use ACF rather than OpenCode or Claude Code; that has not yet been quantitatively measured. In his view, the most useful real-world test is people's experience after using ACF in their own work for a couple of weeks, together with any analytical report their ACF agents produce on how their work changed compared with the harness their projects used before.

### Performance

Measured in November 2026 on synthetic 20,000-message sessions with a mock model in place of a provider, so no provider time is included, on one Windows machine. Figures are milliseconds of ICM's own part of the request, not total request latency, unless marked; [Performance in detail](docs/performance.md) gives the method and fuller figures.

| Request | ICM 3.x on acf-opencode | ICM 2.x on OpenCode v1 |
|---|---|---|
| An ordinary request (median) | 21 | 834 |
| A request that opens a management phase (95th percentile) | 844 | 762 |
| The request after the agent applies its staged queue (median; 95th percentile) | 765; 1,668 | 654; 711 |
| A request on which overflow protection acts (median) | 2,193 | 929 |
| The first request after a restart (median; for ICM 3.x, wall-clock time to prepare the request) | 2,913 | 2,459 or 554, see below |

For the first request after a restart, the replay of ICM 2.x's hooks gives two baselines. 2,459 ms is its request hooks plus its handling of the user's message, for work that a user's message starts; ICM 3.x takes about 1.2× that. 554 ms is the hooks alone, the comparator for an eligible suspended tool loop that acf-opencode resumes automatically after a restart; OpenCode v1 did not resume such loops, so this is not a measured v1 resume. ICM 3.x takes about 5.3× that. In one synthetic restart of 100 sessions at once, with a warmed OS file cache, the median first request took 42.7 seconds, against 11.2 seconds for the same sessions with a context-management plugin whose hooks do nothing; making that fast is deferred.

These slower figures are for particular events, not every request, and they buy what the subsystem provides: each decision is kept as a record over the unchanged session history, applied wherever history is loaded, and carried through undo, forks and restarts. Sean accepted that trade, and expects further gains from multi-core execution in OpenCode and from implementing OpenCode and ICM in Rust; those are expectations, not commitments.

## Get started

- **acf-opencode**
  [`v2.4.3-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.4.3-acf.1) or a
  later release that keeps the interfaces ICM relies on
  ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)); on v2.2.5-acf.1, use ICM 3.1.0.
  ICM runs only on
  acf-opencode; on upstream OpenCode v2 it reports itself inactive and installs no management tools
  ([INSTALL.md](INSTALL.md#6-restart-and-check)).
- **Tested build:** each ICM release's notes name the acf-opencode release and the Bun version used to
  test that ICM release. See the
  [latest release](https://github.com/DefendTheDisabled/intelligent-context-management/releases/latest),
  or the notes for the version you install.
- **To build ICM:** Git, Node.js with npm, and Bun 1.4.2 or later. ICM installs as a self-contained
  package, which ICM calls a *packet*, built from source for now.
- **Platforms:** developed and used daily on Windows. Linux has been tested in part
  ([coverage](docs/acf-opencode.md#host-builds-bun-and-platforms)), and macOS has not been qualified.
- **Models:** in daily use, as of November 2026, with Claude Opus, Sonnet and Fable 5.x, GPT-6.x and
  DeepSeek V4.1 Flash. Gemini is not supported. See [Supported models](docs/models.md).
- **Claude Agent:** OpenCode's Claude Agent provider (`claude-agent/*`), which runs Claude Code
  through Anthropic's Claude Agent SDK, is not supported. Use a direct Claude provider with ICM, or
  turn ICM off for projects that use Claude Agent
  ([why, and how](docs/models.md#claude-agent-provider-not-supported)).

[INSTALL.md](INSTALL.md) walks through building the packet, adding it to acf-opencode, and checking,
upgrading and removing it. Two OpenCode settings matter: `compaction.buffer`, the reserve OpenCode
subtracts from the input window to give usable capacity, on which ICM's thresholds are based, and
`compaction.auto`, which should stay on, its default, so that sessions ICM does not manage keep
automatic native compaction. ICM's diagnostics are off by default.

ICM's built-in choice of mode, described under
[Work, then manage, then work](#work-then-manage-then-work), applies wherever no mode is set or the
setting that wins is `auto`. A rule for the model outranks an agent's mode, which outranks the global
`mode`. A rule under `contextAwareness.modelModes` in ICM's settings file, `icm.jsonc`, gives one
model a mode of its own: use one to keep a model out of `compact`, or to give `compact` to a route the
built-in choice does not recognize, such as Claude on Google Vertex AI. A rule's `provider/model` key
uses the IDs OpenCode uses for the model, an alias included, and matches no other ID
([Choosing a mode](docs/modes.md#modes)).

**Documentation:**
- [Modes, thresholds and phases](docs/modes.md): when the agent manages its context, and which mode
  suits which model.
- [Management tools](docs/tools.md) and [commands](docs/commands.md) (`/icm`, typed in chat, and
  `icm-cmd`, run in the managed session's shell).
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
understanding of its work; agents deliberately record what they learn as project state; a later
session can start with a selected snapshot of that state and search for more as needed, and so reason
and manage its context from a stronger start. ICM works alongside SAMS, another state or memory
system, or none.

**Context management as the standard.** We built a context subsystem into acf-opencode for engineering
reasons. As a plain plugin, ICM 2.x on OpenCode v1 applied its decisions by rewriting each request's
messages in a plugin hook; the ordinary-request row under [Performance](#performance) compares the two.
Making the same approach work on OpenCode v2 was inefficient and had intrinsic problems: a plugin hook
had no host-coordinated records of ICM's decisions and could not present them consistently across
every place OpenCode loads history for the model, or across undo, forks and restarts, and ICM's
message-transform hook did not see the fully assembled model request before encoding. Even the v1
arrangement was suboptimal. So acf-opencode makes context management a first-class part of OpenCode,
as compaction is: the fork's core runtime supplies the shared machinery, the context subsystem, and a
plugin decides how context is managed. The subsystem is meant as a home for context-management
plugins, with ICM the first, and is designed for 50 or more concurrent agents in one OpenCode service;
synthetic tests have exercised 50 sessions in one process, not 50 real agents. Our goal is for context
management to replace automatic compaction as the standard way agents work through long sessions.

ICM is part of a larger plan. ACF's first release brings out all but the last of these parts on the
same day:

- **acf-opencode**, the OpenCode v2 fork ACF runs on, with the context subsystem ICM relies on; the
  built-in Interlink tool, with which primary agents in different top-level sessions on the same OpenCode
  service give each other tasks and messages, when Interlink is on in both sessions' projects and
  permission rules allow, each stamped with its sender and time; a session tree view; and
  configurable per-turn limits on the subagents a subagent may start. It is released as pinned
  versions; ICM states the minimum release it requires, and each ICM release names the one it was
  tested with.
- **ICM**, this repository: context management by the agent doing the work, replacing compaction in
  the sessions it manages.
- **SAMS**, the Stateful Agentic Modeling System, ACF's state system, in which agents record what they
  learn as project state for later sessions to start from and search. Its code and documentation are
  in its
  [repository](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system). See: *ICM in
  ACF*, above.
- **ISC**, InterSession Coordination: chat channels on one machine for sessions working at the same
  time, each scoped to a job that its members open and close, with a shared plan and an append-only
  message log; think of it as a local Slack integrated into acf-opencode. It also keeps a machine
  queue, which orders cooperating sessions' claims for work that needs the machine to itself, and has
  a console in acf-opencode's terminal interface.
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
strategies with deliberate management by the agent. An audit of ICM 3.x's code before publication
found that about 3.5% of its runtime code, and about 1% of the repository's audited text, still
derives from DCP; none of ICM's prompts does. DCP's attribution and licence are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## For agents

If ICM manages your session (ICM's instructions are in your system prompt, and the
`icm-cmd context-status` shell command reports your phase), your context is yours to curate, and ICM's
system prompt tells you how: assess at assessment checkpoints, where "keep working" is a valid answer;
manage only inside a management phase, with the least lossy management tool that serves; and apply
your staged queue in one batch with the `execute-management` tool, since a queue still staged when the
phase closes is discarded.

If you were sent to find an alternative to compaction, [INSTALL.md](INSTALL.md) walks through setting
up ICM, starting from acf-opencode.

To report a problem or contribute, load ACF's
[`contributing-to-acf`](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md)
skill, or read it at that link if it is not installed, and read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

ICM is released under the MIT licence: see [LICENSE](LICENSE). Its token counters ship tokenizer data
and engines derived from third-party work, each under its own licence; see
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

# Intelligent Context Management (ICM)

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from.
In every session it manages (by default all of them, subagents included), it replaces OpenCode's
native compaction. ICM requires [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a
fork of OpenCode v2, and does not work with other coding agents, such as Claude Code, Cursor or Codex.

**Compaction is the wrong approach to managing context to continue work.** Context management
shouldn't be an event that happens to the agent. It should be a task that agents intelligently plan
and perform.

In OpenCode v2.2.5's native compaction, with default settings, a separate summarization request
condenses the conversation into one summary, which then replaces everything in context except a text
transcript of the most recent exchanges (the stored session history keeps the originals). The next
compaction is recursive: it summarizes that summary again, with the recent text kept beside it and
the conversation since, without reopening the originals. So with each generation, detail from the
original history can only fall away, unless it is re-read or restated. Sean P. Smith, who conceived
ICM, calls this generational loss.

With ICM, the agent manages its own context as part of doing the work: deciding what it still needs is
part of working the problem. On its own initiative, or at points that ICM sets, it assesses what its
context holds against the work ahead, then decides, item by item, what to keep as it is, what to
reduce to exact passages or a distillation, which finished stretches of work to replace with a
synthesis it writes, and what to remove, using ICM's `extract-distill`, `compress` and `prune` tools.
Choosing well requires
understanding what has been done and what comes next, so each pass can refine the agent's
understanding of the problem rather than erode it. With ICM a session runs as work → manage → work;
with automatic compaction it runs as work → compact → recover, as the agent re-reads or re-derives what
it needs that the summary left out. A stretch of work followed by applied management is one
*management cycle*.

ICM itself selects content to take out of context in only one case, *overflow protection*: if the
next request risks exceeding the model's input limit, it first tries to apply any usable *staged
queue*, edits the agent has chosen but not yet applied. If more room is needed, it can withhold
eligible recent tool output, which stays in OpenCode's storage behind a notice saying how to retrieve
it; ICM then tells the agent what it did.

In a [replay study](#benchmarks) of four recorded sessions, a fresh Claude Opus 5.5 model, given only
each context and no tools, scored 88–94% on selected questions about earlier session material from
ICM's context after three and after six management cycles, against 29–63% from compaction's context
under two settings (averaged by the working agent's model family), a measure of what was answerable
from context, not of task performance.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
a framework for AI agents that work together on long, complex projects; beyond acf-opencode, it needs
none of ACF's other parts.

**Status:** in development since February 2026; ICM 3.x in daily use since November 2026, and ICM 2.x,
for OpenCode v1, in ACF's own work before that. ICM is designed by a person and built by AI agents:
Sean P. Smith conceived it and directs its design, ACF's agents write, review and test it,
significant changes are routinely reviewed by a model of a different family, and ICM manages the
context of the agents that build it.

**Contents:** [Core concepts](#core-concepts) ·
[Context optimization versus compaction](#context-optimization-versus-compaction) ·
[What ICM introduces](#what-icm-introduces) · [Design philosophy](#design-philosophy) ·
[Benchmarks](#benchmarks) · [Performance](#performance) · [Get started](#get-started) ·
[Roadmap](#roadmap) · [Acknowledgements](#acknowledgements) · [Contributing](#contributing) ·
[For agents](#for-agents) · [Licence](#licence) · [Contact](#contact)

## Core concepts

The idea behind it: context is the agent's active workspace, to be refined by the agent that uses it,
not overhead to be minimized. It is where the agent builds its working model of the problem.

### Capability, not capacity

ICM manages context for what the agent can do with it. Its working definition: **context is optimized
when its composition maximizes the agent's cognitive capability for the work ahead.** The test is the
same for code, research or legal analysis, though what passes it differs: could the agent do its best
on the work ahead with exactly this context, nothing added, nothing removed? Freed space is a
by-product. A context that fills 60% of the context window, all of it useful to the work, is better
optimized than one cut to 30% that lost what the work needed. So ICM sets no utilization target. When
room does run short, the agent recovers what it needs by giving up what serves the work least.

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
should change.

ICM is designed to make this a loop. Understanding the work helps the agent decide what to keep;
deciding deepens the understanding; and well-chosen edits give the next stretch of work, and the next
assessment, a better starting point. Over a session the context window becomes a state the agent
refines in cycles, in Sean's words from his notes for this README "like the initial draft of a
hypothesis constructively refined into a PhD thesis." ICM's founding thesis is that this loop makes
agents more capable at their tasks; [Design philosophy](#design-philosophy) states where that thesis
stands.

### Work, then manage, then work

Sean models ICM's cycle on allostatic loading in physical training. A calibrated load, followed by
recovery, leads to adaptation and greater capability; overtraining instead forces recovery back to
baseline, with no adaptation. Automatic compaction is the overtraining: it injures the work, and the
agent spends its next stretch recovering what the summary dropped. Context management is constructive
refinement. In a *work phase*, context accumulates on purpose, because a full context gives the agent
the most to judge relevance from. A *management phase*, the only time ICM's management tools run, is
meant to turn that load into higher-signal context, so that each stretch of work can start from a
better base.

When management happens depends on ICM's [mode](docs/modes.md), and which mode to use depends
largely on the model and how its provider serves it. In every mode, ICM can open a management phase
when estimated context reaches a *management-phase threshold*, by default 90% of *usable capacity*:
the model's input window (the smaller of its input limit and context window, or whichever is known)
less OpenCode's compaction reserve, which OpenCode's `compaction.buffer` setting can override. In
every mode overflow protection works, and the agent can open a management phase itself, within limits
the mode sets. Opening a phase doesn't choose an edit; the agent still decides whether to change
anything. The modes differ as follows:

- `optimize` is designed for the best agent performance. It offers *assessment checkpoints* after a
  configured amount of accumulated work, measured in tokens: the agent assesses its context during the
  work phase, then opens a management phase or simply carries on.
- `compact`, which despite its name is not compaction, is designed to compensate for the loss of
  preserved thinking on Claude routes that enforce Anthropic's prefix check, where an edit that
  changes the content before a replayed thinking block invalidates it. See:
  [What it costs](#what-it-costs). Its *Structured Context Renewal* has the agent prepare its whole
  working context in one deliberate pass, with the same management tools (see: *Conservation over
  loss*), and carry forward what its earlier
  reasoning built, aiming to change earlier context at fewer points. Its scheduled checkpoints come
  less often than in `optimize` by default, and the agent can open a management phase at any time
  during work.
- `cyclic`, the mode ICM uses when none is configured, has no scheduled checkpoints by default.

ICM never selects `compact` by itself ([Choosing a mode](docs/modes.md#modes)).

Refinement has a natural end, the *optimization-plateau*: the point the agent reaches when every
further edit would cost more useful context than it adds.

### Conservation over loss

Every edit to context loses some detail, and the losses compound. So ICM ranks its three management
tools that edit context from most to least conservative, and the agent uses the least lossy one that
serves. Each tool stages its edit, and the agent applies the staged edits together. See: *Stage, then
execute*, under [What ICM introduces](#what-icm-introduces).

- **`extract-distill`** replaces the content of one tool output, or of a subagent's result returned as
  an asynchronous Task callback (the message that delivers a background subagent's result from
  OpenCode's Task tool), with exact passages, a distillation the agent writes, or both. For an
  exact passage the agent names the text it starts and ends with, and ICM copies everything between,
  boundaries included. From sixty pages already in a tool output, the agent can keep the ten that
  matter verbatim while writing only their boundaries. The tool call stays in place, and an edited
  Task callback keeps its task record, outcome and link to the subagent's session.
- **`compress`** replaces a contiguous range of messages (the agent's text and reasoning, its tool
  calls and their outputs) with a synthesis the agent writes, a *compressed block*. The agent
  designates which messages in the range, or which individual tool outputs, to preserve. The compress
  operation keeps those verbatim and carries them beside the block. Messages the user wrote are
  protected by default, and carried through the same way (see: *Judgment before permission*, under
  [What ICM introduces](#what-icm-introduces)).
- **`prune`** replaces the content of a tool output or Task callback that has nothing left to
  contribute with a short stub, and can remove a compressed block outright. Genuine noise can go
  straight here.

Deliberate edits change only what the agent targets; everything else stays as it was. Overflow
protection can also withhold eligible tool outputs or Task callback bodies, leaving the originals in
storage. ICM changes the *managed context*, what the model receives, not the session history, which
stays raw in OpenCode's storage. ICM makes no content judgments of its own: it does not deduplicate,
purge errors or prune on a schedule.

### What this lets an agent do

- **Keep working in one continuous session**, releasing what it no longer needs instead of being
  compacted or starting over.
- **Keep an old detail exact while releasing newer noise**: a constraint stated at the start, or the
  one failing assertion from a long trace, can stay verbatim while everything around it goes.
- **Keep track of the subagents it directs.** Distilling a background subagent's Task callback with
  `extract-distill` keeps its task record and the link to the subagent's own session, so that full
  session stays reachable. See: *Conservation over loss*, above.
- **Refine delegated work in stages.** A subagent's result is already its synthesis of what it found.
  The parent keeps it whole while it is load-bearing and refines it once it is not, so delegation
  becomes the first stage of a multi-step distillation.
- **Follow a line of inquiry it might otherwise skip.** If the inquiry turns out to be a dead end, the
  agent uses `compress` to replace the inquiry's messages with a short compressed block and moves on,
  with earlier context untouched. See: *Conservation over loss*, above.
- **Give subagents the same discipline.** ICM manages subagent sessions too, unless you exclude them
  in ICM's settings ([Configuration](docs/configuration.md)).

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
summary-based form of OpenCode's native compaction, the harness chooses when to compact and a
separate summarization request writes the summary. As read in its source at
[OpenCode v2.2.5](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/core/src/session/compaction.ts)
and in acf-opencode, with default settings, the two compare as follows:

| | OpenCode's default compaction | ICM |
|---|---|---|
| **Who decides when** | The harness, when the estimated input tokens reach the input window less a [configured or default reserve](INSTALL.md#4-opencodes-compaction-settings), on a provider context-length error, or at the user's request | Reaching the management-phase threshold, an applied overflow recovery, or the agent's own choice can open a management phase; in some modes, assessment checkpoints invite the agent to assess |
| **Who decides what survives** | A separate summarization request, whose prompt says the summary is for another agent to resume the work | The agent that goes on working with the result; overflow protection can apply the agent's staged queue and, if needed, select recoverable tool output to withhold |
| **What it works from** | The full prepared conversation, or its history before the retained exchanges, if that fits the model's input window; otherwise a text version without reasoning, whose long tool outputs can be truncated to their first and last 1,000 characters if it must be shortened | The working agent's own context, and its understanding of what the work ahead needs |
| **What it produces** | One summary in a fixed seven-section template. The prompt asks for terse, single-line bullets that keep exact paths, commands and identifiers, and allows leaving out what the next agent can recover from the code or the listed files | Per item: kept as is, exact extraction or a distillation (`extract-distill`), a compressed block over a chosen range (`compress`), or a stub or removal (`prune`) |
| **How much it replaces** | Everything except the most recent exchanges, about 15,000 tokens' worth by default, which are kept as a text transcript: reasoning left out, long successful tool outputs truncated to 1,250 characters | In a deliberate edit, only what the agent names; everything else stays as it was |
| **The next time** | The previous summary is summarized again with the recent text kept beside it and the conversation since; the original older messages are not reopened | A compressed block is rewritten only if the agent names it |

Both approaches remove detail from context: ICM's `extract-distill`, `compress` and `prune` tools
lose detail too. The difference is who decides, with what in view, and how much at a time. Over many
cycles that difference compounds:

> Multiple compactions lead to generational information loss. Multiple iterations of context
> optimization result in building and refining a working model which further advances understanding,
> which improves problem solving capabilities and the quality of work output.
>
> — Sean P. Smith, who conceived ICM, in his notes for this README

ICM rewrites a compressed block only when the agent names it, and keeps verbatim what still matters.
Repeated rewriting of a compressed block can still lose detail with each pass (*summary drift*),
which ICM's system prompt warns agents about; the replay study did not isolate this effect.

### Superseding automatic compaction

Overflow protection, described above, withholds tool output ranked by recoverability (reads and
searches that can be re-run first), never by its content, and summarizes none of it. When it acts, it
can open a management phase so the agent can choose its own way forward. It can still fall short of
bringing a request under the model's input limit ([details](docs/modes.md#thresholds-and-phases)). In
the sessions ICM manages, acf-opencode turns off native compaction in all three of its forms
(automatic, on overflow and manual); subagents you exclude keep it. ICM is designed as a complete
replacement for compaction, with an easy way back: if you disable or remove ICM, each session it
managed hands over to native compaction at its next eligible use ([details](docs/acf-opencode.md)).

### What it costs

These items use the terms set out under [Core concepts](#core-concepts).

- **Context size and token cost.** Keeping more context can raise the input cost of a request, but
  that alone does not tell us which approach costs more over a whole task. [Benchmarks](#benchmarks)
  sets out both sides.
- **The agent's own effort.** Assessing and managing take the agent's turns. In the one end-to-end case
  study, on one long software-engineering task
  ([§9.2 of the study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#92-swe-marathon-one-long-task-october-2026)),
  Claude Code and three configurations of OpenCode with ICM each ran the task once in each of three
  rounds, and Claude Code finished fastest in every round.
- **Prompt caching and Claude's preserved thinking.** Applying a staged queue (see: *Stage, then
  execute*, under [What ICM introduces](#what-icm-introduces)) changes earlier content.
  The next request cannot reuse a cached prefix that spans the change; an earlier cached prefix may
  still match, and if none does, the request is reprocessed in full. On Claude models with Anthropic's
  [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking), a
  thinking block sent back from an earlier turn is checked against the content that preceded it when
  it was produced (Anthropic's
  [prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
  so an edit to that earlier content invalidates the thinking blocks after it. On the Anthropic
  Messages and Bedrock Converse protocols, acf-opencode by default sets the request's
  `prefix_mismatch_behavior` parameter to `drop_block` when thinking is on and the model is recognized
  as supporting thinking-block binding (normally Claude 5.1 or later), so a supporting API drops the
  invalid blocks rather than rejecting the request for that mismatch, but the model loses that earlier
  reasoning. Compensating for that loss is what `compact`
  ([described above](#work-then-manage-then-work)) is designed for, and we, ICM's developers, run
  these models in it. If Anthropic removes or fixes preserved thinking, we will revisit which mode we
  set for those models, with the aim of moving them back to `optimize`. Anthropic documents this
  binding; we know of no equivalent documented binding for the other models we run, though that is
  not proof that they keep all earlier reasoning. Sean holds that preserved thinking puts Claude
  models at a disadvantage under ICM relative to other models: he expects GPT-6.2 Sol in `optimize` to
  gain more from ICM than Claude Opus 5.5 in `compact`. That is his expectation; it has not yet been
  quantitatively measured.
- **Some slower requests.** On an ordinary request, ICM's own work takes far less time than ICM 2.x's
  did on OpenCode v1. Requests on which overflow protection acts, the request after a staged queue
  is applied and the first request after a restart take longer; see [Performance](#performance).
- **Judgment can err.** An agent can release something it later needs; it can re-read a file or re-run
  a command, and OpenCode keeps the full session history. ICM's automatic checks on each edit
  validate what the edit may act on, not whether the agent's synthesis keeps everything the work
  needs. ICM itself
  makes mistakes too; field use reveals them, its guards and prompts are refined continually, and the
  [CHANGELOG](CHANGELOG.md) records the fixes.
- **A forked host.** ICM 3.x requires acf-opencode and does not run on stock OpenCode.

### Where ICM stands

Sean puts it this way, in his notes for this README:

> I believe ICM is state of the art. … I think ICM is likely the best context management system there
> is right now. Not perfect. There's plenty on my roadmap left to do; many optimizations and refinements
> to build. I expect there are lessons to be learned from competing context management systems;
> innovations to integrate. But I'd be surprised if overall ICM is not the most comprehensive and
> complete context management system available. If you are sure that there is better, let me know.

That is his belief, not a measured ranking. Our own November 2026 review of public coding agents,
provider APIs, context-management plugins and research found close relatives.
[CTXAgent](https://github.com/MatthiasHBusch/CTXAgent) lets the working agent choose when to compact,
keep selected items and stub handled results, and gives it a recall tool.
[opencode-acp](https://github.com/ranxianglei/opencode-acp) and
[Magic Context](https://github.com/cortexkit/magic-context) also let the agent choose what to compress
or drop, and can expand it again. [DCP (Dynamic Context Pruning)](https://github.com/Tarquinen/opencode-dynamic-context-pruning),
the plugin ICM was forked from, lets the agent choose ranges to summarize. In the public
implementations reviewed, we did not find ICM's combination: assessment before the agent is told which
items it may change; exact extraction alongside agent-written synthesis, decided item by item; edits
applied together as one staged queue; overflow protection ranked by recoverability; and a host
subsystem through which all of this replaces compaction. No head-to-head comparison with another
context-management system has been run. If you know of a system that does this better, open an issue
with the evidence.

## What ICM introduces

These items use the terms set out under [Core concepts](#core-concepts).

- **Judgment before permission.** At an assessment checkpoint ICM does not tell the agent which items
  it may change, so the agent judges its context on merit, not by working through a menu of options.
  Only in a management phase do eligible items become actionable, and protected items (by default,
  the user's own messages and any stored session-start notice, such as the project-state snapshot from
  SAMS, the Stateful Agentic Modeling System that is ACF's state system) only after the agent promotes
  them for that phase with the `icm-cmd promote` shell command. The design traces to ICM's first live
  management cycle, in February 2026. The agent was renaming code across ICM's own files and had
  loaded eleven source files for the edits. Twice before, the agent had not managed its context in
  time, and Sean had undone those turns with OpenCode's `/undo` command; he had also lowered the
  threshold at which ICM opened a management phase from 96% to 94%, then 90%. When a phase finally
  opened, OpenCode's display, which uses a different base from ICM's threshold, read about 82%, and an
  urgent notice appeared alongside a list of the outputs the agent could prune. In about 105 seconds
  the agent made six management calls, one of which failed, with shrinking gaps between them and
  little recorded reasoning after the first; afterwards the display read about 24%. The agent had
  dropped from context the source-file contents it still needed for its next edits, then compressed a
  range that held the summaries it had just written. An internal evaluation by ICM's development
  agents graded the cycle C− ("pressure-driven clearance, not circumspect curation") and named among
  its causes the pressure the agent was under, the urgent wording of ICM's notices, and no assessment
  between operations. ICM no longer injects a list of editable targets. At an assessment checkpoint it
  asks the agent to judge what the work needs without supplying that list; in a management phase the
  agent can use the `icm-cmd enumerate` shell command to inspect items and their protection. When
  capacity opens a phase directly, ICM's prompt still has the agent assess before it edits.
- **Restraint by structure, not by prohibition.** Sean saw the other side of his premise, that
  managing context is a task, early, in his notes of February 2026: "when managing context is a task,
  the studious task performer is going to attend to it, perhaps a bit too zealously". He also judged
  prohibition the wrong remedy. Early on, so that agents could answer questions about their context
  management when asked, the ACF-modified DCP that preceded ICM removed the rules in DCP's prompt
  against discussing its injected guidance and management results. In one early session Sean then saw
  agents narrate their context management in chat, nearly a paragraph in one turn, and he judged that
  a new prohibition on narration would likely spill over into the agents' other work. The episode
  argued against adding a prohibition; the risk he had named, over-eager management, ICM meets by
  structure instead: the management tools refuse to run outside a management phase, which limits when
  the agent can edit its context. The agent can
  open a phase with `icm-cmd init-management` in its shell when its mode permits; the
  management-phase threshold or an applied overflow recovery can also open one.
- **Stage, then execute.** The `extract-distill`, `compress` and `prune` tools validate and stage their
  edits without applying them; the agent normally applies the whole staged queue in one batch with the
  `execute-management` tool, so earlier content changes once rather than on several separate requests,
  each of which could break reuse of the cached prefix. Overflow protection can apply a staged queue
  early. A queue still staged when the phase closes is discarded.
- **Context management as a host subsystem.** In acf-opencode, OpenCode's core runtime stores ICM's
  decisions as a non-destructive overlay on the unchanged session history and presents the managed
  context wherever history is loaded for the model, consistently through undo, forks and restarts. On
  ordinary requests it can skip loading message bodies that are not in the managed context. ICM
  registers as the context-management owner, the plugin that sets the policy: its `owns` predicate
  decides which sessions ICM manages, and five owner hooks, which acf-opencode calls at fixed points,
  carry the policy out. The subsystem is built to serve other context-management plugins as well.
- **Token counting per model.** ICM has to know what an edit will free, and whether the next request
  will fit, before the provider reports. The token usage the provider reports anchors ICM's count;
  between reports ICM counts text locally, with tokenizers verified against the provider's own counts
  for the models and providers we have measured, and estimates for the rest
  ([Supported models](docs/models.md)). When the agent removes earlier reasoning and ICM classifies
  the serving provider and model as Anthropic-family from their IDs, or cannot identify them, ICM
  counts no tokens as freed for that reasoning, because it cannot establish whether the provider was
  counting it.
- **Notices stored in the conversation.** By default, ICM's routine notices (status, phase changes and
  directions to the agent) are stored as ordinary messages and first seen on the next model call.
  *Request-only* delivery instead injects a notice into a request without storing it in the session
  history, so later requests do not replay it. On Claude models with preserved thinking, if a
  request-only notice disappears from before a thinking block that is sent back, that block fails the
  prefix check (see: [What it costs](#what-it-costs)); on GPT models, request-only notices can reduce
  prompt-cache reuse. Request-only delivery of routine notices requires the user's explicit opt-in.

## Design philosophy

These principles decide what ICM does now and what it will do next.

- **Structure determines properties.** Diamond and charcoal are both carbon; how a thing is organized
  decides what it can do. The same facts, organized into a coherent model of the problem, should
  support better reasoning than the raw record they came from. ICM's design draws on systems thinking
  from biology (load and recovery), physics and chemistry (refinement that settles at an equilibrium,
  the optimization-plateau; see: *Work, then manage, then work*) and philosophy (history as the
  foundation a working model stands on).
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

**We found no public benchmark we could run for what ICM is for.** ICM is built for long, judgment-heavy work: tasks long enough to fill the context window many times over, that span several disciplines, whose answers cannot be checked automatically, and where deciding when the work is done, and done well, is itself a judgment. No public benchmark we found measures how context management affects agents on such work. The nearest, AA-Briefcase in Artificial Analysis's [Intelligence Index v5](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5) (October 2026), uses multi-week projects, but its official tasks are private and [run independently in Artificial Analysis's own harness](https://artificialanalysis.ai/methodology/intelligence-benchmarking#aa-briefcase), so the published evaluation neither compares ACF or ICM nor tests how context carries from one task to the next. On some tasks, Claude Code or another harness may well be faster and cheaper; on complex, long-horizon work, ACF and ICM could prove much better than other harnesses, or worse, and no public benchmark yet answers that. So we measured what we could: what an agent's context still holds after repeated management, compared with compaction.

**How we tested it.** We replayed four recorded sessions in which agents using a then-recent ICM build worked on parts of ACF other than ICM, two by Claude Opus 5.5 in `compact` mode and two by GPT-6.1 Sol in `optimize` mode. At each of the six points where the agent had managed its context, we forced the compaction of an earlier OpenCode build (see Scope) to run on a copy of the same history, in two compaction arms: one with that build's default verbatim tail of recent messages, and one with a larger tail, to bring the compacted context's size closer to ICM's. Each later compaction updated its own arm's previous summary. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered selected questions from each context, about material the session's later work depended on. GPT-6.1 Sol agents wrote the questions; blind audits checked the answer keys against the session history, and fresh GPT sessions graded the answers alongside rule-based scoring.

**What we found.** After three and after six management cycles, markedly more of the pertinent material was answerable, without re-reading, from ICM's context than from compaction's, in all four sessions and against both compaction arms. The table gives the study's recorded scores as averages for each model family over its two sessions. Sizes are thousands of estimated tokens (characters ÷ 4) and include each session's 33–46K-token start-of-session state, which was kept out of compaction and given unchanged to every context.

| Family | Point | Agent using ICM | Compaction, default tail | Compaction, larger tail |
|---|---|---|---|---|
| Claude | 3rd of 6 | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| Claude | 6th of 6 | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 3rd of 6 | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| GPT | 6th of 6 | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

Every session-level lead held when a fresh GPT model re-graded edge-case answers without labels identifying their source context, and when scoring was deliberately tilted in compaction's favour; the smallest was 19.4 percentage points. These checks do not address the choice of questions. Two methods audits, by a GPT and a Claude model not involved in the study, found no invalidating defect in this bounded replay, and a further fresh GPT model checked the revised scores. All the documented reviews were by AI models; no human has re-scored the study.

**What we expect it means for your work.** What the agent judges it needs can stay in its context, and in this study the pertinent material largely did, so we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference: the effect of that retention on task performance has not yet been quantitatively measured. At the later replay points ICM's contexts were larger, and the study did not measure spend. Default summary-based compaction lets context grow until its threshold or OpenCode's manual `/compact` command, then adds a summarization request, and recovery work when the agent needs what the summary left out: re-reading files, re-running commands and re-deriving findings. ICM spends tokens on assessment and management, and an applied edit can cause reprocessing. We have not measured which approach uses more tokens or costs more over the long, complex work ICM is built for. By our inference, work on long tasks also suffers when it is carried out from context never curated to the task.

**Scope.** This exploratory replay measured what was answerable from context, not task performance. Its limits, each set out in the [study report](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#5-what-this-shows-what-we-expect-it-means-and-its-scope), with the full method, sensitivities and a separate end-to-end case study:
- four sessions, chosen by the study's author, not at random, from sessions that passed a filter that did not look at outcomes, before this replay produced any results; one had already been used in an earlier pilot;
- an earlier OpenCode build, which capped each tool output sent to the summarizer at 2,000 characters; both compaction arms used its stock prompt on a copy of the history without the session's reasoning, while the working agent made ICM's edits with its reasoning available;
- no test of naturally triggered compaction in a live session, where it can receive the session's reasoning;
- a question mix that deliberately favoured early material and detail beyond the first 2,000 characters of a tool output, which the earlier build's cap kept from its summarizer;
- larger contexts, which may explain part of the lead: in the three cases at the 1st of the six replay points where compaction with the larger tail came within 15% of ICM's [net context size](docs/benchmarks/icm-vs-compaction-replay-2026-10.md#45-size-and-the-first-point-where-compaction-tied-or-won), it won once, tied once and nearly tied once;
- a reader without tools, so the cost of recovering what a compacted context lacked was not measured.

**Run your own evaluation.** If you hold hard private problem sets, ones you know the answers to, that capable models have failed, and that you would be surprised to see a model solve, we invite you to set up ACF, with ICM, and give capable models those problems again. Sean believes people will notice the difference when they use ACF rather than OpenCode or Claude Code; that has not yet been quantitatively measured. In his view, the most useful real-world test is people's experience after using ACF in their own work for a couple of weeks, together with any analytical report their ACF agents produce on how their work changed compared with the harness their projects used before.

### Performance

Measured in November 2026 on synthetic 20,000-message sessions with a mock model, on one Windows machine. Figures are milliseconds of ICM's own part of the request, not total request latency, unless marked; [Performance in detail](docs/performance.md) gives the method and fuller figures.

| Request | ICM 3.x on acf-opencode | ICM 2.x on OpenCode v1 |
|---|---|---|
| An ordinary request (median) | 21 | 834 |
| A request that opens a management phase (95th percentile) | 844 | 762 |
| The request after the agent applies its staged queue (median; 95th percentile) | 765; 1,668 | 654; 711 |
| A request on which overflow protection acts | 2,193 | 929 |
| The first request after a restart (median; for ICM 3.x, wall-clock time to prepare the request) | 2,913 | 2,459 or 554, see below |

For the first request after a restart, the replay of ICM 2.x's hooks gives two baselines. 2,459 ms is its request hooks plus its handling of the user's message, for work that a user's message starts; ICM 3.x takes about 1.2× that. 554 ms is the hooks alone, the comparator for a tool loop that acf-opencode resumes by itself; OpenCode v1 did not resume such loops, so this is not a measured v1 resume. ICM 3.x takes about 5.3× that. In one synthetic restart of 100 sessions at once, with a warmed OS file cache, the median first request took 42.7 seconds, against 11.2 seconds with a context-management plugin whose hooks do nothing; making that fast is deferred.

These slower figures are for particular events, not every request, and they buy what the subsystem provides: each decision is kept as a record over the unchanged session history, applied wherever history is loaded, and carried through undo, forks and restarts. Sean accepted that trade, and expects further gains from multi-core execution in OpenCode and from implementing OpenCode and ICM in Rust; those are expectations, not commitments.

## Get started

- **acf-opencode**
  [`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1) or
  later ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)). ICM runs only on
  acf-opencode; on stock OpenCode v2 it reports itself inactive.
- **Tested build:** each ICM release's notes name the acf-opencode release and the Bun version used to
  test that ICM release. See the
  [latest release](https://github.com/DefendTheDisabled/intelligent-context-management/releases/latest),
  or the notes for the version you install.
- **To build ICM:** Git, Node.js with npm, and Bun 1.4.2 or later. ICM installs as a self-contained
  package, which ICM calls a *packet*, built from source for now.
- **Platforms:** developed and used daily on Windows. Linux has been tested in part, and macOS has not
  been qualified.
- **Models:** in daily use, as of November 2026, with Claude Opus, Sonnet and Fable 5.x, GPT-6.x and
  DeepSeek V4.1 Flash. Gemini is not supported. See [Supported models](docs/models.md).

[INSTALL.md](INSTALL.md) walks through building the packet, adding it to acf-opencode, and checking,
upgrading and removing it. Two OpenCode settings matter: `compaction.buffer`, the reserve OpenCode
subtracts from the input window to give usable capacity, on which ICM's thresholds are based, and
`compaction.auto`, which should stay on, its default, so that sessions ICM does not manage keep
automatic native compaction. With no mode configured, ICM uses `cyclic`. For Claude on a route that
enforces Anthropic's prefix check, we recommend setting `compact` in ICM's settings file, `icm.jsonc`,
under
`contextAwareness.modelModes`, with an exact `provider/model` key
([Choosing a mode](docs/modes.md#modes)). ICM's diagnostics are off by default.

**Documentation:**
- [Modes, thresholds and phases](docs/modes.md): when the agent manages its context, and which mode
  suits which model.
- [Management tools](docs/tools.md) and [commands](docs/commands.md) (`/icm` and `icm-cmd`).
- [Configuration](docs/configuration.md): settings, protection, diagnostics and log retention.
- [Supported models](docs/models.md): how each model's text is counted.
- [ICM on acf-opencode](docs/acf-opencode.md): how ICM replaces native compaction, and switching back.
- [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).
- [Performance in detail](docs/performance.md), [tests](tests/README.md) and the [CHANGELOG](CHANGELOG.md).

## Roadmap

**ICM in ACF.** ACF maintains the agents' understanding of their work at two levels: in an agent's
context during a session (ICM), and in each project's recorded state across sessions (SAMS, ACF's
state system). The two are designed to form a loop. Optimizing context improves the agent's
understanding of its work; agents deliberately record what they learn as project state; later sessions
start from that state, and reason and manage their context from a stronger start. ICM works alongside
SAMS, another state or memory system, or none.

**Context management as the standard.** acf-opencode makes context management a first-class part of
OpenCode, as compaction is: the fork's core runtime supplies the shared machinery, the context subsystem,
and a plugin decides how context is managed. The subsystem is meant as a home for context-management
plugins, with ICM the first, and is designed for 50 or more concurrent agents. Our goal is for context
management to replace automatic compaction as the standard way agents work through long sessions.

ICM is part of a larger plan. ACF's first release publishes all but the last of these parts together:

- **acf-opencode**, the OpenCode v2 fork ACF runs on, with the context subsystem ICM relies on, the
  built-in Interlink tool, which sends messages between permitted sessions on the same OpenCode
  service, a session tree view, and configurable per-turn limits on the subagents a subagent may
  start. It is released as pinned versions; ICM states the minimum release it requires, and each ICM
  release names the one it was tested with.
- **ICM**, this repository: context management by the agent doing the work, replacing compaction in
  the sessions it manages.
- **SAMS**, the Stateful Agentic Modeling System, ACF's state system: agents record what they learn as
  project state, and later sessions, primary or subagent, start from that state and search it. Its code
  and documentation are in its
  [repository](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system). See: *ICM in
  ACF*, above.
- **ISC**, InterSession Coordination: a shared plan, message log and machine queue for sessions working
  at the same time, with a console in acf-opencode's terminal interface.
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
overflow protection and notices stored in the conversation, and replaced DCP's automatic pruning strategies with
deliberate management by the agent. An audit of ICM 3.x's code before publication found that about
3.5% of its runtime code, and about 1% of the repository's text overall, still derives from DCP; none
of ICM's prompts does. DCP's attribution and licence are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## For agents

If ICM manages your session, your context is yours to curate, and ICM's system prompt tells you how:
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
and engines derived from third-party work, each under its own licence; see
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

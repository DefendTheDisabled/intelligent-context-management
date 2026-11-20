# Intelligent Context Management (ICM)

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from.
In every session ICM manages (by default all of them, subagents included), it replaces OpenCode's
built-in compaction, which summarizes a long conversation as it nears the model's limit. ICM requires
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a build of OpenCode 2.x that you
install in place of stock OpenCode; it adds to OpenCode's core the context-management machinery ICM is
built on (see [What ICM introduces](#what-icm-introduces)). ICM does not work with other coding agents,
such as Claude Code, Cursor or Codex.

**Compaction is the wrong approach to managing context to continue work.** Context management
shouldn't be an event that happens to the agent. It should be a task that agents intelligently plan
and perform.

In OpenCode 2.2.5, the version acf-opencode builds on, default compaction works like this. When a
session's context window is nearly full, OpenCode sends a model a separate request that condenses
the conversation into one summary, written to a fixed template. The agent then carries on from that
summary. Beside it, OpenCode keeps only the most recent exchanges, about 15,000 tokens' worth by
default, as a text transcript in which long tool results are cut short. In what the model is sent,
the summary replaces everything older, though the saved session keeps it. At the next compaction, the
previous summary is summarized again together with the recent text and everything since; the original
older messages are not reopened. An older detail survives only while the summary or the recent text
beside it still carries it; once it falls out of both, no later compaction recovers it. So with each
generation, detail from the original history can only fall away, unless the conversation brings it
back. Sean P. Smith, who conceived ICM, calls this generational loss.

With ICM, the agent manages its own context as part of doing the work: deciding what it still needs is
part of working the problem. On its own initiative, or at points that ICM sets, such as when context
fills to a set share of the window's usable space, the agent assesses what its context holds against
the work ahead. Then it decides, item by item, what to keep as it is, what to cut down to exact extracts, which finished stretches of work
to replace with a synthesis it writes itself, and what to remove from the model's view. The saved
conversation itself is never changed. Choosing well requires understanding what has been done and
what comes next, so each pass can refine the agent's understanding of the problem rather than erode
it. With ICM a session runs as work → manage → work; with automatic compaction it runs as work →
compact → recover, as the agent re-reads and re-derives what the summary left out.

ICM acts without the agent in one case: when the next request is projected to exceed the model's input
limit. ICM then first tries to apply any usable plan of edits the agent has prepared but not yet
applied. If more room is needed, it sets aside eligible recent tool output, starting with
output that can simply be re-run. The stored result stays intact, a notice in its place says how to
get it back, and the agent is told what happened.

In a [replay study](#benchmarks) of four recorded sessions, a fresh Claude Opus 5.5 model, given only
each context and no tools, scored 88–94% on selected questions about earlier session material from
ICM's context after three and after six rounds of management, against 29–63% from compaction's under
two settings (averaged by model family), a measure of what was answerable from context, not of task
performance.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
a framework for AI agents that work together on long, complex projects. ICM needs acf-opencode, but
none of ACF's other parts.

**Status:** in development since February 2026. ICM 3.x, the line for acf-opencode, has been in daily
use by its author and his agents since November 2026; ICM 2.x, the earlier line for OpenCode 1.x, was
used in ACF's own work before that. ICM is designed by a person and built by AI agents: Sean P. Smith
conceived it and directs its design, and ACF's agents write, review and test it. Significant changes
are routinely reviewed by a model from a different family than the one that wrote them, and ICM
manages the context of the agents that build it.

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
by-product. A context that fills 60% of the window, all of it useful to the work, is better optimized
than one cut to 30% that lost what the work needed. So ICM sets no utilization target. When room does
run short, the agent recovers what it needs by giving up what serves the work least.

### More than context management

Approaches that aim mainly to recover capacity or cut token use treat context as a cost. ICM is a
workflow built around a metacognitive process instead: it makes reflection on what the work needs part
of the work. To decide what to keep, the agent thinks about its past, current and future work: what
information it needs now and later, and why; what it still has to find out; what the problem is and
what its solution will take. Whether a 400-line test log can go depends on whether the failure it
records is fixed and whether the next step relies on it. Choosing what to keep exactly, what to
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
refinement. Work phases let context accumulate on purpose, because a full context gives the agent the
most to judge relevance from. Management phases are meant to turn that load into higher-signal
context, so that each stretch of work can start from a better base.

When management happens depends on ICM's mode ([details](docs/modes.md)). In `cyclic`, the default, a
management phase opens when context reaches a capacity threshold: by default, 90% of the part of the
window OpenCode treats as usable (see [Get started](#get-started)); by default `cyclic` has no
scheduled checkpoints. `optimize` offers an assessment checkpoint after, by default, 150,000 tokens of
work accumulated in the context, a count that a capacity or overflow phase can reset: the agent
assesses its context, then manages or simply carries on. `compact` also has checkpoints, by default
after every 250,000, and lets the agent open a management phase whenever it chooses during work;
despite its name it is not compaction, and ICM's developers use it for newer Claude models (see
[What it costs](#what-it-costs)). In every mode a request about to overflow also opens a management
phase. Outside `compact`, the agent gets one opening of its own after ICM activates; a new checkpoint,
capacity phase or overflow phase renews it. Opening a phase doesn't choose an edit; the agent still
decides whether to change anything. Refinement has a natural end, the *optimization-plateau*: the
point the agent reaches when every further edit would cost more useful context than it adds.

### Conservation over loss

Every edit to context loses something from the model's view, and the losses compound. So ICM ranks its
operations from most to least conservative, and the agent uses the least lossy one that serves:

- **extract-distill** replaces the content of one tool output, or of a subagent's returned result,
  with exact passages, a summary the agent writes, or both. For an exact passage the agent names the
  text it starts and ends with, and ICM copies everything between, boundaries included. From sixty
  pages already in a tool result, the agent can keep the ten that matter verbatim while writing only
  their boundaries. The tool call, and a subagent's task record, stay in place.
- **compress** replaces a contiguous range of messages (the agent's replies and reasoning, its tool
  calls and their results) with a synthesis the agent writes. The agent designates which messages in
  the range, or which individual tool outputs, to preserve. The compress operation keeps those
  verbatim and carries them into the managed context beside the synthesis. Messages the user wrote stay
  whole by default.
- **prune** removes content that has nothing left to contribute. It replaces a tool output's content
  with a short stub. Separately, it can remove outright a summary that an earlier `compress` wrote.
  Genuine noise can go straight here.

Everything the agent does not choose to change stays as it was. ICM changes what the model is shown,
not the session record: the raw history stays in OpenCode's storage. ICM makes no content judgments of
its own: it does not deduplicate, purge errors or prune on a schedule.

### What this lets an agent do

- **Keep working in one continuous session**, releasing what it no longer needs instead of being
  compacted or starting over.
- **Keep an old detail exact while releasing newer noise**: a constraint stated at the start, or the
  one failing assertion from a long trace, can stay verbatim while everything around it goes.
- **Keep track of the subagents it directs.** Shrinking a subagent's returned result keeps the call,
  the task record and the link to the subagent's own session, so the full transcript stays reachable.
  When it compresses a wider range, the agent designates which messages and outputs stay verbatim.
- **Refine delegated work in stages.** A subagent's return is already a distillation of everything the
  subagent read. The parent keeps it whole while it is load-bearing and refines it once it is not, so
  delegation becomes the first stage of a multi-step distillation.
- **Follow a line of inquiry it might otherwise skip.** If it turns out to be a dead end, the agent
  compresses it to a note and moves on, with earlier context untouched.
- **Apply several decisions as one edit.** The agent stages its edits and applies them together. Any
  edit can break reuse of the provider's cached prompt from the point of the change onward, so applying
  the edits together avoids changing that cached prompt on separate requests (see
  [What it costs](#what-it-costs)).
- **Give subagents the same discipline.** ICM manages subagent sessions too, unless you exclude them,
  for example to keep a particular subagent on native compaction.

## Context optimization versus compaction

Compaction is how today's major coding agents handle long sessions by default:
[Claude Code](https://code.claude.com/docs/en/context-window),
[OpenAI Codex CLI](https://developers.openai.com/codex/config-reference),
[GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/prompting-and-context/context-management),
[Cursor](https://cursor.com/docs/agent/prompting),
[Google's Antigravity CLI](https://antigravity.google/docs/cli/commands/context/) and
[OpenCode](https://opencode.ai/docs/compaction), each according to its own documentation in November
2026. Each compacts long sessions automatically, though what it keeps differs: a text summary,
selected original material, or opaque saved state from the provider. Some keep the original messages stored
or searchable after compaction, and Claude Code lets the user choose where the summary starts or ends.
OpenCode's default compaction is the one ICM replaces; in it, the harness (the coding agent's own
program) chooses when to compact and a separate request writes the summary. As read in its source at
[OpenCode 2.2.5](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/core/src/session/compaction.ts)
and in acf-opencode, with default settings, the two compare as follows:

| | OpenCode's default compaction | ICM |
|---|---|---|
| **Who decides when** | The harness, when the estimated input size reaches its ceiling: the input window less a reserve of the larger of 15% and 16,000 tokens (15% alone for windows under 32,000 tokens), unless `compaction.buffer` sets the reserve. It can also compact on provider overflow or at the user's request | A capacity threshold, a request about to overflow, or the agent itself opens a management phase; in some modes, checkpoints invite the agent to assess |
| **Who decides what survives** | A separate summarization request, whose prompt says the summary is for another agent to resume the work | The agent that goes on working with the result; overflow protection only sets aside recoverable output |
| **What it works from** | The conversation itself when it fits; otherwise a shortened text version without reasoning, with older tool outputs clipped | Its own context, and its own understanding of what the work ahead needs |
| **What it produces** | One summary in a fixed seven-section template. The prompt asks for terse, single-line bullets that keep exact paths, commands and identifiers, and allows leaving out what the next agent can recover from the code or the listed files | Per item: kept as is, exact extracts, a distillation, a synthesis of a chosen range, or removal |
| **How much it replaces** | Everything except the most recent exchanges, about 15,000 tokens' worth by default, which are kept as a text transcript: reasoning left out, long successful tool results cut to 1,250 characters | Only what the agent names; everything else stays as it was |
| **The next time** | The previous summary is summarized again with the recent text kept beside it and the conversation since; the original older messages are not reopened | A summary is rewritten only if the agent names it |

The replay study under [Benchmarks](#benchmarks) tested an earlier OpenCode build, which applied a length
cap to every tool output it sent to the summarizer. OpenCode 2.2.5 sends the conversation whole when it fits, and can clip long tool
outputs, to their first and last 1,000 characters, only when it must shorten its text fallback.

Both approaches remove detail from what the model is shown: ICM's compress, distill and prune lose
detail too. The difference is who decides, with what in view, and how much at a time. Over many cycles
that difference compounds:

> Multiple compactions lead to generational information loss. Multiple iterations of context
> optimization result in building and refining a working model which further advances understanding,
> which improves problem solving capabilities and the quality of work output.
>
> — Sean P. Smith, who conceived ICM, in his notes for this README

ICM rewrites a summary only when the agent names it, and keeps verbatim what still matters. Repeated
rewriting can still drift, and ICM's prompt warns agents of it; the replay study did not isolate this
effect.

### Superseding automatic compaction

The model's input limit is the real hard edge: the provider rejects a request larger than it. Before
sending a request projected to be too large, ICM first tries to apply any usable plan the agent has staged;
that plan can include syntheses the agent wrote. If more room is needed, it sets
aside eligible recent tool output in order of how safely it can be recovered: first reads and searches
that can simply be re-run, then other tool output, whose re-run might not reproduce it, then output
that cannot be regenerated at all, such as a subagent's return. Each output set aside stays intact in
session storage, and a short notice in its place says how to get it back. The agent is told what
happened, and a management phase opens so it can decide its own way forward. Outputs are set aside by
how recoverable they are, never by what they say, and none is summarized. This can still leave a
request too large: errored outputs, for example, are never set aside, and when ICM detects a remaining
overage it warns that the request may fail.

With that in place, native compaction has no job left in the sessions ICM manages on acf-opencode.
OpenCode's own compaction is off there in all three of its forms (automatic, on overflow, and manual),
and `/compact` answers "/compact is disabled while a context-management plugin is active." Subagents
you exclude keep native compaction. If you disable or remove ICM, each session it managed passes to
native compaction at its next eligible use, continuing from a copy of the context as ICM had managed
it. ICM is designed as a complete replacement for compaction, with an easy way back for anyone who
prefers compaction. Details: [ICM on acf-opencode](docs/acf-opencode.md).

### What it costs

- **Larger contexts.** ICM keeps more of what the work needs, and a larger context means more input on
  every request, usually at more cost. [Benchmarks](#benchmarks) weighs that against the cost of
  recovering what compaction drops.
- **The agent's own effort.** Assessing and managing take the agent's turns. In the one end-to-end case
  study under [Benchmarks](#benchmarks), Claude Code finished faster than every ICM configuration in
  each of the three rounds.
- **Prompt cache and Claude's earlier thinking.** Applying a plan changes earlier content, so the next
  request may be processed in full rather than read from the provider's prompt cache. On Claude models
  with Anthropic's [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
  the model's earlier thinking blocks stay valid only while everything before them is unchanged; an
  edit to earlier content makes the thinking blocks after it invalid. On supported routes (a model
  reached through a particular provider's API) with thinking enabled, acf-opencode by default asks Anthropic's API to drop invalid blocks rather than reject the
  request for them, but the
  model no longer has that earlier reasoning. For these models we, ICM's developers, run ICM's
  `compact` mode (described [above](#work-then-manage-then-work)). The agent still decides what to keep,
  with the same tools; what differs from `optimize` is the rhythm: checkpoints come less often (by
  default every 250,000 tokens, against 150,000), and in each pass, which it can open whenever it
  chooses during work, the agent reviews its whole working context and applies its selective edits
  together. The aim is that earlier content, and with it the model's
  earlier thinking, is disturbed at fewer points in a session. We will revisit the choice if Anthropic
  changes preserved thinking.
- **Some slower requests.** On an ordinary request, ICM's own work takes far less time than ICM 2.x's
  did on OpenCode 1.x. Requests that overflow, apply management or come first after a restart take
  longer; the measured figures are under [Performance](#performance).
- **Judgment can err.** An agent can release something it later needs. It can re-read a file or re-run
  a command, and OpenCode keeps the full session record. ICM's automatic checks on each edit cover what
  it may act on, not whether the agent's synthesis keeps everything the work needs. ICM itself makes mistakes too.
  Field use reveals them, and its guards and prompts are refined continually; the
  [CHANGELOG](CHANGELOG.md) records the fixes as they ship.
- **A patched host.** ICM 3.x requires acf-opencode and does not run on stock OpenCode.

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
items it may change (see [Judgment before permission](#what-icm-introduces)); exact extraction alongside agent-written synthesis of chosen ranges, decided item by
item; edits applied together as one plan; overflow handling ranked by recoverability; and a host
subsystem through which all of this replaces compaction. No head-to-head comparison with another
context-management system has been run; the measured comparison is with compaction. If you know of a
system that does this better, open an issue with the evidence.

## What ICM introduces

- **Judgment before permission.** At an assessment checkpoint ICM does not tell the agent which items
  it is allowed to change, so it judges its context on merit, not by working through a menu of
  options. Only in a management phase do eligible items become actionable. Items protected by
  configuration (by default, the user's own messages, and the stored session-start notice, where a state
  system such as ACF's SAMS supplies one with the project state the session started with) can be
  changed only after the agent lifts
  their protection for that phase, which ICM calls promotion. Deciding not to manage stays valid at
  every step. The design traces to ICM's first live management cycle, in February 2026: six operations
  in about 105 seconds took context from about 82% to 24%, dropping from view the file contents the
  agent still needed and then summaries it had just written. An internal evaluation of the cycle by ICM's
  development agents graded it C− and called it "pressure-driven clearance, not circumspect curation".
- **Restraint by structure, not by prohibition.** Instead of telling the agent in its prompt not to
  over-manage, ICM builds the restraint in. The management tools refuse to run outside a management
  phase, and the agent opens one with a separate shell command (`icm-cmd init-management`). Outside
  capacity or overflow pressure, managing begins only when the agent has decided to begin it, not as a
  reflex in the middle of other work.
- **Stage, then execute.** Each management call is validated as it is made and staged without changing
  what the model sees; the agent normally applies the whole plan as one edit with `execute-management`.
  Only a request about to overflow applies a staged plan early, as the agent's own planned recovery. A
  plan still staged when the phase closes is discarded ([when phases close](docs/modes.md)).
- **Context management as a host subsystem.** In acf-opencode, OpenCode's core runtime stores ICM's
  decisions as records over the unchanged transcript and presents the managed view wherever history is
  loaded for the model. Applied decisions stay consistent when a turn is undone, the session is forked
  or OpenCode restarts. On ordinary requests the runtime can skip loading message bodies the model will
  not be shown. ICM supplies the policy through six functions the host calls at fixed points. The
  subsystem is built to serve other context-management plugins as well; ICM is its first. What it costs
  and saves in time is under [Performance](#performance).
- **Counting per model.** ICM has to know what an edit will free before the provider reports, and
  whether the next request will fit before it is sent. So the provider's usage reading anchors ICM's
  count, and between readings ICM counts text locally: with tokenizers verified against the provider's
  own counts for the models and providers we have measured, and with estimates for the rest. See
  [Supported models](docs/models.md).
- **Notices stored in the conversation.** ICM's routine notices (its status, phase changes and
  directions to the agent) are stored as ordinary messages by default and first seen on the next model
  call. A notice added to a single request instead would be missing from the next one, so the history
  sent next would differ from what the model saw when it replied. On Claude models with preserved
  thinking, if such a notice disappears from before a thinking block that is sent back, that block
  fails Anthropic's prefix check; for GPT models, such notices can reduce reuse of the prompt cache.
  So ICM sends a notice with a single request, without storing it, only if the user explicitly opts
  in. Its directives are short: each names a procedure already written in ICM's system
  prompt, the way code calls a function, instead of restating it.

## Design philosophy

These principles decide what ICM does now and what it will do next.

- **Structure determines properties.** Diamond and charcoal are both carbon; how a thing is organized
  decides what it can do. ICM applies that to context: the same facts, organized into a coherent model
  of the problem, should support better reasoning than the raw record they came from. Its design draws
  on systems thinking from biology (the cycle of load and recovery), physics and chemistry (refinement
  that settles at an equilibrium, the optimization-plateau) and philosophy (history as the foundation a
  working model stands on, so management refines the agent's view of the record rather than discarding
  it lightly).
- **The system steers; the agent decides.** ICM supplies information, timing, structure and tools, and
  leaves the judgment to the agent. It prescribes no utilization target and no verdict on content, and
  its one autonomous action, overflow protection, ranks by recoverability alone.
- **Restraint is designed in.** Sean saw the other side of his premise early, in his notes of February
  2026: "when managing context is a task, the studious task performer is going to attend to it,
  perhaps a bit too zealously". Prohibitions in a prompt are a poor answer: in early use, Sean judged
  that "NEVER" directives meant to stop agents narrating their context management would likely spill
  over and degrade their output elsewhere. So ICM makes restraint the easy path through its structure
  instead.
- **Natural language is code.** ICM's prompts and notices are engineered as executable structure: a
  directive invokes a protocol rather than restating it, and runtime text must give its reader
  something to act on. One consolidation cut the prompt for `optimize` mode with all tools enabled,
  tool guidance included, from 9,024 tokens to 5,330, about 41%.
- **Built for capable models.** ICM draws on the reasoning models already have rather than scripting
  their behaviour, and is built for the strongest models now and stronger ones later.
- **Honest accounting.** Provider readings anchor ICM's estimates. When the agent removes earlier
  reasoning, ICM credits no freed tokens for that reasoning on an Anthropic-family route, or when it
  cannot identify the serving provider and model, because it cannot establish whether the provider was
  counting that reasoning in the request at all.
- **Search, not recall.** ICM has no tool for bringing back context the agent chose to release, by
  design. (Output that overflow protection sets aside is different: its notice says how to read it
  back.) An agent does not usually need its earlier context back; it needs the data relevant to its
  work, which may be in the session or outside it. So the right tool is search. OpenCode keeps the
  full session record, and in ACF, SAMS (the Stateful Agentic Modeling System) provides ranked search
  over project state, indexed project files and indexed past conversations, though not every raw tool
  result is indexed; without ACF, the agent can still re-read files and re-run commands. Ways to
  archive and recall managed context, among them a *consolidated context* store of managed material,
  and to transfer context between agents were explored early. We chose not to build a separate recall
  subsystem: given good search, Sean judged it unnecessary machinery.
- **Invoke, don't depend.** Beyond acf-opencode, ICM needs no part of ACF. Its prompts name ACF's
  capabilities, such as its reasoning protocol, so that agents use them when the framework is present,
  and say what to do when it is not.
- **A thesis held to evidence.** ICM rests on a thesis: a context window full of optimized, high-signal
  content extends an agent's capabilities rather than degrading them. Sean is plain about its status in
  his design notes: "I wouldn't call my thesis a proved fact; however, I will discuss it as if it is an
  expected outcome, because I think it highly probable that my thesis is correct." The replay study measures what context
  retains; better task performance is what we expect from that, not yet a measurement.

## Benchmarks

**We found no public benchmark we could run for what ICM is for.** ICM is built for long, judgment-heavy work: tasks that span many cycles of context and several disciplines, whose answers cannot be checked automatically, and where deciding when the work is done, and done well, is itself a judgment. We found no public benchmark that measures how context management affects agents on such work and that we could run. The nearest, AA-Briefcase in Artificial Analysis's [Intelligence Index v5](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5) (October 2026), uses multi-week knowledge-work projects, but its official tasks are private and [run independently in Artificial Analysis's own harness](https://artificialanalysis.ai/methodology/intelligence-benchmarking#aa-briefcase), so the published evaluation does not compare ACF or ICM, or test how context carries from one task to the next. On some tasks, Claude Code or another harness may well be faster and cheaper; on complex, long-horizon work, ACF and ICM could prove much better than other harnesses, or worse, and no public benchmark yet answers that. So we measured what we could: what an agent's context still holds after repeated management, compared with compaction.

**How we tested it.** We replayed four recorded sessions in which agents using a then-recent ICM build worked on parts of ACF other than ICM: two by Claude Opus 5.5 in `compact` mode and two by GPT-6.1-Sol in `optimize` mode. The study's author chose them, not at random, from 39 sessions that passed a filter blind to outcomes (a recent ICM build, at least five management events, work not about ICM); one had been used in the study's pilot, and all were chosen before this replay produced any results. At each of the six points where the agent had managed its context, we forced OpenCode's compaction to run on a copy of the same history rebuilt from its text and tool calls, using the OpenCode build current then, which cut each tool output it summarized at 2,000 characters and kept a small tail of recent messages verbatim. Each session's 33–46K-token start-of-session block was kept out of the compaction and given unchanged to the reader with every context. We ran it twice: with its normal settings, and keeping more recent messages verbatim to bring its size closer to ICM's. At the 1st, 3rd and 6th points, a fresh Claude Opus 5.5 reader with tools disabled answered selected questions from each context. GPT-6.1-Sol agents wrote the questions, about material the session's later work depended on; blind audits checked the answer keys against the session record, and fresh GPT sessions graded the answers alongside rule-based scoring.

**What we found.** After three and after six rounds of management, markedly more of the pertinent material was answerable, without re-reading, from ICM's context than from compaction's, in all four sessions and against both settings. The table gives the study's recorded scores as averages for each model family over its two sessions. Sizes are thousands of estimated tokens (characters ÷ 4) and include that start-of-session block.

| Family | Point | Agent using ICM | Compaction, normal settings | Compaction, more recent messages kept |
|---|---|---|---|---|
| Claude | 3rd of 6 | 94.3% (72–97K) | 60.0% (48–53K) | 56.6% (56–83K) |
| Claude | 6th of 6 | 93.6% (134–169K) | 45.2% (49–63K) | 63.3% (99–133K) |
| GPT | 3rd of 6 | 88.1% (175–229K) | 28.6% (43–45K) | 53.6% (125–134K) |
| GPT | 6th of 6 | 93.0% (255–260K) | 40.9% (43–52K) | 43.4% (67–125K) |

Every session-level lead held when a fresh GPT model re-judged edge-case answers without labels showing which context each came from, and when scoring was deliberately tilted in compaction's favour; the smallest was 19.4 percentage points. These scoring checks do not address the choice of questions. Two methods audits by models not involved in the study, one GPT and one Claude, found no invalidating defect in this bounded replay, and a further fresh GPT model independently checked the revised scores. All the documented reviews were by AI models; no human has re-scored the study.

**What we expect it means for your work.** What the agent judges it needs can stay in its context, and in this study the pertinent material largely did, so we expect better task performance on long work that depends on earlier findings: less re-reading, and fewer decisions made without what was learned earlier. That is an inference from the mechanism and these results, not a measurement. ICM's contexts were larger, and a larger context means more input on every request, usually at more cost; the study did not measure spend. Against that stands what compaction costs afterwards: recovering what its summary dropped, by re-reading files, re-running commands and re-deriving findings (see No tools, below), and, by our inference, poorer work on long tasks carried out from unoptimized context.

**Scope:**
- **Exploratory.** Four sessions, chosen on purpose, two per model family. The results describe these sessions; they do not support statistical claims beyond them.
- **The comparator.** Both compaction settings used the stock prompt on a rebuilt copy of the history without the session's reasoning; ICM's contexts were written by the working agent with its reasoning available. Naturally triggered compaction in a live session, where it can receive the session's reasoning, was not tested.
- **A targeted question mix.** The questions deliberately favoured early material and details past that 2,000-character cut, so the size of the gap depends on that mix. On material from the most recent stretch of the session, still visible in every context, the Claude lead at the 6th point over compaction with more recent messages kept was about 5 points, and it reversed in one session.
- **Size.** Larger contexts may explain some of the lead. Size matching used net size, excluding the shared session-start state and management-call text identified as redundant with the summaries or distillations those calls produced. At the 1st point, in the three cases where compaction with more recent messages kept was within 15% of ICM's net size, compaction won once, tied once and nearly tied once. At the 3rd point it was within 15% of ICM's net size in both Claude sessions, and ICM led it by 27–49 percentage points; at the 6th it was just outside that range. The later GPT comparisons are confounded with size.
- **No tools.** The reader had no tools, so this measures what each context holds; material missing from a compacted context might be re-read, at a cost not measured here. In a hypothetical at the 6th point that gave every context, ICM's included, full credit for any answer it held a valid pointer to (a reference saying where the answer could be found), as if each pointer had been followed and answered correctly, ICM's lead stayed positive in all four sessions against both settings, the smallest falling to 1.3 percentage points. That is a calculation, not a test with tools, and not a ceiling: other searches might recover items no pointer led to.

A separate case study compared end-to-end results on one long task, `kubernetes-rust-rewrite`, one of the twenty software-engineering tasks in SWE-Marathon. It ran three scored runs for each of four configurations, all configured for Claude Opus 5.5: Claude Code, and OpenCode with ICM, inside a reduced single-agent version of ACF, in three set-ups (`compact` mode, and `optimize` mode with and without stored notices). On that task, 11 of 12 runs passed all of its tests, so pass/fail did not separate the configurations. Claude Code finished fastest in every round and, at list price, was cheaper in two of three. The first six scored runs kept no code, so code survives from only the other six, unevenly spread across the configurations. Checked against 20 probes of more advanced behaviour, written from the task's reference and going beyond what its tests check, the code from the `compact` and stored-notice `optimize` runs passed 17–19, and the code from the other `optimize` set-up and from Claude Code 12–13. The higher-scoring agents were also observed to investigate more; these outcomes do not isolate the effect of retaining context.

Methods, sensitivities, costs and what a formal benchmark would need: [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).

**Run your own evaluation.** If you hold hard private problem sets, ones you know the answers to, that capable models have failed, and that you would be surprised to see a model solve, we invite you to set up ACF, with ICM, and give capable models those problems again. Sean believes people will notice the difference when they use ACF rather than OpenCode or Claude Code; that is his belief, not a measurement.

### Performance

Measured in November 2026 on synthetic 20,000-message sessions with a fake model, on one Windows machine. Figures are milliseconds of ICM's own part of the request, not total request latency, unless marked; [Performance in detail](docs/performance.md) gives the method, the 5,000-message figures and the rest.

| Request | ICM 3.x on acf-opencode | ICM 2.x on OpenCode 1.x |
|---|---|---|
| An ordinary request (median) | 21 | 834 |
| A request that opens a management phase (95th percentile) | 844 | 762 |
| The request after the agent applies a management plan (median; 95th percentile) | 765; 1,668 | 654; 711 |
| A request on which overflow protection acts | 2,193 | 929 |
| The first request after a restart (median; for ICM 3.x, wall-clock time to prepare the request) | 2,913 | 2,459: ICM 2.x's replayed request hooks plus its handling of the user's message, the baseline when a user's message starts the work (ICM 3.x takes about 1.2× that). 554: the same request hooks alone, the baseline for a tool loop that acf-opencode resumes by itself, which OpenCode 1.x did not do (about 5.3×) |

In one warm-cache synthetic restart of 100 sessions at once, the median first request took 42.7 seconds, against 11.2 seconds with an empty context-management plugin; making that fast is deferred. These slower figures are for particular events, not every request, and they buy what the subsystem provides: each decision is kept as a record over the unchanged transcript, applied wherever history is loaded, and carried through undo, forks and restarts. Sean accepted that trade, and expects further gains from running OpenCode across several processor cores and from implementing OpenCode and ICM in Rust; those are expectations, not commitments.

## Get started

- **acf-opencode** release
  [`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1)
  ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)). ICM runs only on
  acf-opencode; on stock OpenCode 2.x it reports itself inactive.
- **Tested with:** [[TESTED-BUILD]] <!-- fill at cut time from the acf-opencode build ICM was actually run and tested on; live now: Core 8c4b46df, 9a91fc34 after the Nov 19 update -->
- **To build ICM:** Git, Node.js with npm, and Bun 1.4.2 or later. ICM installs as a self-contained
  package, which ICM calls a *packet*, built from source for now.
- **Platforms:** developed and used daily on Windows. Linux has been tested in part, and macOS has not
  been qualified.
- **Models:** in daily use with Claude Opus, Sonnet and Fable 5.x, GPT-6.x and DeepSeek V4.1 Flash.
  Gemini is not supported. See [Supported models](docs/models.md).

[INSTALL.md](INSTALL.md) walks through building the packet, adding it to OpenCode, the two OpenCode
settings that matter, and checking, upgrading and removing it. The two settings: set
`compaction.buffer` (for example to 20,000 tokens), which decides how much of the model's window
OpenCode treats as usable and so where ICM's thresholds fall; and leave `compaction.auto` on, its
default, so that sessions ICM does not manage keep automatic native compaction (in the sessions ICM
manages, the setting has no effect). ICM needs no settings of its own, and its diagnostics are off by
default.

**Documentation:**
- [Modes, thresholds and phases](docs/modes.md): when the agent manages its context.
- [Management tools](docs/tools.md): what the agent manages with, and what it sees.
- [Commands](docs/commands.md): the operator's `/icm` commands and the agents' `icm-cmd`.
- [Configuration](docs/configuration.md): settings, protection, diagnostics and log retention.
- [Supported models](docs/models.md): how each model's text is counted, and what counting costs.
- [ICM on acf-opencode](docs/acf-opencode.md): how ICM runs in its host, how it replaces native
  compaction, and switching between them.
- [ICM versus compaction: an exploratory replay study](docs/benchmarks/icm-vs-compaction-replay-2026-10.md).
- [Performance in detail](docs/performance.md): how ICM's timings were measured, and the fuller figures.
- [Tests](tests/README.md): running ICM's test suite.
- [CHANGELOG](CHANGELOG.md).

## Roadmap

**ICM in ACF.** Each of ACF's components is built to need as few of the others as it can, and to do
more alongside them: ICM needs acf-opencode, but not the rest of the framework. ACF maintains the agents' understanding of
their work at two levels: in an agent's context during a session (ICM), and in each project's recorded
state across sessions (SAMS, ACF's state system). The two are designed to form a loop. Optimizing context improves the agent's
understanding of its work; agents deliberately record what they learn as project state; later sessions
start from that state, and reason and manage their context from a stronger start. ICM curates the live
window; it does not index what it releases or supply a recall tool, and it works alongside SAMS,
another state or memory system, or none.

**Context management as the standard.** acf-opencode makes context management a first-class part of
OpenCode, as compaction is: its core runtime supplies the shared machinery, and a plugin decides how
context is managed. It is meant as a home for context-management plugins, with ICM the first, and is
designed for 50 or more concurrent agents. Our goal is for context management to replace automatic
compaction as the standard way agents work through long sessions.

ICM is part of a larger plan, released in stages:

- **acf-opencode**, the OpenCode build ACF runs on: limits on how many further subagents a subagent may
  start, a session tree view, Interlink (messages between sessions) built in, and the context API ICM relies
  on. It is released as pinned versions, and ICM names the one it requires.
- **ICM**, this repository.
- **SAMS**, the Stateful Agentic Modeling System, ACF's state system. Its README is published now at
  [stateful-agentic-modeling-system](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system);
  its code follows in a later release.
- **Interlink**, messaging between sessions. Native Interlink is part of acf-opencode; the client for
  sessions on another OpenCode instance comes with a later release of the hub, ACF's main repository.
- **ACF itself**, the [hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework): its
  system protocols, role prompts, skills and onboarding.
- **Kbase_Prime**: a curated knowledge base built on SAMS, with document intake and page-level citation
  for source collections; its intake will also give SAMS PDF and DOCX parsing. Planned, with no date
  yet.

This roadmap is updated as each part is released. If you would rather not wait, help build it: see
[Contributing](#contributing).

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

If ICM manages your session, your context is yours to curate, and ICM's system prompt tells you how.
In short: work without managing, because the context you accumulate is what you reason from; when a
checkpoint opens, assess what you hold against the work ahead, and "keep working" is a valid answer;
manage only inside a management phase (your mode decides when you may open one), with the least lossy
operation that serves; stage your edits and apply them together with `execute-management`, since a
plan still staged when the phase closes is discarded. If overflow protection sets output aside, its
notice tells you how to get it back.

If you were sent to find an alternative to compaction: ICM needs acf-opencode, and
[INSTALL.md](INSTALL.md) walks through setting it up, starting from acf-opencode.

To report a problem or contribute, load ACF's
[`contributing-to-acf`](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md)
skill, or read it at that link if it is not installed, and read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

ICM is released under the MIT licence: see [LICENSE](LICENSE). Its token counters ship tokenizer data
and engines derived from third-party work, each under its own licence; see
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

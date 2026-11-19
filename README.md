# Intelligent Context Management (ICM)

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from,
and in the sessions it manages it replaces OpenCode's built-in compaction. It runs on
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a build of OpenCode 2.x that adds
the context subsystem ICM is built on.

**Compaction is the wrong approach to managing context to continue work.** Context management
shouldn't be an event that happens to the agent. It should be a task that agents intelligently plan
and perform.

With OpenCode's default compaction, when the context window is nearly full the harness picks the
moment, and a separate request rewrites everything older than a recent tail into one summary, to a
fixed template, for "another agent to resume the work". Nothing older than the tail stays in view as it
was, and the next compaction updates that summary rather than returning to the original.

With ICM, the agent manages its own context as part of its thinking. At an *assessment checkpoint*
after a set amount of work, when context reaches a capacity threshold, or, as its mode allows, when it
chooses to, the agent assesses what it holds and decides what the work ahead needs: what to keep as it
is, what to cut down to exact extracts, which finished stretches to replace with a synthesis it writes
itself, and what to drop. Choosing well requires understanding what it has done and what it will need
next, so managing its context is part of working the problem, and ICM is built so that each pass
refines the agent's working model instead of eroding it. The session runs work → manage → work, not
work → compact → recover. ICM acts on its own in one case: before sending a request projected to exceed
the model's input limit, it applies the plan the agent has staged and, if more room is needed, sets
aside tool output that can be read again or re-run, then tells the agent.

In a [replay study](#benchmarks) of four recorded sessions, a reader with no tools answered questions
about pertinent material from each context. After three and after six management cycles it scored
higher from ICM's context in all four sessions, against both compaction variants tested: family
averages of 88–94% against 29–63%. ICM's contexts were larger, and the questions leaned toward early
work and details deep in long tool outputs, where compaction is most at risk. The study measured what
each context held, not task performance.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework).
It needs acf-opencode, but none of ACF's other parts.

> **Status:** in development since February 2026. ICM 3.x, the line for acf-opencode, has been in
> daily use by its author and his agents since November 2026.

**Contents:** [Core concepts](#core-concepts) ·
[Context optimization versus compaction](#context-optimization-versus-compaction) ·
[What ICM introduces](#what-icm-introduces) · [Design philosophy](#design-philosophy) ·
[Benchmarks](#benchmarks) · [Get started](#get-started) · [Roadmap](#roadmap) ·
[Acknowledgements](#acknowledgements) · [Contributing](#contributing) · [For agents](#for-agents) ·
[Licence](#licence) · [Contact](#contact)

## Core concepts

The idea behind it: context is the agent's active workspace, to be refined by the agent that uses it,
not overhead to be minimized. It is where the agent builds its working model of the problem.

### Capability, not capacity

ICM manages context for what the agent can do with it. Its working definition: **context is optimized
when its composition maximizes the agent's cognitive capability for the work ahead.** The test is the
same for code, research or legal analysis, though what passes it differs: could the agent do its best
on the work ahead with exactly this context, nothing added, nothing removed? Freed space is a
by-product: a context at 60% of the window that is all signal is better optimized than one cut to 30%
that lost what the work needed. So ICM sets no utilization target. When room does run short, the agent
recovers what it needs by giving up what serves the work least.

### Managing context forces understanding

To decide whether a 400-line test log can go, the agent has to know whether the failure it records is
fixed and whether its next step depends on it. Every management decision is like that: choosing with
confidence what to keep exactly, what to extract, what to summarize and what is noise takes an
understanding of what the agent has done, what it is doing and what it will need next. So assessment is
part of the work itself, even when the right decision is to change nothing. It closes a feedback loop:
the agent understands its work better, manages better, starts the next stretch from better context and
sees more clearly at its next assessment. That this makes agents measurably more capable at their tasks
is ICM's founding thesis; [Design philosophy](#design-philosophy) states where it stands.

### Work, then manage, then work

Work phases let context accumulate on purpose: a full context gives the agent the most to judge
relevance from. Management phases turn that load into higher-signal context, so each stretch of work
starts from a better base. The pattern is modelled on allostatic loading in biology: load, recovery,
adaptation. In the modes that use them, assessment checkpoints invite the agent, after a set amount of
work, to assess its context, and continuing to work is a valid answer. A management phase opens when
the agent chooses one (as its mode allows), when context reaches a capacity threshold, or when a
request is about to overflow, and the agent then decides what changes. Overflow protection's own step,
setting aside recoverable output, is described [below](#superseding-automatic-compaction). Refinement
has a natural end, the *optimization-plateau*: the point where every further pass would cost more
signal than it adds.

### Conservation over loss

Every edit to context loses something from the model's view, and the losses compound. So ICM ranks its
operations from most to least conservative, and the agent uses the least lossy one that serves:

- **extract-distill** works on one tool output or subagent return: it keeps exact passages, copied by
  ICM between start and end strings the agent names, or a distillation the agent writes, or both. Sixty
  pages already in a tool output can keep ten verbatim while the model writes only the boundaries.
- **compress** replaces a finished range of conversation with a synthesis the agent writes, keeping
  whole whatever it names.
- **prune** removes what has no signal left: a tool output leaves a stub, and a summary the agent wrote
  earlier can be removed outright. Genuine noise can go straight here.

Everything the agent does not choose to change stays as it was. ICM changes what the model is shown,
not the session record: the raw history stays in OpenCode's storage. ICM judges no content
automatically: it does not deduplicate, purge errors or prune on a schedule. Those strategies came from
DCP, the plugin ICM was forked from, and were removed after a study of real sessions found that about
65% of the file reads deduplication targeted were still signal.

### What this lets an agent do

- **Keep working in one continuous session**, releasing what it no longer needs instead of being
  compacted or starting over.
- **Keep an old detail exact while releasing newer noise**: a constraint stated at the start, or the
  one failing assertion from a long trace, can stay verbatim while everything around it goes.
- **Keep the structure it orchestrates by.** Refining the body of a tool result or a subagent's return
  keeps its call, the task record and the handle to the child session; when compressing a wider range,
  the agent names what must stay whole.
- **Refine delegated work in stages.** A subagent's return is already a distillation of everything the
  subagent read. The parent keeps it whole while it is load-bearing and refines it once it is not, so
  delegation becomes the first stage of a multi-step distillation.
- **Follow a line of inquiry it might otherwise skip.** If it turns out to be a dead end, the agent
  compresses it to a note and moves on, with earlier context untouched.
- **Apply several decisions as one edit.** Staged edits land together, so the provider's cached prefix
  is disturbed once for the whole plan rather than once per edit, and nothing is replaced wholesale.
- **Give subagents the same discipline.** ICM manages subagent sessions too, unless you exclude them.

## Context optimization versus compaction

Compaction is how today's major coding agents handle long sessions by default: Claude Code, Codex,
Gemini CLI, GitHub Copilot CLI, Cursor and OpenCode among them. Their mechanisms differ, but in each the
harness or the user picks the moment and a summarization step decides what survives. Some keep the
original transcript searchable, or let the user choose where to cut. OpenCode's default compaction is
the one ICM replaces. Read in its source at OpenCode 2.2.5 and in acf-opencode, with default settings:

| | OpenCode's default compaction | ICM |
|---|---|---|
| **Who decides when** | The harness, when less than 15% of the input window is free (at least 16,000 tokens), or the user with `/compact` | Checkpoints invite the agent to assess, and its mode lets it open management itself; a capacity threshold or a request about to overflow also opens a management phase |
| **Who decides what survives** | A separate request, told its summary "will be given to another agent to resume the work" | The agent that goes on working with the result; overflow protection only sets aside recoverable output |
| **What it works from** | The conversation itself when it fits; otherwise a shortened text version without reasoning, with older tool outputs clipped | Its own context, and its own understanding of what the work ahead needs |
| **What it produces** | One summary to a fixed seven-section template of "terse, single-line bullets", preserving exact paths, commands and identifiers; "It is fine to leave out information the next agent can recover from the code or the files listed above" | Per item: kept as is, exact extracts, a distillation, a synthesis of a chosen range, or removal |
| **How much it replaces** | Everything older than a recent text tail of about 15,000 tokens | Only what the agent names; everything else stays as it was |
| **The next time** | The previous summary is updated with the conversation since | A summary is rewritten only if the agent names it |

The replay study under [Benchmarks](#benchmarks) forced compaction at ICM's management points, with
the stock prompt, on a reasoning-free copy of the history, using an earlier OpenCode build that cut
every tool output given to the summarizer at 2,000 characters. Where compaction was given about the
same room as ICM (within 15%), ICM still led by 27–49 points in both Claude sessions after three
cycles; after one cycle, compaction won one such case by 11 points and the other two were level or
nearly so. That shows what each context held, not that the agent's selection beats a summary of the
same size.

Both approaches remove detail from what the model is shown: ICM's compress, distill and prune lose
detail too. The difference is who decides, with what in view, and how much at a time. A compaction
replaces everything older than the tail at a moment the harness picks; each ICM edit is chosen by the
agent that will rely on the result, and leaves the rest alone. Over many cycles the difference
compounds:

> Multiple compactions lead to generational information loss. Multiple iterations of context
> optimization result in building and refining a working model which further advances understanding,
> which improves problem solving capabilities and the quality of work output.
>
> — Sean P. Smith, who conceived ICM

A detail that one compaction's summary drops, and that is older than its tail, stays out of view
through every later compaction; it has to be recovered from somewhere else. ICM rewrites a summary only
when the agent names it, and keeps verbatim what still matters. Repeated rewriting can still drift, and
ICM's prompt warns agents of it; the replay study did not isolate this effect.

### Superseding automatic compaction

The model's input limit is the real hard edge: a request larger than it cannot be sent. Before sending
a request projected to be too large, ICM first applies the agent's staged plan, if it has a usable one,
and then, if more room is needed, sets aside eligible recent tool output in order of how safely it can
be recovered: first reads and searches that can simply be re-run, then other tool output, then output
that exists only in storage, such as a subagent's return. Each output set aside stays in session
storage, and a short notice in its place says how to get it back; the agent is told what happened and
handed a management phase to curate its own way forward. Outputs are ranked by how recoverable they
are, never by what they say, and nothing is summarized. This can still leave a request too large:
errored outputs, for example, are not eligible, and when ICM detects a remaining overage it warns that
the request may fail.

With that in place, native compaction has no job left in the sessions ICM manages on acf-opencode:
automatic, overflow and manual compaction are all off, and `/compact` answers "/compact is disabled
while a context-management plugin is active." Subagents you exclude keep native compaction. Disabling
or removing ICM deliberately hands each session to native compaction at its next use, with a copy of
its managed context. ICM is designed as a complete replacement for compaction, with an easy way back
for anyone who prefers compaction. Details: [ICM on acf-opencode](docs/acf-opencode.md).

### What it costs

- **Larger contexts.** ICM keeps more of what the work needs, and context size has a price on every
  request.
- **The agent's own effort.** Assessing and managing take the agent's turns. In the one end-to-end case
  study under [Benchmarks](#benchmarks), Claude Code was fastest in every round.
- **Cache and reasoning.** Applying a plan can make the next request reprocess the whole conversation,
  and on Claude it can cost some of the model's earlier thinking, which the provider keeps only while
  the history before it is unchanged. For newer Claude models we use ICM's `compact` mode: still the
  agent's own selective management, gathered into one deliberate pass that renews its whole working
  context, to reduce its exposure to those costs.
- **Judgment can err.** An agent can release something it later needs. It can re-read a file or re-run
  a command, and the raw record stays in storage, but ICM has no recall tool of its own. Mistakes also
  happen in the mechanics: in the first five and a half days of ICM 3.x's daily use, ICM refused 211 of
  1,159 staging calls, 162 of them because the agent had copied ICM's own placeholder text instead of
  writing a summary. Five lightly edited copies got past the guard of the time and displaced real
  context from the agent's view; the guard has since been tightened against that pattern.
- **A patched host.** ICM 3.x requires acf-opencode and does not run on stock OpenCode.

### Where ICM stands

Sean puts it this way:

> I believe ICM is state of the art. … I think ICM is likely the best context management system there
> is right now. Not perfect. There's plenty on my roadmap left to do; many optimizations and refinements
> to build. I expect there are lessons to be learned from competing context management systems;
> innovations to integrate. But I'd be surprised if overall ICM is not the most comprehensive and
> complete context management system available. If you are sure that there is better, let me know.

That is his belief, not a measured ranking. A November 2026 review of public coding agents, provider
APIs, context-management plugins and research found close relatives. CTXAgent lets the working agent
choose when to compact, keep selected items and stub handled results, and gives it a recall tool.
opencode-acp and Magic Context also let the agent choose what to compress or drop, and can expand it
again. DCP, from which ICM was forked, lets the agent choose ranges to summarize. In the public
implementations reviewed, we did not find ICM's combination: assessment before the agent learns what it
may change; exact extraction alongside agent-written synthesis of chosen ranges, decided item by item;
edits applied together as one plan; overflow handling ranked by recoverability; and a host subsystem
through which all of this replaces compaction. No head-to-head comparison with another
context-management system has been run; the measured comparison is with compaction. If you know of a
system that does this better, open an issue with the evidence.

## What ICM introduces

- **Judgment before permission.** At an assessment checkpoint ICM does not tell the agent which items
  it is allowed to change, so it judges its context on merit, not by working through a menu of
  options. Only in a management phase do eligible items become actionable, and items protected by
  configuration (by default, the user's messages and the stored session-start notice) need an explicit
  promotion that lasts only for that phase. Deciding not to manage stays valid at every step. The
  design traces to ICM's first live management cycle, in February 2026: six operations in about 105
  seconds took context from about 82% to 24%. The internal evaluation graded the cycle C− and called it
  "pressure-driven clearance, not circumspect curation".
- **Restraint by structure, not by prohibition.** The management tools refuse to run outside a
  management phase, and entering one is a shell command (`icm-cmd init-management`), not a tool always
  on offer.
- **Stage, then execute.** Each management call is validated as it is made and staged without changing
  what the model sees; the agent normally applies the whole plan as one edit with `execute-management`.
  Only a request about to overflow applies a staged plan early, as the agent's own planned recovery. A
  plan still staged when the phase closes is discarded.
- **Context management as a host subsystem.** In acf-opencode, OpenCode's core runtime stores ICM's
  decisions as records over the unchanged transcript, presents the managed view wherever history is
  loaded for the model, and carries applied decisions through undo, fork and restart. On ordinary
  requests it can skip loading message bodies the model will not be shown. ICM supplies the policy
  through six functions the host calls at fixed points. The subsystem is built to serve other
  context-management plugins as well; ICM is its first. In a November 2026 test on synthetic
  20,000-message sessions with a fake model, ICM's own code took a median of about 20 ms per ordinary
  request, against about 800 ms for ICM's transform on OpenCode 1.x in the same run; that is ICM's
  share, not end-to-end latency. Requests that overflow, apply management, start cold or resume after a
  restart remain slower than on OpenCode 1.x.
- **Counting per model.** ICM has to know what an edit will free before the provider reports, and
  whether the next request will fit before it is sent. So the provider's usage reading anchors ICM's
  count, and between readings ICM counts text locally, with verified tokenizers on measured routes and
  estimates elsewhere. See [Supported models](docs/models.md).
- **Notices that keep history stable.** By default ICM's routine notices are stored in the conversation
  and first seen on the next model call, instead of moving along the end of each request. That removes
  one source of cache misses and of lost Claude thinking. ICM's directives are short calls to standing
  protocols in its system prompt, the way code calls a function, rather than restatements of them.

**How it is built.** Sean conceived ICM and directs its design; ACF's agents write, review and test it
under his direction, and ICM manages their context while they do. Each significant change starts as a
written proposal stating its intent and its limits, and is reviewed independently, routinely by a model
from a different family than its author's. Since February 2026 that has come to more than 1,500
commits, over 80 written design proposals and 7,640 tests in the full suite, 4,952 of them runnable
from this repository without acf-opencode's source. At the switch to ICM 3.x, 14,363 of 14,863 sessions
from the earlier line were converted so their work could continue, with no loss reported among those
converted.

## Design philosophy

These principles decide what ICM does now and what it will do next.

- **Structure determines properties.** Diamond and charcoal are both carbon; how a thing is organized
  decides what it can do. ICM applies that to context: the same facts, organized into a coherent model
  of the problem, should support better reasoning than the raw record they came from. Its design draws
  on systems thinking from biology (the cycle of load and recovery), physics and chemistry (refinement
  that settles at an equilibrium, the optimization-plateau) and philosophy (history as the foundation a
  working model stands on, so management transforms the record rather than discarding it lightly).
- **The system steers; the agent decides.** ICM supplies information, timing, structure and tools, and
  leaves the judgment to the agent. It prescribes no utilization target and no verdict on content, and
  its one autonomous action, overflow protection, ranks by recoverability alone.
- **Restraint is designed in.** Sean saw the other side of his premise early: "when managing context
  is a task, the studious task performer is going to attend to it, perhaps a bit too zealously".
  Prohibitions in a prompt are a poor answer: in early use, "NEVER" directives meant to stop agents
  narrating their context management were observed to degrade their other output. So ICM makes
  restraint the easy path through its structure instead.
- **Natural language is code.** ICM's prompts and notices are engineered as executable structure: a
  directive invokes a protocol rather than restating it, and runtime text must give its reader
  something to act on. One consolidation cut the all-tools optimize prompt and its tool guidance from
  9,024 tokens to 5,330, about 41%.
- **Built for capable models.** ICM draws on the reasoning models already have rather than scripting
  their behaviour, and is built for the strongest models now and stronger ones later.
- **Honest accounting.** Provider readings anchor ICM's figures, and ICM claims no relief it cannot
  verify: removing earlier reasoning earns no credit on Anthropic-family or unknown routes, where ICM
  cannot establish what the provider billed for it.
- **Invoke, don't depend.** Beyond acf-opencode, ICM needs no part of ACF. Its prompts name ACF's
  capabilities, such as its reasoning protocol, so that they engage when the framework is present, and
  say what to do when it is not.
- **A thesis held to evidence.** ICM rests on a thesis: a context window full of optimized, high-signal
  content extends an agent's capabilities rather than degrading them. Sean is plain about its status:
  "I wouldn't call my thesis a proved fact; however, I will discuss it as if it is an expected outcome,
  because I think it highly probable that my thesis is correct." The replay study measures what context
  retains; better task performance is what we expect from that, not yet a measurement.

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
settings that matter (set `compaction.buffer`; leave `compaction.auto` on, its default, so that
sessions ICM does not manage keep automatic native compaction), and checking, upgrading and removing
it. ICM needs no settings of its own, and its diagnostics are off by default.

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

**ICM in ACF.** ICM is a federated component of ACF: on acf-opencode it works without the rest of the
framework, and does more alongside it. ACF keeps understanding at each level: in an agent's context
during a session (ICM), and in each project's state across sessions (SAMS, ACF's state system). The two
are designed to form a loop. Optimizing context improves the agent's understanding of its work; agents
deliberately record what they learn as project state; later sessions start from that state, and reason
and manage their context from a stronger start. ICM curates the live window; it does not index what it
releases or supply a recall tool, and it works alongside SAMS, another state or memory system, or none.

**Context management as the standard.** acf-opencode makes context management a first-class part of
OpenCode, as compaction is: its core runtime supplies the shared machinery, and a plugin decides how
context is managed. It is meant as a home for context-management plugins, with ICM the first. It is
designed for 50 or more concurrent agents; in a synthetic one-process test with 50 seeded sessions and
a fake model, it kept up with 5 requests per second, which is not a live-agent capacity test. Our goal
is for context management to replace automatic compaction as the standard way agents work through long
sessions.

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

This roadmap is updated as each part is released. If you would rather not wait, help build it: see
[Contributing](#contributing).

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

If ICM manages your session, your context is yours to curate, and ICM's system prompt tells you how.
In short: work without managing, because the context you accumulate is what you reason from; when a
checkpoint opens, assess what you hold against the work ahead, and "keep working" is a valid answer;
manage only inside a management phase (your mode decides when you may open one), with the least lossy
operation that serves; stage your edits and apply them together with `execute-management`, since a
plan still staged when the phase closes is discarded. If overflow protection sets output aside, its
notice tells you how to get it back. The raw history stays in storage throughout.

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

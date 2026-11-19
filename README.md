# Intelligent Context Management (ICM)

ICM is a context-management plugin for [OpenCode](https://github.com/anomalyco/opencode). It lets the
agent doing the work decide what stays in its context window, the active workspace it reasons from,
and in the sessions it manages it replaces OpenCode's built-in compaction. It runs on
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a build of OpenCode 2.x that adds
the context subsystem ICM is built on.

ICM is a component of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework).
It needs acf-opencode, but none of ACF's other parts.

> **Status:** ICM 3.x, the line for acf-opencode, has been in our daily use since November 2026.

**Contents:** [What ICM does](#what-icm-does) · [Requirements](#requirements) ·
[Installation](#installation) · [How ICM works](#how-icm-works) · [Supported models](#supported-models) ·
[Configuration](#configuration) · [Benchmarks](#benchmarks) · [Licence and credits](#licence-and-credits) ·
[Contributing](#contributing) · [Contact](#contact)

## What ICM does

As an agent works, its context window fills with what it has read, run and concluded. As the window
approaches its limit, OpenCode's built-in compaction has a separate pass summarize older history.
ICM takes a different approach: it gives the agent itself the means and the occasions to manage its
own context.

- **Work first.** By default the agent works undisturbed, and its context accumulates. That material
  is what it reasons from.
- **Manage in phases.** Management happens in a *management phase*. One opens when context nears a
  threshold, or when the agent chooses to enter one, for example after an *assessment checkpoint*:
  in the modes that use them, a checkpoint invites the agent, after a set amount of work, to assess
  its context and decide whether to manage it. The management tools work only inside a phase.
- **The agent decides.** With its whole context in view, the agent keeps what serves the work ahead,
  cuts tool outputs down to verbatim extracts or a distillation, compresses finished stretches of
  conversation into summary blocks it writes itself, and prunes what is spent. It stages these
  operations and applies them as one transformation.
- **Storage keeps everything.** ICM changes what the model is shown, not the session record: the raw
  history stays in OpenCode's storage.
- **Overflow protection.** If the next request would exceed the model's input limit, ICM first tries
  a valid staged plan, then, within its limits, replaces recent tool output that can be recovered
  from storage with short notices to bring the request under the limit. This can still fall short.
  It ranks outputs by how safely they can be recovered, never by what they say.

ICM makes no other automatic decisions about content: it does not deduplicate, purge errors or prune
on a schedule. Every judgment of what an output is worth is the agent's.

The idea behind it: context is the agent's active workspace, to be refined by the agent that uses it,
not overhead to be minimized. It is where the agent builds its working model of the problem.
[Benchmarks](#benchmarks) compares how much pertinent material each approach retained in four replayed
sessions.

## Requirements

- **acf-opencode.** ICM 3.x runs only on acf-opencode, which adds a context subsystem to OpenCode 2.x.
  These changes are not in upstream OpenCode. ICM requires the acf-opencode release
  [`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1)
  ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)). Later releases may
  work if they keep the interfaces ICM relies on, but this ICM release is tested only against the
  required one. On stock OpenCode 2.x, ICM reports itself inactive and installs no management tools
  or hooks.
- **Tested with:** [[TESTED-BUILD]] <!-- fill at cut time from the acf-opencode build ICM was actually run and tested on; live now: Core 8c4b46df, 9a91fc34 after the Nov 19 update -->
- **Older acf-opencode builds.** ICM keeps its receipts, `/icm` output and warnings in chat as notes
  the model does not see, which needs a build that understands them. On an older build without them,
  ICM shows new reports as pop-ups instead, but notes already in a session reach the model as ordinary
  messages when that session continues. Keep sessions that hold notes on the required release; to go
  back to an older build, use fresh sessions or sessions without notes.
- **Bun.** OpenCode runs ICM under Bun. The packet (below) loads and passes its checks under Bun
  1.3.14. Building it needs Bun 1.4.2 or later, because Bun 1.3.14's parser rejects TypeScript syntax
  ICM's source uses; the build script stops with a message naming both versions.
- **Node.js and npm**, to install dependencies and compile.
- **Platforms.** ICM is developed and used daily on Windows. Its Linux coverage is bounded: tokenizer
  conformance and earlier command-line and packaging checks, not end-to-end qualification of this
  release. macOS has not been qualified.

## Installation

These steps, with upgrading, rolling back and uninstalling, are also in [INSTALL.md](INSTALL.md), which
travels inside the packet.

### 1. Install acf-opencode

Install and run acf-opencode from the required release (see [Requirements](#requirements)); its own
README explains how.

### 2. Build the packet

ICM is installed from a *packet*: a self-contained build in `packet/v2` that carries ICM's runtime
dependencies and tokenizer assets, and no OpenCode code.

```bash
git clone https://github.com/DefendTheDisabled/intelligent-context-management.git
cd intelligent-context-management
npm ci --ignore-scripts --legacy-peer-deps
npm run build                  # compiles dist/, including the tokenizer assets the packet copies
bun scripts/v2/build.ts        # Bun 1.4.2 or later; writes packet/v2 and its MANIFEST.json
ICM_HOST_REPO=/path/to/acf-opencode bun scripts/v2/verify-packet.ts   # recommended check
```

In PowerShell, set the variable on its own line first:
`$env:ICM_HOST_REPO = "C:\path\to\acf-opencode"`, then run `bun scripts/v2/verify-packet.ts`.

`verify-packet.ts` checks the packet without running OpenCode or calling any model. It checks every
file against the manifest, confirms that the packet's only runtime import from OpenCode is the
context-subsystem module, and simulates two hosts: a stock one, where ICM must report itself
inactive and leave no management registrations active, and an acf-opencode one. It records the
results in `packet/verification.json`. `ICM_HOST_REPO` names a clone of acf-opencode that contains
the commit in `c0-pin.json`; the script reads OpenCode's plugin package from it with `git show` and
changes nothing there.

Then copy `packet/v2` to a new folder of its own, one per build, for example
`~/opencode-plugins/icm-3.0.0-1a2b3c4d` (the version and the commit it was built from), and install
that copy. Copy only into a folder that does not exist yet: [INSTALL.md](INSTALL.md) gives commands
that refuse an existing one. OpenCode watches an installed plugin's folder and reloads plugins when it
changes, while the build deletes and rewrites `packet/v2`; a separate folder per build keeps rebuilds
away from the running plugin and leaves the previous build in place to roll back to.

### 3. Add ICM to your global configuration

Edit your **global** OpenCode configuration file (for example `~/.config/opencode/opencode.json`)
and add the installed packet folder to its `plugins` list, keeping any plugins already there:

```jsonc
// GLOBAL OpenCode configuration. OpenCode 2.x uses "plugins", not 1.x's "plugin"
{
    "plugins": [
        // ...any plugins you already have...
        "file:///home/you/opencode-plugins/icm-3.0.0-1a2b3c4d"
    ]
}
```

On Windows the entry takes the form `"file:///C:/Users/you/opencode-plugins/icm-3.0.0-1a2b3c4d"`.

### 4. Restart and check

Restart OpenCode, including its background service: closing OpenCode's windows does not stop the
service. Then send a first message in a session, and run `/icm context`: it answers only in a
session ICM manages, and ICM takes a session on at its first model request.

**Notes on installing:**
- **Global, not project.** A project-only or auto-discovered install hands sessions back and forth
  between ICM and native compaction as projects change. Keep the plugin's ID, `icm`, stable across
  upgrades.
- **One owner.** There is no owner-selector setting: installing ICM makes it the context-management
  owner. Only one owner can register in a *Location* (OpenCode 2.x's runtime for a project); a second
  plugin that tries is refused rather than displacing the first.
- **Install the packet, not the checkout.** The repository root is not itself an installable plugin,
  although its `package.json` names `dist/server.js`: the server needs files that only the packet's
  layout provides.
- **Upgrading.** Build and check the new version, copy it to a new folder that does not exist yet,
  point the plugin entry at that folder and restart OpenCode. Never rebuild into, or copy over, the
  folder OpenCode is loading.

### OpenCode settings

- **Do not set `compaction.auto: false`.** Sessions ICM declines or hands over (below) still use native
  compaction, including automatic compaction, and need it on.
- **Usable capacity.** ICM's thresholds are percentages of the usable capacity OpenCode reports for the
  serving model. OpenCode starts from the model's input window: its input limit or its context
  window, whichever is smaller (or whichever one is known). Usable capacity is that window minus
  `compaction.buffer` when a buffer is set and smaller than the window; otherwise the window minus the
  larger of 15% and 16,000 tokens for windows of 32,000 tokens or more, and minus 15% below that. On a
  1,000,000-token input window, `"compaction": { "buffer": 20000 }` gives 980,000 usable tokens,
  against 850,000 with no buffer set. The same buffer sets when native compaction
  fires in sessions ICM does not manage.

### ICM replaces native compaction

For sessions ICM accepts, OpenCode's automatic, overflow and manual native compaction are disabled.
ICM's management phases and overflow protection govern those sessions. ICM's own `compact` mode
(below) is a management mode, not native compaction.

`/compact` stays listed and dispatchable, so typing it never becomes an accidental prompt to the
model. In a managed session it answers:

> /compact is disabled while a context-management plugin is active.

A subagent excluded through `contextAwareness.disabledAgents` is the deliberate exception: it uses
native compaction. Excluding an already-enrolled subagent hands it over; removing the exclusion
returns it to ICM at its next use. A primary agent with an excluded name is still managed, and a
missing agent name alone does not decline a session.

### Switching to compaction, and back

Choose the scope you intend:

- **Everywhere:** remove every installation of ICM you have configured, or keep it installed and set
  `"enabled": false` so that it is in effect in every project: a later settings layer, the
  `$OPENCODE_CONFIG_DIR` file or a project's own `icm.jsonc`, can override the global file. A disabled ICM registers a minimal owner that declines every session,
  with no labels, management tools, IPC (the local connection its command-line tool uses) or shell
  environment.
- **One project:** add a removal directive to that project's OpenCode configuration:

  ```jsonc
  { "plugins": ["-icm"] }
  ```

  `"-*"` removes all plugins in that project, not just ICM. Remove the directive to enable ICM there
  again.
- **Selected subagents:** list them in `contextAwareness.disabledAgents`.

Restart OpenCode after any of these. The switch then takes effect **when each session is next used**,
not as a rewrite of every saved session. A use that resumes an interrupted reply, or a handover that
cannot finish, leaves the session managed for that turn, and the handover is tried again at a later
use. OpenCode writes one copy of the session's presented context,
with ICM's edits, at a handover boundary, and native compaction continues from it. The copy keeps the
presented text; it does not promise identical provider bytes or that the model's earlier reasoning
carries over.

When ICM is enabled again, it takes the session back from the latest boundary with a fresh
management state; an old staged plan or phase is not restored. A session that compacted natively
before ICM was installed can also be taken on.

**Removing is not failing.** An upgrade, reload, setup failure, incompatible API or a temporarily
missing installation that your configuration still lists does not count as uninstalling: those sessions stay managed and the failure is
reported. Deleting a listed local folder without removing its entry therefore leaves its sessions
managed; repair the installation or remove its entry deliberately. For a source OpenCode cannot
identify, such as a Git URL, removal cannot prove uninstall; use `"enabled": false` while ICM can still
load. After a crash mid-reply, the first `/compact` can show the disabled line once while the resumed
attempt finishes; a later step performs the handover.

### If ICM reports itself inactive

When OpenCode does not provide the context API this ICM was built for, as on stock OpenCode or an
incompatible acf-opencode, ICM reports that it needs acf-opencode and is **inactive in this
Location**; install the required release. An ownership conflict instead reports that another
context-management plugin is already registered as the owner; that first owner stays in place. An inactive or failing ICM is not an
uninstall signal and never silently switches a managed session to raw native history. Repair the
installation, or deliberately disable or remove it to choose compaction.

### Linux notes

The `icm-cmd` launcher selects Bun mode for its own run, whether OpenCode runs from Bun source or as
a compiled executable; no `BUN_BE_BUN` setting or manual launcher setup is needed. For a local
installation on Linux or another POSIX system, keep `:` out of the install path so the command-line
tool's directory stays one `PATH` entry. Logs stay under `$XDG_CONFIG_HOME/opencode/logs/icm` (by default
`~/.config/opencode/logs/icm`).

If the default `icm.jsonc` template cannot be created, ICM prints one `[ICM]` warning naming its path
and the error code, then continues with built-in defaults and any other settings files. A read-only
global config folder therefore does not need a pre-existing template.

## How ICM works

### Modes

A mode decides when ICM opens a management phase. It does not change the tools or what they do, and
capacity management and overflow protection work the same way in every mode.

```jsonc
// icm.jsonc
{ "contextAwareness": { "mode": "optimize" } }
```

| Mode | When management opens | Assessment checkpoints |
|---|---|---|
| `cyclic` (default) | When context reaches the management-phase threshold (90% of usable capacity by default). The agent works undisturbed until then, manages in one phase, and returns to work. | Off (`accumulationInterval.cyclic: 0`) |
| `optimize` | At the agent's own choice after an assessment checkpoint, and at the management-phase threshold. When it manages, it prepares its whole working model and applies one plan. | Every 150,000 tokens of accumulated work (`accumulationInterval.optimize`) |
| `compact` | When the agent enters management, during work or after an assessment checkpoint, and at its own threshold (`compactThreshold`, the management percentage by default). It renews the whole working context in one deliberate pass with the same selective tools. | Every 250,000 tokens (`accumulationInterval.compact`); `0` turns checkpoints off but not manual entry |
| `auto` | `optimize` for models whose context limit is at least `modeAutoThreshold` (300,000 tokens), otherwise `cyclic` | As the chosen mode |

A checkpoint is a short assessment inside work, not a management phase: the agent decides whether its
context needs management, and continuing to work is a valid answer. An agent can also open management
itself with `icm-cmd init-management`: in compact at any time during work; in the other modes once ICM
has activated (after a checkpoint, a capacity phase or an overflow event), at most once per
checkpoint interval.

**Choosing a mode.** We run our newer Claude models in `compact`, and GPT models mostly in
`optimize`; these are our choices, not defaults. Edits that management makes to earlier context can
break the provider's reuse of cached input and, on Claude, can invalidate some of the model's
earlier thinking. Compact gathers the agent's edits into deliberate renewal
passes. Set a mode per model with `modelModes` or per agent with `agentOverrides` (see
[Per-agent and per-model settings](#per-agent-and-per-model-settings)).

### Thresholds and phases

Thresholds are percentages of **usable capacity** (see [OpenCode settings](#opencode-settings)).

| Setting | What it does | Default |
|---|---|---|
| `contextAwareness.thresholds.managementPhase` | Opens a capacity management phase | `90` |
| `contextAwareness.thresholds.critical` | Shows the near-limit notice | `94` |
| `contextAwareness.thresholds.advisory` | Shows an advisory notice when utilization reaches it, then not again until utilization has fallen back below it; set it under `managementPhase`, or `0` to turn it off | `0` |
| `contextAwareness.accumulationInterval` | Work between assessment checkpoints, per mode | `cyclic: 0`, `optimize: 150000`, `compact: 250000` |
| `contextAwareness.compactThreshold` | Compact's capacity threshold: exactly `{ "percent": N }` or `{ "reserveTokens": N }`; absent, the management percentage | absent |
| `contextAwareness.sunsetSteps` | Steps without management activity before a phase closes by itself (compact has no such sunset) | `6` |
| `contextAwareness.assessmentStepLimit` | Steps an assessment checkpoint may stay open | `6` |
| `contextAwareness.stepProtection` | Steps before a tool output or Task callback can be managed | `4` |

A phase opened by capacity stays open while context is at or above the threshold. Below it, a phase
closes when the agent executes its staged queue, and can close when its turn ends. Executing an empty
queue closes the phase only in compact; in the other modes it reports that there is nothing to
execute. A queue still staged when its phase closes is discarded, not applied.

**Overflow protection** is separate from all of these. If the next request would exceed the model's
input limit, ICM first tries a valid staged queue, then withholds eligible recent tool output, within
its limits, to bring the request under the limit, replacing each withheld output with a short notice;
the original stays in session storage. The request can still remain too large. It ranks outputs by how safely they can be recovered, never by their content, and it can
withhold output that is otherwise protected. `contextAwareness.overflowProtection` configures it.

`icm-cmd context-status` reports the current phase, the context figure and the distance to the next
checkpoint.

### Tools

ICM gives the agent four tools, usable only during a management phase. The first three **stage**
operations; `execute-management` applies everything staged as one transformation.

- **`extract-distill`** replaces a tool output, or the returned content of an asynchronous Task
  callback, with spans copied verbatim (extraction), a summary of what the work ahead needs
  (distillation), or both. Best for research material, file reads and other content whose findings
  should stay. Settings: `tools.distill`.
- **`compress`** replaces a range of messages with the agent's own synthesis, as a compressed block
  (`bN`). Best for completed task sequences, exploration and long exchanges. `preserve` keeps named
  outputs or messages whole; `replace` rewrites earlier blocks inside the range.
- **`prune`** removes tool outputs, or Task callback content, that no longer serve the work, leaving a
  short stub; it also deletes compressed blocks (`bN`). Nothing is kept. Best for noise and content
  already fully used.
- **`execute-management`** applies the staged queue as one transformation. Its optional `continuity`
  argument carries corrections or understanding the retained context does not state; its optional
  `refreshInstructions` argument lets the agent consolidate instruction updates that arrived during
  the session.

**Applied calls show a placeholder.** Once a staged `compress` or `extract-distill` is fully applied,
its summary or distillation lives in the result, so the old tool call shows a short placeholder in
place of that text rather than a second copy. ICM uses the placeholder when it is shorter than the
text and the call's whole input then counts fewer tokens; if counting fails, being shorter is enough.
Rejected, cleared and partly applied calls stay whole. OpenCode's storage keeps every input unchanged, and undoing the
application restores the full text. `tools.settings.appliedCallPlaceholders: false` turns this
off (restart to change it).

**Asynchronous Task returns are reached at two scales.** When a background Task finishes, OpenCode
delivers its result as a callback message rather than a tool output. Its returned content is
addressed by a compound reference such as `msg0042-task_result`, for `prune` and `extract-distill`;
its message reference, `msg0042`, is what `compress` ranges and `preserve` take. A raw region needs
no promotion unless `task` is in `tools.settings.protectedTools`; when it is, `icm-cmd promote
msg0042`, run in a management phase once the callback is past the recent-step hold, grants the region
for that phase, provided promotion is enabled (`contextAwareness.promotion.enabled`, on by default). That protection covers the region in every form, raw or already distilled. While
`protectedDistilledOutputs` is on, a region already replaced by `extract-distill` also needs a phase
grant before further body management, even when `task` is not protected.
Body operations replace only the named region and keep the surrounding task record, so the outcome
and the child session handle survive and the full transcript stays retrievable.

**Permissions.** Each staging tool can be set to `"allow"` (registered; the default) or `"deny"` (not
registered) in `icm.jsonc`; `"ask"` from older configs behaves as `"allow"`. ICM does not prompt on
its own, but OpenCode's permission rules still apply to its tools. To exclude `prune`,
`extract-distill` or `compress` from one agent only, deny it in that agent's OpenCode permission
rules; ICM's guidance for that agent then leaves it out too:

```jsonc
{
    "agents": {
        "my-agent": {
            "permissions": [{ "action": "compress", "resource": "*", "effect": "deny" }]
        }
    }
}
```

Denying `execute-management` alone removes that tool but leaves ICM's guidance unchanged, so deny the
staging tools instead.

### What the agent sees

ICM labels the conversation's numbered messages with stable references (`msgNNNN`) that its tools
target; labels are not emitted while `compress` is denied in `icm.jsonc`. While managing, ICM shows
where the agent's context sits in a `<context-topology>` summary, by *band*: each fifth of the
history by position. `icm-cmd enumerate` lists
individual outputs, callback regions and blocks with their sizes and protection. ICM's notices reach
the agent as ordinary stored messages (see [Notices](#notices)).

### Commands

These are for you, the operator. Their output appears in chat as notes that the model does not see.

| Command | What it does |
|---|---|
| `/icm`, `/icm help` | Show the commands, what undo restores, and how to switch ICM off and on |
| `/icm context` | Token usage by category (system, user, assistant, tools), management savings, and the protection in force |
| `/icm stats` | This session's figures: tokens managed (an estimate), managed tool outputs, messages omitted now, and when management last ran. There is no total across sessions |
| `/icm sweep` | Prune all tool outputs since the last user message; `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages` and step protection; outputs it cannot or may not prune are skipped and reported. Needs ICM to have prepared the session since OpenCode started: send a message first |
| `/icm import [--apply] [<packet>]` | Convert a session from ICM's earlier, unpublished line for OpenCode 1.x; a dry run unless `--apply`. Of use only to those who ran that line: bring the session in with OpenCode's own 1.x importer first, then run this before anything is sent in it |

`context`, `stats` and `sweep` answer only in a session ICM manages.

Agents use a separate command line, `icm-cmd`. It reaches the OpenCode process serving that agent
through ICM's local IPC server, a connection on the same machine, using identities OpenCode sets in
the shell's environment. Apart from `version`, it therefore works only in a shell OpenCode created for
a managed session: the agent's own shell tool, or the session's `!` shell; an ordinary terminal has
none of those identities. `icm-cmd` works only for the agent's own session: commands that change ICM's
state act only while the agent's own invocation is running. Entered as `/icm <command>`, the agent
commands answer that they are agent commands, and `/icm version` shows the help.

| `icm-cmd` command | What it does |
|---|---|
| `init-management` | Enter a management phase (see [Modes](#modes) for when it is available) |
| `promote <ref> [<ref> ...]` | Make protected content eligible for the current management phase |
| `enumerate [tools\|regions\|blocks] [<msgNNNN> ...] [--sort size]` | During management, list items with their size, position and protection |
| `queue-clear [prune\|extract-distill\|compress]` | Clear the staged queue, or one tool's operations |
| `context-status` | Report the current phase, the context figure and the distance to the next checkpoint |
| `reset` | Start an in-session reset (`contextAwareness.reset`); its method arrives in the command's own result |
| `log-sweep [--status] [--snapshot-plain-days N]` | Log maintenance, not context management (see [Log retention](#log-retention-and-icm-cmd-log-sweep)) |
| `version` | Show a packet's ICM version, the commit it was built from, and its host pin: the acf-opencode commit whose context API the build was made against. This records the build; it does not read the OpenCode you are running. In a managed session's `!` shell it answers for the packet that session loaded; from an ordinary terminal, `bun <packet folder>/cli.js version` answers for the packet you name |

### How ICM runs inside acf-opencode

ICM registers once per Location as the context-management owner, through acf-opencode's context
subsystem. OpenCode then calls ICM's owner functions, each within a time budget OpenCode sets:

- **`owns`** decides whether ICM manages a session. It declines subagents named in
  `contextAwareness.disabledAgents`, which then use native compaction.
- **`preRender`** prepares the request's managed presentation before OpenCode renders it.
- **`project`** estimates the request's size for capacity and overflow decisions.
- **`floor`**, after every other producer, offers overflow withholding when the request would not fit.
- **`prepared`** observes the final request.
- **`lifecycle`** reacts to fork, revert, import and reconcile events.

OpenCode stores ICM's management records and owner state, presents the managed view at every
model-facing history loader, and keeps the raw history intact. ICM registers its four tools through
OpenCode's tool registry and `/icm` as a native command.

**Cache-aware placement.** A provider can reuse cached input only as far as the request is unchanged,
so ICM keeps what changes rarely ahead of what changes often. This makes reuse possible; it does not
guarantee a cache hit.
- ICM's part of the system prompt stays the same while what it describes is unchanged, including the
  mode, notice delivery, whether the conversation holds a stored notice yet, the available tools and
  the protection settings. Between such changes it stays in the cacheable prefix; tool definitions
  are fixed from the first turn.
- Notices and status lines arrive at the newest end of the conversation.
- Applying a queue, by `execute-management` or by overflow protection, can make the next request
  reprocess the whole conversation, wherever the changes sit. Applying a plan in one application
  avoids paying that cost repeatedly, as splitting it across closely spaced applications can.

**Subagents.** While enabled, ICM manages primary and subagent sessions by default.
`contextAwareness.disabledAgents` is a subagent-only exclusion list: a listed subagent gets no ICM
management, `agentOverrides` cannot re-enable it, and it does not exclude a primary session with the
same agent name.

## Supported models

ICM counts the text in a conversation locally to decide when to open management and how much an
operation frees. The provider's own usage figures stay authoritative: when a response reports usable
usage, that reading anchors ICM's figure, and local counts cover the stretch between readings. None
of this changes what the provider counts or bills. How a model's text is counted:

- **Exact:** the model's own tokenizer, checked against reference counts and, for the routes named
  below, measured on the live route. It covers message text, not every byte of a request.
- **Family rule:** a model without its own registration, recognized as a later member of a family ICM
  counts, is counted with that family's tokenizer. For Claude 5 or later, the model must have a
  recognizable Claude identity on a route ICM trusts for it; a gateway's label alone does not count.
  For GPT-5 or later (and matching Codex and o-series IDs), the provider must be `openai`. The
  tokenizer is exact for the measured members, and a well-founded estimate, not a measured match,
  for this one.
- **General estimate:** any other model, including a GPT-named model from another provider, is
  counted with an older Claude tokenizer as a general-purpose estimate.

| Models | Counting | Our use |
|---|---|---|
| Claude Opus, Sonnet and Fable 5.x | Exact for Opus 5, Sonnet 5 and Fable 5.1; later 5.x versions by family rule | Fully supported; in daily use |
| GPT-6.x | OpenAI's o200k tokenizer: exact on `openai/gpt-6-astra` and `openai/gpt-5.6-sol`; other GPT-5-or-later models by family rule | Fully supported; in daily use |
| DeepSeek V4.1 Flash | Exact on `opencode-go/deepseek-v4.1-flash` (also exact: `opencode-go/deepseek-v4-pro`) | Fully supported; in daily use |
| GLM-5.3 and GLM-5.3 Flash | Exact on `opencode-go/glm-5.3` and `opencode-go/glm-5.3-flash` | Exact counting; less exercised |
| Kimi K3 | Exact counter shipped for `opencode/kimi-k3` | Not exercised |
| Gemini | Exact only on Antigravity's Gemini 3.8 Flash route, `google/antigravity-gemini-3.8-flash-high`, measured to match Google's Gemma 4 vocabulary; every other Gemini model, Gemini 4 included, by general estimate | Not supported; see below |
| Other models | General estimate | Not tested by us |

Exact counting for the open-weight models applies to the routes named, each measured on its own
endpoint; the same model reached through another provider gets the general estimate until its route
is qualified.

**Gemini: not supported.** I can't maintain compatibility with Gemini models: my Google AI Pro
Antigravity OAuth is not accessible in OpenCode, and I don't have the budget to burn API-priced tokens
building support for a model I can't afford to use in my normal workflows. Google hasn't published a
Gemini 4 tokenizer, so ICM can only estimate Gemini 4 token counts. <!-- pending Sean's OK: corrected Gemini sentence -->
If you need Gemini supported, you'll need to build a tokenizer up to ACF and ICM standards and submit
it as a PR.

On the Antigravity Gemini 3.8 route, the transport does not charge carriage returns in tool output
as ICM counts them: on a measured tool output with eight Windows (CRLF) line endings, ICM counted 18
tokens where the provider charged 3. So ICM over-counts such outputs there, which makes overflow
protection start early and over-credits what removing them frees.

**What counting costs.** The package carries one shared 934,801-byte WebAssembly engine with four packed
tokenizer tables (Gemma 4, used for the Antigravity Gemini route, 4,129,242 bytes; GLM-5.3 2,479,706;
Kimi K3 1,006,732; DeepSeek V4 Pro 984,733), and two Claude engines: a 628,342-byte one for counting,
and a 543,926-byte one kept only to restore older saved accounting. Counters load on demand, when a
selected model or a resumed session's saved accounting names them. When the four tables were added,
their four counting instances measured 24.56 MiB of steady WebAssembly memory together, not counting
compiled code or other process overhead. Their licences are listed in
[`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md); two of them, GLM-5.3's and
Kimi K3's, are not OSI-approved licences.

**Adding a model:** see [CONTRIBUTING.md](CONTRIBUTING.md).

## Configuration

### Where settings live

ICM reads `icm.jsonc` (or `icm.json`) from three places, in this order; each overrides the one
before:

1. **Global:** `$XDG_CONFIG_HOME/opencode/icm.jsonc` (by default `~/.config/opencode/icm.jsonc`);
2. **Config folder:** `$OPENCODE_CONFIG_DIR/icm.jsonc`, if `OPENCODE_CONFIG_DIR` is set and is not the
   same folder as the global one;
3. **Project:** `icm.jsonc` in the nearest `.opencode` folder, found by walking up from the project
   folder. The search stops at the first `.opencode` folder it finds, even if that folder has no
   `icm.jsonc`.

Per-agent override objects merge leaf by leaf across these layers. In each place, ICM reads a legacy
`dcp.jsonc` or `dcp.json` when no `icm.jsonc` or `icm.json` is there, with a warning to rename it.
When no global file exists, ICM writes a minimal default `icm.jsonc` there. The complete set of keys
is in [`icm.schema.json`](icm.schema.json).

ICM reads its settings when it activates for a project (a Location). A project ICM newly activates for
after an edit picks it up; restart the OpenCode service so every project does. A session keeps the
numeric settings it was enrolled with until it is next enrolled, for example after a restart.

### Diagnostics are off by default

ICM captures no diagnostics unless you turn them on. Two independent settings control capture; both
are off by default, and either can be turned on alone:

- **`"debug": true`** writes a structured debug log per session in `daily/` (context figures, phase
  changes and management events, one line each), plus ICM's base daily log there.
- **`"snapshots"`** writes request snapshots in `context/<session>/`: `"all"` one per model request
  ICM's sessions send, `"management"` only at management phases, assessment checkpoints, overflow and
  accepted floor batches. **A snapshot keeps the conversation, system prompt and tools exactly as
  OpenCode built them, including any sensitive text they contain**, such as file contents and tool
  output; other request fields are reduced or omitted (see *ICM 3.x snapshots* below). Snapshots are
  by far the larger stream.

Both go under `<XDG_CONFIG_HOME>/opencode/logs/icm/` (by default `~/.config/opencode/logs/icm/`), one
folder shared by every project and not moved by `OPENCODE_CONFIG_DIR`. To turn them on, set them in
the global `icm.jsonc`, or in a project's `.opencode/icm.jsonc` for that project only:

```jsonc
"debug": true,
"snapshots": "management"   // or "all"
```

ICM reads its settings when it activates for a project (on OpenCode 2.x, a Location). A project ICM
newly activates for after the edit picks it up; a new chat or window that reuses a project ICM is
already active for keeps the settings that project loaded. Restart the OpenCode service so every
project does. A project that inherits an opt-in from the
global file opts out with an explicit `false` or `"off"`. Capture stops only for the projects that
load the settings off: the folder is shared, so a project with a setting on still writes to it.

While either setting is on, or while `daily/`, `context/` or `staging/` holds something or cannot be
read as a plain folder, ICM maintains that folder (see *Log retention* below): it installs the archive
reader, records its sweeps in `.sweep-state.json`, archives idle snapshot sessions, compresses idle
debug logs and deletes old archives and compressed logs. Turning both settings off stops new capture;
it does not clear the folder or suspend retention. An archive or compressed log is deleted only once
`retainDays` have passed on the wall clock **and** that many later days carry new output of its kind,
so after you opt out, what is already there is still archived and compressed, and expires only as far
as the activity already recorded allows: idle days alone do not age it. To remove it sooner, save
anything you need, then stop everything that writes to or sweeps this folder: the OpenCode service
itself (on OpenCode 2.x, closing its windows does not stop the service) and any other OpenCode process
using the same config home. Then delete only what you mean to remove under `logs/icm/`.

ICM decides whether to maintain the folder when it activates for a project, and only an activation
that decided to maintain it re-checks while it runs. If the only active projects have both settings
off and started while the folder held nothing, output that another project wrote since then waits
until ICM next activates for a project, or until you run `icm-cmd log-sweep`.

With both settings off on a fresh folder that ICM can read as empty, ordinary use creates only the
empty folder. If ICM cannot show the folder's `daily/`, `context/` or `staging/` empty (one it cannot
read, or a link in its place), it maintains the folder anyway: that can write the reader and sweep
records and, if maintenance fails, a line in `daily/<UTC date>.log`. `icm-cmd log-sweep` requests a
sweep whenever you run it, whatever the settings: it installs the reader and sweeps unless another
sweep holds the lock.

### Log retention and `icm-cmd log-sweep`

Whenever ICM maintains the log folder, which can happen with both settings off (see above), its
maintenance sweep keeps the folder bounded. An activation that maintains the folder attempts a sweep
when it starts, then re-checks while it runs: one
`snapshotRetention.sweepIntervalHours` (24) after a sweep it ran or a failed one, an hour after a
skipped one. A sweep runs only if this log root has no completed sweep recorded within that interval,
so a long-running service keeps sweeping. Retention is not a total-disk bound: active sessions can
hold more. Both retention blocks are **global config only**, since every project shares the folder.

```jsonc
"snapshotRetention": {
    "plainDays": 14,       // days after a session's newest snapshot before its folder is archived
    "retainDays": 45,      // days an archive is kept: wall-clock AND active days
    "sweepIntervalHours": 24,
    "sessionCapGiB": 4     // a session folder above this has its oldest whole days archived
},
"dailyLogRetention": {
    "plainDays": 7,        // days since a debug log's last write before it is gzip-compressed in place
    "retainDays": 45       // days a compressed debug log is kept: wall-clock AND active days
}
```

- **Snapshots.** A session's snapshots stay as plain JSON files while it is active, so a live session
  can be inspected directly. The exception is a session folder larger than `sessionCapGiB`: a sweep
  then archives its oldest whole days, keeping the two newest days with snapshots plain. Once a
  session's newest snapshot is `plainDays` old, its folder is archived as one `.icmsnap` file. An archive is removed only after `retainDays` have
  passed on the wall clock **and** snapshots were written on that many later days, so an idle machine
  does not age its history toward deletion.
- **Debug logs.** A log idle for `plainDays` becomes `x.log.gz` (or `x.2.log.gz` when a resumed
  session re-created `x.log`); read it with any gzip reader. A compressed log is deleted once it is
  `retainDays` old **and** that many later dates carry some debug log's last write. Plain logs are
  never deleted.
- **Empty folders** left behind are removed once they have stayed empty for 24 hours.

**ICM 3.x snapshots** are one compact JSON record per captured model request. The conversation,
system prompt, tools and generation settings are exactly what OpenCode built, including any sensitive
text they contain; the model is reduced to named values (provider, model, route kind, base URL as
scheme, host and path, limits); HTTP settings and provider options keep only their names; any other
field is written as `{"icm":"omitted"}`. A snapshot is an observation, not a replayable request.
`"snapshots": "all"` serializes every request on the server's main thread after ICM's hook returns;
for sustained high-rate work with many concurrent agents, use `"management"`.

**The archive reader.** ICM installs a dependency-free reader beside the archives:
`bun run <log root>/archive-reader/read-archive.mjs` with `search`, `sessions`, `list`, `cat`,
`extract` or `verify`, and `requests`, `cat --session` and `diff` for 3.x snapshot records. Its
`README.md` describes the format. Extract into a folder outside `context/`.

**`icm-cmd log-sweep`** runs the same sweep now, in the OpenCode process serving the agent, ignoring
the spacing. `--snapshot-plain-days N` archives snapshots idle `N` days for this sweep only; nothing
shortens a `retainDays`. It replies within about two seconds with the result, or that the sweep
continues in the background. `icm-cmd log-sweep --status` reports a running sweep and the last result
and changes nothing. Maintenance failures are written to ICM's base daily log,
`daily/<UTC date>.log`, whether or not `debug` is on; a healthy sweep writes no line there.

**Permissions.** Snapshots can contain the full conversation. On POSIX, newly created ICM log and
state folders are owner-only (`0700`, further restricted by the umask); existing folders and files
are not tightened. This does not cover files you extract with the archive reader or OpenCode's own
conversation database. Windows folder permissions are unchanged. If the log root cannot be created
or validated, ICM disables file logs, snapshots, the archive reader and log maintenance for that
process, not context management, and prints a warning naming the folder and reason.

### Per-agent and per-model settings

`contextAwareness.agentOverrides` can override, for an exact agent name, its mode, thresholds,
checkpoint intervals and `compactThreshold`. Omitted values inherit the global settings; changing the
mode does not reset numeric values.

`contextAwareness.modelModes` sets a mode per model. Keys are exact: `provider/model`, or a bare model
ID. They are not version patterns, so add a rule for each new model ID you want covered. A matching
`modelModes` rule outranks the agent's mode for that request; numeric settings stay as the session
enrolled them. `auto` resolves to optimize or cyclic by the current model's window.

```jsonc
{
    "contextAwareness": {
        "modelModes": {
            "<provider>/<model-id>": "compact"
        },
        "agentOverrides": {
            "review-agent": {
                "mode": "optimize",
                "thresholds": { "managementPhase": 92, "critical": 96 },
                "accumulationInterval": { "optimize": 200000 }
            }
        },
        "disabledAgents": []
    }
}
```

### Notices

ICM's notices (phase changes, checkpoints, near-limit warnings) are stored as ordinary messages,
first seen at the next model call and repeated unchanged in later requests, rather than added to the
end of one request only. acf-opencode delivers every model's notices this way unless you set `notices.requestOnly: "allow"` on
that model in your OpenCode configuration; that opt-in is yours alone, since a plugin's
recommendation can only make delivery stricter. Under request-only delivery, `compact` mode is not
available: ICM runs that model in `optimize` with one warning. Stored notices are ordinary,
manageable history; `icm-cmd context-status` gives the live phase and figure.

### Protection

Every protection is a setting. **By default ICM protects only user-authored messages and the stored
session-start notice** (`protectedUserMessages: true`), and holds each new tool output and Task
callback for four steps before it can be managed (`contextAwareness.stepProtection`). Everything
else is managed directly, until you configure it as protected.

| Setting | Governs | Default |
|---|---|---|
| `tools.settings.protectedTools` | extract-distill and prune of synchronous tool outputs and asynchronous Task callback regions, by tool name | `[]` |
| `tools.compress.protectedTools` | compress: a protected synchronous output remains with its containing message's reasoning and assistant text, while other outputs in that message remain compress candidates; a protected asynchronous Task callback keeps its whole message | `[]` |
| `commands.protectedTools` | `/icm sweep` | `[]` |
| `protectedCompressedBlocks` | prune of a compressed block (`bN`), and rewriting it through compress's `replace` | `false` |
| `protectedDistilledOutputs` | extract-distill and prune of content already replaced by extract-distill | `false` |
| `protectedUserMessages` | compress folding user-authored messages, and the stored session-start context notice; extract-distill and prune of tool outputs inside them | `true` |

A protected item can still be managed: `icm-cmd promote` makes it eligible for the current phase, and
promotions clear when the phase ends. Promotion does not lift the step hold or a file-pattern hold.
Another protected output, a user-authored message or an output named in `preserve` can independently
keep a message from being folded regardless of any one promotion. Carrying a block unchanged with
`(bN)` never needs a promotion, and rewriting a block always requires naming it in compress's
`replace`.

**Each list replaces; it does not add.** An absent key inherits the default or the lower layer's list;
an explicit list is used exactly as written; `[]` turns that protection off. To extend a lower layer's
list, restate it with the additions. `protectedFilePatterns` is the one list that accumulates across
layers.

**Example: protect Task returns.** To keep subagent returns body-protected, compress anchors, and
skipped by sweep, set all three lists and restart OpenCode:

```jsonc
"commands": { "protectedTools": ["task"] },
"tools": {
    "settings": { "protectedTools": ["task"] },
    "compress": { "protectedTools": ["task"] }
}
```

Each key can be set alone. Without `task` in the compress list, a compress range can fold a Task
return's whole message into its summary unless it is named in `preserve`. `/icm context` prints the
protection in force, so a mistyped key or the wrong file shows before it costs a session.

**Task protection is representation-independent, per relation.** A Task return may arrive as a
synchronous tool output or as an asynchronous callback. `tools.settings.protectedTools` governs
extract-distill and prune for both forms, and `tools.compress.protectedTools` governs compress for
both.

**Protected file patterns.** `protectedFilePatterns` takes glob patterns (`**`, `*`, `?`) matched
against the file paths a tool call names: any tool's `filePath`, `multiedit`'s per-edit `filePath`, and
the file lines in `apply_patch`'s `patchText`. A matching synchronous output is held from every
deliberate management operation, and neither promotion nor an in-session reset lifts the hold.
Overflow protection does not consult file patterns.

```jsonc
{ "protectedFilePatterns": ["**/project-state.md", "**/AGENTS.md"] }
```

Overflow protection works on a **separate axis**: it ranks by how safely output can be recovered, and
can withhold a protected output, without promotion, to keep a request sendable. Protection governs
deliberate management only.

Setting `contextAwareness.enabled: false` turns off context-awareness tracking, checkpoints, threshold
notices and capacity phases; overflow protection still runs, and the step hold then comes from the
top-level `stepProtection` setting instead of `contextAwareness.stepProtection`.

### Selected defaults

The most-used settings and their defaults; [`icm.schema.json`](icm.schema.json) has every key.

<details>
<summary><strong>Selected defaults</strong> (click to expand)</summary>

```jsonc
{
    // Enable or disable the plugin; false registers a minimal owner that declines every session
    "enabled": true,
    // Debug logs under logs/icm/daily, one per session
    "debug": false,
    // Request snapshots: "off" | "management" | "all"
    "snapshots": "off",
    // Management receipts: "off" | "minimal" | "detailed"
    "manageNotification": "detailed",
    // "chat" (notes in chat, not sent to the model) or "toast"
    "manageNotificationType": "chat",

    "commands": {
        "enabled": true,
        // Tools /icm sweep must not prune. An explicit list replaces the lower layer's list.
        "protectedTools": []
    },

    // Protect matching file paths from deliberate management. Covers any tool's filePath,
    // multiedit's per-edit filePath, and apply_patch patchText (see Protection).
    "protectedFilePatterns": [],
    // What is protected (see Protection): by default user-authored messages and the session-start notice
    "protectedUserMessages": true,
    "protectedCompressedBlocks": false,
    "protectedDistilledOutputs": false,

    "contextAwareness": {
        "enabled": true,
        // "cyclic" | "optimize" | "compact" | "auto"
        "mode": "cyclic",
        // Percentages of usable capacity
        "thresholds": {
            "advisory": 0,
            "managementPhase": 90,
            "critical": 94
        },
        // Tokens of accumulated work between assessment checkpoints; 0 turns them off
        "accumulationInterval": {
            "cyclic": 0,
            "optimize": 150000,
            "compact": 250000
        },
        "modeAutoThreshold": 300000,
        "sunsetSteps": 6,
        "assessmentStepLimit": 6,
        // Steps before a tool output or Task callback can be managed
        "stepProtection": 4,
        // Subagent names ICM declines; they use native compaction
        "disabledAgents": []
    },

    "tools": {
        "settings": {
            // Tools whose outputs extract-distill and prune must not touch until promoted
            "protectedTools": [],
            // Present applied summary/distillation fields as placeholders (restart to change)
            "appliedCallPlaceholders": true
        },
        // extract-distill. "allow" registers a tool, "deny" does not; "ask" behaves as "allow".
        "distill": { "permission": "allow", "showDistillation": false },
        "compress": { "permission": "allow", "showCompression": false, "protectedTools": [] },
        "prune": { "permission": "allow" }
    },

    // GLOBAL config only: process-wide memory limits, "auto" or bytes
    "memoryLimits": {
        "rowIndexPoolBytes": "auto",
        "recoveryRetentionBytes": "auto"
    }
}
```

`memoryLimits` sets separate limits on ICM's estimated retained bytes in two stores, the row index
pool and recovery retention; it is not a limit on all of ICM's memory or the process's. `"auto"` is
1.25% of RAM, clamped to 256 MiB–2 GiB.

</details>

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

## Licence and credits

ICM is released under the MIT licence: see [LICENSE](LICENSE).

ICM began as a fork of [Dynamic Context Pruning (DCP)](https://github.com/Tarquinen/opencode-dynamic-context-pruning)
v2.0.0 by Daniel Smolsky ([tarquinen](https://github.com/Tarquinen)) and contributors. DCP's tools,
command system, configuration infrastructure and plugin architecture are the foundation ICM builds
on. ICM's redesign adds the conservation-first approach, management phases and modes, and
cache-aware placement, and replaces DCP's automatic pruning strategies with deliberate management by
the agent. DCP's attribution and licence are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

ICM's token counters ship tokenizer data and engines derived from third-party work, each under its
own licence; see [`lib/accounting/licenses/NOTICES.md`](lib/accounting/licenses/NOTICES.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Contact

Please use GitHub Issues for anything about the project. To reach me about matters that are not project-related, or that need escalating beyond a public GitHub Issue, email defendthedisabled@gmail.com.

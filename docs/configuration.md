# Configuration

ICM needs no settings to run. This is the reference for the settings it has; the complete set of
keys is in [`icm.schema.json`](../icm.schema.json).

## OpenCode settings

- **Do not set `compaction.auto: false`.** Sessions ICM declines or hands over ([acf-opencode.md](acf-opencode.md#switching-to-compaction-and-back)) still use native
  compaction, including automatic compaction, and need it on.
- **Usable capacity.** ICM's thresholds are percentages of the usable capacity OpenCode reports for the
  serving model. OpenCode starts from the model's input window: its input limit or its context
  window, whichever is smaller (or whichever one is known). Usable capacity is that window minus
  `compaction.buffer` when a buffer is set and smaller than the window; otherwise the window minus the
  larger of 15% and 16,000 tokens for windows of 32,000 tokens or more, and minus 15% below that. On a
  1,000,000-token input window, `"compaction": { "buffer": 20000 }` gives 980,000 usable tokens,
  against 850,000 with no buffer set. The same buffer sets when native compaction
  fires in sessions ICM does not manage.

## Where settings live

ICM reads `icm.jsonc` (or `icm.json`) from three places, in this order; each overrides the one
before:

1. **Global:** `$XDG_CONFIG_HOME/opencode/icm.jsonc` (by default `~/.config/opencode/icm.jsonc`);
2. **Config folder:** `$OPENCODE_CONFIG_DIR/icm.jsonc`, if `OPENCODE_CONFIG_DIR` is set and is not the
   same folder as the global one;
3. **Project:** `icm.jsonc` in the nearest `.opencode` folder, found by walking up from the project
   folder. The search stops at the first `.opencode` folder it finds, even if that folder has no
   `icm.jsonc`.

Per-agent override objects merge leaf by leaf across these layers. In each place ICM reads
`icm.jsonc`, or `icm.json` when there is no `icm.jsonc`, and no other file name. When no global file
exists, ICM writes a minimal default `icm.jsonc` there. The complete set of keys
is in [`icm.schema.json`](../icm.schema.json).

ICM reads its settings when it activates for a project (a Location). A project ICM newly activates for
after an edit picks it up; restart the OpenCode service so every project does. A session keeps the
numeric settings it was enrolled with until it is next enrolled, for example after a restart.

## Diagnostics are off by default

ICM captures no diagnostics unless they are turned on: in the global settings, or for one project in
that project's own `.opencode/icm.jsonc`. A project you open can therefore turn capture on for itself,
as its `.opencode` folder can also add OpenCode plugins. Two independent settings control capture;
both are off by default, and either can be turned on alone:

- **`"debug": true`** writes a structured debug log per session in `daily/` (context figures, phase
  changes and management events, one line each), plus ICM's base daily log there.
- **`"snapshots"`** writes request snapshots in `context/<session>/`: `"all"` one per model request
  ICM's sessions send, `"management"` only at management phases, assessment checkpoints, overflow and
  accepted floor batches. **A snapshot keeps the conversation, system prompt and tools exactly as
  OpenCode built them, including any sensitive text they contain**, such as file contents and tool
  output; other request fields are reduced or omitted (see *ICM 3.x snapshots* below). Snapshots are
  by far the larger stream.

Both go under `<XDG_DATA_HOME>/opencode/log/icm/` (by default `~/.local/share/opencode/log/icm/`), in
the folder that holds OpenCode's own log files: one folder shared by every project. It does not follow
`OPENCODE_CONFIG_DIR` or the settings file. To turn them on, set them in
the global `icm.jsonc`, or in a project's `.opencode/icm.jsonc` for that project only:

```jsonc
"debug": true,
"snapshots": "management"   // or "all"
```

ICM reads its settings when it activates for a project (on OpenCode v2, a Location). A project ICM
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
itself (on OpenCode v2, closing its windows does not stop the service) and any other OpenCode process
using the same data folder. Then delete only what you mean to remove under `opencode/log/icm/`.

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

To keep ICM's logs on another drive, link a folder above ICM's own `icm` folder, such as the data
folder or OpenCode's `log` folder (which also holds OpenCode's own log files); ICM follows links there.
Do not link `icm` itself, which ICM refuses, or place links inside it: ICM's writers follow a link
there, but its maintenance sweep refuses links, so retention would silently stop for whatever the
link holds.

## Log retention and `icm-cmd log-sweep`

Whenever ICM maintains the log folder, which can happen with both settings off (see *Diagnostics are
off by default*), its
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
system prompt and tools are exactly what OpenCode built, including any sensitive text they contain;
generation settings are kept as OpenCode built them when they have their declared form (numbers, a
list of stop strings), and written as omitted otherwise; the model is reduced to named values
(provider, model, route kind, base URL as scheme, host and path, limits); the prepared request's
headers, HTTP settings and provider options keep only their names; any other field is written as
`{"icm":"omitted"}`. A snapshot is an observation, not a replayable request.
`"snapshots": "all"` serializes every request on the server's main thread after ICM's hook returns;
for sustained high-rate work with many concurrent agents, use `"management"`.

Snapshots need a filesystem with hard links, as NTFS and the usual Linux and macOS filesystems have:
each is written as a `.part` file and then linked to its final name. On one without them, such as
FAT32, exFAT or some network shares, no snapshot is published and each attempt leaves its `.part` file
in `context/`, which the sweep does not remove.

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

## Per-agent and per-model settings

`contextAwareness.agentOverrides` can override, for an exact agent name, its mode, thresholds,
checkpoint intervals and `compactThreshold`. Omitted values inherit the global settings; changing the
mode does not reset numeric values.

`contextAwareness.modelModes` sets a mode per model: `cyclic`, `optimize` or `compact`. Keys are
exact: `provider/model`, or a bare model ID. They are not version patterns. On each request a matching
`modelModes` rule overrides whatever mode the model would otherwise get, an explicit agent or global
mode and the built-in choice included; numeric settings stay as the session enrolled them.
`auto`, global or an agent's, leaves the choice to ICM, as leaving every mode unset does: `compact`
for the models the built-in choice covers, and for other models `optimize` or `cyclic` by the current model's context window (OpenCode's
`limit.context` for it), not its input window or usable capacity ([Modes](modes.md#modes)).

**Use a model rule to override the mode a model would otherwise get:** to keep a model out of
`compact`, to give `compact` to a route the built-in choice does not cover, or to give a covered model
`compact` again under an explicit agent or global mode. The built-in choice gives `compact` to Claude
5.1 or later on the `anthropic` and
`amazon-bedrock` providers and GPT-6.2 or later on `openai`. It checks the model ID sent to the
provider when that is supplied, so an alias is covered when the ID it sends is a covered model
([Choosing a mode](modes.md#modes)). For a route the built-in choice does not cover, such as Claude on
`google-vertex`, where acf-opencode's adapter can also ask the API to drop invalid thinking blocks,
ICM matches `modelModes` against the model that serves each request, so cover every ID that can serve
the requests
you want in `compact`: each `provider/model` ID you select in OpenCode or name in an agent's `model`
setting, an alias as well as the full ID if you use both, and any fallback model on such a route, such
as a content-filter fallback in acf-opencode, which serves requests under its own ID. A request whose
serving ID has no rule uses the agent's own mode if it has one, and otherwise the global `mode`; where
none is set, or the one found is `auto`, the built-in choice applies. `compact` also needs stored
notice delivery, the default: under request-only delivery it runs as `optimize` ([Notices](#notices)).
`acf models` lists the `provider/model` IDs available where you run it, in the form `modelModes` keys
use; it does not show which model will serve a given request.

With `debug` on, the session's debug log records the choice in a `Mode selected` entry, written on the
ordinary request path at a session's first selection and whenever the mode in use or its source
changes. It names the mode in use; `configuredMode`, the mode selected after the built-in choice and
before `auto` and the request-only fallback are resolved; its source (`modelMode`, `agentOverride`,
`legacyAgentMode`, `global`, or `reasoningBinding` for the built-in `compact` choice); the serving
model; the model ID sent to the provider; and the agent.

```jsonc
{
    "contextAwareness": {
        "modelModes": {
            // for example, a route that drops reasoning but that the built-in choice does not cover
            "<provider>/<model-id>": "compact"
        },
        "agentOverrides": {
            "review-agent": {
                // An agent mode outranks the built-in choice: this agent runs optimize
                // on every model without a modelModes rule, Claude 5.1+ and GPT-6.2+ included
                "mode": "optimize",
                "thresholds": { "managementPhase": 92, "critical": 96 },
                "accumulationInterval": { "optimize": 200000 }
            }
        },
        "disabledAgents": []
    }
}
```

## Notices

ICM's notices (phase changes, checkpoints, near-limit warnings) are stored as ordinary messages,
first seen at a later model call, normally the next, and kept in the conversation as ordinary,
manageable history, rather than added to the end of one request only. acf-opencode delivers every
model's notices this way unless you set `notices.requestOnly: "allow"` on that model in your OpenCode
configuration; that opt-in is yours alone, since a plugin's recommendation can only make delivery
stricter. Under request-only delivery, `compact` mode is not available: a request that would
otherwise use `compact`, by your setting or the built-in choice, uses `optimize` instead. ICM attempts
one warning about this per process, in the affected session's debug log; it appears only when that
log is enabled, and is not a toast. Each attempt of a request reselects the mode for its own serving
model, agent and delivery policy; a retry does not repeat the reply's notice capture or stored write.
`icm-cmd context-status` gives the live phase and figure.

*Request-only* delivery injects a notice into one request without storing it in the session history,
so it is not replayed from history in later requests. A notice present in one request and absent
from the next changes the content at that position: the next request cannot reuse a cached prefix
that spans it, and on Claude routes that enforce Anthropic's
[prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
a thinking block sent back whose original prefix included the notice fails that check
([Choosing a mode](modes.md#modes)). On GPT models, request-only notices can reduce prompt-cache
reuse. OpenAI's rule for dropping reasoning on GPT-6.2 and later concerns content inserted or edited
before a reasoning item; OpenAI says deleting whole items without editing the rest does not by itself
trigger it. ICM edits that rewrite a tool result or insert a summary can trigger that rule
([Choosing a mode](modes.md#modes)).

Notices are separate from the notes ICM keeps for the user in chat (receipts, which are configurable
reports it can post when the agent stages an edit and after `execute-management` applies a staged
queue, `/icm` output and warnings):
the model does not see those notes.

## Cache anchor

On an acf-opencode host whose context API advertises the `cache-anchor` feature, ICM names in each request's
preparation, while a management queue is staged, on the first request after it is applied and on that request's
successor, the last conversation row the application will leave unchanged; a retried request repeats its
declaration while it is still eligible. On an eligible Anthropic request OpenCode can keep a cache breakpoint on that row, so the requests after
the application can read the unchanged history from cache ([acf-opencode](acf-opencode.md)). It changes no message
content and nothing the model sees.

`tools.settings.cacheAnchor` (default `true`) turns it off: with `false`, ICM declares no anchor, and each
request is prepared as on a host without the feature. Like other settings it applies when ICM next activates
for a project ([Where settings live](#where-settings-live)), so restart the OpenCode service for projects
already open. A higher layer can set it back to `true`; a value that is not a boolean is warned about and
ignored, keeping the lower layer's value.

With `debug` on, each prepared request ICM answers writes one line to the session's debug log:
`ICM cache anchor dispatched` with the declared `row`, or `ICM cache anchor none` with a `reason`, each with
the request's `attempt` and `assistantMessageID`. Where the last unchanged row ends in a tool result, the next
message starts with signed thinking and calls a local tool, and the application will put a compressed block
between them, ICM declares an earlier row with text instead; the dispatched line then also carries `walkback` and
`from`, the row it moved from. On the successor the line has `source=held`; where ICM declines to declare the row
there, `ICM cache anchor held-skipped` gives the `reason`. A dispatched line records what ICM declared; OpenCode can
still leave the row unmarked.

## Protection

Every protection is a setting. **By default ICM protects only user-authored messages and the stored
session-start notice** (`protectedUserMessages: true`), and holds each new tool output and Task
callback for four steps before it can be managed (`contextAwareness.stepProtection`). Everything
else is managed directly, until you configure it as protected. ICM checks eligibility for each
requested operation and each item, so an item can be open to one operation and held from another;
during management, `icm-cmd enumerate` with a class selector lists individual outputs, callback
regions and blocks with their protection.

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

Setting the top-level `enabled: false` keeps ICM registered as the project's context-management plugin,
declining every session, so no other context-management plugin can take a session over while it is set.
To switch to another plugin, remove ICM's entry instead
([Switching to another context-management plugin](acf-opencode.md#switching-to-another-context-management-plugin)).

## Selected defaults

The most-used settings and their defaults; [`icm.schema.json`](../icm.schema.json) has every key.

<details>
<summary><strong>Selected defaults</strong> (click to expand)</summary>

```jsonc
{
    // Enable or disable the plugin; false registers a minimal owner that declines every session
    // and still holds the project's one context-management plugin place
    "enabled": true,
    // Debug logs under <data>/opencode/log/icm/daily, one per session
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
        // "mode" is unset by default, which leaves it to ICM's built-in choice (compact for
        // Claude 5.1+ and GPT-6.2+ on their providers' routes; otherwise optimize at a context
        // window of modeAutoThreshold or more, cyclic below it; see Modes).
        // Setting "cyclic" | "optimize" | "compact" turns that choice off; "auto" keeps it.
        // Percentages of usable capacity
        "thresholds": {
            "advisory": 0,
            "managementPhase": 90,
            "critical": 94
        },
        // Tokens of accumulated work between assessment checkpoints; 0 turns them off
        "accumulationInterval": {
            "cyclic": 0,
            "optimize": 200000,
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
            // Show applied compress calls as `{}` with a note naming their block, applied distillations as placeholders
            "appliedCallPlaceholders": true,
            // Name the row a staged application leaves unchanged, so OpenCode can keep a cache breakpoint there
            "cacheAnchor": true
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

# Installing the ICM 3.x packet on OpenCode v2 (acf-main-v2)

Author: Partner-Opus 2026-11-09T12:33-06:00
Edited by: Partner-Opus 2026-11-20T10:06-06:00 - CP-ctx-088 CANDIDATE packet (branch `agent/icm3-appliedas`, not ICM common): section 0 names its code commit and production packet `41ff6da0`; the C13 row is now in production; a CP-ctx-088 row. Minimum Core, C0 pin and every install step are unchanged

For the v2 migration lead, who installs the packet (ISC 16692). Every claim cites its source. **`S`** below is this
packet's ICM source commit: `sourceCommit` in the packet's `MANIFEST.json`. Other pins: Core acf-main-v2
`07c901eb81`; the v2 launcher `Artifacts_Agents/oc-migrations/v1-v2/launch/Start-OcV2.ps1` at opencode-pr `1c27feaf`;
ICM 2.x (v1) canonical `7e205dda`.

## 0. Version-sensitive facts (update these lines when the packet moves)

| Fact | Value | Source |
|---|---|---|
| ICM code commit | **`1cbcbc90`** (full `1cbcbc90d3afdba3644f8fcd97db6109bb79cb20`; CP-ctx-088 candidate branch `agent/icm3-appliedas` on ICM common `72dc3f5d`; a candidate for the Principal's deployment decision, not merged into common). The packet's source `S` is the commit directly above it, which changes only this file | `git log`; `MANIFEST.json` `sourceCommit` |
| Production packet | **`41ff6da0`** (CP-ctx-087 C13, packet source full `41ff6da0c7b50071f42420aefb98c9d77501abb2`). In production on the daily home since **2026-11-19 10:35 CST**; **merged into ICM common `agent/icm3-v2` at `72dc3f5d`** (same tree). Before it: CP-ctx-086 `10d2272a` (merged at `58bb61c5`), CP-ctx-085 `c2de0b31` (merged at `5e107751`) and CP-ctx-084 `19e342c1` (merged at `bcf4438f`) | `git log`; `MANIFEST.json` `sourceCommit` |
| Minimum Core | acf-main-v2 **`07c901eb81`** (full `07c901eb815620740f5316ce21cf87d51d9a69a6`) **or a descendant that contains it**: Core's errored-tool labels (CP-ocp-097 17.44, v0.87), a no-ff merge of `69f13f2435` (same tree `7bf809f9`) onto `2ec7a83d48`. Older Cores are not alternatives: the context API (major 1, no feature list) cannot refuse this pairing, so do not activate this packet on an older Core, and do not land Core's errored labels ahead of it (see the list below). It contains `011c55d8ae`, and so Q-AT `d449f7bcef` (user-only notes) and Q-AW/Q-AX (per-hook status, separate output budget) | `git merge-base --is-ancestor 2ec7a83d48 07c901eb81` (true); CP-ocp-097 v0.87 |
| C0 contract the packet was tested against (test-only) | `c0-pin.json` = `MANIFEST.json` `hostPin`: **`7de7ae1b28`** (full `7de7ae1b28108e339ed07a23260160a9ce9a24c2`), a test-only child of C0 `e025d18e61` (v0.87, errored labels; census 191 cases, 944 steps, 84 rows, 17 codes, 54 controls). It is the contract ICM's tests read, not a Core build; `dc53c8c2c5` and earlier pins are historical | `c0-pin.json`; `scripts/v2/build.ts` (`hostPin`); opencode-pr `cp097-sp-k4/results.json` at outer `a1a9d997` |
| Context API | major **1**, registered without a feature list | `lib/host/v2/capability.ts:3,18-29` |
| Runtime | Bun **1.4.2**, SHA-256 `15277C59…19CA4` (the launcher's `$OcV2Bun`) | `Start-OcV2.ps1` `$OcV2BunSha`; `scripts/v2/external-manifest.ts` |
| Notice delivery | **acf-main-v2 `47f0f0eaa9` (CP-ocp-108) or later: every model refuses request-only content** unless the user's own `notices.requestOnly` for that model is `"allow"`; a plugin's `"allow"` is ignored. Before it (including the former minimum `011c55d8ae`), the default is allow except for the compact keys ICM sets to refuse | `packages/core/src/session/notice.ts:94-104` at `47f0f0eaa9`; ICM `lib/host/v2/model-defaults.ts` |
| ICM's Gemini separate-budget claim (C-51) | **In the packet since `96c291fc`.** `project` answers `outputBudget: "separate"` only for first-party Gemini 3 and 2.5 on `google` whose API model ID names it. `antigravity-` routes never claim it and keep R-118's reserve (Sean's choice A, SAMS context-management:2802). It needs a Q-AX Core | `lib/shared-utils.ts` `separateOutputBudget`; `lib/host/v2/accounting.ts:684-685`; CP-ctx-074 R-124 |
| Floor degradation mark (C-53, rpdeg2) | **In the packet since `4fc65560`** (ICM common `f98133ce`): a byte-priced restoration term after a failed qualified count is marked, and the next figure reads `bytelen-degraded-from-<profile>` with its gate closed, as v1 | `tests/host-v2-rpdeg2-degradation-mark.test.ts`; CP-ctx-074 R-123 |
| OpenAI count-less late round (gptlate) | **In the packet since `f98133ce`**: on an `openai` late round without a provider count, ICM also withholds 1.66 × the reasoning carry | `lib/host/v2/floor.ts`; `tests/host-v2-late-reasoning.test.ts` |
| This INSTALL, the external manifest and the config-dir same-file fix | **In the packet since `de54f0f4`** | `scripts/v2/external-manifest.ts`; `tests/host-v2-config-same-file.test.ts` |
| No removal credit for reasoning on Anthropic-family or unknown routes (CP-ctx-084) | **In the packet since `902aa847`; merged into common at `bcf4438f`.** A removed reasoning part earns no removal credit on those routes, so after an application that removes Claude reasoning ICM's figure stays higher by that reasoning until the next qualifying provider reading replaces it; the agent-facing planned and projected figures exclude it. Counting, GPT and other routes are unchanged; statistics and log fields stay raw. Nothing to configure | `lib/messages/reasoning-credit.ts`; `lib/accounting/removal-guard.ts`; `CHANGELOG.md`; CP-ctx-084 |
| Diagnostics opt-in (CP-ctx-085) | **In the packet since `c2de0b31`; merged into common at `5e107751`.** `snapshots` defaults to `"off"` (was `"all"`); `debug` stays `false`. A Location with both off installs no archive reader and runs no log maintenance unless `logs/icm`'s `daily/`, `context/` or `staging/` holds output or cannot be shown empty. A file that sets both explicitly (Sean's does) sees no change. Also in it: the execute receipt's signed net change, a normalized correction keeping its guard flags, and `verify-packet` running from a managed shell | `lib/config.ts`; `lib/host/v2/maintenance.ts`; README *Diagnostics are off by default*; `CHANGELOG.md`; CP-ctx-085 |
| `icm-cmd` bound to its own session and live shell call (CP-ctx-086) | **In the packet since `10d2272a`; merged into common at `58bb61c5`.** Each shell gets its own credential bound to Core's shell source; a command naming another session or call is refused, and authority commands act only inside a live shell call (4) | `lib/ipc-credential.ts`; `lib/ipc-server.ts`; `CHANGELOG.md`; CP-ctx-086 |
| Management refusals that state what is true (CP-ctx-087 stage 1) | **In the packet since common `d03a32f5`.** Refusal texts name the real cause; `init-management` with a phase open succeeds; edited placeholders are refused | `CHANGELOG.md`; CP-ctx-087 |
| Failed tool calls carry their `msgNNNN` label inside the error text (CP-ctx-087 C13) | **In the packet since `41ff6da0`; merged into common at `72dc3f5d`; needs the minimum Core above.** When Core selects a local errored result for an assistant row's label, ICM prices that label as Core places it, keeps errored content non-addressable, and does not credit the label as removed when the call is pruned or its carrier is dropped. On the first request after the coordinated update, a reading taken by the older Core does not price errored labels before its anchor (a disclosed one-request residual, until the next qualifying reading) | `lib/host/v2/accounting.ts`; `canonical-counting.ts`; `application-accounting.ts`; `policy-view.ts`; `CHANGELOG.md`; CP-ctx-087 C13 |
| Applied compress calls show `applied_as`, not text in `content.summary` (CP-ctx-088) | **In this candidate only.** A qualifying applied `compress` call shows its input without `content.summary` and with `"applied_as": "bN"` last; applied extract-distill keeps its placeholder. A call qualifies only when its whole input gets shorter in characters and, when counting works, in tokens. After the update each session's earlier qualifying calls are rewritten once and show the new form from about the session's second preparation, so that request's prefix changes once. To recover from a provider rejecting the new form: `tools.settings.appliedCallPlaceholders: false`, `opencode reload`, confirm retirement and a send, and keep it off through any packet rollback (README *Protected Tools*) | `lib/messages/active-representation.ts`; `lib/host/v2/applied-calls.ts`; `CHANGELOG.md`; CP-ctx-088 |

**Never pair ICM 3.x with an older Core.** ICM registers context API major 1 with no feature list
(`capability.ts:18-29`), so an older Core with API major 1 still activates it, with these losses:

- **Before `d449f7bcef` (Q-AT):** sessions that hold user-only notes (ICM receipts, `/icm` output, imported v1 receipts)
  still open, but the notes' text goes to the model as ordinary messages. Nothing stops it (SAMS context-management:2768;
  README *Requirements*). ICM itself falls back to toasts and warns once per activation (`lib/host/v2/activation-services.ts:198-212`).
- **Before Q-AX (`011c55d8ae`):** Core ignores the `outputBudget: "separate"` claim, so a claimed Gemini route gets
  the 1,024-token minimum reply at the trigger and 5,514 at recovery (CP-ctx-074 R-124). C-51 is in this packet, so this applies.
- **Before `07c901eb81` (CP-ocp-097 17.44, errored-tool labels):** the older Core places no label in error text and does
  not strip label-shaped echoes from it, while this packet strips such echoes from local error text and prices a label
  there, so its figures can miss an echo the request still carries. Core's errored labels without this packet are the
  converse: an ICM 3.x packet before C13 counts each such label as body and credits it as removed when the call is pruned.

## 1. The plugin entry

ICM reads **no plugin options**: `server.ts:17-75` takes `ctx.location` and loads `icm.jsonc` (§2). Core accepts a
string or `{ "package", "options" }` (`packages/schema/src/config/plugin.ts` @ `011c55d8ae`), resolves an absolute
directory through its conventional `server.js`/`tui.js`/`rpc.js` entries, and watches that directory for changes
(`packages/core/src/config/plugin/source.ts:53-75,133-140,177-219`).

Use the **explicit global entry**, in the object form the co-tenancy harness's assembled mode reads
(`house08/cotenancy/README.md:72`; `set-files.ps1:21-26`):

```jsonc
// <home>\config\opencode\opencode.json (or service.jsonc): OpenCode 2.x uses "plugins", not v1's "plugin"
{
  "plugins": [
    // … providers' plugins, SAMS, console, Interlink in their owners' order …
    { "package": "C:/ai-work/DTD/oc-home/plugins/icm/<S, first 8 hex>" },
    // ISC stays last
    { "package": "…isc…" }
  ]
}
```

- **Global, not project.** A project-only or auto-discovered install hands sessions back and forth as projects change
  (README *Installation*). Keep the plugin ID `icm` stable across upgrades.
- **Position.** ICM's source has no ordering requirement. Two Core rules bear on where it goes:
  - A reload keeps the unchanged prefix and **tears down the changed plugin and every later one**
    (`packages/core/src/plugin.ts:196-231` @ `011c55d8ae`). An entry before plugins that change more often is restarted less.
  - `context` callbacks run in registration order and see earlier edits (porter guide §2.2, citing `hooks.ts:70-96`).
    ICM counts messages it did not source by position, wherever they come from (CP-ctx-074 R-69).
- **One owner per Location.** Installing ICM makes it the context-management owner. A second owner is refused and ICM
  reports itself inactive rather than displacing the first (`capability.ts:35-42`).

### Co-tenants (source census, read-only)

No planned co-tenant registers a context owner, edits or replaces a request message object, inserts request-only content under `refuse`, or rewrites a stored message. Where each is read:

- **SAMS 3.x**, `sams-3.x` at `ad21a4875b`:
  - The `context` hook reads `event.messages` without changing them (`src/host/v2/work.ts:222-314`; `shaping.ts:11`). It appends system text and hides SAMS write tools from agents other than state-manager.
  - It pushes `event.tail` only under `allow`; under `refuse` it writes stored notices with `session.synthetic` (`src/host/v2/notices.ts:18`).
  - Its `compaction` hooks and its `session.compaction.ended` listener never fire in managed sessions; they serve declined and handed-over sessions.
- **ISC v2**, packet `6cc090f089` built from `19a8e45946`:
  - The `context` hook only writes a stored notice with `session.synthetic` (`packet/v2/src/v2/plugin.ts:98-106`).
  - The `compaction` hook and `session.compaction.ended` handler clear its announcement cache (`:107-108`). In managed sessions they never run, so ISC does not re-announce a job notice that ICM managed away. This matches context-management:1962.
  - Its `shell.create.before` sets `ISC_*` and deletes `ISC_SESSION` (`:109-115`). It does not touch ICM's variables.
- **Console** (`agent/console-v2` at `9a61d8d63e`) is a TUI plugin with no server hooks.
- **Interlink** (`skills/sub-instance-interlink/oc-interlink-v2.ts` in the config repository `C:\ai-work\DTD\test-home\config\opencode`
  at `8afb4d40f8`, the fe23 re-cut) is a CLI, not a plugin. It posts ordinary prompts and reads messages over HTTP
  (`skills/sub-instance-interlink/v2/wire.ts`).

None of the hook registrations read above states an ordering requirement; ISC last is the lead's requirement (ISC 16692).
This is a bounded census of the named producer paths, not a proof over every file of each co-tenant.

**H4 (owner assertions) is UNESTABLISHED: no owner manifest is supplied.** The co-tenancy harness reports it so (harness
README:32). An honest manifest needs in-process probes registered in ICM's production code, or external scripts with
a discovery channel ICM does not expose; an all-`{na}` manifest would pass vacuously and could not be shown failing
against a broken variant, which the porter guide §4.4 requires. ICM's real H4 items, for a manifest if one is
required:

- **identity:** one `Activation` per load, disposed on reload (`lib/host/v2/activation.ts:13-44`;
  `activation-services.ts:99-140`);
- **locks:** the log-sweep lock;
- **singleton:** the process coordination holder `globalThis[Symbol.for("icm.coordination")]`, protocol 3
  (`lib/host/coordination.ts:24-43`), which holds the log write chains, the row-index pool, cold admission and recovery
  retention;
- **resources:** the per-activation loopback IPC server (`lib/ipc-server.ts`, `Bun.serve`), the maintenance due-check
  timer (`lib/host/v2/maintenance.ts:16,90-109`), and the tool and hook registrations (`tools.ts:39-53`;
  `assembly.ts:217-231`), each disposed with the activation;
- **readiness:** the new activation's owner registration live after a reload.

Building it would be a separate slice: a probe module, six broken variants and a harness run through the host queue,
about 4-8 hours plus review by the author's estimate [Est]. The source census above is the evidence in its place.

## 2. Where ICM's settings live on v2

Settings stay in **`icm.jsonc`**; v2 adds no OpenCode-side ICM setting. ICM reads, in order (`lib/config.ts:1498-1616,2685-2895`):

1. **Global:** `$XDG_CONFIG_HOME/opencode/icm.jsonc`. On a launcher home that is **`<home>\config\opencode\icm.jsonc`**
   (`Start-OcV2.ps1:371-374` sets `XDG_CONFIG_HOME=<home>\config`).
2. **Config dir:** `$OPENCODE_CONFIG_DIR/icm.jsonc`. The launcher sets `OPENCODE_CONFIG_DIR=<home>\config\opencode`,
   **the same file**, so ICM skips this layer and reads the file once (below).
3. **Project:** the nearest `.opencode/icm.jsonc` walking up from the Location directory (`config.ts:1507-1519,1593-1614`).

Config is read when ICM activates for a Location: a Location activated after an edit picks it up in the running service;
restart the service so every Location adopts it.

**Carrying v1's file over.** Copy v1's global file (`C:\ai-work\DTD\test-home\config\opencode\icm.jsonc`) to
`<home>\config\opencode\icm.jsonc`.

- **No key is retired.** The v2 schema keeps all 75 v1 key paths (`icm.schema.json` @ `7e205dda` vs `9675e6ae`).
- **New keys:** `memoryLimits.rowIndexPoolBytes` and `memoryLimits.recoveryRetentionBytes` (both `"auto"` or bytes).
- **Diagnostics are off by default from CP-ctx-085 on.** With no `"snapshots"` set in any layer, ICM now writes no
  request snapshots; without `"debug": true`, no debug logs. To keep v1's diagnostics, set both: `"debug": true` and
  `"snapshots": "all"` (or `"management"`). Sean's carried file already sets both. README *Diagnostics are off by
  default* says what each writes and how retention treats existing output.
- **Global-only keys:** `snapshotRetention`, `dailyLogRetention` and `memoryLimits` are read from the global file only;
  elsewhere they are ignored with a warning (`config.ts` `globalOnlyRetentionWarning`, `:2665-2683`).
- Earlier mode names still run as `cyclic`, with a warning. A tool permission of `"ask"` behaves as `"allow"`
  (README *Modes*; `lib/host/v2/tools.ts:56-63`).

**Launcher homes: the shared file is read once.** ICM skips the config-dir layer when it resolves to the same file as
the global one: it compares the resolved real paths (so a junction or symlink to the global folder is the same file),
without case on Windows (`lib/config.ts:1521-1541` `isSameConfigFile`; `:1586-1591`). Tests:
`tests/host-v2-config-same-file.test.ts`.

- Before this fix, the file was loaded twice, and a file containing `snapshotRetention`, `dailyLogRetention` or
  `memoryLimits` produced "ICM: Invalid project config … is global config only; this configDir/project occurrence was
  ignored" once per activation, although the values applied.
- A different config-dir file still loads, and its global-only keys still warn. A project file's global-only keys
  still warn.
- ICM 2.x (v1) has the same two-layer read without this check (`lib/config.ts:1468-1491,2651-2671` @ `7e205dda`). The
  v1 launcher clears `OPENCODE_CONFIG_DIR` (`test-opencode-main.bat:13` in the `C:\ai-work\DTD\test-home` repository at
  `6e0856c`), so v1 does not show it.
- **Limits.** Identity is the resolved path, not the file: a hard link to the global file is still read as a second
  layer. Only the config-dir/global pair is compared: a project `.opencode` that is the config dir, or a junction to the
  global folder, is still read again as the project layer and warns. Windows comparison assumes the ordinary
  case-insensitive folder; a folder marked case-sensitive is not supported. The fix is tested on Windows only.

**Management tools run without a prompt.** This is the v2 half of CP-ctx-075, via S12/K-13. At activation ICM registers
Core permission defaults `allow` (resource `*`) for `extract-distill`, `compress`, `prune` and `execute-management`
(`tools.ts:56-64`). Every call then asks Core, never an ICM classifier (`tools.ts:79-86`). Core's placement
(`packages/plugin/src/effect/permission.ts:28-31` @ `011c55d8ae`):

- The defaults apply to all agents before per-agent rules.
- A user-global rule for the action with resource `*` suppresses the default.
- Otherwise the default goes before the action's first user-global resource-scoped literal, or after all globals.
  A global `"*": "ask"` therefore does not make them ask.

To make one agent ask or deny, give that agent a rule. To remove a tool everywhere, set its `icm.jsonc` permission to
`"deny"`: it is then not registered.

## 3. OpenCode settings

**Do not set `compaction.auto: false` on v2.** This is the director's ruling, governed by opencode-pr:2236 and
context-management:2482; opencode-pr:2146 is superseded. v1 still requires it.

- **Core blocks native compaction in managed sessions.** Automatic and overflow compaction return `skipped`, and `/compact`
  answers "/compact is disabled while a context-management plugin is active." (`packages/core/src/session/compaction.ts:316-329`;
  `packages/core/src/acf/context/gate.ts:8`).
- **ICM sees `capacity.auto` false there whatever the setting is** (`packages/core/src/session/runner/llm.ts:348,511`).
- **Declined and handed-over sessions need native compaction.** Sessions ICM declines (`contextAwareness.disabledAgents`
  subagents) and sessions handed over when ICM is switched off use it, including automatic compaction. The default
  `auto` is `true` (`compaction.ts:279`); a global `false` would leave those sessions unprotected.

**Keep `compaction.buffer: 20000` (E14). It is not moot: in managed sessions it sets ICM's usable capacity.**

- Core passes `capacity.ceiling = SessionCompaction.ceiling(limit, buffer)` to ICM on every preparation (`llm.ts:349-350,512-513`).
- ICM takes that ceiling as its usable capacity, the denominator of every threshold percentage
  (`lib/host/v2/accounting-facts.ts:80`).
- The ceiling is `window - buffer` when a buffer is set and smaller than the window. Otherwise it is
  `window - max(15% of the window, 16,000)` for windows of 32,000 tokens or more, and `window - 15%` below that
  (`compaction.ts:144-152,1293-1301`).
- v1 used `context - min(output, 32,000)` for context-limited routes and `input - min(20,000, output)` for
  input-limited ones (`lib/hooks.ts:1961-1977` @ `7e205dda`).

On a 1,000,000-token Claude window:

| Basis | Usable capacity | 90% management threshold |
|---|---|---|
| v1 | ~968,000 | ~871,000 |
| v2 with `buffer: 20000` | 980,000 | 882,000 |
| v2 with no buffer | 850,000 | 765,000 |

For input-limited routes, `buffer: 20000` reproduces v1 when output ≥ 20,000. The same buffer also sets when native
compaction fires in unmanaged sessions.

**Notices: nothing to set on acf-main-v2 `47f0f0eaa9` (CP-ocp-108) or later.**

- Core delivers every model's notices as stored messages unless the user's own model setting
  `notices.requestOnly` is `"allow"` (`packages/core/src/session/notice.ts:94-104`). A plugin's recommendation can
  only make delivery stricter, so request-only delivery is a user opt-in only. This is Sean's November 11 decision
  (opencode-pr:2539, :2541).
- ICM needs no setting of its own. Under refuse its notices are stored once and first seen at the next model call,
  in every mode (`lib/host/v2/request-driver.ts:523-604`).
- On a Core before CP-ocp-108 the default is allow. To get stored delivery there, set
  `"notices": { "requestOnly": "refuse" }` on each model in `opencode.json`.
- `contextAwareness.statusInjection: "every-step"` applies only under allow.

## 4. `icm-cmd` and ICM's IPC in v2 shells

**How the environment reaches a shell** (`lib/host/v2/shell.ts:25-113`):

- **Every shell created through Core is cleaned first.** Before ICM writes anything, it blanks every inherited
  invocation identity (`OPENCODE_SESSION_ID`, `OPENCODE_TOOL_CALL_ID`, `ICM_SESSION_ID`, `ICM_CALL_ID`,
  `ICM_MESSAGE_ID`, `ICM_SHELL_SOURCE`) and every IPC coordinate (`ICM_IPC_URL`, `ICM_IPC_TOKEN`, `ICM_RUNTIME`,
  `ICM_CLI`), in every Windows letter-case.
- **It then sets coordinates only for a shell with a Core `source` in a session ICM manages:**
  - an agent's native shell tool (`source.type: "tool"`, with the call ID): Core passes the source and sets
    `OPENCODE_SESSION_ID`/`OPENCODE_TOOL_CALL_ID` (S3) (`packages/core/src/tool/plugin/shell.ts:320-343` @ `011c55d8ae`);
  - the user's `!` shell in that session (`source.type: "session"`) (`packages/core/src/session/shell.ts:19-25`).
    This matches v1, which fired `shell.env` for the user's `!` shell as well as the Bash tool (v1 host `acf-main`
    `9d75c7495e`: `packages/opencode/src/session/prompt.ts:1318-1322` and `tool/shell.ts:555-558`; ICM 2.x
    `index.ts:208-237` @ `7e205dda` set its variables for any enrolled session; SAMS context-management:2411).
  - It prepends the packet's `bin/` to `PATH`.
- **PTY terminals, and shells created without a source, receive nothing.** Core's `create.before` hook carries the
  source (`packages/core/src/shell.ts:300-302`).
- **Each shell gets its own credential (CP-ctx-086).** `ICM_IPC_TOKEN` names that shell's Core source (an agent's
  shell tool call: its session, message and call; a user's `!` shell: its session and message) and is signed with a key held only in that ICM listener's memory
  (`lib/ipc-credential.ts`; `lib/host/v2/shell.ts`). The listener reads the caller from the credential, never from the
  request: each of the six session commands (`init-management`, `promote`, `reset`, `queue-clear`, `context-status`,
  `enumerate`) must name the credential's session, and any message, call or source the request names must match it
  (`lib/ipc-server.ts`). `log-sweep` is process-level maintenance and accepts any valid credential.
- **The CLI reads only these coordinates.** It sends the credential as its bearer, and the host's session and S3 call
  IDs, or the session ID for a `!` shell (`lib/host/cli-env.ts:16-31`).
- **Authority-changing commands are proved against their invoking call's stored state:** `init-management`,
  `promote`, `reset` and `queue-clear`. The last proof comes just before the command acts or submits its durable
  write; it is not atomic with Core's commit, and a call that finishes after a write was accepted does not cancel that
  write. A tool command's call must be the native shell call in that assistant row, not
  provider-executed (a hosted call), stored `running` with no completion time; a `!` command's shell row must be stored
  `running` with no completion time (`lib/host/v2/command-services.ts`). The check is Core's stored state, not the OS
  process: a background shell whose tool call has returned cannot run them. `promote` and `queue-clear` re-check just
  before they act, inside the session's mutation lane; `init-management` and `reset` before each durable write. The
  diagnostic reads `context-status` and `enumerate` acquire no authority, keep their ordinary gates and are bound to
  the session only: they do not require a live call.
- **The boundary this gives.** A holder of only its own credential cannot select another session through these six
  commands. It is a bearer, not a sandbox: a copy taken while its call runs can act until Core stores the call as
  finished, and any copy can read its session and request `log-sweep` until that listener is disposed or replaced.
  Out of scope: same-user processes, which can already read the database and Core's API credentials; callers of
  Core's authorized APIs (the `/icm` operator commands are Core slash commands); trusted plugins and configuration;
  and an agent deliberately disclosing its own credential.

**Stray `ICM_*` variables in a v2 shell cannot drive a v1 ICM.** The lead's earlier NEED, answered from source:

1. **Nothing inherits them.** The launcher removes every environment variable outside an OS/terminal allowlist and resets
   `PATH` before starting the service (`Start-OcV2.ps1:391-396`). Shells and PTYs therefore start without v1's `ICM_*` or v1's `bin/`.
2. **ICM blanks them anyway**, as above, in every shell Core creates.
3. **v1's IPC server would refuse a stray caller anyway** (`lib/ipc-server.ts` @ `7e205dda`):
   - each v1 process binds `127.0.0.1` on a random port (`:133-135`) and checks a fresh per-process `randomUUID()`
     bearer token (`:125,148-150`), so a caller needs that process's exact URL and token;
   - the session must be in that process's own map (`:180-183`);
   - an authority-changing command must also carry an invoker call ID that resolves to a Bash call in that session's
     stored messages (`:218-229`).
   - `log-sweep` needs only the token (`:169-178`).

## 5. Converting v1 sessions on switch day

**The converter's extractor is not in the packet; run it from an ICM checkout at `S`.** It imports `lib/` and reads the
checkout's `package.json` (`scripts/v2/v1-import-extract.ts:12-18,48`). It needs Bun 1.4.2: Bun before 1.4.2 misparses
ICM's TypeScript (`scripts/v2/build.ts:9-14`). It needs no build and no generated prompt files: the author's probe on
2026-11-09 took `git archive` of the source with only `node_modules` added, and Bun 1.4.2 bundled the extractor
(202 modules) and ran it to its usage line.

Set up the checkout once (a linked worktree of the canonical ICM repository, detached at `S`):

```powershell
$bun = "C:\ai-work\testing\runtime\bun-1.4.2\bun.exe"
$S = (Get-Content <packet>\MANIFEST.json -Raw | ConvertFrom-Json).sourceCommit
$wt = "C:\ai-work\DTD\_agent-worktrees\context-management\intelligent-context-management\icm3-convert\worktree"
git -C C:\ai-work\DTD\context-management\intelligent-context-management worktree add --detach $wt $S
Set-Location $wt
npm ci --ignore-scripts --legacy-peer-deps
```

Remove it with `git worktree remove` when switch day is over.

**Order, per session to be continued:**

1. **Extract, before any v1 cleanup removes that session's rows or ICM state file.** The extractor opens the v1 database
   read-only and reads ICM's state file as bytes. It writes only a new packet and never overwrites one
   (`v1-import-extract.ts:2-11,33-42,56`):

   ```powershell
   & $bun run scripts/v2/v1-import-extract.ts --session <id> `
     --db C:\ai-work\DTD\test-home\share\opencode\opencode.db `
     --sidecar C:\ai-work\DTD\test-home\share\opencode\storage\plugin\icm\<id>.json `
     --out <home>\share\opencode\storage\plugin\icm\v1-import\<id>.json
   ```

   It prints one JSON object naming the packet, the state file it used and any refusal. `--out` above is the v2
   process's default lookup path: `<XDG_DATA_HOME>\opencode\storage\plugin\icm\v1-import\`, with
   `XDG_DATA_HOME=<home>\share` (`lib/v1-import/paths.ts`; `Start-OcV2.ps1:371`). Any other path works if passed to
   `/icm import`.
2. **Run OpenCode's own v1 importer** (the native import). `/icm import` refuses with `no-rows` until the host has written
   the session's rows (`lib/host/v2/import.ts:202`).
3. **In that session, before sending anything there:** `/icm import [<packet path>]`.
   - This is a **dry run**: it writes nothing, reports what would convert and lists every numbered residual loss
     (`lib/host/v2/import-command.ts:66-103`).
   - Read the losses. **`/icm import --apply`**, with the same packet path if you gave one
     (`/icm import --apply "<packet path>"`), commits only a batch Core has just accepted as a dry run; each `--apply`
     runs its own dry run first. By applying it you accept the listed losses for that session. The path is not
     remembered between commands (`import-command.ts:33-40`); a loss-free dry run prints the exact command (`:98-99`).
   - Quote a path that contains spaces (`import-arguments.ts:4-6`).
4. **Checks:**
   - `/icm context` and `icm-cmd context-status` in the converted session;
   - v1 `msgNNNN` references keep their numbers (README *Resuming v1 sessions*).

**What it refuses, with nothing written** (`import.ts:140-331`; `lib/v1-import/extract.ts`). Each refusal names its
code and reason:

- `not-empty`: ICM has already written to the session, so import before the first message (`:190-195`).
- `provenance-without-import`: an earlier import's commit no longer survives, for example after an undo past it
  (`:174-189`).
- `declined`: ICM would not manage the session, for example an excluded subagent (`:152-154`).
- `session-mismatch`, `packet-invalid`, `no-rows`, `row-absent`, `call-absent`.
- `receipt-anchor`: v1 anchored a block at a receipt, which imports as a note (`:216-219,246`).
- `not-certified`, `core-rejected`, `historical-v6-record`.
- From the extractor: `sidecar-refused`, `graph-not-certified`, `lineage-broken`.

**Disclosed behaviours (M3d/M3e; CP-ctx-074 §2.15 and §6.4):**

- **Tested window.** ICM state format 7 from builds of October 3, 2026 (12:40 CDT) to November 8 (README *Resuming v1
  sessions*; CP-ctx-074 §2.15). Older state files convert through v1's own loader, best effort, and the report says so.
- **No state file.** The session imports its message labels only.
- **v1 receipts.** They become user-only notes only with a host importer carrying CP-ocp-106. Without it, each receipt
  becomes an empty user message the model sees.
- **Historical v6 records** convert to the current exact form. Configured-protection evidence is not carried.
- **Applied-call placeholders** are rebuilt afterwards by ICM's ordinary reconciler; the import writes no applied-call input.
- **Not yet qualified on a real host** together with OpenCode's importer.

## 6. Rollback and switching ICM off

- **Switching ICM off is deliberate and per scope** (README *Switching to compaction*):
  - remove its global entry, which hands over everywhere;
  - add `"plugins": ["-icm"]` to a project's config, which hands over that project;
  - or set `"enabled": false` in the global `icm.jsonc`, which leaves a minimal declining owner with no tools, IPC,
    shell environment or labels.
  
  Restart the service. Each managed session is handed to native compaction once, at its next use, by copying its
  presented context with ICM's edits. Re-adding ICM returns sessions at a new enrollment.
- **A failing, absent, reloading or incompatible ICM is not a switch-off.** Its sessions stay managed-inactive, with
  neither ICM nor native compaction. The status names the cause, and an oversized request fails visibly
  (CP-ctx-074 §6.4; Core §17.2).
- **Never pair ICM 3.x with an older Core** (§0). Sessions holding notes must stay on a Q-AT Core. To roll Core back
  before `d449f7bcef`, continue only fresh or note-free sessions (SAMS context-management:2768).
- **v1 stays the fallback.** Its own home keeps v1 ICM 2.x, its `icm.jsonc` and v1's required `compaction.auto: false`.
  No converter takes a v2 session back to v1: ICM 3.x converts one way only (`lib/v1-import/`), by design.

## 7. Verifying the packet bytes

- **Build** (README *Building and installing the packet*), from the ICM checkout at `S` in PowerShell:

  ```powershell
  $bun = "C:\ai-work\testing\runtime\bun-1.4.2\bun.exe"
  & $bun scripts/v2/build.ts
  $env:ICM_HOST_REPO = "<opencode checkout>"; & $bun scripts/v2/verify-packet.ts
  ```
- **Seal**, from the clean ICM checkout at `S`, with the pinned Bun 1.4.2:

  ```powershell
  C:\ai-work\testing\runtime\bun-1.4.2\bun.exe scripts/v2/external-manifest.ts seal packet\v2 <receipts>\<S8>-packet-manifest.json
  ```

  It prints the manifest's SHA-256. **Record that SHA-256 as the trusted receipt**: a packet and its manifests agreeing
  with each other does not show where they came from; only a comparison with the recorded SHA-256 does.

  This writes the **external manifest**, in SAMS's sealed-packet shape. It holds per-file path, size, SHA-256 and Git
  blob ID for every packet file, `MANIFEST.json` included, plus `sourceCommit`, `lockSha256` (of `package-lock.json`),
  the materializer, the builder and the pinned runtime. Sealing refuses:
  - a dirty checkout;
  - a packet whose in-packet `MANIFEST.json` disagrees with its bytes or names another commit;
  - a build made with another Bun.
- **Verify, after copying** (read-only):

  ```powershell
  C:\ai-work\testing\runtime\bun-1.4.2\bun.exe <packet>\external-manifest.ts verify <manifest> <packet> --expect-sha256 <recorded SHA-256>
  ```

  Verification passes only when all of these hold:
  - the manifest file's SHA-256 is the recorded one, and the bytes checked are the bytes verified (one read);
  - the packet holds exactly the listed files, byte for byte;
  - no member path breaks the co-tenancy harness's rule (no control or Windows-invalid character, no `.`/`..` or
    trailing-dot/space segment, no device name, no `.env*`, `.git`, `auth.json`, `service-local.json`, `accounts.json`
    or `antigravity-accounts.json*`; opencode-pr `house08/cotenancy/set-files.ps1:33` at `bbf96d2e`);
  - there are no links or reparse points in the packet or, on Windows, in any ancestor of its directory (as the
    harness's `PacketPlain`, `:9-11`), and no root `package.json`, `tsconfig` or `tsconfig.*`;
  - the in-packet `MANIFEST.json` is the sealed one, agrees file for file, and its schema, source commit and host pin
    equal the external manifest's descriptor; the reported host pin is the verified file's.

  Verify the verifier itself against `git show S:scripts/v2/external-manifest.ts` before trusting it. Its tests are
  `tests/host-v2-external-manifest.test.ts`: one accepted packet and opposing refusals for each rule above.
- **Co-tenancy harness.**
  - In assembled mode, an absolute packet directory is read through **`packet-manifest.json` in its parent directory**
    (`set-files.ps1:26` at `bbf96d2e`). Copy the sealed manifest there: for
    `C:\ai-work\DTD\oc-home\plugins\icm\<S8>` it is `C:\ai-work\DTD\oc-home\plugins\icm\packet-manifest.json`, so one
    packet per parent folder. Both the author and the reviewer had the harness's own `PacketSource` accept the real
    packet this way and refuse a one-byte change.
  - **Do not use a `set-bindings.json` entry for ICM.** A bound packet must carry `projectRoots` options
    (`set-files.ps1:16-17,23`), and ICM takes no options.
  - **No H4 owner manifest is supplied**, so the harness reports ICM's H4 as UNESTABLISHED (harness README:32; porter
    guide §4.4); §1 gives why and the source census in its place. The external manifest's `notes.coTenancy` says the
    same.

## 8. A credential-free activation check needs a prepared v2 host

This packet does not build or launch OpenCode. Native activation is a separate step on the lead's prepared host:

- **The launcher's Core pin must move first.** `Start-OcV2.ps1` at opencode-pr `1c27feaf` pins
  `$OcV2CodePin = ff09510cec…` (`:12`), older than this packet's minimum Core `07c901eb81` (§0). Loading ICM 3.x
  there pairs it with an older Core; move the launcher's run checkout and pin to `07c901eb81` or a descendant first.
- **Scratch homes** are the launcher's: only `C:\ai-work\testing\_test-runs\<name>`, with `<name>` matching
  `[a-z][a-z0-9]{0,8}`, in the single layout (`Start-OcV2.ps1:53-63`).
- **The launcher's scratch-config guard must admit ICM's settings file, also first.** At `1c27feaf`,
  `Assert-OcV2ScratchConfig` (`Start-OcV2.ps1:150-166`, called at `:380` before a scratch launch) admits only
  `opencode.json`, `cli.json`, `cli.json.tmp` and `service-local.json` in the scratch config folder, plus one flat
  `reviewed-plugins\<fixture>`, and refuses anything else. It refuses `icm.jsonc`. Leaving the file out does not help:
  when the global folder has none, ICM writes a schema-only `icm.jsonc` there at its first activation
  (`lib/config.ts:1695`, called at `:2757`; CP-ctx-072 D4), so the next scratch launch would be refused. Admitting it
  is a launcher change for its owner (opencode-pr).
- **Minimal settings** in the scratch home, once the guard admits them, with no production file:
  `config\opencode\icm.jsonc` containing `{ "debug": true }`, and `config\opencode\opencode.json` with the §1 plugin
  entry and `"compaction": { "buffer": 20000 }`.
- **What a credential-free launch can show:** that ICM loads without "ICM is inactive in this Location" (the report for
  an incompatible Core or a second owner, `lib/host/v2/capability.ts:31-42`) and without an ICM config warning.
- **What it cannot show:** enrollment, shell coordinates and management start at a session's first preparation, which
  is a model request. They belong to the lead's acceptance run with a provider, not to this check.

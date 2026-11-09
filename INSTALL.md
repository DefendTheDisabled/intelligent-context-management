# Installing the ICM 3.x packet on OpenCode v2 (acf-main-v2)

Author: Partner-Opus 2026-11-09T12:33-06:00

For the v2 migration lead, who installs the packet (ISC 16692). Every claim cites its source. **`S`** below is this
packet's ICM source commit: `sourceCommit` in the packet's `MANIFEST.json`. Other pins: Core acf-main-v2
`011c55d8ae`; the v2 launcher `Artifacts_Agents/oc-migrations/v1-v2/launch/Start-OcV2.ps1` at opencode-pr `1c27feaf`;
ICM 2.x (v1) canonical `7e205dda`.

## 0. Version-sensitive facts (update these lines when the packet moves)

| Fact | Value | Source |
|---|---|---|
| Minimum Core | acf-main-v2 at **`011c55d8ae`** or later: it contains Q-AT `d449f7bcef` (user-only notes) and Q-AW/Q-AX (per-hook status, separate output budget) | `git merge-base --is-ancestor d449f7bcef 011c55d8ae` (true); CP-ocp-097 v0.84 |
| C0 contract the packet was tested against | `c0-pin.json` → `MANIFEST.json` `hostPin` (`b121056a9d` at `9675e6ae`; the re-pin to `dc53c8c2` adds Q-AW/Q-AX) | `scripts/v2/build.ts` (`hostPin`) |
| Context API | major **1**, registered without a feature list | `lib/host/v2/capability.ts:3,18-29` |
| Runtime | Bun **1.4.2**, SHA-256 `15277C59…19CA4` (the launcher's `$OcV2Bun`) | `Start-OcV2.ps1` `$OcV2BunSha`; `scripts/v2/external-manifest.ts` |
| ICM's Gemini separate-budget claim (C-51) | **not in `9675e6ae`**; when it lands it must run on Q-AX Core (on an older Core it leaves the 1,024-token minimum reply at the trigger) | CP-ctx-074 R-124; SAMS context-management:2791 |
| Floor degradation mark (C-53, rpdeg2) | **not in `9675e6ae`** | CP-ctx-074 R-123 |

**Never pair ICM 3.x with an older Core.** ICM registers context API major 1 with no feature list
(`capability.ts:18-29`), so a pre-`011c55d8ae` Core with API major 1 still activates it, with these losses:

- **Before `d449f7bcef` (Q-AT):** sessions that hold user-only notes (ICM receipts, `/icm` output, imported v1 receipts)
  still open, but the notes' text goes to the model as ordinary messages. Nothing stops it (SAMS context-management:2768;
  README *Requirements*). ICM itself falls back to toasts and warns once per activation (`lib/host/v2/activation-services.ts:198-212`).
- **Before Q-AX (`011c55d8ae`):** Core ignores the `outputBudget: "separate"` claim, so a claimed Gemini route gets
  the 1,024-token minimum reply at the trigger and 5,514 at recovery (CP-ctx-074 R-124). This matters once C-51 lands.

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
- **Interlink** (`oc-interlink-v2.ts`) is a CLI, not a plugin. It posts ordinary prompts and reads messages over HTTP.

None states an ordering requirement apart from ISC last.

## 2. Where ICM's settings live on v2

Settings stay in **`icm.jsonc`**; v2 adds no OpenCode-side ICM setting. ICM reads, in order (`lib/config.ts:1498-1588,2657-2830`):

1. **Global:** `$XDG_CONFIG_HOME/opencode/icm.jsonc`. On a launcher home that is **`<home>\config\opencode\icm.jsonc`**
   (`Start-OcV2.ps1:371-374` sets `XDG_CONFIG_HOME=<home>\config`).
2. **Config dir:** `$OPENCODE_CONFIG_DIR/icm.jsonc`. The launcher sets `OPENCODE_CONFIG_DIR=<home>\config\opencode`,
   **the same file**. See the known issue below.
3. **Project:** the nearest `.opencode/icm.jsonc` walking up from the Location directory (`config.ts:1507-1519,1565-1586`).

Config is read at activation. Restart the service after a change.

**Carrying v1's file over.** Copy v1's global file (`C:\ai-work\DTD\test-home\config\opencode\icm.jsonc`) to
`<home>\config\opencode\icm.jsonc`.

- **No key is retired.** The v2 schema keeps all 75 v1 key paths (`icm.schema.json` @ `7e205dda` vs `9675e6ae`).
- **New keys:** `memoryLimits.rowIndexPoolBytes` and `memoryLimits.recoveryRetentionBytes` (both `"auto"` or bytes).
- **Global-only keys:** `snapshotRetention`, `dailyLogRetention` and `memoryLimits` are read from the global file only;
  elsewhere they are ignored with a warning (`config.ts:2637-2655`).
- Earlier mode names still run as `cyclic`, with a warning. A tool permission of `"ask"` behaves as `"allow"`
  (README *Modes*; `lib/host/v2/tools.ts:56-63`).

**Known issue on launcher homes: a spurious config warning.** Because the global and config-dir paths name one file,
ICM loads it twice. If the file contains `snapshotRetention`, `dailyLogRetention` or `memoryLimits`, ICM shows
"ICM: Invalid project config … snapshotRetention is global config only; this configDir/project occurrence was ignored"
once per activation, which means once per Location.

- The values still apply: the global pass set them.
- Probe, with opposite arms: the shared launcher folder gives the toast with `plainDays: 3` applied; with
  `OPENCODE_CONFIG_DIR` unset, as the v1 launcher clears it (`test-opencode-main.bat`), there is no toast.
- The fix is ICM's: skip the config-dir layer when it is the global file.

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
  `window - max(15% of the window, 16,000)` (`compaction.ts:144-152,1293-1301`).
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
  - It prepends the packet's `bin/` to `PATH`.
- **PTY terminals, and shells created without a source, receive nothing.** Core's `create.before` hook carries the
  source (`packages/core/src/shell.ts:300-302`).
- **The CLI reads only these coordinates.** It sends the host's session and S3 call IDs, or the session ID for a `!`
  shell (`lib/host/cli-env.ts:16-31`).
- **Each command is proved against stored history before it acts.** A tool command must name an unexecuted native shell
  call in that assistant row. A `!` command must name the session's shell row (`lib/host/v2/command-services.ts:56-112`).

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

**The converter is not in the packet.** Run it from an ICM checkout at `S`, after
`npm ci --ignore-scripts --legacy-peer-deps`, with Bun 1.4.2: Bun before 1.4.2 misparses ICM's TypeScript
(`scripts/v2/build.ts:9-14`). It imports `lib/` and reads the checkout's `package.json`
(`scripts/v2/v1-import-extract.ts:12-18,48`).

**Order, per session to be continued:**

1. **Extract, before any v1 cleanup removes that session's rows or ICM state file.** The extractor opens the v1 database
   read-only and reads ICM's state file as bytes. It writes only a new packet and never overwrites one
   (`v1-import-extract.ts:2-11,33-42,56`):

   ```powershell
   bun run scripts/v2/v1-import-extract.ts --session <id> `
     --db C:\ai-work\DTD\test-home\share\opencode\opencode.db `
     --sidecar C:\ai-work\DTD\test-home\share\opencode\storage\plugin\icm\<id>.json `
     --out <home>\share\opencode\storage\plugin\icm\v1-import\<id>.json
   ```

   `--out` above is the v2 process's default lookup path: `<XDG_DATA_HOME>\opencode\storage\plugin\icm\v1-import\`, with
   `XDG_DATA_HOME=<home>\share` (`lib/v1-import/paths.ts`; `Start-OcV2.ps1:371`). Any other path works if passed to
   `/icm import`.
2. **Run OpenCode's own v1 importer** (the native import). `/icm import` refuses with `no-rows` until the host has written
   the session's rows (`lib/host/v2/import.ts:202`).
3. **In that session, before sending anything there:** `/icm import [<packet path>]`.
   - This is a **dry run**: it writes nothing, reports what would convert and lists every numbered residual loss
     (`lib/host/v2/import-command.ts:66-103`).
   - Read the losses. **`/icm import --apply`** commits only a batch Core has just accepted as a dry run, and by
     applying it you accept the listed losses for that session.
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

- **Tested window.** ICM state format 7 from builds of October 3, 2026 (12:40 CDT) to November 8. Older state files
  convert through v1's own loader, best effort, and the report says so.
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
  No converter takes a v2 session back to v1.

## 7. Verifying the packet bytes

- **Build** (README *Building and installing the packet*): `bun scripts/v2/build.ts`, then
  `ICM_HOST_REPO=<opencode checkout> bun scripts/v2/verify-packet.ts`.
- **Seal**, from the clean ICM checkout at `S`, with the pinned Bun 1.4.2:

  ```powershell
  C:\ai-work\testing\runtime\bun-1.4.2\bun.exe scripts/v2/external-manifest.ts seal packet\v2 <dir>\<S8>-packet-manifest.json
  ```

  This writes the **external manifest**, in SAMS's sealed-packet shape. It holds per-file path, size, SHA-256 and Git
  blob ID for every packet file, `MANIFEST.json` included, plus `sourceCommit`, `lockSha256` (of `package-lock.json`),
  the materializer, the builder and the pinned runtime. Sealing refuses:
  - a dirty checkout;
  - a packet whose in-packet `MANIFEST.json` disagrees with its bytes or names another commit;
  - a build made with another Bun.
- **Verify, after copying** (read-only):

  ```powershell
  C:\ai-work\testing\runtime\bun-1.4.2\bun.exe <packet>\external-manifest.ts verify <manifest> <packet>
  ```

  Verification passes only when all of these hold:
  - the packet holds exactly the listed files, byte for byte;
  - there are no links or reparse points, no root `package.json` or `tsconfig*`, and no credential-candidate names;
  - the in-packet `MANIFEST.json` is the sealed one and agrees file for file.
  
  Verify the verifier itself against `git show S:scripts/v2/external-manifest.ts` before trusting it. Its tests are
  `tests/host-v2-external-manifest.test.ts`: one accepted packet and ten refusal tests over confusable variants.
- **Co-tenancy harness.**
  - In assembled mode, an absolute packet directory needs `packet-manifest.json` in its parent directory, or a
    `set-bindings.json` entry naming the manifest path and its raw SHA-256, as SAMS uses (`set-files.ps1:21-37`;
    `set-bindings.json`).
  - **No H4 owner manifest is supplied yet**, so the harness reports ICM's H4 as UNESTABLISHED (harness README:32; porter guide §4.4).

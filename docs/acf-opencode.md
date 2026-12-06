# ICM on acf-opencode

How ICM runs inside acf-opencode, how it replaces native compaction, and how to switch between
them. [INSTALL.md](../INSTALL.md) covers installing, upgrading and uninstalling.

## Host builds, Bun and platforms

- **acf-opencode.** ICM 3.x runs only on acf-opencode, which adds a context subsystem to OpenCode v2.
  These changes are not in upstream OpenCode. Run this ICM version on acf-opencode
  [`v2.4.3-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.4.3-acf.1) or
  later ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)); on v2.2.5-acf.1,
  use ICM 3.1.0. The
  [release notes](https://github.com/DefendTheDisabled/intelligent-context-management/releases) for
  each ICM version name the acf-opencode release and the Bun version it was tested with; a later
  acf-opencode release may work if it keeps the interfaces ICM relies on. On stock OpenCode v2, ICM
  reports itself inactive and installs no management tools or hooks.
- **Older acf-opencode builds.** ICM keeps its receipts, `/icm` output and warnings in chat as notes
  the model does not see, which needs a build that understands them. On an older build without them,
  ICM shows new reports as pop-ups instead, but notes already in a session reach the model as ordinary
  messages when that session continues. Keep sessions that hold notes on the tested release, or on a
  newer build that still keeps those notes out of the model's input; to go back to an older build,
  use fresh sessions or sessions without notes.
- **Bun.** OpenCode runs ICM under Bun. The packet ([INSTALL.md](../INSTALL.md)) loads and passes its checks under Bun
  1.3.14. Building it needs Bun 1.4.2 or later, because Bun 1.3.14's parser rejects TypeScript syntax
  ICM's source uses; the build script stops with a message naming both versions.
- **Node.js and npm**, to install dependencies and compile.
- **Platforms.** ICM is developed and used daily on Windows. Its Linux coverage is bounded: tokenizer
  conformance and earlier command-line and packaging checks, not end-to-end qualification of this
  release. macOS has not been qualified.

## What the packet check covers

`bun scripts/v2/verify-packet.ts` ([INSTALL.md](../INSTALL.md#2-get-the-icm-packet)) runs no
OpenCode and calls no model. It checks the packet manifest's file inventory and hashes, and that the
manifest's declared host pin matches `c0-pin.json`, the acf-opencode commit whose context interface
this ICM build was checked against; confirms that the packet's only runtime module import from
OpenCode is the context-subsystem module; simulates a stock host, where ICM must report itself
inactive and leave no management registrations active; and probes the exports of OpenCode's plugin
package at the pinned commit, read with `git show` from the clone `ICM_HOST_REPO` names, changing
nothing there. It stops at the first failing check and writes `packet/verification.json` on success.
It does not establish full compatibility with the OpenCode you are running.

## How ICM runs inside acf-opencode

ICM registers once per Location (OpenCode v2's runtime for one project) as the context-management
owner, the plugin that sets the policy, through acf-opencode's context subsystem. Only one owner can
register in a Location: the first to register is the owner, and a second plugin that tries is
refused rather than displacing it. OpenCode then calls ICM's `owns` predicate and its five owner
hooks, each within a time budget OpenCode sets:

- **`owns`** decides whether ICM manages a session. It declines subagents named in
  `contextAwareness.disabledAgents`, which then use native compaction.
- **`preRender`** prepares the request's managed presentation before OpenCode renders it.
- **`project`** estimates the request's size for capacity and overflow decisions.
- **`floor`** offers overflow recovery on the assembled model request, before it is encoded, when
  ICM projects that the request crosses its safety trigger below the model's input limit. Changes a
  later HTTP hook makes to the encoded request are outside this check.
- **`prepared`** observes the final request before it is encoded.
- **`lifecycle`** reacts to fork, revert, import and reconcile events.

OpenCode stores ICM's management records and owner state, presents the managed view at every
model-facing history loader, and keeps the raw history intact. Each record refers to the original
messages, which stay unchanged; the records stay consistent when a session is undone, forked or
restarted, and undoing past an application reverts it. On the ordinary managed path, OpenCode can
skip loading the bodies of messages wholly omitted from the managed view. ICM registers its four
tools through OpenCode's tool registry and `/icm` as a native command.

ICM has no position requirement in the `plugins` list. Plugins that edit the conversation run in
list order; ICM accounts for messages other plugins add, wherever in the conversation they appear.
When OpenCode reloads its plugins after a change, it keeps the unchanged entries before the first
changed one and restarts active plugins from that entry onward.

**Cache-aware placement.** A provider can reuse cached input only as far as the request is unchanged,
so ICM keeps what changes rarely ahead of what changes often. This makes reuse possible; it does not
guarantee a cache hit.
- ICM's part of the system prompt stays the same while what it describes is unchanged, including the
  mode, notice delivery, whether the conversation holds a stored notice yet, the available tools and
  the protection settings. Between such changes it stays in the cacheable prefix; tool definitions
  are fixed from the first turn.
- Notices and status lines arrive at the newest end of the conversation.
- Applying a queue, by `execute-management` or by overflow protection, breaks reuse of any cached
  prefix that spans a change; an earlier cached prefix may still match, and if none does, the next
  request reprocesses the whole conversation. Applying a whole queue in one application avoids paying
  that cost repeatedly, as splitting it across closely spaced applications can.
- **Cache anchor** (CP-ctx-099), on a host whose context API advertises the `cache-anchor` feature:
  - **What ICM declares.** While a queue is staged, ICM's `project` answer names the last conversation row the
    application will leave unchanged. It keeps naming that row until a request prepared after the application
    has been processed.
  - **What OpenCode does with it.** It moves one of its own automatic cache breakpoints, the one on the first
    system part, onto that row. It does this only on the native Anthropic Messages path under its default cache
    policy.
  - **The result.** The request after the application can then read the conversation up to that row from cache,
    instead of reprocessing it from the end of the system prompt. The anchor changes no request content.
  - **When it does nothing.** Without the feature, or when ICM cannot bound what the application changes, ICM
    declares nothing. On any route other than OpenCode's native Anthropic route, OpenCode ignores a declaration.
    Either way the request is as before.
  - **GPT.** The ChatGPT-sign-in GPT route refuses explicit cache markers, so OpenCode never sends one there.

**Subagents.** While enabled, ICM manages primary and subagent sessions by default.
`contextAwareness.disabledAgents` is a subagent-only exclusion list: a listed subagent gets no ICM
management, `agentOverrides` cannot re-enable it, and it does not exclude a primary session with the
same agent name.

## ICM replaces native compaction

For sessions ICM accepts, OpenCode's automatic, overflow and manual native compaction are disabled.
ICM's management phases and overflow protection govern those sessions. ICM's own `compact` mode
(see [modes.md](modes.md)) is a management mode, not native compaction.

`/compact` stays listed and dispatchable, so typing it never becomes an accidental prompt to the
model. In a managed session it answers:

> /compact is disabled while a context-management plugin is active.

A subagent excluded through `contextAwareness.disabledAgents` is the deliberate exception: it uses
native compaction. Excluding an already-enrolled subagent hands it over; removing the exclusion
returns it to ICM at its next use. A primary agent with an excluded name is still managed, and a
missing agent name alone does not decline a session.

## Switching to compaction, and back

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
management state; an old staged queue or phase is not restored. A session that compacted natively
before ICM was installed can also be taken on.

**Removing is not failing.** An upgrade, reload, setup failure, incompatible API or a temporarily
missing installation that your configuration still lists does not count as uninstalling: those sessions stay managed and the failure is
reported. Deleting a listed local folder without removing its entry therefore leaves its sessions
managed; repair the installation or remove its entry deliberately. For a source OpenCode cannot
identify, such as a Git URL, removal cannot prove uninstall; use `"enabled": false` while ICM can still
load. After a crash mid-reply, the first `/compact` can show the disabled line once while the resumed
attempt finishes; a later step performs the handover.

## Switching to another context-management plugin

In each project, OpenCode lets one context-management plugin manage sessions. A disabled ICM
(`"enabled": false`) still registers and holds that place, so another plugin cannot take its sessions
over; to switch, remove ICM's entry as described above. On an acf-opencode build with owner takeover,
a session ICM has handed over to native compaction can then be taken over by the other plugin, as a
fresh start: ICM's management of the session ends at that boundary, and its records stay in the
session's history without effect. If you later switch back, ICM takes such a session over as a fresh
start too. Message IDs do not change, and new block numbers continue after the old ones.

## If ICM reports itself inactive

When OpenCode does not provide the context API this ICM was built for, as on stock OpenCode or an
incompatible acf-opencode, ICM reports that it needs acf-opencode and is **inactive in this
Location**; use the acf-opencode release named in the release notes for your ICM version. An
ownership conflict instead reports that another context-management plugin is already registered as
the owner; that first owner stays in place. An inactive or failing ICM is not an uninstall signal and
never silently switches a managed session to raw native history. Repair the
installation, or deliberately disable or remove it to choose compaction.

## Linux notes

The `icm-cmd` launcher selects Bun mode for its own run, whether OpenCode runs from Bun source or as
a compiled executable; no `BUN_BE_BUN` setting or manual launcher setup is needed. For a local
installation on Linux or another POSIX system, keep `:` out of the install path so the command-line
tool's directory stays one `PATH` entry. Logs stay under `$XDG_DATA_HOME/opencode/log/icm` (by default
`~/.local/share/opencode/log/icm`).

If the default `icm.jsonc` template cannot be created, ICM prints one `[ICM]` warning naming its path
and the error code, then continues with built-in defaults and any other settings files. A read-only
global config folder therefore does not need a pre-existing template.

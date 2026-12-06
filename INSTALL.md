# Installing ICM

This guide installs Intelligent Context Management (ICM) 3.x into acf-opencode, the fork of OpenCode v2
that ICM requires. The
[README](https://github.com/DefendTheDisabled/intelligent-context-management#readme) explains what ICM
is and why it works the way it does, and the
[docs](https://github.com/DefendTheDisabled/intelligent-context-management/tree/main/docs) folder
covers every setting; this file covers getting it running, checking it, and taking it out again.

## 1. Get acf-opencode

ICM 3.x runs only on **acf-opencode**, a fork of OpenCode v2 that adds a context subsystem, through
which a context-management plugin decides which sessions it manages and OpenCode sends the model that
plugin's managed context in place of the raw history
([how ICM runs in it](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#how-icm-runs-inside-acf-opencode)).
Upstream OpenCode does not have it. Install acf-opencode
[`v2.4.3-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.4.3-acf.1) or later
([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)), following its own
instructions. Three things fix which build to run:

- **A floor.** Run this ICM version on acf-opencode v2.4.3-acf.1 or later; it was not tested on earlier
  releases. On v2.2.5-acf.1, use ICM 3.1.0. Builds older than acf-opencode commit `9e2db57f84`, which
  v2.2.5-acf.1 contains, lack parts of the context subsystem ICM 3.x uses: do not run ICM 3.x on them.
- **A tested pairing.** The
  [release notes](https://github.com/DefendTheDisabled/intelligent-context-management/releases) for the
  ICM version you install name the acf-opencode release, and the Bun version running it, that this ICM
  version was tested with.
- **Compatibility after that.** A later acf-opencode release may work if it keeps the parts of the
  context subsystem's interface that ICM relies on; if ICM reports that it needs acf-opencode (step 6),
  use the tested pairing.

On stock OpenCode v2, ICM loads but logs an "ICM inactive" warning, also shown as a pop-up in an
attached terminal interface, and installs no management tools or hooks (step 6). ICM also keeps notes
for you in chat (receipts reporting management it has applied, `/icm` output and warnings) that the
model does not see. Keep sessions that hold such notes on the tested release, or on a newer build that
still keeps them out of the model's input: on an older build that does not understand these notes,
notes already saved in a session can reach the model as ordinary messages
([Older acf-opencode builds](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#host-builds-bun-and-platforms)).

## 2. Get the ICM packet

ICM is installed from a *packet*: a self-contained folder, `packet/v2`, holding ICM's code, its runtime
dependencies and tokenizer data, and no OpenCode code. For now you build it from source. You need Git,
Node.js with npm, and Bun 1.4.2 or later for the build. The packet itself runs under the Bun that runs
your acf-opencode; the packet needs 1.3.14 or later, and the acf-opencode release you run may require
a newer Bun of its own.

Check out the release you intend to install, so that the packet matches the release notes that name
its tested pairing (step 1); building the current default branch gives you unreleased code:

```bash
git clone https://github.com/DefendTheDisabled/intelligent-context-management.git
cd intelligent-context-management
git checkout <release-tag>     # the tag of the ICM release you chose
npm ci --ignore-scripts --legacy-peer-deps
npm run build              # compiles dist/, including the tokenizer assets the packet copies
bun scripts/v2/build.ts    # writes packet/v2 and its MANIFEST.json
```

Then check the packet (recommended). The check needs a local clone of the acf-opencode repository;
`ICM_HOST_REPO` names it. That clone must contain the commit recorded in `c0-pin.json` at the root of
your ICM checkout, the acf-opencode commit whose context interface this ICM build was checked against;
the commit need not be checked out:

```bash
ICM_HOST_REPO=/path/to/acf-opencode bun scripts/v2/verify-packet.ts
```

In PowerShell, set the variable on its own line first: `$env:ICM_HOST_REPO = "C:\path\to\acf-opencode"`,
then run `bun scripts/v2/verify-packet.ts`. The check runs no OpenCode, calls no model and changes
nothing in your clone. It checks the packet's files against its manifest, the host pin against
`c0-pin.json`, and how the packet behaves on a simulated stock host, then writes
`packet/verification.json` on success. It does not establish full compatibility with the OpenCode you
are running
([what it covers](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#what-the-packet-check-covers)).

Then copy the packet to a new folder of its own, one folder per build, and install that copy. These
commands name the folder after ICM's version and the commit it was built from, and refuse to copy if
the folder already exists (a rebuild of the same commit gets the same name: choose another folder, or
remove the old copy once no configuration or plugin discovery can load it and no running OpenCode
service still uses it). "installed" in their output means the copy is in
place; OpenCode has not loaded it yet:

```bash
dest=~/opencode-plugins/icm-$(node -p "require('./package.json').version")-$(git rev-parse --short=8 HEAD)
mkdir -p ~/opencode-plugins
if [ -e "$dest" ]; then echo "$dest already exists: choose another folder"; else cp -R packet/v2 "$dest" && echo "installed $dest"; fi
```

In PowerShell:

```powershell
$dest = "$HOME\opencode-plugins\icm-$(node -p "require('./package.json').version")-$(git rev-parse --short=8 HEAD)"
New-Item -ItemType Directory -Force "$HOME\opencode-plugins" | Out-Null
if (Test-Path -LiteralPath $dest) { Write-Error "$dest already exists: choose another folder" } else { Copy-Item -Recurse -LiteralPath packet\v2 -Destination $dest -ErrorAction Stop; "installed $dest" }
```

The packet runs from any folder it is copied to. Install a copy, in a new folder per build: OpenCode
reloads a plugin when its folder changes, and the build deletes and rewrites `packet/v2`, so a new
folder keeps rebuilds away from the running plugin and leaves the previous build to roll back to.

Install the packet, not the repository root: ICM's server entry needs runtime files, such as its
tokenizer data and command-line tool, at the places only the packet's layout provides.

## 3. Add the plugin entry

Edit your **global** OpenCode configuration (for example `~/.config/opencode/opencode.json`;
acf-opencode's documentation says where your service reads it) and add the installed packet folder to its `plugins`
list, keeping the plugins already there:

```jsonc
// Global OpenCode configuration. OpenCode v2 uses "plugins", not v1's "plugin".
{
    "plugins": [
        // ...any plugins you already have...
        "file:///home/you/opencode-plugins/icm-<version>-<commit>"
    ]
}
```

Use the folder the copy step printed, named after ICM's version and the first eight characters of the
commit it was built from. On Windows the entry takes the form
`"file:///C:/Users/you/opencode-plugins/icm-<version>-<commit>"`. A plain
absolute path to the folder also works. ICM takes no options in its plugin entry; its settings live in
`icm.jsonc` (step 5).

- **Global, not project.** A project-only installation, or one OpenCode loads from a project's plugin
  folder without a configuration entry, enrolls sessions only where it loads; previously managed
  sessions follow the handover rules in step 7. A global installation keeps every project on the same
  footing. Keep the plugin's ID, `icm`, the same across upgrades: OpenCode records it as each managed
  session's owner, and a project's `"-icm"` directive (step 7) removes the plugin by that ID.
- **Position.** ICM has no position requirement. When OpenCode reloads its plugins after a change, it
  restarts active plugins from the first changed entry onward, so an entry placed before plugins you
  change often is restarted less often.
- **One context-management plugin.** There is no owner-selector setting: an installed ICM registers as
  the context-management owner when it loads. Only one owner can register in a *Location* (OpenCode
  v2's runtime for one project); a second context-management plugin is refused rather than displacing
  the first
  ([details](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#how-icm-runs-inside-acf-opencode)).

## 4. OpenCode's compaction settings

ICM replaces OpenCode's native compaction in the sessions it manages. Two settings in the same
OpenCode configuration still matter:

```jsonc
{
    "compaction": { "buffer": 20000 }   // large windows only: it applies to every model
}
```

- **Set `compaction.buffer`** (optional; for large windows only). It applies to every model in this
  OpenCode configuration, so leave it unset if any model you use has an input window under about
  100,000 tokens. ICM's percentage thresholds
  (the management-phase threshold and its notice thresholds) are percentages of the usable capacity
  OpenCode reports for the model in use; overflow protection instead starts from the model's input
  window, before the buffer is subtracted, so the buffer does not change it. OpenCode starts from the
  model's input window, which is its input limit or its context window, whichever is smaller (or
  whichever one is known). If a buffer is set and is smaller than that window, usable capacity is the
  window minus the buffer. Otherwise (no buffer, or a buffer at least as large as the window), it is
  the window minus the larger of 15% of the window and 16,000 tokens, or minus 15% for windows under
  32,000 tokens. On a 1,000,000-token input window, a buffer of 20,000 gives 980,000 usable tokens,
  against 850,000 without one. On a 24,000-token input window, the same buffer leaves only 4,000
  usable tokens, against 20,400 without one. The default reserve is native compaction's headroom; under ICM, whose
  management-phase threshold already sits below usable capacity, it holds back room on a large window
  that the work could use. A smaller buffer moves those thresholds closer to the input window; it does not
  raise the model's input limit, and in sessions ICM does not manage it also moves the point at which
  native compaction triggers.
- **Do not set `compaction.auto` to `false`.** Sessions ICM does not manage, such as subagents you
  exclude, and sessions handed over when you switch ICM off, still use native compaction, including
  automatic compaction.

## 5. ICM's own settings (`icm.jsonc`)

ICM needs no settings to run. When no global settings file exists, it tries to write a minimal default
`icm.jsonc` at `$XDG_CONFIG_HOME/opencode/icm.jsonc` (by default `~/.config/opencode/icm.jsonc`); if it
cannot, for example in a read-only folder, it warns and runs on its defaults. It reads, in order, each
overriding the one before:

1. the global file above;
2. `$OPENCODE_CONFIG_DIR/icm.jsonc`, when that variable names a different folder;
3. the project's file, in the nearest `.opencode` folder, searching upward from the project folder.
   The search stops at the first `.opencode` folder it finds, even if that folder has no `icm.jsonc`.

A later file overrides only the settings it names, with three exceptions. A list, such as a protection
list or `disabledAgents`, replaces the earlier list rather than adding to it (`protectedFilePatterns`
is the one list that accumulates). A `modelModes` map replaces the earlier map as a whole. And when a
file sets `contextAwareness.mode`, each entry of `contextAwareness.thresholds` that the file omits
resets to that mode's default.
`snapshotRetention` and `dailyLogRetention` (how long ICM keeps its diagnostic snapshots and debug
logs) and `memoryLimits` (limits on two of ICM's in-memory stores) are read from the global file only,
because those resources are shared by every project. ICM reads its settings when it starts for a
project; restart OpenCode so every project picks up a change. A small example:

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/DefendTheDisabled/intelligent-context-management/main/icm.schema.json",
    "contextAwareness": {
        // This example sets no global "mode"; inherited settings and matching model or agent
        // settings still apply, and where none sets a mode ICM makes its built-in choice.
        // A global "cyclic", "optimize" or "compact" would turn that choice off; "auto" keeps it.
        "disabledAgents": ["my-subagent"],  // subagents that keep native compaction
        "modelModes": {
            "<provider>/<model-id>": "compact"  // a mode for one model
        }
    }
}
```

With no mode configured, ICM makes its built-in choice: `compact` for Claude 5.1 or later on the
`anthropic` and `amazon-bedrock` providers and for GPT-6.2 or later on `openai`, recognized by the
model ID sent to the provider when that is supplied (so an alias is covered when the ID it sends is a
covered model). For other models it chooses `optimize` for a model whose context window (not its
input window or usable capacity) is at least a configurable cutoff, `modeAutoThreshold`, 300,000
tokens by default, and `cyclic` otherwise. `"auto"` makes the same choice. Any other `mode` turns the built-in choice off for every
model without a rule or agent mode of its own
([Choosing a mode](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/modes.md#modes)).
A `modelModes` rule for the model in use outranks the agent's mode, `mode` and the built-in choice:
use one to keep a model out of `compact`, or to give `compact` to a route the built-in choice does not
cover, such as Claude on `google-vertex`. Its key is exact: a `provider/model` key, using the provider
and model IDs OpenCode uses for that model, is checked before a bare model ID, and neither matches a
later model released under a different ID; for such a route, add a rule for every ID that can serve
those requests: the IDs you select, the aliases you use, and any fallback model on that route. With no
matching rule, the agent's own mode applies if it has one, then `mode`; where none is set, or the
one found is `auto`, the built-in choice applies.
`compact` also needs stored notice delivery, the default. `acf models` lists the `provider/model` IDs
available where you run it, not which one will serve a request
([Per-agent and per-model settings](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/configuration.md#per-agent-and-per-model-settings)).
`disabledAgents` names subagents by the agent name defined in OpenCode's configuration; sessions run
by a listed subagent use native compaction, and a primary session with the same agent name is still
managed.

[`icm.schema.json`](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/icm.schema.json)
lists every key, and
[docs/configuration.md](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/configuration.md)
explains them.

**Diagnostics are off by default.** ICM writes no debug logs and no request snapshots unless you turn
them on. `"debug": true` writes a debug log per session; `"snapshots": "all"` saves a snapshot of every
model request ICM's sessions prepare, and `"management"` only those at management phases, assessment
checkpoints, overflow and accepted overflow batches. Both go under ICM's log folder (step 7). A
snapshot preserves the conversation, system prompt, tools and generation settings as OpenCode prepared
them for the model, including any sensitive text in them, such as file contents and tool output; some
other fields are reduced or omitted, and it is not a replayable request. Read
[Diagnostics are off by default](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/configuration.md#diagnostics-are-off-by-default)
before turning them on.

## 6. Restart and check

1. **Restart OpenCode's background service, not just its windows.** Closing or reopening a window
   leaves the old service, and the old ICM, running; acf-opencode's own documentation describes how
   to stop and start the service.
2. **Send a first message in a session**, new or existing, so that the model is called, then type
   **`/icm context`** in the chat. ICM takes a session on at its first model request after ICM has
   loaded. In a session ICM
   manages, `/icm context` answers with token usage by category, management savings and the protection
   in force; in a session it does not manage, such as an excluded subagent's, it does not answer. If
   ICM is inactive, the pop-up and message described below say why.
3. **Optionally run `!icm-cmd version`** in that session: OpenCode's `!` prefix runs a shell command
   from the chat. In a managed session it answers for the packet that session loaded, so it confirms
   which build the restarted service is running. It shows that packet's version, the commit that
   packet was built from, and its host pin: the acf-opencode commit recorded in that build's
   `c0-pin.json`, whose context interface the build was checked against. That is a record of the
   build, not a reading of the OpenCode you are running.

ICM can report itself **inactive in this Location** for two reasons. It logs the message when it loads,
and shows it as an "ICM inactive" pop-up in an attached terminal interface; the message says which:

- **It needs acf-opencode.** This OpenCode does not provide the context API this ICM was built for: it
  is stock OpenCode, or an acf-opencode release with a different API. Use the acf-opencode release
  named in the release notes for your ICM version (step 1).
- **Another context-management plugin is already registered as the owner.** That plugin stays the
  owner. Remove one of the two from your configuration.

## 7. Upgrade, roll back or uninstall

**Upgrade.** Fetch the new source, check out the new release, rebuild the packet, check it as in step
2 (recommended, as there), and copy it to a **new** folder with the commands in step 2, which name it
after the new build and refuse an existing folder. Change the plugin entry to the new folder and
restart OpenCode. Keep the previous folder. Do not rebuild or copy over the folder OpenCode is loading:
OpenCode reloads plugins when that folder changes, and could do so while it is half written.

**Roll back ICM.** Point the plugin entry back at the previous version's folder and restart.
Management that a session has already applied stays recorded: OpenCode keeps ICM's management records
with the session, and going back to earlier code does not undo them. Whether an earlier build can use
records a later one wrote is not guaranteed, and if it cannot, it may not present the same managed
context; so after rolling back, start fresh sessions, and resume existing ones only on a build that
can read their records.

**Roll back acf-opencode.** Do not run this ICM version on an acf-opencode older than v2.4.3-acf.1
(step 1): to go back to v2.2.5-acf.1, roll ICM back to 3.1.0 with it (above). Do not run ICM 3.x on an
acf-opencode older than v2.2.5-acf.1; there is no qualified procedure for going back to one. If you do,
start fresh sessions there. An older build may also send ICM's saved chat notes (receipts, `/icm`
output or warnings) to the model as ordinary messages.

**Switch ICM off, or uninstall it.** Choose the scope:

- **Everywhere:** remove ICM's plugin entry from every configuration that lists it, and any copy
  OpenCode loads from a plugin folder without an entry; or keep it installed and set
  `"enabled": false` in the global `icm.jsonc`. A later settings layer, the `$OPENCODE_CONFIG_DIR` file or
  a project's file, can set `enabled` again, so set it there too wherever one does.
- **One project:** add the removal directive `"-icm"` to the `plugins` list in that project's OpenCode
  configuration (`{ "plugins": ["-icm"] }` if it has none). It removes the plugin with ID `icm` in
  that project, whether listed in the global configuration or loaded from a plugin folder.
- **Selected subagents:** list them in `contextAwareness.disabledAgents`.

Then restart OpenCode. Each session ICM managed is handed to native compaction **at its next eligible
use** after ICM declines it or OpenCode confirms the deliberate removal: OpenCode saves in the session
one copy of the managed view, with ICM's edits, at a handover boundary; the original history stays;
and native compaction continues from there. A use that resumes an interrupted reply, or a handover
that cannot finish, leaves the session managed for that turn, so a resumed reply after the restart
does not show that the switch has happened; the handover is tried again at a later use. Turning ICM
back on returns sessions at their next use:
ICM takes each back from the session's latest boundary (that copy, or a later native compaction) with
a fresh management state, and no old staged queue or phase is restored.

A failing, reloading or missing installation that your configuration still lists is **not** an
uninstall: its sessions stay managed and the failure is reported. To leave ICM, remove its entry or set
`"enabled": false` deliberately
([Switching to compaction, and back](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#switching-to-compaction-and-back)
covers the edge cases).

**Switching to another context-management plugin** needs ICM's entry removed: a disabled ICM still
holds the project's one context-management plugin place. On an acf-opencode build with owner takeover,
the other plugin then takes each handed-over session over as a fresh start, and ICM does the same if you
switch back
([Switching to another context-management plugin](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#switching-to-another-context-management-plugin)).

After uninstalling, you can delete ICM's own files: its `icm.jsonc` files; an old packet folder, once
no configuration or plugin discovery can load it and no running OpenCode service still uses it; and its
log folder, `$XDG_DATA_HOME/opencode/log/icm` (by default `~/.local/share/opencode/log/icm`), after
stopping any OpenCode service that writes to it. ICM's management records stay in OpenCode's session
storage with the sessions they belong to.

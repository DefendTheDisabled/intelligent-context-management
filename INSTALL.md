# Installing ICM

This guide installs Intelligent Context Management (ICM) 3.x into OpenCode. The
[README](https://github.com/DefendTheDisabled/intelligent-context-management#readme) explains what ICM
does and every setting; this file covers getting it running, checking it, and taking it out again.

## 1. Get acf-opencode

ICM 3.x runs only on **acf-opencode**, a build of OpenCode 2.x with a context subsystem that upstream
OpenCode does not have. Install the acf-opencode release ICM requires,
[`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1) or a later
one ([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)), following its own
instructions.

On stock OpenCode 2.x, ICM reports itself inactive and installs no management tools or hooks. On an
acf-opencode build older than the required release, ICM can load but sends the text of its chat notes
(receipts, `/icm` output, warnings) to the model as ordinary messages; keep sessions that hold such
notes on the required release or later.

## 2. Get the ICM packet

ICM is installed from a *packet*: a self-contained folder, `packet/v2`, holding ICM's code, its runtime
dependencies and tokenizer data, and no OpenCode code. For now you build it from source. You need Git,
Node.js with npm, and Bun 1.4.2 or later for the build (the packet itself runs on Bun 1.3.14 or later).

```bash
git clone https://github.com/DefendTheDisabled/intelligent-context-management.git
cd intelligent-context-management
npm ci --ignore-scripts --legacy-peer-deps
npm run build              # compiles dist/, including the tokenizer assets the packet copies
bun scripts/v2/build.ts    # writes packet/v2 and its MANIFEST.json
```

Then check the packet against your acf-opencode clone (recommended). `ICM_HOST_REPO` names a clone of
acf-opencode that contains the commit in `c0-pin.json`:

```bash
ICM_HOST_REPO=/path/to/acf-opencode bun scripts/v2/verify-packet.ts
```

In PowerShell, set the variable on its own line first: `$env:ICM_HOST_REPO = "C:\path\to\acf-opencode"`,
then run `bun scripts/v2/verify-packet.ts`. The check runs no OpenCode and calls no model. It compares
every packet file with the manifest, confirms that the packet's only runtime import from OpenCode is
the context-subsystem module, and simulates a stock host (where ICM must report itself inactive) and an
acf-opencode host. It records its results in `packet/verification.json`, reads OpenCode's plugin package
from your clone with `git show`, and changes nothing there.

Install the packet folder, not the repository root: the root's `package.json` is not an installable
plugin.

## 3. Add the plugin entry

Edit your **global** OpenCode configuration (for example `~/.config/opencode/opencode.json`) and add the
packet folder to its `plugins` list, keeping the plugins already there:

```jsonc
// Global OpenCode configuration. OpenCode 2.x uses "plugins", not 1.x's "plugin".
{
    "plugins": [
        // ...any plugins you already have...
        "file:///absolute/path/to/intelligent-context-management/packet/v2"
    ]
}
```

On Windows the entry takes the form `"file:///C:/path/to/intelligent-context-management/packet/v2"`. A
plain absolute path to the folder also works. ICM takes no plugin options.

- **Global, not project.** A project-only installation hands sessions back and forth between ICM and
  native compaction as you move between projects. Keep the plugin's ID, `icm`, stable across upgrades.
- **Position.** ICM has no position requirement. When OpenCode reloads its plugins after a change, it
  restarts the plugin that changed and every plugin listed after it, so an entry placed before plugins
  you change often is restarted less often. Plugins that edit the conversation run in list order;
  ICM accounts for messages other plugins add wherever they appear.
- **One context-management plugin.** Installing ICM makes it the context-management owner. Only one
  owner can register for a project; a second plugin that tries is refused rather than displacing the
  first.

## 4. OpenCode's compaction settings

ICM replaces OpenCode's native compaction in the sessions it manages. Two settings in the same
OpenCode configuration still matter:

```jsonc
{
    "compaction": { "buffer": 20000 }
}
```

- **Set `compaction.buffer`.** ICM's thresholds are percentages of the usable capacity OpenCode reports
  for the model in use: the context window minus `compaction.buffer`, when a buffer is set and smaller
  than the window. With no buffer, OpenCode subtracts the larger of 15% and 16,000 tokens (15% for
  windows under 32,000 tokens). On a 1,000,000-token window, a buffer of 20,000 gives 980,000 usable
  tokens, against 850,000 without one.
- **Do not set `compaction.auto` to `false`.** Sessions ICM does not manage, such as subagents you
  exclude, and sessions handed over when you switch ICM off, still use native compaction, including
  automatic compaction.

## 5. ICM's own settings (`icm.jsonc`)

ICM needs no settings to run. When no global settings file exists, it writes a minimal default
`icm.jsonc` at `$XDG_CONFIG_HOME/opencode/icm.jsonc` (by default `~/.config/opencode/icm.jsonc`). It
reads, in order, each overriding the one before:

1. the global file above;
2. `$OPENCODE_CONFIG_DIR/icm.jsonc`, when that variable names a different folder;
3. the project's file, in the nearest `.opencode` folder, searching upward from the project folder.

`snapshotRetention`, `dailyLogRetention` and `memoryLimits` are read from the global file only. ICM
reads its settings when it starts for a project; restart OpenCode so every project picks up a change.
A small example:

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/DefendTheDisabled/intelligent-context-management/main/icm.schema.json",
    "contextAwareness": {
        "mode": "optimize",                 // "cyclic" (the default) | "optimize" | "compact" | "auto"
        "disabledAgents": ["my-subagent"]   // subagents that keep native compaction
    }
}
```

[`icm.schema.json`](icm.schema.json) lists every key; the README's
[Configuration](https://github.com/DefendTheDisabled/intelligent-context-management#configuration) section
explains them.

**Diagnostics are off by default.** ICM writes no debug logs and no request snapshots unless you set
`"debug": true` or `"snapshots"` (`"management"` or `"all"`). Request snapshots keep the conversation
exactly as OpenCode built it, including any sensitive text in it. See the README's
[Diagnostics](https://github.com/DefendTheDisabled/intelligent-context-management#diagnostics-are-off-by-default)
section before turning them on.

## 6. Restart and check

1. **Restart OpenCode, including its background service.** Closing OpenCode's windows does not stop
   the service.
2. **Send a first message in a session**, then run **`/icm context`**. It answers only in a session ICM
   manages, and ICM takes a session on at its first model request.
3. **Optionally run `!icm-cmd version`** in that session's `!` shell. It shows ICM's version, the commit
   the packet was built from, and the acf-opencode commit whose context API it is tested against.

If ICM says it is **inactive in this Location**, it did not find acf-opencode's context API: check the
acf-opencode version. If it says another context-management plugin is already registered, that plugin
stays the owner; remove one of them.

## 7. Upgrade, roll back or uninstall

**Upgrade.** Pull the new source, rebuild and recheck the packet (step 2), and restart OpenCode. Keep
the same plugin entry.

**Roll back ICM.** Build the packet from the earlier commit or release and restart. Management that a
session has already applied stays applied: going back to earlier code does not undo it. An earlier
build may not read records a later one wrote, so after rolling back, prefer fresh sessions.

**Roll back acf-opencode.** Do not run ICM on an acf-opencode older than the required release (step 1).
To go back to one anyway, continue only fresh sessions or sessions without ICM's chat notes.

**Switch ICM off, or uninstall it.** Choose the scope:

- **Everywhere:** remove ICM's plugin entry from every configuration that lists it, or keep it and set
  `"enabled": false` in the global `icm.jsonc` (and in any project `icm.jsonc` that overrides it).
- **One project:** add `{ "plugins": ["-icm"] }` to that project's OpenCode configuration.
- **Selected subagents:** list them in `contextAwareness.disabledAgents`.

Then restart OpenCode. Each session ICM managed is handed to native compaction **when it is next used**:
OpenCode writes one copy of the session's presented context, with ICM's edits, and native compaction
continues from there. Turning ICM back on returns sessions at their next use, with a fresh management
state.

A failing, reloading or missing installation that your configuration still lists is **not** an
uninstall: its sessions stay managed and the failure is reported. To leave ICM, remove its entry or set
`"enabled": false` deliberately.

After uninstalling, you can delete ICM's own files: its `icm.jsonc` files and its log folder,
`$XDG_CONFIG_HOME/opencode/logs/icm` (by default `~/.config/opencode/logs/icm`). The README's
[Switching to compaction, and back](https://github.com/DefendTheDisabled/intelligent-context-management#switching-to-compaction-and-back)
section has the details.

# Installing ICM

This guide installs Intelligent Context Management (ICM) 3.x into OpenCode. The
[README](https://github.com/DefendTheDisabled/intelligent-context-management#readme) explains what ICM
is and why it works the way it does, and the
[docs](https://github.com/DefendTheDisabled/intelligent-context-management/tree/main/docs) folder
covers every setting; this file covers getting it running, checking it, and taking it out again.

## 1. Get acf-opencode

ICM 3.x runs only on **acf-opencode**, a build of OpenCode v2 with a context subsystem that upstream
OpenCode does not have. Install acf-opencode
[`v2.2.5-acf.1`](https://github.com/DefendTheDisabled/acf-opencode/releases/tag/v2.2.5-acf.1) or later
([all releases](https://github.com/DefendTheDisabled/acf-opencode/releases)), following its own
instructions. ICM needs at least acf-opencode commit `07c901eb81`, which v2.2.5-acf.1 contains: do not
run it on an older build. The
[release notes](https://github.com/DefendTheDisabled/intelligent-context-management/releases) for the
ICM version you install name the acf-opencode release and the Bun version it was tested with. A later
acf-opencode release may work if it keeps the interfaces ICM relies on; if ICM reports that it needs
acf-opencode (step 6), use that tested pairing.

On stock OpenCode v2, ICM reports itself inactive and installs no management tools or hooks. ICM keeps
its receipts, `/icm` output and warnings in chat as notes the model does not see. An acf-opencode build
older than v2.2.5-acf.1 may lack those notes: ICM then shows new reports as pop-ups instead, but notes
already in a session reach the model as ordinary messages when that session continues. Keep sessions
that hold notes on the tested release, or on a newer build that still keeps those notes out of the
model's input.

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
the context-subsystem module, and simulates a stock host (where ICM must report itself inactive and leave no management
registrations active) and an acf-opencode host. It records its results in `packet/verification.json`, reads OpenCode's plugin package
from your clone with `git show`, and changes nothing there.

Then copy the packet to a new folder of its own, one folder per build, and install that copy. These
commands name the folder after ICM's version and the commit it was built from, and stop if the folder
already exists:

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

The packet runs from any folder it is copied to. Installing a copy matters: OpenCode watches an
installed plugin's folder and reloads plugins when it changes, while the build deletes and rewrites
`packet/v2`. Copying onto a folder that already exists could change the plugin OpenCode is running, or
put the packet inside it. A new folder per build keeps rebuilds away from the running plugin and leaves
the previous build in place to roll back to.

Install the packet, not the repository root: the root's `package.json` is not an installable plugin.
Although it names `dist/server.js`, the server needs files that only the packet's layout provides.

## 3. Add the plugin entry

Edit your **global** OpenCode configuration (for example `~/.config/opencode/opencode.json`) and add the
installed packet folder to its `plugins` list, keeping the plugins already there:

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
absolute path to the folder also works. ICM takes no plugin options.

- **Global, not project.** A project-only or auto-discovered installation hands sessions back and
  forth between ICM and native compaction as you move between projects. Keep the plugin's ID, `icm`, stable across upgrades.
- **Position.** ICM has no position requirement. When OpenCode reloads its plugins after a change, it
  restarts the plugin that changed and every plugin listed after it, so an entry placed before plugins
  you change often is restarted less often. Plugins that edit the conversation run in list order;
  ICM accounts for messages other plugins add wherever they appear.
- **One context-management plugin.** There is no owner-selector setting: installing ICM makes it the
  context-management owner. Only one owner can register in a *Location* (OpenCode v2's runtime for a
  project); a second plugin that tries is refused rather than displacing the first.

## 4. OpenCode's compaction settings

ICM replaces OpenCode's native compaction in the sessions it manages. Two settings in the same
OpenCode configuration still matter:

```jsonc
{
    "compaction": { "buffer": 20000 }
}
```

- **Set `compaction.buffer`.** ICM's thresholds are percentages of the usable capacity OpenCode reports
  for the model in use. OpenCode starts from the model's input window, which is its input limit or its
  context window, whichever is smaller (or whichever one is known), and subtracts `compaction.buffer`
  when a buffer is set and smaller than that window. With no buffer, it subtracts the larger of 15% and
  16,000 tokens (15% for windows under 32,000 tokens). On a 1,000,000-token input window, a buffer of
  20,000 gives 980,000 usable tokens, against 850,000 without one.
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

With no mode configured, ICM uses `cyclic`, and it never selects `compact` by itself. For Claude on a
route that enforces Anthropic's prefix check, we recommend setting `compact` under
`contextAwareness.modelModes`, with an exact `provider/model` key
([Choosing a mode](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/modes.md#modes)).

[`icm.schema.json`](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/icm.schema.json)
lists every key, and
[docs/configuration.md](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/configuration.md)
explains them.

**Diagnostics are off by default.** ICM writes no debug logs and no request snapshots unless you set
`"debug": true` or `"snapshots"` (`"management"` or `"all"`). Request snapshots keep the conversation
exactly as OpenCode built it, including any sensitive text in it. Read
[Diagnostics are off by default](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/configuration.md#diagnostics-are-off-by-default)
before turning them on.

## 6. Restart and check

1. **Restart OpenCode, including its background service.** Closing OpenCode's windows does not stop
   the service.
2. **Send a first message in a session**, then run **`/icm context`**. It answers only in a session ICM
   manages, and ICM takes a session on at its first model request.
3. **Optionally run `!icm-cmd version`** in that session's `!` shell. It shows the version of the
   packet whose command-line tool answered, the commit that packet was built from, and its host pin:
   the acf-opencode commit whose context API the build was made against. That is a record of the
   build, not a reading of the OpenCode you are running.

ICM can report itself **inactive in this Location** for two reasons, and the message says which:

- **It needs acf-opencode.** This OpenCode does not provide the context API this ICM was built for: it
  is stock OpenCode, or an acf-opencode release with a different API. Use the acf-opencode release
  named in the release notes for your ICM version (step 1).
- **Another context-management plugin is already registered as the owner.** That plugin stays the
  owner. Remove one of the two from your configuration.

## 7. Upgrade, roll back or uninstall

**Upgrade.** Pull the new source, rebuild and recheck the packet, and copy it to a **new** folder with
the commands in step 2, which name it after the new build and refuse an existing folder. Change the
plugin entry to the new folder and restart OpenCode. Keep the previous folder. Do not rebuild or copy over the folder OpenCode is
loading: OpenCode reloads plugins when that folder changes, and could do so while it is half
written.

**Roll back ICM.** Point the plugin entry back at the previous version's folder and restart. Management
that a session has already applied stays applied: going back to earlier code does not undo it. An
earlier build may not read records a later one wrote, so after rolling back, prefer fresh sessions.

**Roll back acf-opencode.** Do not run ICM on an acf-opencode older than v2.2.5-acf.1 (step 1).
To go back to one anyway, continue only fresh sessions or sessions without ICM's chat notes.

**Switch ICM off, or uninstall it.** Choose the scope:

- **Everywhere:** remove ICM's plugin entry from every configuration that lists it, or keep it and set
  `"enabled": false` in the global `icm.jsonc`. A later settings layer, the `$OPENCODE_CONFIG_DIR` file or
  a project's file, can set `enabled` again, so set it there too wherever one does.
- **One project:** add `{ "plugins": ["-icm"] }` to that project's OpenCode configuration.
- **Selected subagents:** list them in `contextAwareness.disabledAgents`.

Then restart OpenCode. Each session ICM managed is handed to native compaction **at a later use, normally
the next**: OpenCode writes one copy of the session's presented context, with ICM's edits, and native
compaction continues from there. A use that resumes an interrupted reply, or a handover that cannot
finish, leaves the session managed for that turn; the handover is tried again at a later use. Turning
ICM back on returns sessions at their next use, with a fresh management state.

A failing, reloading or missing installation that your configuration still lists is **not** an
uninstall: its sessions stay managed and the failure is reported. To leave ICM, remove its entry or set
`"enabled": false` deliberately.

After uninstalling, you can delete ICM's own files: its `icm.jsonc` files and its log folder,
`$XDG_CONFIG_HOME/opencode/logs/icm` (by default `~/.config/opencode/logs/icm`).
[Switching to compaction, and back](https://github.com/DefendTheDisabled/intelligent-context-management/blob/main/docs/acf-opencode.md#switching-to-compaction-and-back)
has the details.

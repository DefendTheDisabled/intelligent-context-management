# Intelligent Context Management (ICM)

Edited by: Partner-Opus 2026-11-20T10:05-06:00 - CP-ctx-088 code review R3-S2: feature-off retry wording separates retried deferrals from refused writes; growth is estimated against counted forms; `opencode reload` named beside a service restart
Edited by: Partner-Opus 2026-11-19T08:39-06:00 - Installation note: from CP-ctx-087 C13 the minimum Core is acf-main-v2 `07c901eb81` (errored-tool labels), worded to the row Core selects.
Edited by: Partner-Opus 2026-11-18T17:34-06:00 - CP-ctx-085: diagnostics are off by default (new *Diagnostics are off by default* section, revised after code review: shared-folder capture, Location adoption, stopping the service before deletion, when maintenance can still write; *Log retention* opening and default configuration follow); status banners say ICM 3.x is in daily use and unpublished.

Edited by: Partner-Opus 2026-11-12T05:16-06:00 - notices: with acf-main-v2 CP-ocp-108 (`47f0f0eaa9`) or later, Core refuses request-only content on every model unless the user opts a model in; nothing to set. Docs only.

Edited by: Partner-Opus 2026-11-09T01:18-06:00 — ICM 3.x M3f: requirements and the optional-capability table, building and installing the packet, the v1 converter (with M3e's imported receipts), restart on switch-off, and the 3.x modes, thresholds, tools, commands, owner hooks and v2 log-maintenance reporting; retired the earlier line's performance-plus-cache modes, activation/nudge/performance-cap thresholds, manageable-items list and DCP always-on recipe.

Edited by: Partner-GPT 2026-11-04T17:44-06:00 — ICM 3.x Part 2: explicit global installation, handover/return, per-project removal and inactive reporting; remove obsolete compaction-survival and warning claims; no deployment claim.

Edited by: Partner-GPT 2026-10-25T19:33-05:00 — CP-ctx-078 revision 3 candidate: scope the guidance promise to staging tools, disclose execute-only denial, and include later config hooks. No deployment or unrelated README refresh.
Edited by: Partner-GPT 2026-10-25T13:04-05:00 — CP-ctx-075 revision 3 candidate: document the per-agent guidance limit alongside registration-only permissions and normalized host writes; no production adoption or unrelated README refresh.
Edited by: Partner-GPT 2026-10-25T01:08-05:00 — CP-ctx-073 candidate: remove only compact's obsolete no-hard-floor distinction; no production adoption or unrelated README refresh.

Edited by: Partner-GPT 2026-10-19T17:41-05:00 — CP-ctx-072 audit C-2: logging recreates deleted folders with owner-only modes, including any missing ancestors.

Edited by: Principal-Opus 2026-10-13T22:51-05:00 — CP-ctx-070: optimize also prepares the whole working model when it manages.
Edited by: Partner-GPT 2026-10-12T20:20-05:00 — CP-ctx-065 canonical documentation: serving-mode selection, compact/stored notices, reset-result carrier, notice accounting and Claude class counting. Unrelated pre-v2 sections remain historical pending their scoped refresh.

**Measurement scope:** the 636-file / 11.0 MB packed / 16.9 MB unpacked package cost below is the
CP-ctx-058 measurement, not a package-size rerun after CP065. CP065 changed no package/lock or
vocabulary asset; its current source/dist file counts are not that earlier package measurement.

Edited by: Partner-GPT 2026-09-05T23:20-05:00 — document unreleased CP-ctx-053 exact-Opus ordinary body accounting
Edited by: Principal-GPT 2026-09-06T02:47-05:00 — distinguish local estimates from duration guarantees and state the legacy projection-base contract
Edited by: Partner-Opus 2026-09-17T23:09-05:00 — CP-ctx-058 L9: replace the Opus-only/unchanged-overflow/twin description with the as-built model coverage, notice and fallback semantics, transition limits, Bun requirement and measured cost
Edited by: Associate-Opus 2026-09-18T06:15-05:00 — CP-ctx-058 L9-U: model coverage reflects the withdrawn Phase-B tokenizers (five routes now take the general-purpose estimate), measured package cost, compact WASM core planned
Edited by: Partner-Opus 2026-09-18T14:53:38-05:00 — CP-ctx-058 L10a: the user withdrew the one-shot "token counts are approximate" notice as unactionable; replace its paragraph with where the basis is actually recorded (debug log) and drop the two trailing "says so once per session" clauses that depended on it
Edited by: Partner-Opus 2026-09-18T16:49:06-05:00 — CP-ctx-058 L10c: the user struck the agent-facing `basis:` line in `<context-topology>` on the same reasoning ("That also should be removed"), so the sentence above calling it unaffected is corrected and the debug log is now stated as the only place the counter is named
Edited by: Partner-Opus 2026-09-19T19:11:48-05:00 — CP-ctx-058 B-L5: the coverage table restated for THIS branch at `45e7fb7` (five open-weight routes now exact on measured hosted parity; Fable and the GPT routes are NOT promoted here and the note says so rather than borrowing the combined build's state), the route-level/position-fitness bounds stated, the two deliberately-unpromoted routes explained, and the cost paragraph corrected — four vocabularies DO ship on this branch, so the "no model vocabulary ships inside it" claim and its 594-file figure were both false here
Edited by: Partner-Opus 2026-09-20T02:06-05:00 — CP-ctx-058 Phase-B MERGE: ONE coverage table for the merged line (eleven exact routes — Opus 5, Sonnet 5 and Fable 5.1 at the model level, `gpt-6-astra` and `gpt-5.6-sol` at the route level, and the six Phase-B routes; `gpt-5.6-terra` alone on the class policy; `gemini-3.1-pro` the only unregistered roster route). B-L5's "state of *this branch*" caveat is DELETED rather than merged — it became false the moment both sides' promotions entered one table. The tool-result half of the position bound is restated as B-L6d measured it (three roster routes clean on the raw body, Gemini 3.8 CR-stripping) instead of as unmeasured

> **Status: ICM 3.x for OpenCode 2.x - in daily use on the ACF fork since November 13, 2026; not yet published.** Requirements, installation, switching ICM off and on, resuming v1 sessions, modes, thresholds, tools, commands and log maintenance describe ICM 3.x on OpenCode built from `acf-main-v2`. The token-counting and mode-compact sections describe policy ICM 3.x keeps from the earlier line and still cite that line's sources. This is not yet a release manual.

A conservation-first context management plugin for [OpenCode](https://github.com/anomalyco/opencode). Forked from [Dynamic Context Pruning (DCP) v2.0.0](https://github.com/Tarquinen/opencode-dynamic-context-pruning), redesigned with a fundamentally different philosophy: context is cognitive architecture, not debt.

## What ICM Does

ICM gives the model tools and guidance to manage its own context intelligently, defaulting to
retention rather than treating accumulation as debt. Optimize offers assessment checkpoints and,
whenever it manages, prepares the whole working model and applies one warranted plan; cyclic
defaults to capacity-driven phases; and compact prepares the whole working model in one deliberate
renewal with selective tools. Capacity management and autonomous overflow protection remain
shared. Management is not universally gated on a percentage: compact permits deliberate work-phase
manual entry, and every mode keeps explicit phase-gated tools.

The model's context window is its working mind. What it holds — and how it interrelates — shapes what it can reason about, connect, and discover. Premature pruning destroys information density that the model needs to make good decisions about what to keep and what to release. ICM is designed so that when management does occur, it happens with maximum information available — producing better decisions about what matters.

### Model-specific token counting (on this branch; not yet released)

ICM counts your context locally to decide what is worth managing. By default it estimates with a general-purpose counter. Where a model's real tokenizer is available and has been checked against that model's own reference counts, ICM uses that instead, so its estimate matches how the provider will actually count. Provider usage stays authoritative either way — this changes ICM's local estimate, not your bill.

**How a model is treated.** Every route is one of three things:

| Treatment | What it means | Routes |
|---|---|---|
| **Exact** | The model's own tokenizer, checked against that model's own reference counts | `anthropic/opus-5`, `anthropic/sonnet-5`, `anthropic/fable-5-1`; `openai/gpt-6-astra`, `openai/gpt-5.6-sol`; `opencode/kimi-k3`, `opencode-go/glm-5.3`, `opencode-go/glm-5.3-flash`, `opencode-go/deepseek-v4-pro`, `opencode-go/deepseek-v4.1-flash`, `google/antigravity-gemini-3.8-flash-high` |
| **Class proxy** | A conformed tokenizer for the model's *class*, not confirmed against the hosted route itself | `openai/gpt-5.6-terra` (o200k); corroborated Claude 5-or-later identities without an overriding exact registration or explicit decline (CP-ctx-065) |
| **Fallback** | No admitted counter association, so ICM uses its general-purpose estimate | `google/antigravity-gemini-3.1-pro`; other routes without exact/proxy admission |

A class proxy is deliberately not called exact. Each counter is conformed offline against official reference counts, but nothing has yet confirmed that the hosted route serves that same tokenizer — so ICM reports what it has established rather than what it hopes.

**Two kinds of evidence sit in that Exact row, and they are not interchangeable.** `anthropic/opus-5`, `anthropic/sonnet-5` and `anthropic/fable-5-1` are qualified at the **model** level, against each model's own published reference counts. The other eight are qualified at the **route** level — the six open-weight routes below, plus `openai/gpt-6-astra` and `openai/gpt-5.6-sol`, each measured against the endpoint it actually answers on. `openai/gpt-5.6-terra` was never measured and is deliberately left on the class policy: promotion is route-specific, and a tested sibling must not carry an untested one with it.

**How the six open-weight routes became exact.** Offline conformance establishes that a counting *rule* is right; it can never establish that a *host* serves that tokenizer. Each of those routes was therefore measured against its own live endpoint, with every prediction committed before the first request and re-derived afterwards by a verifier that pins no verdict. Rows were chosen to discriminate: each was scored against rival tokenizers, and two classes were refused outright — a row no rival disagrees with, and a row predicting a zero delta.

Five were measured by **usage-differencing**: paired same-topology requests against a fixed one-byte control, which subtracts the request's fixed overhead away. `opencode-go/glm-5.3-flash` could not be, and the reason is worth stating because it is a property of the gateway rather than of the tokenizer: its request overhead **drifts** — roughly 2 tokens per hour, measured across four phases — so the "fixed" control is not fixed, and a differencing instrument built on it is invalid. That route was instead qualified on a **frame-consistency** rule: for each candidate tokenizer, subtract its own count of the body from the provider's reported total and ask whether the remainder is *stable*. The true tokenizer leaves a stable remainder even while the overhead drifts, because the drift lives in the remainder and cancels; a wrong one scatters. The target's remainder took two adjacent values across thirteen requests; the nearest rival's spread was thirty times wider.

**What "exact" claims here, and what it does not.** These are **route-level** qualifications. No provider in this group discloses which backend answered — the persisted response carries no field naming one — so `exact` means *this route was measured and serves this encoding*, not a claim about a model identity the gateway never disclosed. The lanes measured text in the **final user message**, and every row was deliberately position-insensitive, so the encoding identity does not depend on the position; text in any other position remains an untested extrapolation from that identity.

**Tool-result position, measured rather than argued.** The four routes a roster agent actually runs were then measured in **tool-result** position, because that is where a context-management plugin does most of its counting. Three — `opencode/kimi-k3`, `opencode-go/deepseek-v4.1-flash` and `opencode-go/glm-5.3-flash` — pass the body through unchanged, and their position bound is retired. The fourth does not: **the Antigravity transport strips carriage returns from tool-result bodies**, so on `google/antigravity-gemini-3.8-flash-high` ICM over-counts a CRLF-bearing tool output by one token per carriage return (`known-limitation: google-antigravity-gemini-3-8-flash-high-tool-result-cr-stripped`). That error is conservative where it matters — it makes ICM enter overflow protection slightly early — and optimistic where it does not, over-crediting the tokens a removal frees. The two base `opencode-go` routes are not run by any roster agent and keep the bound whole. For Claude the same question **is** answered, and the answer is a null result worth stating: in tool-result position the whitespace run is interior to the provider's own rendering, so Opus 5 and Sonnet 5 return identical counts and the position does not discriminate family at all (`known-limitation: tool-result-position-not-discriminating`).

**One route is deliberately left on the fallback rather than inherited into.** `google/antigravity-gemini-3.1-pro` — the Gemma-4 profile ships and is conformant, but 3.1 is not the route in use and was never worth separate qualification; the mapping evidence that exists covers 3.1, while the measurement that exists covers 3.8. A conformant profile sitting in the package is not a qualification, and nothing routes to it.

**Two routes now share one table, and one field keeps them honest.** `glm-5.3` and `glm-5.3-flash` bind the same packed table — their published tokenizers are byte-identical — as do the two DeepSeek routes. So neither the table nor the binding distinguishes a route that was actually measured from one that merely resembles a route that was. What distinguishes them is that each registration cites *its own* evidence file, from its own lane. That is deliberate: sharing a table is an engineering economy, and it must not quietly become a claim about a host nobody tested.

**Where this is recorded.** Which counter a session actually used is written to the debug log, not announced to you: `ordinaryBodyProfileId` on each `Context usage updated` entry, alongside the registry's own selection and preparation-failure warnings. An earlier build on this branch also raised a one-off "token counts are approximate" message in the conversation; it was withdrawn on 2026-09-18 because it told a reader nothing they could act on. A `basis:` line inside the agent-facing `<context-topology>` block named the same thing to the agent, and was withdrawn the same day on the same reasoning — so the debug log is now the only place the counter is named.

**Adding a model.** `testing/model-tokenizers/cp-ctx-058/README.md` is the procedure for qualifying a route. An unlisted identity can take an admitted class policy or the declared fallback; neither is exact qualification. CP065's `claude-generation-class-modern` requires Claude reported-API-model corroboration and a recognizable Claude family/major ≥5: Sonnet uses the Sonnet rule, other lines the Opus rule as a generic proxy. A gateway echo or known decline cannot inherit qualification. The debug log records the selected profile. This counting rule is separate from compact's exact-key mode/default-refusal rules below (`lib/accounting/model-registrations.ts`, `registry.ts`).

**Limits worth knowing.**

- **A held count keeps its counter.** When a session is already carrying an estimate, it keeps the counter that produced it until a fresh usable provider measurement replaces it — including across a model switch. Mixing two arithmetics inside one calculation is worse than carrying a slightly stale one.
- **Overflow follows the same rule.** A route with a qualified profile is projected in that profile's own arithmetic with no correction factor; `anthropicTokenFactor` reaches only an unqualified Claude route.
- **Bun is the runtime that matters.** OpenCode launches ICM under Bun, not Node. Every backend is verified on Node, Windows Bun and Linux Bun, and all three produce byte-identical counts — but a change to asset loading must be re-checked on Bun specifically, because a Node-only test pass has already missed a Bun-only failure once.

**What it costs.** The package is 11.0 MB packed / 16.9 MB unpacked across 636 files. **Four model vocabularies do ship inside it**, as compact packed tables rather than as vendored JSON: Gemma-4 4,129,242 B, GLM-5.3 2,479,706 B, Kimi K3 1,006,732 B and DeepSeek V4 Pro 984,733 B, read by **one shared 934,801-byte WebAssembly engine** that carries three counting-rule families. A table's rule, not a policy, decides how much upstream text it holds: Gemma-4 and DeepSeek carry token ids and merge ranks only, GLM carries an 893-surface reduction, and Kimi carries its entire 163,584-surface vocabulary because tiktoken keys ranks by byte string and offers no reduced form.

This is the second attempt, and the contrast is the point. An earlier build vendored the same four vocabularies as JSON and was withdrawn before release on resident memory — roughly 0.8 GiB on Node and 1.3 GiB on Bun with all four loaded, the size of an OpenCode instance, with nothing evicting them for the life of the process. Nothing was wrong with the counting rules, so their offline conformance was kept as this core's acceptance oracle. **All four now cost 24.56 MiB resident together**, against a 29 MiB ceiling, byte-identical on Node and Bun because the engine owns its own allocator.

**One cost is transient rather than resident, and it is worth knowing before you see it.** Counting a large body allocates a working set proportional to that body, and Gemma-4's rule is the expensive one — its normalizer removes every space before the splitter can find one, so a whole conversation is a single BPE word and the workspace reaches about 43× the input, or ~102 MiB on a 2.35 MB join. It **returns**: above steady + 4 MiB the next count re-binds into a fresh instance, measured as non-accumulating on all three runtimes. For scale, the general-purpose OpenAI counter spends 45 MiB peak and retains 30 MiB after a forced collection on that same body, so this is a difference of degree in a cost that was always there.

Redistributing two of those vocabularies is a licensing decision, not an engineering one: Kimi K3's and GLM-5.3's licences are non-OSI, and their terms — together with every pinned revision and hash — are recorded in `lib/accounting/licenses/NOTICES.md`. It is open for the release owner as CP-ctx-058 DD-4. Full figures and method: CP-ctx-058 §8 and §10.1.

## How ICM Differs from DCP

ICM shares DCP's tools but replaces its automatic strategies with deliberate, in-phase management — redesigning when and why management occurs.

| Aspect | DCP | ICM |
|--------|-----|-----|
| **Default posture** | Active management from early in session | Work undisturbed until a checkpoint or the capacity threshold |
| **Philosophy** | Context as overhead to minimize | Context as cognitive architecture to refine |
| **Management triggers** | Nudge counter (fires frequently) | Management phases: capacity, assessment checkpoints, or the agent's own choice |
| **Reminders** | Nudge every ~10 tool calls | No nudges; checkpoints after a set amount of accumulated work (optimize, compact) |
| **System prompt** | Present when active | Present from turn 1 and fixed for the mode, so it stays in the cacheable prefix |
| **Cache awareness** | Not designed for cache economics | Optimized for Anthropic prompt cache (cache.read is free on MAX) |
| **Mode system** | Single behavior | Selectable modes that differ in when management opens |
| **Management style** | Prescriptive (mandatory triggers) | Judgment-based (no mandatory triggers or schedules) |

## Requirements

ICM 3.x runs only on OpenCode built from the ACF fork's `acf-main-v2` branch, which adds the context subsystem ICM is built on (CP-ocp-097: context API major 1, with Part 2 ownership and handover). Stock OpenCode 2.x does not have it; there ICM reports itself inactive and does nothing else (see *Inactive reports*). These OpenCode changes are not in upstream OpenCode. When ICM 3.x is published, this section will link the upstream pull requests submitted for them and the patch set.

Some features need a further OpenCode change. Without one, the rest of ICM still works:

| Capability | Needs | Without it |
|---|---|---|
| Instruction refresh (`refreshInstructions` on `execute-management`) | OpenCode acf-main-v2 at or after `42a5a07612` (CP-ocp-094 `session.refreshInstructions`) | Without this OpenCode patch, instruction changes keep arriving as separate updates and agents cannot consolidate them. |
| Management receipts, `/icm` output and ICM's warnings kept in chat | OpenCode acf-main-v2 at or after `d449f7bcef` (CP-ocp-097 Q-AT `session.note`, user-only notes) | They appear as toasts and dialogs, and ICM says once per activation: "This OpenCode build cannot keep ICM receipts in chat, so they appear as toasts and dialogs. Update OpenCode to keep them in chat." |
| Resuming a v1 session (`/icm import`) | OpenCode's own v1 session importer, which brings the session into OpenCode 2.x first, and, to keep v1's receipts in chat, an importer with CP-ocp-106; the pair is not yet qualified on a real host | Start a fresh session. |

**A session that holds notes needs an OpenCode that understands them.** Notes are ICM's receipts, `/icm` output and warnings, and v1 receipts brought in by the importer. An OpenCode build from before `d449f7bcef` still opens such a session, but sends the notes' text to the model as ordinary messages, and nothing stops it. To go back to an older OpenCode, start fresh sessions there, or continue only sessions that hold no notes.

**Bun.** OpenCode runs ICM under Bun. The packet loads and passes its checks under Bun 1.3.14. Building it needs Bun 1.4.2 or later, because Bun 1.3.14's parser rejects TypeScript syntax ICM's source uses; `scripts/v2/build.ts` stops with a message naming both versions.

## Installation

> **ICM 3.x requires an OpenCode build carrying CP-ocp-097 Part 2**: global context ownership, handover/return and the floor window, with context API **major 1**. The package's `>=2.2.5` engine floor alone does not establish that these pre-publication changes are present; `INSTALL.md` §0 names the minimum Core. From CP-ctx-087 C13 that minimum is acf-main-v2 `07c901eb81` (when Core selects a local failed tool for an assistant row's `msgNNNN` label, the label goes in its error text, CP-ocp-097 17.44): ICM accounts for those labels and must not run on an older build. The package is not yet published.

Install with an **explicit entry in OpenCode's global configuration**, not only a project configuration or an auto-discovered plugin folder. For a published package, the entry will be:

```jsonc
// GLOBAL opencode.jsonc — OpenCode 2.x uses "plugins", not v1's "plugin"
{
    "plugins": ["@defendthedisabled/intelligent-context-management"]
}
```

The explicit global entry avoids handing sessions back and forth as projects change. Keep the plugin's declared ID, `icm`, stable across upgrades. There is **no context-owner selector setting**: installing and registering ICM makes it the context-management owner. Only one owner can register in a Location; a different plugin cannot displace the first one.

### Building and installing the packet

Until ICM 3.x is published, install the **packet**: a self-contained build of ICM 3.x in `packet/v2`. It carries ICM's runtime dependencies and tokenizer assets, and no OpenCode code.

```bash
cd intelligent-context-management
npm ci --ignore-scripts --legacy-peer-deps
npm run build                  # compiles dist/, including the tokenizer assets the packet copies
bun scripts/v2/build.ts        # Bun 1.4.2 or later; writes packet/v2 and its MANIFEST.json
ICM_HOST_REPO=/path/to/opencode bun scripts/v2/verify-packet.ts
```

`verify-packet.ts` checks every file against the manifest, confirms that the packet's only runtime import from OpenCode is the context-subsystem module, and loads the packet twice: on a stock host, where it must report itself inactive and register nothing, and on a packed ACF host. It records the results in `packet/verification.json`. `ICM_HOST_REPO` names an OpenCode checkout that contains the Core commit in `c0-pin.json`; the script reads OpenCode's plugin package from it with `git show` and changes nothing there.

Then name the packet directory in the global configuration:

```jsonc
// GLOBAL opencode.jsonc
{
    "plugins": ["file:///absolute/path/to/intelligent-context-management/packet/v2"]
}
```

The packet has no `package.json`; OpenCode loads such a local plugin directory through its conventional `server.js`, `tui.js` and `rpc.js` files. After a source change, rebuild and reverify the packet, then restart OpenCode.

`INSTALL.md`, which the packet carries, is the installer's guide: the entry and its position, the minimum OpenCode build, where settings live, which OpenCode settings to keep, shells and IPC, switch-day conversion and rollback. `bun scripts/v2/external-manifest.ts seal packet/v2 <manifest>` writes the per-file SHA-256 external manifest, and the packet's own `external-manifest.ts verify <manifest> <packet>` checks a copy against it.

### Context management replaces native compaction

For sessions ICM accepts, OpenCode's automatic, overflow and manual **native compaction are disabled by Core**. ICM's own management phases and autonomous transport floor govern those sessions. Do **not** carry v1's `compaction.auto: false` requirement into an ICM 3.x installation: leave native compaction available for sessions ICM declines or hands over. ICM's `compact` management mode is not native compaction.

`/compact` remains listed and dispatchable, so entering it never becomes an accidental model prompt. In a managed session it answers:

> /compact is disabled while a context-management plugin is active.

An excluded subagent is a deliberate exception: it uses native compaction. Excluding an already-enrolled subagent hands it over; removing the exclusion returns it to ICM at the next registration and use. A primary agent with the same excluded name is still managed, and a missing agent name alone does not decline a session.

### Switching to compaction, and returning to ICM

Choose the scope you intend:

- **Everywhere:** remove ICM's explicit global plugin entry and any other requested installation of ICM; or keep it installed and set `"enabled": false` in the effective `icm.jsonc`. The disabled plugin registers a minimal declining owner, with no labels, management tools, IPC, shell environment or context-runtime import.
- **One project:** add a removal directive to that project's OpenCode 2.x configuration:

  ```jsonc
  { "plugins": ["-icm"] }
  ```

  `"-*"` removes all plugins in that project, not just ICM. ICM is not loaded there; Core treats the explicit removal as deliberate and hands its sessions over. Remove the directive to enable ICM there again.
- **Selected subagents:** use ICM's existing agent-exclusion configuration rather than a per-session release command. Release and re-enroll commands no longer exist.

These are configuration changes, so restart OpenCode after making them. The switch then takes effect **when each session is next used**, not as an immediate rewrite of every saved session. Core writes one materialized local, model-neutral presentation after a marked handover boundary, then native compaction continues from it. The copy keeps presented text and edits; it is not a promise of identical next-provider bytes, native checkpoint reuse or signed-reasoning continuity. A handover costs one copied presented window of rows. Native compaction may subsequently summarize that window.

When ICM is enabled and registered again, accepting the session returns management from the latest boundary. Core retains its historical records, owner state and label template; ICM starts a fresh transient management lifetime rather than restoring an old staged queue or phase. The next enrollment advances its revision. A session that compacted natively before ICM's first registration is also enrollable; that checkpoint is a pre-enrollment boundary, not compaction running under ICM.

**Removing is not failing.** An upgrade, reload, setup failure, incompatible API or temporarily missing explicit installation does not prove uninstall. Deleting a listed local folder without removing its entry therefore leaves its sessions managed and reports the failure; repair the installation or remove its entry deliberately. An auto-discovered folder has no such explicit intent signal, which is another reason to use the global entry. For a source Core cannot identify, such as a Git URL, removal cannot prove uninstall; use `enabled:false` while ICM can still load. After a crash mid-stream, the first `/compact` can show the disabled line once while the resumed attempt finishes; a subsequent step can perform the owed handover.

### Inactive reports

Without the supported context API, ICM reports that it needs the Part 2 context subsystem and is **inactive in this Location**. An ownership conflict instead reports that another context-management plugin is already registered; that first owner stays in place. An inactive or failing ICM is not an uninstall signal and must not silently switch an already-managed session to raw native history. Core's status explains the absent, incompatible or failing owner; repair or deliberately disable/remove the installation to choose compaction.

### Resuming v1 sessions

An unfinished session from a recent ICM 2.x build (OpenCode v1) can continue under ICM 3.x with its management intact. What is tested is ICM's state format 7 as written by the builds from October 3, 2026 (12:40 CDT, CP-ctx-068) to November 8. An older state file still converts, best effort, through v1's own loader, and the report labels it so.

**Convert before ICM writes to the session.** Run the import in the imported session before sending anything there. Once ICM has written its own state to a session, `/icm import` refuses it, and nothing clears that state for a retry; continue that work in a fresh session.

1. Bring the session into OpenCode 2.x with OpenCode's own v1 importer.
2. Extract ICM's v1 state into a packet:

   ```bash
   bun run scripts/v2/v1-import-extract.ts --session <id> [--db <v1 opencode.db>] [--sidecar <v1 ICM state file>] [--out <packet path>]
   ```

   It opens the v1 database and ICM's state file read-only, and never overwrites an existing packet.
3. In that session, run `/icm import`. This dry run reports what would convert and every numbered loss, and changes nothing. Then `/icm import --apply` converts the session.

Both commands default to `<XDG data home>/opencode/storage/plugin/icm/v1-import/<session>.json`. If OpenCode 2.x runs with a different data home from the one the extractor used, pass the packet path to `/icm import`.

v1's management receipts come across as user-only notes when OpenCode's importer has CP-ocp-106: their original text stays in chat, without a message number, and the model never sees them. Every other message keeps its v1 number. An importer without CP-ocp-106 turns each receipt into an empty user message that the model sees.

A session with no ICM state file imports its message labels only, so `msgNNNN` references keep their v1 numbering. The report numbers each loss: for example, a Task callback region that cannot be re-identified shows its raw text again, and a token anchor that does not revalidate starts accounting afresh. Read them before applying; `--apply` accepts them for that session. A refused import leaves the session unconverted and names its cause; for example, `receipt-anchor` means v1 anchored a block or an output at a receipt, which a note cannot hold (no current v1 build does that). The converter has not yet been qualified against a real OpenCode 2.x host, together with OpenCode's importer.

### Linux

The package declares `icm-cmd` as its command and sets `engines.opencode` to `>=2.2.5`;
the Part 2 requirement above and native platform qualification still apply. The launcher selects Bun mode for its own CLI run, whether
OpenCode runs from Bun source or as a compiled executable. No global `BUN_BE_BUN` setting or manual
launcher setup is needed. For a local `file:` installation on POSIX, keep `:` out of the install
pathname so the CLI's directory remains one `PATH` entry.

Linux logs stay under `$XDG_CONFIG_HOME/opencode/logs/icm` (default
`~/.config/opencode/logs/icm`); they have not moved to `XDG_STATE_HOME`. ICM 3.x presentation
records and owner state belong to Core's context subsystem, not the v1 plugin's JSON sidecar.
The log-root and permission rules are described under **Log retention and `icm-cmd log-sweep`**.

If the default `icm.jsonc` template cannot be created, ICM prints one `[ICM]` warning naming its
path and the error code, then continues with built-in defaults and any configDir/project settings.
A read-only global config directory therefore does not require a pre-existing template. Existing
config files still receive normal parsing and validation; this fallback applies only to creation
of the optional template.

### For Development / Local Testing

Build and verify the packet as described under *Building and installing the packet*, and point the **global** entry at your checkout's `packet/v2` once paired-Core qualification and deployment are authorized. After a source change, rebuild and reverify it, then restart OpenCode.

The checkout root is not an installable ICM 3.x plugin, although its `package.json` names `dist/server.js`. The server finds `icm-cmd` and its shim beside itself (`./cli.js`, `./bin/`), which only the packet's flat layout provides, and only the packet build marks the CLI as the OpenCode 2.x client.

## Modes of Management

A mode decides when ICM opens a management phase. It does not change the tools or what they do, and capacity management and the overflow floor work the same way in every mode.

```jsonc
// icm.jsonc
{ "contextAwareness": { "mode": "optimize" } }
```

| Mode | When management opens | Assessment checkpoints |
|---|---|---|
| `cyclic` (default) | When context reaches the management-phase threshold (90% of usable capacity by default). The agent works undisturbed until then, manages in one phase, and returns to work. | Off (`accumulationInterval.cyclic: 0`) |
| `optimize` | At the agent's own choice after an assessment checkpoint, and at the management-phase threshold. When it manages, it prepares its whole working model and applies one plan. | Every 150,000 tokens of accumulated work (`accumulationInterval.optimize`) |
| `compact` | At a checkpoint, at its own threshold (`compactThreshold`, the management percentage by default), or when the agent enters management during work. It renews the whole working context in one deliberate pass with the same selective tools. | Every 250,000 tokens (`accumulationInterval.compact`); `0` turns checkpoints off but not manual entry |
| `auto` | `optimize` for models whose context limit is at least `modeAutoThreshold` (300,000 tokens), otherwise `cyclic` | As the chosen mode |

A checkpoint is a short assessment inside work, not a management phase: the agent decides whether its context needs management, and continuing to work is a valid answer. An agent can also open management itself with `icm-cmd init-management`: in compact at any time during work; in the other modes once ICM has activated (after a checkpoint, a capacity phase or an overflow event), at most once per checkpoint interval. Compact requires effective host refusal of request-only notices; see *Mode-compact and stored notices*. Per-agent and per-model rules are under *Per-agent context-awareness overrides*.

The earlier line's names are still accepted, each with a warning, and all run as `cyclic`: `performance-plus-cache`, `max-coding-performance`, `max-task-performance` and `active`.

## Thresholds and phases

Thresholds are percentages of **usable capacity**, the context ceiling OpenCode reports for the serving model.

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

Management tools work only during a management phase. A phase opened by capacity stays open while context is at or above the threshold. Below it, a phase closes when the agent executes its staged queue, and can close when its turn ends. Executing an empty queue closes the phase only in compact; in the other modes it reports that there is nothing to execute. A queue still staged at that point is discarded, not applied.

**Overflow protection** is separate from all of these. If the next request would exceed the model's input limit, ICM applies any staged queue first, then withholds recent recoverable tool output until the request fits. It replaces each withheld output with a short notice; the original stays in session storage. It ranks outputs by how safely they can be recovered, never by their content, and it can withhold output that is otherwise protected. `contextAwareness.overflowProtection` configures it.

`icm-cmd context-status` reports the current phase, the context figure and the distance to the next checkpoint.

## Tools

ICM gives the agent four tools, usable only during a management phase. The agent decides what to manage on its own judgment; there are no mandatory triggers or schedules. The first three **stage** operations, and `execute-management` applies everything staged as one transformation.

### `extract-distill`

Replace a tool output, or the returned content of an asynchronous Task callback, with spans copied verbatim (extraction), a summary of what the work ahead needs (distillation), or both. Best for research material, file reads and other content whose findings should stay. Its settings are under `tools.distill`.

### `compress`

Replace a range of messages with the agent's synthesis, as a compressed block (`bN`). Best for completed task sequences, exploration phases and long exchanges. `preserve` keeps named outputs or messages whole; `replace` rewrites earlier blocks inside the range.

### `prune`

Remove tool outputs, or Task callback content, that no longer serve the work, leaving a short stub; prune also deletes compressed blocks (`bN`). Nothing is preserved. Best for noise and content already fully used.

### `execute-management`

Apply the staged queue as one transformation. The optional `continuity` argument carries corrections or understanding that the retained context does not state. On OpenCode builds with instruction refresh (see *Requirements*), the optional `refreshInstructions` argument lets the agent consolidate instruction updates. A queue not executed when its phase closes is discarded.

**Applied management-call text.** Once `execute-management` (or overflow recovery) applies a staged `compress` or `extract-distill`, its summary or distillation becomes the product. A qualifying old `compress` call then shows its input without `content.summary`, with `"applied_as": "b7"` as its last key naming the block it was applied as (CP-ctx-088). That key records what the call became; it does not say the block still exists, since later management can replace it. A qualifying old `extract-distill` target shows `[this text is a placeholder stub; the distillation was applied to this target]` in place of its distillation (CP-ctx-083), and only when the distillation is longer than that sentence. Earlier versions showed compress summaries as `[this text is a placeholder stub; this call's summary was applied as block b7]` (CP-ctx-083) or `[Applied as block b7; summary text omitted]`, and distillations as `[Applied to this target; distillation text omitted]`; both tools still refuse any of these forms submitted as new text. A fully applied call is shown in its shorter form only if, in addition, its whole serialized input gets shorter and, when the step's overflow token counter works, also counts fewer tokens; if counting fails, the character test alone decides. A raw `applied_as` that the call itself carried is dropped from the shown form. Its other arguments, `prune` calls and `execute-management`'s `continuity` stay verbatim. Cleared, rejected and partly applied calls stay full. Later management of a product keeps its old call placeholdered: the old call no longer supplies an accidental recovery copy. Host storage keeps every authored input unchanged. Undo of the application restores full text; an unrenderable compressed block does too while it is suppressed. Restarts and forks derive the same rule from existing application records, including for old sessions.

**Asynchronous Task returns are reached at two scales.** When a background Task completes, the host delivers its result as a callback message rather than as a tool output. Its **returned content** is addressed by a compound ref (`msg0042-task_result`) for `prune` and `extract-distill`. A raw region needs no promotion when Task is absent from `tools.settings.protectedTools`; when that list protects Task, `icm-cmd promote msgNNNN` grants the region for the current phase. A journal body (a region already extract-distilled) requires a phase grant before further body management only while `protectedDistilledOutputs` is on. Its **message ref** (`msg0042`) is what `compress` ranges and `preserve` take. Body operations replace only the named region and leave the `<task id=… state=…>` envelope intact, so the outcome and the child session handle survive and the full transcript remains retrievable.

**Permissions**: Each tool can be set to `"allow"` (registered; the default for all three) or `"deny"` (not registered). ICM's tools never request permission before running. `"ask"` is still accepted from older configs and behaves as `"allow"`. To exclude `prune`, `extract-distill` or `compress` from one agent only, deny it in that agent's OpenCode permission rules (for example `"agent": { "my-agent": { "permission": { "compress": "deny" } } }`). OpenCode then leaves it out of that agent's tools, and ICM's management guidance for that agent leaves it out too. Denying `execute-management` alone removes that tool but leaves ICM's guidance unchanged, so deny the staging tools instead. ICM reads the configured rules, including rules other plugins add to the configuration, but not permissions set on an individual session.

## No Automatic Strategies

ICM does not run automatic pruning strategies. Every decision about content is the agent's, made deliberately in a management phase: ICM shows where context sits, by band, in `<context-topology>`, `icm-cmd enumerate` names individual outputs, regions and blocks, and the agent manages them with the tools above. Duplicate reads and errored tool calls are not auto-pruned; they stay for the agent to assess. The one autonomous action is overflow protection, which keeps a request sendable by applying the staged queue and withholding recoverable output; it ranks outputs by how safely they can be recovered, not by their content (see *Thresholds and phases*).

> DCP's inherited `deduplication`, `supersedeWrites`, and `purgeErrors` strategies were removed in ICM (CP-ICM-remove-automatic-strategies): they adjudicated agent content outside management phases, and deduplication was content-blind. The manual `prune` tool retains the errored-input-stripping capability.

## Commands

<!-- Edited by: Partner-GPT 2026-09-05T14:28-05:00 — CP-ctx-054 B: name stats populations and distinguish sweep inoperability from unknown metadata. -->

These are for you, the operator. Their output appears in chat as user-only notes where OpenCode supports them (see *Requirements*), otherwise as dialogs.

| Command | Description |
|---------|-------------|
| `/icm`, `/icm help` | Show the commands, what undo restores, and how to switch ICM off and on |
| `/icm context` | Token usage breakdown by category (system, user, assistant, tools), management savings, and the effective protection configuration (`Protection (effective)`: the three protected-tool lists, user-message protection, compressed-block and distilled-output protection, file patterns, the governing step hold, promotion) |
| `/icm stats` | This session's figures: cumulative tokens managed (an estimate), active managed tool outputs, messages omitted now, and when management last ran. On OpenCode 2.x there is no saved-session total: each session keeps its counters in its own Core state |
| `/icm sweep` | Prune all tool outputs since the last user message. Optional count: `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages`, and step protection. Known bodyless or nonterminal outputs are skipped as inoperable; missing protection metadata is reported separately as unknown. Each output counts under its first matching skip category |
| `/icm import [--apply] [<packet>]` | Convert this session's v1 ICM state; a dry run unless `--apply` (see *Resuming v1 sessions*) |

`context`, `stats` and `sweep` answer only in a session ICM manages.

Agents use a separate command line, `icm-cmd`, run in their own shell. It reaches the OpenCode process serving that agent through ICM's local IPC server, using identities OpenCode sets in the shell's environment. Entered as `/icm <command>`, these answer that they are agent commands.

| `icm-cmd` command | What it does |
|---|---|
| `init-management` | Enter a management phase (see *Modes of Management* for when it is available) |
| `promote <ref> [<ref> ...]` | Make protected content eligible for the current management phase |
| `enumerate [tools\|regions\|blocks] [<msgNNNN> ...] [--sort size]` | During management, list items with their size, position and protection |
| `queue-clear [prune\|extract-distill\|compress]` | Clear the staged queue, or one tool's operations |
| `context-status` | Report the current phase, the context figure and the distance to the next checkpoint |
| `reset` | Start an in-session reset (`contextAwareness.reset`); its method arrives in the command's own result |
| `log-sweep [--status] [--snapshot-plain-days N]` | Log maintenance, not context management (see *Log retention*) |

Under effective `"refuse"`, or once stored history holds a notice, `/icm context` additionally
reports **Notices**, subtracted from Assistant's residual; topology adds `notices` after `user`.
First-reading notices are also subtracted from the fixed/System tier, so admission state is not
counted twice. Required count failures withhold dependent quantities, not substitute zero
(`lib/messages/context-observation.ts`; `lib/commands/context.ts`; CP-ctx-065 §7.4).

## Architecture Overview

### How ICM runs inside OpenCode 2.x

ICM registers once per Location as the context-management owner, through OpenCode's context subsystem (`ctx.context.register`, `lib/host/v2/owner-contract.ts`). Core then calls ICM's owner functions, each within a time budget Core sets:

- **`owns`** decides, synchronously, whether ICM manages a session. It declines subagents named in `contextAwareness.disabledAgents`, which then use native compaction.
- **`preRender`** prepares the request's managed presentation before Core renders it.
- **`project`** estimates the request's size for capacity and overflow decisions.
- **`floor`**, after every other producer, offers overflow withholding when the request would not fit.
- **`prepared`** observes the final request.
- **`lifecycle`** reacts to fork, revert, import and reconcile events.

Core stores ICM's management records and owner state, presents the managed view at every model-facing history loader, and keeps the raw history intact. ICM registers its four tools through OpenCode's tool registry and `/icm` as a native command. `icm-cmd` reaches the serving process through ICM's local IPC server.

### Cache-Aware Design

A provider can reuse cached input only as far as the request is unchanged, so ICM keeps what changes rarely ahead of what changes often. This is placement that makes reuse possible, not a guaranteed cache hit:

- **System prompt**: Stable for the current mode/delivery/history render, not a guarantee of constant bytes across a serving-model mode change, a build/instruction change or the first stored-notice legend. Reset's method is no longer a system-tier mutation.
- **Tool definitions**: Fixed from turn 1, part of the stable prefix.
- **Notices and status lines**: Arrive at the newest end of the conversation.
- **Applying management**: Applying a queue, by `execute-management` or by overflow protection, can make the next request reprocess the whole conversation, wherever the changes sit. One plan applied once costs that at most once; splitting it across closely spaced applications can pay it again.

### Subagents

While enabled, ICM manages primary and subagent sessions by default. `contextAwareness.disabledAgents` is a subagent-only hard-off list: a listed subagent receives no ICM context management, and `agentOverrides` cannot re-enable it. The list does not exclude primary sessions with the same agent name.

Declined sessions use native compaction; do not disable it globally as a requirement of ICM 3.x. The installation section explains how disabling or removing ICM hands sessions over and how re-enabling it returns them to management. ICM no longer emits the earlier-line automatic-compaction warning.

## Configuration

ICM uses `icm.jsonc` (or `icm.json`) for configuration. Legacy `dcp.jsonc`/`dcp.json` files are detected as a migration fallback with a deprecation warning.

- **Global**: `~/.config/opencode/icm.jsonc`
- **Config dir**: `$OPENCODE_CONFIG_DIR/icm.jsonc` — if `OPENCODE_CONFIG_DIR` is set
- **Project**: `.opencode/icm.jsonc` — in your project's `.opencode` directory

**Precedence**: Defaults → Global → Config Dir → Project. Each level overrides the previous. Per-agent override objects merge sparsely by agent and by individual leaf across these layers.

Restart OpenCode fully after ICM config changes. Enrolled **numeric** policy is immutable within the
process; CP065 refreshes only mode from the serving request when the host supplies its tuple. Restart
reloads config and derives fresh policy at enrollment/cold recovery; that process-local policy is not
persisted across restart.

### Diagnostics are off by default

<!-- Author: Partner-Opus 2026-11-18T16:54-06:00 - CP-ctx-085 -->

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

Earlier ICM builds wrote request snapshots by default. To keep them after upgrading, set
`"snapshots"` explicitly.

### Log retention and `icm-cmd log-sweep`

<!-- Author: Principal-Opus 2026-10-19 — CP-ctx-071 -->
<!-- Edited by: Partner-GPT 2026-10-27T02:20-05:00 — CP-ctx-079: host-safe reporting and qualified registry/lock/retention claims. -->
<!-- Edited by: Partner-Opus 2026-11-07T14:17-06:00 — CP-ctx-081: ICM 3.x snapshot record, redaction and reader commands. -->

When they are on (see *Diagnostics are off by default*), ICM writes two diagnostic streams under
`<XDG_CONFIG_HOME>/opencode/logs/icm/`: request snapshots in `context/` while `snapshots` is not
`"off"` (lifecycle `snapshotRetention`) and, while `debug` is on, one debug log per session in
`daily/`. An ICM activation maintains them when either setting is on for it, or when `daily/`,
`context/` or `staging/` holds something or cannot be read as a plain folder; it decides when it
starts. An activation that maintains them attempts maintenance when it starts, then re-checks while
it runs: one `snapshotRetention.sweepIntervalHours` (24) after a sweep it ran or a failed one, an
hour after a skipped one. A sweep runs only if this log root has no completed sweep recorded within that
interval, so a long-running service keeps sweeping. It does not start with `enabled: false`, on an
inactive host, without a log root, or with both settings off and those folders shown empty.
Retention is not a total-disk bound: active sessions and unresolved quarantine can overretain. Both
retention blocks are **global config only**: every project shares the log directory.

The log root is resolved once per OpenCode process. Links above ICM's `icm` folder are followed
and canonicalized, so a linked config home or `logs` folder can relocate the whole root; the `icm`
folder itself must be a real directory. Maintenance also refuses links it encounters inside that
root. Retargeting an ancestor link does not move an already-running process's logs or maintenance.
After configuration has loaded, a log root that cannot be created or validated disables file logs,
snapshots, the archive reader and log maintenance for that process, not context management. A
stderr warning names the folder and reason; fix the cause and restart OpenCode to restore logging.

Snapshots can contain the full conversation. On POSIX, newly created ICM log and state folders are
owner-only (`0700`, further restricted by the umask). Initial root setup creates parents with
normal modes. If logging recreates deleted folders, its recursive creation uses `0700` for every
missing folder, including an ancestor above `logs/icm`; existing folders and files are not
tightened. This does not protect the archive reader's extracted
files in a user-chosen output folder, or OpenCode's own conversation database. Check those locations'
permissions separately. Windows folder permissions are unchanged.

**ICM 3.x snapshots** are one compact JSON record per captured model request,
`{"icmSnapshot":1,"header":…,"request":…,"sources":…}`. The header identifies the request
(`assistantMessageID`, attempt, revision) and records why it was captured and ICM's phase and figure
for it; `sources` maps each message to its stored row. The request is redacted by an allowlist: the
conversation, system prompt, tools and generation settings are exactly what OpenCode built, including
any sensitive text they contain; the model is reduced to named values (provider, model, route kind,
base URL as scheme, host and path, limits); HTTP settings and provider options keep only their names;
any other field is written as `{"icm":"omitted"}`. A snapshot is therefore an observation, not a
replayable request. `snapshots: "all"` serializes every request on the server's main
thread after ICM's hook has returned; for sustained high-rate operation with many concurrent agents,
use `"management"`, which captures management phases, assessment checkpoints, overflow and accepted
floor batches only. The archive reader's `requests`, `cat --session` and `diff` commands list, print
and compare these records across plain and archived snapshots; its `README.md` describes the format.

```jsonc
"dailyLogRetention": {
    "plainDays": 7,   // days since a debug log's last write before it is gzip-compressed in place
    "retainDays": 45  // days a compressed debug log is kept: wall-clock AND active days
}
```

A debug log idle for `plainDays` becomes `x.log.gz` (or `x.2.log.gz` when a session resumed in the
same process re-created `x.log`), keeping its modification time; read it with any gzip reader, e.g.
PowerShell `[IO.Compression.GZipStream]` or `zcat`. A session resumed in the same process can leave several
segments: read them in suffix order, then any plain `x.log`. A compressed log is deleted once it is
`retainDays` old on the wall clock **and** that many later dates carry some debug log's last write,
so an idle machine does not age its logs toward deletion. Plain logs are never deleted.

Empty folders do not accumulate: a session folder in `context/` (left empty when its snapshots are
archived) and a date folder in `daily/` (left empty when its last log expires) are removed once they
have been empty and unchanged for 24 hours. Removal is a plain, non-recursive folder removal, which
the operating system refuses for a folder holding anything. A session that resumes recreates its
folder. When extracting an archive with the reader, extract into a folder outside `context/`.

`icm-cmd log-sweep` runs the same sweep now, in the OpenCode process serving the agent, against that
process's own log root, ignoring the spacing. The economy-only lock can admit overlapping stale
takeovers; verified archive/source gates, not lock ownership, protect data. The command
uses the retention this process loaded at start; `--snapshot-plain-days N` archives snapshots idle
`N` days for this sweep only (1 to `snapshotRetention.retainDays`), and nothing shortens a
`retainDays`. It replies within about two seconds with the result, or that the sweep continues in
the background; `icm-cmd log-sweep --status` reports a running sweep and the last result and changes
nothing. It is maintenance, not context management, and is not described in the system prompt.

OpenCode 2.x gives plugins no host log, so maintenance failures are written to ICM's base daily
log, `daily/<UTC date>.log` under the log root, whether or not `debug` is on: one line each,
containing `[ICM log-maintenance]`. A healthy sweep writes no line there. `--status` names that
destination and reports a failed write in the serving process. If the log root itself fails (a
full disk, permissions), that line can fail too; `--status` then says so, and
`.sweep-state.json` keeps its last error when it can be saved. Saved status and reader quarantine entries are
observations, not current raw-file censuses. Retryable read failures clear after verified peer
completion; genuine contradictions remain held. Overlapping registry saves can still lose or
resurrect observations; surviving originals keep their byte/expiry protections and are rechecked.

### Per-agent context-awareness overrides

`contextAwareness.agentOverrides` can sparsely override an exact agent name's mode, thresholds,
cyclic/optimize/compact interval leaves and optional `compactThreshold`. Omitted leaves inherit the
merged globals; changing mode does not reset numeric leaves.

Without a serving tuple from the host, mode selection at enrollment keeps this precedence:

1. `agentOverrides[agent].mode`
2. legacy `agentModes[agent]`
3. legacy `modelModes[enrollmentModel]`
4. global `contextAwareness.mode`

With the host's serving provider/model tuple, a matching `modelModes` rule (exact `provider/model`,
then bare model id) outranks the agent mode preferences **for that request**. Numeric thresholds,
intervals and compact-threshold leaves stay enrolled. `auto` resolves optimize/cyclic by current
window and auto cutoff; a mode-only change does not apply/discard the queue or lift protections.
(`lib/request-mode.ts`; `config.ts::resolveEnrolledContextAwarenessPolicy`.)

### Mode-compact and stored notices

Compact prepares the whole working context with the ordinary selective tools, reviews one staged
queue and applies it once. It defaults to `accumulationInterval.compact: 250000`; zero disables
checkpoints, not manual work-phase entry. Optional `compactThreshold` is exactly `{ percent: N }`
or `{ reserveTokens: N }`; absent it inherits the management percentage. Compact has no six-step
sunset; below capacity it closes on execute (empty included) or a qualified turn end.

Compact requires effective host `notices.requestOnly: "refuse"` and a full notice-aware host.
On allow/missing policy it runs optimize with one warning instead. Refusal stores one composed
`<notice producer="icm">` event per qualifying preparation, first seen at the next model call,
not a moving request-only suffix. Allow retains the existing tails. Stored events stay ordinary
numbered/compressible history; use `icm-cmd context-status` for live phase/figure. Copied reset
method text grants no authority; reset is always delivered in its own invoking Bash result.

**Which delivery applies.** Core decides delivery for each serving model. From acf-main-v2
`47f0f0eaa9` (CP-ocp-108; in `84fdf60235`) every model refuses unless the user's own model setting
`notices.requestOnly` is `"allow"`. A plugin's recommendation can only make delivery stricter, so
request-only delivery is a user opt-in only. With such a Core there is nothing to set, and optimize,
cyclic and compact all store their notices. On an older Core the default is allow, except for the
compact keys ICM recommends refusing. `contextAwareness.statusInjection: "every-step"` applies only
under allow: stored delivery ignores it and logs one warning per process.

Mode keys are **exact**, not future-version patterns; add each new serving ID's rule as needed.
ICM recommends refusal for compact keys where no explicit user setting exists, but cannot override
the user's allow. An automatic later-Claude mode rule is not implemented. `execute-management`
accepts optional `continuity` in every mode, ordinary call input for queue-review additions and
understanding the retained context does not state. Full contract and carried limits: CP-ctx-065,
`lib/request-mode.ts`, `lib/compact-threshold.ts`, `lib/messages/stored-notices.ts`,
`lib/messages/reset-carrier.ts`, `lib/tools/execute.ts` (canonical code `9acf6b1`).

On OpenCode 2.x, Core passes each session's agent to `owns`. A session whose agent name is missing is still managed: a missing name alone never declines a session.

```jsonc
{
    "contextAwareness": {
        "agentOverrides": {
            // state-manager remains fully ICM-managed. Zero disables only the
            // proactive cyclic accumulation checkpoint; global capacity thresholds remain active.
            "state-manager": {
                "mode": "cyclic",
                "accumulationInterval": {
                    "cyclic": 0
                }
            },
            "review-agent": {
                "mode": "optimize",
                "thresholds": {
                    "managementPhase": 92,
                    "critical": 96
                },
                "accumulationInterval": {
                    "optimize": 200000
                }
            }
        },
        "disabledAgents": []
    }
}
```

> <details>
> <summary><strong>Default Configuration</strong> (click to expand)</summary>
>
> ```jsonc
> {
>     // Enable or disable the plugin; false registers a minimal owner that declines every session
>     "enabled": true,
>     // Debug logs under logs/icm/daily, one per session
>     "debug": false,
>     // Request snapshots: "off" | "management" | "all"
>     "snapshots": "off",
>     // Management receipts: "off" | "minimal" | "detailed"
>     "manageNotification": "detailed",
>     // "chat" (user-only notes where OpenCode supports them) or "toast"
>     "manageNotificationType": "chat",
>
>     "commands": {
>         "enabled": true,
>         // Tools /icm sweep must not prune. An explicit list replaces the lower layer's list.
>         "protectedTools": []
>     },
>
>     // Protect matching file paths from deliberate management. Covers any tool's filePath,
>     // multiedit's per-edit filePath, and apply_patch patchText; see details below.
>     "protectedFilePatterns": [],
>     // What is protected (see Protected Tools): by default only user-authored messages
>     "protectedUserMessages": true,
>     "protectedCompressedBlocks": false,
>     "protectedDistilledOutputs": false,
>
>     "contextAwareness": {
>         "enabled": true,
>         // "cyclic" | "optimize" | "compact" | "auto"
>         "mode": "cyclic",
>         // Percentages of usable capacity
>         "thresholds": {
>             "advisory": 0,
>             "managementPhase": 90,
>             "critical": 94
>         },
>         // Tokens of accumulated work between assessment checkpoints; 0 turns them off
>         "accumulationInterval": {
>             "cyclic": 0,
>             "optimize": 150000,
>             "compact": 250000
>         },
>         "modeAutoThreshold": 300000,
>         "sunsetSteps": 6,
>         "assessmentStepLimit": 6,
>         // Steps before a tool output or Task callback can be managed
>         "stepProtection": 4,
>         // Subagent names ICM declines; they use native compaction
>         "disabledAgents": []
>     },
>
>     "tools": {
>         "settings": {
>             // Tools whose outputs extract-distill and prune must not touch until promoted
>             "protectedTools": [],
>             // Show applied compress calls with `applied_as`, applied distillations as placeholders
>             "appliedCallPlaceholders": true
>         },
>         // extract-distill. "allow" registers a tool, "deny" does not; "ask" behaves as "allow".
>         "distill": { "permission": "allow", "showDistillation": false },
>         "compress": { "permission": "allow", "showCompression": false, "protectedTools": [] },
>         "prune": { "permission": "allow" }
>     },
>
>     // ICM 3.x, GLOBAL config only: process-wide memory limits, "auto" or bytes
>     "memoryLimits": {
>         "rowIndexPoolBytes": "auto",
>         "recoveryRetentionBytes": "auto"
>     }
> }
> ```
>
> </details>

### Mode-Specific Threshold Defaults

The three modes share the threshold defaults (`managementPhase` 90, `critical` 94, `advisory` 0) and differ in their checkpoint interval (`accumulationInterval`: cyclic 0, optimize 150,000, compact 250,000). Compact can set its own capacity threshold with `compactThreshold`.

Setting `contextAwareness.enabled: false` turns off context-awareness tracking, assessment checkpoints, threshold notices and capacity phases. Overflow protection still runs and can still open an overflow management phase. Recency protection then comes from the top-level `stepProtection` object instead of `contextAwareness.stepProtection`.

### Protected Tools

Applied-call presentation is configured separately from protection:

| Setting | Effect | Default |
|---|---|---|
| `tools.settings.appliedCallPlaceholders` | Show qualifying applied `compress` calls without their summary and with `applied_as`, and qualifying applied distillations as a fixed placeholder. `false` restores full input text and omits its system-prompt explanation. Read when ICM activates for a project, so a project already active keeps its value until it is rebuilt. `opencode reload` (or the TUI's `location.reload` keybind, unbound by default) rebuilds every loaded project: pending permission prompts and forms are cancelled, and running sessions continue at their next step. Restarting the OpenCode service also works. | `true` |

Turning this off changes earlier request bytes once. In each project that loads the setting, ICM retires each session's applied-call records as the session is next prepared. Once those retirements land, the session's applied calls show their full input again. A retirement deferred by the overflow floor's window or by competing writes is retried at a later preparation. A write OpenCode refuses for any other reason is logged as an ICM defect with an operator warning, and that session's applied-call work then waits for a later change to its history or for the project to be reactivated, so waiting alone may not restore the full input. Until a provider reading covers the change, ICM estimates each call's input growth against the form a usable bound reading saw, or, with no such reading, against the smallest counted form the call has had. To recover from a provider rejecting the shorter form, turn this setting off and reload, confirm that the affected sessions' records are retired and that a request sends, and keep it off through any packet rollback. A rollback on its own re-renders the earlier packet's form only when token counting works as that packet first reconciles each session. Returning to a pre-placeholder build cannot price that restoration: use fresh sessions near the input limit. Post-execute estimates do not credit placeholder relief until a qualifying provider reading, so they can temporarily stay high.

Every protection is a setting, and **by default ICM protects only user-authored messages** (`protectedUserMessages: true`). Everything else is managed directly, with nothing to promote, until you configure it as protected. Each kind of content has its own setting:

| Setting | Governs | Default |
|---|---|---|
| `tools.settings.protectedTools` | extract-distill and prune — for synchronous tool outputs and asynchronous Task callback regions alike, by tool name | `[]` |
| `tools.compress.protectedTools` | compress anchoring: a protected synchronous output remains with its containing message's reasoning and assistant text, while other outputs in that message remain compress candidates unless independently protected or preserved; a protected asynchronous Task callback keeps its whole containing message | `[]` |
| `commands.protectedTools` | `/icm sweep` | `[]` |
| `protectedCompressedBlocks` | prune of an active compressed block (`bN`), and rewriting it through compress's `replace` | `false` |
| `protectedDistilledOutputs` | extract-distill and prune of content whose current form is an extract-distill replacement — a tool output or a Task callback region | `false` |
| `protectedUserMessages` | compress folding user-authored messages, and SAMS's stored session-start state (a `"context"` notice); extract-distill and prune of tool outputs inside them. Other stored notices are ordinary history | `true` |

A protected item behaves exactly as before: `icm-cmd promote` it, then manage it. An unprotected one is managed directly, and promoting it answers `already eligible`. Two things hold whatever these settings say: carrying a block unchanged with `(bN)` never needs a promote, and rewriting a block always requires naming it in compress's `replace`.

**Each list replaces, it does not add.** An absent key inherits the default (or the lower config layer's list); an explicit list is used exactly as written; `[]` turns that protection off. To protect a tool, add it to the list; to unprotect one, leave it out — the list in force is the list you see. To extend a lower layer's list, restate it alongside the additions. Config layers — global (`$XDG_CONFIG_HOME/opencode/icm.jsonc`), `$OPENCODE_CONFIG_DIR/icm.jsonc`, then the project's `.opencode/icm.jsonc` — replace in that order for tool-name lists, and override in that order for the three booleans; `protectedFilePatterns` is the one list that accumulates across layers.

Protection is not absolute: `icm-cmd promote` makes a protected output eligible for the current management phase (it releases every promotion-liftable tool relation that holds it), and promotions clear when the phase ends. `protectedFilePatterns` and step protection are holds promotion does not lift, and another protected output, a user-authored message, or an output named in `preserve` can independently keep a message from being folded regardless of any one promotion; that parent survival does not by itself preserve every co-located output.

**Task protection is representation-independent, per relation.** `tools.settings.protectedTools` governs body management for a Task return whether the host delivers it synchronously as a tool output or asynchronously as a callback message; `tools.compress.protectedTools` governs anchoring for both. An async callback's returned content is addressed by a compound ref (`msg0042-task_result`) exactly as a tool output's content is, and prune and extract-distill replace only that region — the surrounding `<task id=… state=…>` record, carrying the outcome and the child session handle, is preserved, so the full result stays retrievable from session storage.

**Worked example — protect a tool.** To keep Task returns as they were before protection became opt-in — body-protected, compress anchors, and skipped by sweep — edit the deployed config and restart OpenCode (ICM config is read at startup only):

```jsonc
"commands": { "protectedTools": ["task"] },
"tools": {
    "settings": { "protectedTools": ["task"] },
    "compress": { "protectedTools": ["task"] }
}
```

Each key can be edited alone: adding `task` to `tools.settings` alone makes its returns body-protected but not compress anchors; adding it to `compress` alone makes them anchors that prune and extract-distill still reach. Without `task` in the compress list, a compress range can fold a Task return's whole message into its summary unless you name it in `preserve`; the management-entry notice says so. `/icm context` prints the protection in force, so a slip (a mistyped key, the wrong file, a forgotten third list) is visible before it costs a session.

Overflow protection selects on a **separate axis** and the two must not be merged. A protected `task` output is a storage-only withholding candidate *without any promotion*, because overflow ranks recovery safety rather than content value. Protection and promotion govern deliberate management; they do not govern what overflow may withhold to keep a request sendable.

### Protected File Patterns

The `protectedFilePatterns` array accepts glob patterns (`**`, `*`, `?`) matched against the file paths a tool call names — any tool's `filePath` parameter, `multiedit`'s top-level and per-edit `filePath`, and the file lines inside `apply_patch`'s `patchText`; other parameter shapes are not matched. A matching synchronous output is held from every deliberate management operation: extract-distill, prune, promote, `/icm sweep`, and compress (it remains with its containing message's reasoning and assistant text; other outputs in that message remain governed independently). Neither promotion nor an in-session reset lifts the hold. This is the one protection list that accumulates across config files — a pattern in the global config survives a project config's additions. Overflow protection does not consult it.

```jsonc
{
    "protectedFilePatterns": ["**/project-state.md", "**/AGENTS.md"]
}
```

## Heritage and Status

ICM is forked from [Dynamic Context Pruning (DCP) v2.0.0](https://github.com/Tarquinen/opencode-dynamic-context-pruning) by [tarquinen](https://github.com/Tarquinen). DCP's tools, command system, configuration infrastructure, and plugin architecture form the foundation that ICM builds on. The redesign introduces the conservation-first philosophy, threshold-activated management, modes of management, cache-aware design, and the removal of DCP's automatic pruning strategies in favor of deliberate in-phase management — a different project with a different philosophy built on an excellent foundation.

ICM is currently in active development. A partnership/merge with DCP upstream will be proposed once ICM has been validated in real-world use.

## License

AGPL-3.0-or-later

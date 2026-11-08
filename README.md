# Intelligent Context Management (ICM)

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

> **Status: ICM 3.x / OpenCode 2.x port — In Development.** Not published or deployed. The installation and ownership guidance below targets Core's Part 2 context subsystem. Other sections retain earlier-line documentation pending their scoped port refresh; this is not yet a release-ready 3.x manual.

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
| **Default posture** | Active management from early in session | Dormant until threshold reached |
| **Philosophy** | Context as overhead to minimize | Context as cognitive architecture to refine |
| **Activation** | Always on | Threshold-activated (configurable, one-time transition) |
| **Management triggers** | Nudge counter (fires frequently) | Threshold-aware gating (fires when warranted) |
| **Nudge frequency** | Every ~10 tool calls | Every ~30 tool calls, utilization-gated |
| **System prompt** | Present when active | Static from turn 1 (zero system-tier cache invalidation) |
| **Cache awareness** | Not designed for cache economics | Optimized for Anthropic prompt cache (cache.read is free on MAX) |
| **Mode system** | Single behavior | Selectable modes with different threshold patterns |
| **Management style** | Prescriptive (mandatory triggers) | Judgment-based (no mandatory triggers or schedules) |

## Installation

> **Candidate instructions, not a deployment authorization.** ICM 3.x requires an OpenCode build carrying CP-ocp-097 Part 2: global context ownership, handover/return and the floor window, with context API **major 1**. The package's `>=2.2.5` engine floor alone does not establish that these pre-publication changes are present. Paired-Core native qualification and release/cutover are separate gates. The package is not yet published.

Install with an **explicit entry in OpenCode's global configuration**, not only a project configuration or an auto-discovered plugin folder. For a published package, the entry will be:

```jsonc
// GLOBAL opencode.jsonc — OpenCode 2.x uses "plugins", not v1's "plugin"
{
    "plugins": ["@defendthedisabled/intelligent-context-management"]
}
```

The explicit global entry avoids handing sessions back and forth as projects change. Keep the plugin's declared ID, `icm`, stable across upgrades. There is **no context-owner selector setting**: installing and registering ICM makes it the context-management owner. Only one owner can register in a Location; a different plugin cannot displace the first one.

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

The switch takes effect **when each session is next used**, not as an immediate rewrite of every saved session. Core writes one materialized local, model-neutral presentation after a marked handover boundary, then native compaction continues from it. The copy keeps presented text and edits; it is not a promise of identical next-provider bytes, native checkpoint reuse or signed-reasoning continuity. A handover costs one copied presented window of rows. Native compaction may subsequently summarize that window.

When ICM is enabled and registered again, accepting the session returns management from the latest boundary. Core retains its historical records, owner state and label template; ICM starts a fresh transient management lifetime rather than restoring an old staged queue or phase. The next enrollment advances its revision. A session that compacted natively before ICM's first registration is also enrollable; that checkpoint is a pre-enrollment boundary, not compaction running under ICM.

**Removing is not failing.** An upgrade, reload, setup failure, incompatible API or temporarily missing explicit installation does not prove uninstall. Deleting a listed local folder without removing its entry therefore leaves its sessions managed and reports the failure; repair the installation or remove its entry deliberately. An auto-discovered folder has no such explicit intent signal, which is another reason to use the global entry. For a source Core cannot identify, such as a Git URL, removal cannot prove uninstall; use `enabled:false` while ICM can still load. After a crash mid-stream, the first `/compact` can show the disabled line once while the resumed attempt finishes; a subsequent step can perform the owed handover.

### Inactive reports

Without the supported context API, ICM reports that it needs the Part 2 context subsystem and is **inactive in this Location**. An ownership conflict instead reports that another context-management plugin is already registered; that first owner stays in place. An inactive or failing ICM is not an uninstall signal and must not silently switch an already-managed session to raw native history. Core's status explains the absent, incompatible or failing owner; repair or deliberately disable/remove the installation to choose compaction.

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

Clone the repo and link locally:

```bash
cd intelligent-context-management
npm ci --ignore-scripts --legacy-peer-deps
npm run build
```

After the paired-Core qualification and deployment authorization, reference an explicit absolute local path in the **global** configuration:

```jsonc
// GLOBAL opencode.jsonc
{
    "plugins": ["file:///absolute/path/to/intelligent-context-management"]
}
```

## Modes of Management

ICM supports selectable management modes that determine when and how context management occurs. Modes set default thresholds — they are not architectural gates. User-configured thresholds always take precedence.

To switch modes:

```jsonc
// icm.jsonc
{ "contextAwareness": { "mode": "max-task-performance" } }
```

### `performance-plus-cache` (default)

**Cyclic management.** Dormant until critical threshold (96% of usableCapacity), which triggers burst management, then dormant again.

Optimized for prompt cache economics where `cache.read` is free or cheap (e.g. Claude MAX plan). The model focuses entirely on task work during the dormant phase. When the critical threshold is reached, ICM injects operational content (context utilization, prunable items list, critical notice). The model manages context in a concentrated burst, then returns to task work.

```
 0%                                      96%    100%
  |── Dormant (pure task work) ──────────|─ Manage ─|
                                          ↑
                                     Activation + Critical
                                     (simultaneous)
```

**Design target**: 85–95% of productive turns are pure task work with zero management overhead. Management occurs in focused bursts when capacity demands it.

### `max-task-performance`

**Continuous management with conservation-first judgment.** Activation at 85% enables monitoring; operational injection begins at advisory (90%) or critical (96%) thresholds, providing escalating guidance.

For sessions where task quality matters more than cache savings. The model exercises continuous judgment about when to manage — at natural breakpoints, preferring the start of a new agentic loop when it has fresh signal about what's needed next.

```
 0%                     85%          90%       96%    100%
  |── Silent Phase ──────|── Active ──|── Warn ──|─ Crit ─|
                          ↑            ↑          ↑
                     Activation    Advisory    Critical
```

### `max-coding-performance` (reserved)

Reserved for future development. Currently falls back to `performance-plus-cache` behavior.

## Threshold System

ICM uses independently configurable thresholds, expressed as percentages of `usableCapacity` (see [Dual-Denominator System](#dual-denominator-system) below). Any threshold set to `0` is disabled.

| Threshold | Purpose | Default (perf+cache) | Default (max-task) | Re-arms? |
|-----------|---------|---------------------|-------------------|----------|
| `activation` | One-time "wake up" — enables monitoring and threshold tracking | 96 | 85 | No (one-time) |
| `advisory` | Ambient awareness — triggers operational injection with guidance | 0 (disabled) | 90 | Yes |
| `critical` | Strong management signal — triggers operational injection with critical notice | 96 | 96 | Yes |
| `nudge` | Utilization gate for periodic nudge messages (global, not mode-specific) | 75 | 75 | N/A |
| `performanceCap` | Absolute token count safety net (default: 185K) | 185,000 | 185,000 | Once per session |

> **Note:** Threshold detection has ~1 turn of lag because token stats arrive with the previous assistant message response. This is architecturally inherent and accounted for in threshold calibration.

### Activation

Activation is a **one-time state transition**. Once ICM activates, it stays active for the remainder of the session — the `activated` flag persists across compaction. Setting `activation` to `0` means ICM activates as soon as token stats are available (typically after the first assistant response).

> **Note:** Activation alone does not trigger operational injection. Injection requires at least one configured threshold (advisory or critical) to be met. To replicate DCP's always-visible behavior, set `activation: 0` **and** `advisory` to a low value (e.g., `1`).

### Dual-Denominator System

ICM uses two percentage calculations internally:

- **`thresholdPct`**: Computed against `usableCapacity` (context window minus output/thinking reservation). Used for all internal threshold comparisons. The model never sees this value.
- **`displayPct`**: Computed against `contextLimit` (model's full context window). Shown to the model as `[context: N%]`. Matches the TUI display.

This ensures thresholds fire at the same effective capacity across models with different thinking budgets while the model sees percentages consistent with what the TUI reports.

### Performance Cap

An absolute token count (user configurable - default: 185K) that triggers activation and a one-shot performance cap notice when operational injection is occurring. Protects against performance degradation on models with very large context windows where percentage-based thresholds (computed against usableCapacity) may not fire until well past the point where reasoning quality degrades.

Percentage thresholds are computed against `usableCapacity`, this means critical fires well before the cap. The cap becomes essential as context windows grow:

| Model | Context Window | Usable Capacity† | 96% Critical fires at | 185K Cap | Which Fires First? |
|-------|---------------|------------------|----------------------|----------|-------------------|
| Claude Opus (200K) | 200K | ~168K | ~161K | 185K | Critical |
| Future 256K model | 256K | ~224K | ~215K | 185K | Cap |
| Future 512K model | 512K | ~480K | ~461K | 185K | Cap — critical |

† Usable capacity varies by model and thinking budget. Values shown assume ~32K thinking reservation.

## Tools

ICM provides three agent-directed tools inherited from DCP. The model decides when to use them based on its judgment — there are no mandatory triggers or schedules.

### `prune`

Remove tool outputs that no longer serve the model's goals. No preservation — content is replaced with a placeholder. Best for completed tasks, noise, and content that has been fully processed.

### `distill`

Distill tool outputs into concentrated knowledge, then release the originals. Preserves signal while freeing space. Best for research material, file reads, and content where key findings should be retained.

### `compress`

Collapse a conversation range into the model's synthesis. Replaces the raw message sequence with a summary. Best for completed task sequences, exploration phases, and long exchanges that can be summarized.

**Applied management-call text.** Once `execute-management` (or overflow recovery) applies a staged `compress` or `extract-distill`, its summary or distillation becomes the product. A qualifying old call shows `[this text is a placeholder stub; this call's summary was applied as block b7]` or `[this text is a placeholder stub; the distillation was applied to this target]` in place of that text (CP-ctx-083; earlier versions showed `[Applied as block b7; summary text omitted]` and `[Applied to this target; distillation text omitted]`, and both tools still refuse either form submitted as new text). The marker must be shorter in characters, and the whole serialized input must shrink under the step's overflow token counter; a counting failure uses a degraded character-only fallback. Other arguments, `prune` calls and `execute-management`'s `continuity` stay verbatim. Cleared, rejected and partly applied calls stay full. Later management of a product keeps its old call placeholdered: the old call no longer supplies an accidental recovery copy. Host storage keeps every authored input unchanged. Undo of the application restores full text; an unrenderable compressed block does too while it is suppressed. Restarts and forks derive the same rule from existing application records, including for old sessions.

**Asynchronous Task returns are reached at two scales.** When a background Task completes, the host delivers its result as a callback message rather than as a tool output. Its **returned content** is addressed by a compound ref (`msg0042-task_result`) for `prune` and `extract-distill`. A raw region needs no promotion when Task is absent from `tools.settings.protectedTools`; when that list protects Task, `icm-cmd promote msgNNNN` grants the region for the current phase. A journal body (a region already extract-distilled) requires a phase grant before further body management only while `protectedDistilledOutputs` is on. Its **message ref** (`msg0042`) is what `compress` ranges and `preserve` take. Body operations replace only the named region and leave the `<task id=… state=…>` envelope intact, so the outcome and the child session handle survive and the full transcript remains retrievable.

**Permissions**: Each tool can be set to `"allow"` (registered; the default for all three) or `"deny"` (not registered). ICM's tools never request permission before running. `"ask"` is still accepted from older configs and behaves as `"allow"`. To exclude `prune`, `extract-distill` or `compress` from one agent only, deny it in that agent's OpenCode permission rules (for example `"agent": { "my-agent": { "permission": { "compress": "deny" } } }`). OpenCode then leaves it out of that agent's tools, and ICM's management guidance for that agent leaves it out too. Denying `execute-management` alone removes that tool but leaves ICM's guidance unchanged, so deny the staging tools instead. ICM reads the configured rules, including rules other plugins add to the configuration, but not permissions set on an individual session.

## No Automatic Strategies

ICM does not run automatic pruning strategies. All context management is deliberate and occurs in management phases: ICM surfaces eligible tool outputs in the manageable-items list, and the agent manages them with the manual tools (extract-distill, compress, prune). Duplicate reads and errored tool calls are not auto-pruned — they appear in the list for the agent to assess.

> DCP's inherited `deduplication`, `supersedeWrites`, and `purgeErrors` strategies were removed in ICM (CP-ICM-remove-automatic-strategies): they adjudicated agent content outside management phases, and deduplication was content-blind. The manual `prune` tool retains the errored-input-stripping capability.

## Commands

<!-- Edited by: Partner-GPT 2026-09-05T14:28-05:00 — CP-ctx-054 B: name stats populations and distinguish sweep inoperability from unknown metadata. -->

| Command | Description |
|---------|-------------|
| `/icm` | Show available commands |
| `/icm context` | Token usage breakdown by category (system, user, assistant, tools), management savings, and the effective protection configuration (`Protection (effective)`: the three protected-tool lists, user-message protection, compressed-block and distilled-output protection, file patterns, the governing step hold, promotion) |
| `/icm stats` | Active managed tool-output and currently omitted-message counts, separately from cumulative managed-token estimates. Saved-session counts sum only readable histories with available host raw; excluded sessions are reported and contribute to none of the totals |
| `/icm sweep` | Prune all tool outputs since the last user message. Optional count: `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages`, and step protection. Known bodyless or nonterminal outputs are skipped as inoperable; missing protection metadata is reported separately as unknown. Each output counts under its first matching skip category |
| `/icm help` | Detailed help information |

Under effective `"refuse"`, or once stored history holds a notice, `/icm context` additionally
reports **Notices**, subtracted from Assistant's residual; topology adds `notices` after `user`.
First-reading notices are also subtracted from the fixed/System tier, so admission state is not
counted twice. Required count failures withhold dependent quantities, not substitute zero
(`lib/messages/context-observation.ts`; `lib/commands/context.ts`; CP-ctx-065 §7.4).

## Architecture Overview

### Hook Lifecycle

ICM operates through these OpenCode plugin hooks:

1. **System Prompt Transform** (`experimental.chat.system.transform`): Supplies the shared and active mode prompt from turn 1. Conditional sections render for cyclic/optimize/compact, effective delivery, stored-notice history and enabled tools/protection. Reset no longer appends to this prefix.

2. **Message Transform** (`experimental.chat.messages.transform`): Runs on every turn. Updates context usage tracking, syncs the tool cache, re-applies existing prune/distill results to the outgoing messages, and gates operational injection.

3. **Command Execute** (`command.execute.before`): Handles `/icm` slash commands.

4. **Session Forked** (`experimental.session.forked`): When OpenCode exposes the CP-008 fork-coordination hook, copies and remaps ICM's per-session state file before the fork's first message. Stock OpenCode builds without this hook continue to fork with fresh ICM state; the ACF OpenCode fork includes the patch path for fork-state inheritance.

5. **Tool Execute After** (`tool.execute.after`): Appends reset's canonical method to the initiating
   Bash result once in every mode. Its first-presentation check can end reset elevation if that result
   fails to reach the prepared view, without undoing applied edits or losing current overflow facts.
6. **Config**: Recommends `notices.requestOnly: "refuse"` for configured compact rules where the user
   supplied no setting. Provider/model keys create overlays as needed; bare-id rules cover existing
   host entries unless a provider/model key overrides them. Explicit user policy wins
   (`lib/request-mode.ts`). Both are exact names, not future-version patterns.

### Operational Injection Gating

Operational content (context utilization %, prunable-tools list, nudges, advisory/critical notices) is injected only when **both** conditions are met:

1. ICM has activated (`state.contextAwareness.activated === true`)
2. At least one configured threshold is currently met (advisory or critical)

This means "dormant" behavior emerges naturally from thresholds being unmet — not from hard-coded gates. If you configure advisory=90 in `performance-plus-cache` mode, advisory injection will fire at 90% even though the mode's default is 0.

### Cache-Aware Design

ICM is designed to minimize cache invalidation — zero at the system tier, minimal at the message tier:

- **System prompt**: Stable for the current mode/delivery/history render, not a guarantee of constant bytes across a serving-model mode change, a build/instruction change or the first stored-notice legend. Reset's method is no longer a system-tier mutation.
- **Tool definitions**: Static from turn 1. ~2K tokens total, part of the cached prefix.
- **Operational injection**: Targets recent messages (typically already `cache.write`). Minimal cache impact — content before the injection point remains `cache.read`.
- **Management operations**: Only cause message-tier invalidation from the modification point forward. Tools + system + earlier messages remain cached.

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

### Log retention and `icm-cmd log-sweep`

<!-- Author: Principal-Opus 2026-10-19 — CP-ctx-071 -->
<!-- Edited by: Partner-GPT 2026-10-27T02:20-05:00 — CP-ctx-079: host-safe reporting and qualified registry/lock/retention claims. -->
<!-- Edited by: Partner-Opus 2026-11-07T14:17-06:00 — CP-ctx-081: ICM 3.x snapshot record, redaction and reader commands. -->

ICM writes two diagnostic streams under `<XDG_CONFIG_HOME>/opencode/logs/icm/`: per-step context
snapshots in `context/` (`snapshots`, lifecycle `snapshotRetention`) and, while `debug` is on, one
debug log per session in `daily/`. An instance start attempts maintenance, normally spaced by
`snapshotRetention.sweepIntervalHours`. Retention is not a total-disk bound: active sessions and
unresolved quarantine can overretain. Both retention blocks are **global config only**: every
project shares the log directory.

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
replayable request. `snapshots: "all"` (the default) serializes every request on the server's main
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

Maintenance failures go to OpenCode's host log independently of `debug`, not directly to the
terminal; explicit `OPENCODE_PRINT_LOGS=1` can still send host logs to stderr. `--status` exposes
failed host-log delivery in its serving process. Saved status and reader quarantine entries are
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

Mode keys are **exact**, not future-version patterns; add each new serving ID's rule as needed.
ICM recommends refusal for compact keys where no explicit user setting exists, but cannot override
the user's allow. An automatic later-Claude mode rule is not implemented. `execute-management`
accepts optional `continuity` in every mode, ordinary call input for queue-review additions and
understanding the retained context does not state. Full contract and carried limits: CP-ctx-065,
`lib/request-mode.ts`, `lib/compact-threshold.ts`, `lib/messages/stored-notices.ts`,
`lib/messages/reset-carrier.ts`, `lib/tools/execute.ts` (canonical code `9acf6b1`).

If `chat.message` provides no authoritative agent identity, ICM emits a bounded invariant warning and does not insert the session into its managed-session map. A later authoritative `chat.message` may enroll the session normally. Cold recovery without persisted agent identity likewise warns and leaves the session outside managed recovery; it does not pin a global or model-only policy.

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
>     // Enable or disable the plugin
>     "enabled": true,
>     // Enable debug logging to ~/.config/opencode/logs/icm/
>     "debug": false,
>     // Notification display: "off", "minimal", or "detailed"
>     "pruneNotification": "detailed",
>     // Notification type: "chat" (in-conversation) or "toast" (system toast)
>     "pruneNotificationType": "chat",
>
>     // Slash commands configuration
>     "commands": {
>         "enabled": true,
>         // Tools /icm sweep must not prune. The default is [] (shown): sweep skips no tool by
>         // name. An explicit list replaces the lower layer's list.
>         "protectedTools": []
>     },
>
>     // Protect from pruning for <turns> message turns past tool invocation
>     "turnProtection": {
>         "enabled": false,
>         "turns": 4
>     },
>
>     // Protect matching file paths from deliberate management. Covers any tool's filePath,
>     // multiedit's per-edit filePath, and apply_patch patchText; see details below.
>     "protectedFilePatterns": [],
>
>     // Protection of managed content (default false: managed directly, nothing to promote).
>     // true: pruning a compressed block, or naming it in compress's replace, needs promote bN first.
>     "protectedCompressedBlocks": false,
>     // true: extract-distilling or pruning already-distilled content needs a promote first.
>     "protectedDistilledOutputs": false,
>
>     // === ICM Context Awareness ===
>     "contextAwareness": {
>         // Master switch for the ICM threshold system
>         "enabled": true,
>         // Management mode: "performance-plus-cache" | "max-task-performance" | "max-coding-performance"
>         "mode": "performance-plus-cache",
>         // Thresholds (percentage of usable capacity). Set to 0 to disable.
>         "thresholds": {
>             // One-time activation. Set to 0 for always-on (DCP-compatible).
>             "activation": 96,
>             // Utilization gate for periodic nudge messages
>             "nudge": 75,
>             // Ambient awareness — injects guidance (disabled in performance-plus-cache)
>             "advisory": 0,
>             // Strong management signal — injects critical notice
>             "critical": 96
>         },
>         // Absolute token count safety net. Set to 0 to disable.
>         "performanceCap": 185000
>     },
>
>     // LLM-driven context management tools
>     "tools": {
>         // Shared settings for all tools
>         "settings": {
>             // Nudge the LLM to use management tools (every <nudgeFrequency> tool results)
>             "nudgeEnabled": true,
>             "nudgeFrequency": 30,
>             // Token limit for compress nudge trigger.
>             // Set to "model" to use the model's full context window.
>             "contextLimit": "model",
>             // Tools whose outputs extract-distill and prune must not touch until promoted.
>             // The default is [] (shown): no tool is protected by name. An explicit list replaces the lower layer's list.
>             "protectedTools": [],
>             // Present applied summary/distillation fields as placeholders (restart to change).
>             "appliedCallPlaceholders": true
>         },
>         // Distills key findings into preserved knowledge before removing raw content
>         "distill": {
>             // "allow" (default) registers the tool; "deny" does not. "ask" behaves as "allow".
>             "permission": "allow",
>             // Show distillation content as a notification
>             "showDistillation": false
>         },
>         // Collapses a range of conversation content into a single summary
>         "compress": {
>             // "allow" (default) registers the tool; "deny" does not. "ask" behaves as "allow".
>             "permission": "allow",
>             // Show summary content as a notification
>             "showCompression": false
>         },
>         // Removes tool content from context without preservation
>         "prune": {
>             // "allow" (default) registers the tool; "deny" does not. "ask" behaves as "allow".
>             "permission": "allow"
>         }
>     }
> }
> ```
>
> </details>

### Mode-Specific Threshold Defaults

When you set a mode, these threshold defaults apply unless you explicitly override them:

| Threshold | `performance-plus-cache` | `max-task-performance` |
|-----------|------------------------|----------------------|
| `activation` | 96 | 85 |
| `advisory` | 0 (disabled) | 90 |
| `critical` | 96 | 96 |

`nudge` and `performanceCap` are global settings (75 and 185K respectively), not affected by mode selection. Setting `max-coding-performance` currently behaves as `performance-plus-cache`.

Setting `contextAwareness.enabled: false` disables the ICM threshold system and context-awareness tracking. The system prompt's tool guidance still injects if any tool is enabled, but there is no context reporting, no advisory/critical notices, and no threshold-gated nudges.

### Protected Tools

Applied-call presentation is configured separately from protection:

| Setting | Effect | Default |
|---|---|---|
| `tools.settings.appliedCallPlaceholders` | Replace qualifying applied staging-call summary/distillation text with fixed placeholders. `false` restores full input text and omits its system-prompt explanation. Init-only: restart OpenCode after changing it. | `true` |

Turning this off changes earlier request bytes once. If the first transform after restart finds applied calls to restore, this feature charges only their restored input difference, not the whole current view, until a response created after that transform supplies usage. Undo removing that reading resumes the charge. A session first transformed without applied-call records never arms it. Returning to a pre-placeholder build cannot price that restoration: use fresh sessions near the input limit. Post-execute estimates do not credit placeholder relief until a qualifying provider reading, so they can temporarily stay high.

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

### DCP-Compatible (Always-On) Behavior

To replicate DCP's always-visible context management (tools and injection from early in the session):

```jsonc
{
    "contextAwareness": {
        "mode": "max-task-performance",
        "thresholds": {
            "activation": 0,
            "advisory": 1
        }
    },
    "tools": {
        "settings": {
            "nudgeFrequency": 10
        }
    }
}
```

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

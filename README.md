# Intelligent Context Management (ICM)

Edited by: Partner-GPT 2026-09-05T23:20-05:00 — document unreleased CP-ctx-053 exact-Opus ordinary body accounting
Edited by: Principal-GPT 2026-09-06T02:47-05:00 — distinguish local estimates from duration guarantees and state the legacy projection-base contract
Edited by: Partner-Opus 2026-09-17T23:09-05:00 — CP-ctx-058 L9: replace the Opus-only/unchanged-overflow/twin description with the as-built model coverage, notice and fallback semantics, transition limits, Bun requirement and measured cost
Edited by: Associate-Opus 2026-09-18T06:15-05:00 — CP-ctx-058 L9-U: model coverage reflects the withdrawn Phase-B tokenizers (five routes now take the general-purpose estimate), measured package cost, compact WASM core planned
Edited by: Partner-Opus 2026-09-18T14:53:38-05:00 — CP-ctx-058 L10a: the user withdrew the one-shot "token counts are approximate" notice as unactionable; replace its paragraph with where the basis is actually recorded (debug log) and drop the two trailing "says so once per session" clauses that depended on it
Edited by: Partner-Opus 2026-09-18T16:49:06-05:00 — CP-ctx-058 L10c: the user struck the agent-facing `basis:` line in `<context-topology>` on the same reasoning ("That also should be removed"), so the sentence above calling it unaffected is corrected and the debug log is now stated as the only place the counter is named

> **Status: v1.0.0 — In Development.** Feature-complete, pending runtime testing and initial release. Not yet published as a package.

A conservation-first context management plugin for [OpenCode](https://github.com/anomalyco/opencode). Forked from [Dynamic Context Pruning (DCP) v2.0.0](https://github.com/Tarquinen/opencode-dynamic-context-pruning), redesigned with a fundamentally different philosophy: context is cognitive architecture, not debt.

## What ICM Does

ICM gives the model tools and guidance to manage its own context window intelligently — pruning, distilling, and compressing content when capacity genuinely threatens reasoning quality. Unlike traditional approaches that treat context accumulation as a problem to solve continuously, ICM defaults to retention and activates management only when configured thresholds are reached.

The model's context window is its working mind. What it holds — and how it interrelates — shapes what it can reason about, connect, and discover. Premature pruning destroys information density that the model needs to make good decisions about what to keep and what to release. ICM is designed so that when management does occur, it happens with maximum information available — producing better decisions about what matters.

### Model-specific token counting (on this branch; not yet released)

ICM counts your context locally to decide what is worth managing. By default it estimates with a general-purpose counter. Where a model's real tokenizer is available and has been checked against that model's own reference counts, ICM uses that instead, so its estimate matches how the provider will actually count. Provider usage stays authoritative either way — this changes ICM's local estimate, not your bill.

**How a model is treated.** Every route is one of three things:

| Treatment | What it means | Routes |
|---|---|---|
| **Exact** | The model's own tokenizer, checked against that model's reference counts | `anthropic/opus-5`, `anthropic/sonnet-5` |
| **Class proxy** | A conformed tokenizer for the model's *class*, not yet confirmed against the hosted route itself | the three `openai/gpt-*` routes (o200k) |
| **Fallback** | No qualified tokenizer, so ICM uses its general-purpose estimate | `anthropic/fable-5-1`; `opencode/kimi-k3`, `opencode-go/glm-5.3`, `opencode-go/deepseek-v4-pro`; both `google/antigravity-gemini-*` routes; and any model not listed |

A class proxy is deliberately not called exact. Each counter is conformed offline against official reference counts, but nothing has yet confirmed that the hosted route serves that same tokenizer — so ICM reports what it has established rather than what it hopes.

**Where this is recorded.** Which counter a session actually used is written to the debug log, not announced to you: `ordinaryBodyProfileId` on each `Context usage updated` entry, alongside the registry's own selection and preparation-failure warnings. An earlier build on this branch also raised a one-off "token counts are approximate" message in the conversation; it was withdrawn on 2026-09-18 because it told a reader nothing they could act on. A `basis:` line inside the agent-facing `<context-topology>` block named the same thing to the agent, and was withdrawn the same day on the same reasoning — so the debug log is now the only place the counter is named.

**Adding a model.** `testing/model-tokenizers/cp-ctx-058/README.md` is the procedure for qualifying a route — generate fixtures, run the conformance comparison, commit the result the registration points at. A model outside the table is not broken: it takes the fallback, and the debug log records that it did.

**Limits worth knowing.**

- **A held count keeps its counter.** When a session is already carrying an estimate, it keeps the counter that produced it until a fresh usable provider measurement replaces it — including across a model switch. Mixing two arithmetics inside one calculation is worse than carrying a slightly stale one.
- **Overflow follows the same rule.** A route with a qualified profile is projected in that profile's own arithmetic with no correction factor; `anthropicTokenFactor` reaches only an unqualified Claude route.
- **Bun is the runtime that matters.** OpenCode launches ICM under Bun, not Node. Every backend is verified on Node, Windows Bun and Linux Bun, and all three produce byte-identical counts — but a change to asset loading must be re-checked on Bun specifically, because a Node-only test pass has already missed a Bun-only failure once.

**What it costs.** The package is 2.0 MB packed / 7.2 MB unpacked across 594 files. **No model vocabulary ships inside it.** An earlier build on this branch vendored four open-weight vocabularies to count Kimi, GLM, DeepSeek and Gemini exactly; they were withdrawn before release on resident memory, measured at roughly 0.8 GiB on Node and 1.3 GiB on Bun with all four loaded — the size of an OpenCode instance — with nothing evicting them for the life of the process. Nothing was found wrong with the counting rules themselves, and the offline conformance they passed is retained as the acceptance oracle for a compact WebAssembly tokenizer core, which is planned to restore exact counting for those routes at a small fraction of that footprint. Until it lands, `opencode/kimi-k3`, `opencode-go/glm-5.3`, `opencode-go/deepseek-v4-pro` and both Gemini routes take the general-purpose estimate, recorded in the debug log. Full figures and method: CP-ctx-058 §10.1.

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

> **Not yet published.** ICM is under active development and not yet available as an npm package. The package name and publication details will be determined before initial release. The instructions below describe the intended installation once published.

Add to your OpenCode config:

```jsonc
// opencode.jsonc
{
    "plugin": ["<package-name>@latest"]  // Package name TBD
}
```

Restart OpenCode. ICM activates automatically based on your configured mode and thresholds.

It is recommended to disable OpenCode's built-in `compaction.prune` when using ICM, as prune() is cache-destructive and redundant when ICM handles context management:

```jsonc
// opencode.jsonc
{
    "compaction": { "prune": false }
}
```

Auto-compaction remains active as a failsafe.

### For Development / Local Testing

Clone the repo and link locally:

```bash
cd intelligent-context-management-v1.0.0
npm install && npm run build
```

Then reference the local path in your OpenCode config:

```jsonc
// opencode.jsonc
{
    "plugin": ["./path/to/intelligent-context-management-v1.0.0"]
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

**Asynchronous Task returns are reached at two scales.** When a background Task completes, the host delivers its result as a callback message rather than as a tool output. Its **returned content** is addressed by a compound ref (`msg0042-task_result`) for `prune` and `extract-distill`. A raw region needs no promotion when Task is absent from `tools.settings.protectedTools`; when that list protects Task, `icm-cmd promote msgNNNN` grants the region for the current phase. A journal body always requires a phase grant before further body management. Its **message ref** (`msg0042`) is what `compress` ranges and `preserve` take. Body operations replace only the named region and leave the `<task id=… state=…>` envelope intact, so the outcome and the child session handle survive and the full transcript remains retrievable.

**Permissions**: Each tool can be set to `"allow"` (auto-approve), `"ask"` (prompt user), or `"deny"` (tool not registered). Defaults: prune=allow, distill=allow, compress=ask.

## No Automatic Strategies

ICM does not run automatic pruning strategies. All context management is deliberate and occurs in management phases: ICM surfaces eligible tool outputs in the manageable-items list, and the agent manages them with the manual tools (extract-distill, compress, prune). Duplicate reads and errored tool calls are not auto-pruned — they appear in the list for the agent to assess.

> DCP's inherited `deduplication`, `supersedeWrites`, and `purgeErrors` strategies were removed in ICM (CP-ICM-remove-automatic-strategies): they adjudicated agent content outside management phases, and deduplication was content-blind. The manual `prune` tool retains the errored-input-stripping capability.

## Commands

<!-- Edited by: Partner-GPT 2026-09-05T14:28-05:00 — CP-ctx-054 B: name stats populations and distinguish sweep inoperability from unknown metadata. -->

| Command | Description |
|---------|-------------|
| `/icm` | Show available commands |
| `/icm context` | Token usage breakdown by category (system, user, assistant, tools), management savings, and the effective protection configuration (`Protection (effective)`: the three protected-tool lists, user-message protection, file patterns, the governing step hold, promotion) |
| `/icm stats` | Active managed tool-output and currently omitted-message counts, separately from cumulative managed-token estimates. Saved-session counts sum only readable histories with available host raw; excluded sessions are reported and contribute to none of the totals |
| `/icm sweep` | Prune all tool outputs since the last user message. Optional count: `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages`, and step protection. Known bodyless or nonterminal outputs are skipped as inoperable; missing protection metadata is reported separately as unknown. Each output counts under its first matching skip category |
| `/icm help` | Detailed help information |

## Architecture Overview

### Hook Lifecycle

ICM operates through these OpenCode plugin hooks:

1. **System Prompt Transform** (`experimental.chat.system.transform`): Injects the ICM system prompt into `output.system[]`. Present from turn 1 — no activation gate on the prompt itself. Part of the static cached prefix. Conditional sections render based on mode (cyclic vs. active) and enabled tools.

2. **Message Transform** (`experimental.chat.messages.transform`): Runs on every turn. Updates context usage tracking, syncs the tool cache, re-applies existing prune/distill results to the outgoing messages, and gates operational injection.

3. **Command Execute** (`command.execute.before`): Handles `/icm` slash commands.

4. **Session Forked** (`experimental.session.forked`): When OpenCode exposes the CP-008 fork-coordination hook, copies and remaps ICM's per-session state file before the fork's first message. Stock OpenCode builds without this hook continue to fork with fresh ICM state; the ACF OpenCode fork includes the patch path for fork-state inheritance.

### Operational Injection Gating

Operational content (context utilization %, prunable-tools list, nudges, advisory/critical notices) is injected only when **both** conditions are met:

1. ICM has activated (`state.contextAwareness.activated === true`)
2. At least one configured threshold is currently met (advisory or critical)

This means "dormant" behavior emerges naturally from thresholds being unmet — not from hard-coded gates. If you configure advisory=90 in `performance-plus-cache` mode, advisory injection will fire at 90% even though the mode's default is 0.

### Cache-Aware Design

ICM is designed to minimize cache invalidation — zero at the system tier, minimal at the message tier:

- **System prompt**: Static from turn 1. Never changes, never removed. Zero cost after initial cache.write.
- **Tool definitions**: Static from turn 1. ~2K tokens total, part of the cached prefix.
- **Operational injection**: Targets recent messages (typically already `cache.write`). Minimal cache impact — content before the injection point remains `cache.read`.
- **Management operations**: Only cause message-tier invalidation from the modification point forward. Tools + system + earlier messages remain cached.

### Compaction Survival

The `activated` flag persists across OpenCode auto-compaction. If compaction fires, ICM remains activated and resumes threshold-aware injection on the next turn. The system prompt, living in `output.system[]` (not in messages), is architecturally immune to compaction.

### Subagents

ICM manages primary and subagent sessions by default. `contextAwareness.disabledAgents` is a subagent-only hard-off list: a listed subagent receives no ICM context management, and `agentOverrides` cannot re-enable it. The primary session is always managed.

If OpenCode automatic compaction is explicitly disabled (`compaction.auto: false`), every name in `disabledAgents` has neither ICM management nor native automatic continuation. ICM emits a one-shot error diagnostic for that configuration, but the diagnostic itself does not provide protection.

## Configuration

ICM uses `icm.jsonc` (or `icm.json`) for configuration. Legacy `dcp.jsonc`/`dcp.json` files are detected as a migration fallback with a deprecation warning.

- **Global**: `~/.config/opencode/icm.jsonc`
- **Config dir**: `$OPENCODE_CONFIG_DIR/icm.jsonc` — if `OPENCODE_CONFIG_DIR` is set
- **Project**: `.opencode/icm.jsonc` — in your project's `.opencode` directory

**Precedence**: Defaults → Global → Config Dir → Project. Each level overrides the previous. Per-agent override objects merge sparsely by agent and by individual leaf across these layers.

Restart OpenCode fully after making ICM config changes. Within one running process, a session's enrolled policy is immutable. A process restart reloads the current config, and a session with authoritative agent identity derives a fresh policy when `chat.message` enrolls it again or when cold recovery restores it from persisted state; the old process-local policy is not persisted across the restart.

### Per-agent context-awareness overrides

`contextAwareness.agentOverrides` can sparsely override an exact agent name's mode, thresholds, and accumulation intervals. Omitted leaves inherit the fully merged global `contextAwareness` values; setting a mode does not reset that agent's threshold or interval leaves.

Mode selection at enrollment uses this precedence:

1. `agentOverrides[agent].mode`
2. legacy `agentModes[agent]`
3. legacy `modelModes[enrollmentModel]`
4. global `contextAwareness.mode`

Threshold and accumulation-interval leaves use `agentOverrides[agent]` when explicitly present and otherwise inherit global values. Agent and model changes observed after enrollment do not reselect the policy. If the enrolled configured mode is `auto`, later system hooks may re-resolve only `resolvedMode` from the current model context limit and the global auto cutoff; they do not change the enrolled mode source, thresholds, intervals, agent, or enrollment model.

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
>         // Tools /icm sweep must not prune. Omit the key to keep ICM's defaults (shown);
>         // an explicit list replaces them, and [] turns sweep protection off.
>         "protectedTools": ["task", "write", "edit", "multiedit", "apply_patch", "skill", "question"]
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
>             // Omit the key to keep ICM's defaults (shown); an explicit list replaces them, and [] turns this protection off.
>             "protectedTools": ["task", "write", "edit", "multiedit", "apply_patch", "skill", "question"]
>         },
>         // Distills key findings into preserved knowledge before removing raw content
>         "distill": {
>             // Permission mode: "allow" (no prompt), "ask" (prompt), "deny" (tool not registered)
>             "permission": "allow",
>             // Show distillation content as a notification
>             "showDistillation": false
>         },
>         // Collapses a range of conversation content into a single summary
>         "compress": {
>             // Permission mode: "ask" (prompt), "allow" (no prompt), "deny" (tool not registered)
>             "permission": "ask",
>             // Show summary content as a notification
>             "showCompression": false
>         },
>         // Removes tool content from context without preservation
>         "prune": {
>             // Permission mode: "allow" (no prompt), "ask" (prompt), "deny" (tool not registered)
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

Protection is **per relation**, and each relation has its own list:

| List | Governs | Default |
|---|---|---|
| `tools.settings.protectedTools` | extract-distill and prune — for synchronous tool outputs and asynchronous Task callback regions alike | `task`, `write`, `edit`, `multiedit`, `apply_patch`, `skill`, `question` |
| `tools.compress.protectedTools` | compress anchoring: a protected synchronous output remains with its containing message's reasoning and assistant text, while other outputs in that message remain compress candidates unless independently protected or preserved; a protected asynchronous Task callback keeps its whole containing message | `task` |
| `commands.protectedTools` | `/icm sweep` | the same seven |

**Each list replaces, it does not add.** An absent key inherits the default (or the lower config layer's list); an explicit list is used exactly as written; `[]` turns that protection off. To protect a tool, add it to the list; to unprotect one, leave it out — the schema default shows what ICM ships with, and the list in force is the list you see. To extend the defaults, restate them alongside the additions. Config layers — global (`$XDG_CONFIG_HOME/opencode/icm.jsonc`), `$OPENCODE_CONFIG_DIR/icm.jsonc`, then the project's `.opencode/icm.jsonc` — replace in that order for tool-name lists; `protectedFilePatterns` is the one list that accumulates across layers.

Protection is not absolute: `icm-cmd promote` makes a protected output eligible for the current management phase (it releases every promotion-liftable tool relation that holds it), and promotions clear when the phase ends. `protectedFilePatterns` and step protection are holds promotion does not lift, and another protected output, a user-authored message, or an output named in `preserve` can independently keep a message from being folded regardless of any one promotion; that parent survival does not by itself preserve every co-located output.

**Task protection is representation-independent, per relation.** `tools.settings.protectedTools` governs body management for a Task return whether the host delivers it synchronously as a tool output or asynchronously as a callback message; `tools.compress.protectedTools` governs anchoring for both. An async callback's returned content is addressed by a compound ref (`msg0042-task_result`) exactly as a tool output's content is, and prune and extract-distill replace only that region — the surrounding `<task id=… state=…>` record, carrying the outcome and the child session handle, is preserved, so the full result stays retrievable from session storage.

**Worked example — unprotect Task everywhere, keep the other six defaults.** Edit the deployed config and restart OpenCode (ICM config is read at startup only):

```jsonc
"commands": { "protectedTools": ["write", "edit", "multiedit", "apply_patch", "skill", "question"] },
"tools": {
    "settings": { "protectedTools": ["write", "edit", "multiedit", "apply_patch", "skill", "question"] },
    "compress": { "protectedTools": [] }
}
```

Each key can be edited alone: dropping `task` from `tools.settings` alone leaves its returns body-manageable but still compress anchors; dropping it from `compress` alone leaves them body-protected but no longer anchors. `/icm context` prints the protection in force, so a slip (a mistyped key, the wrong file, a forgotten third list) is visible before it costs a session.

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

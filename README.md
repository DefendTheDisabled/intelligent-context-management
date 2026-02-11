# Intelligent Context Management (ICM)

> **Status: v1.0.0 — In Development.** Feature-complete, pending runtime testing and initial release. Not yet published as a package.

A conservation-first context management plugin for [OpenCode](https://github.com/anomalyco/opencode). Forked from [Dynamic Context Pruning (DCP) v2.0.0](https://github.com/Tarquinen/opencode-dynamic-context-pruning), redesigned with a fundamentally different philosophy: context is cognitive architecture, not debt.

## What ICM Does

ICM gives the model tools and guidance to manage its own context window intelligently — pruning, distilling, and compressing content when capacity genuinely threatens reasoning quality. Unlike traditional approaches that treat context accumulation as a problem to solve continuously, ICM defaults to retention and activates management only when configured thresholds are reached.

The model's context window is its working mind. What it holds — and how it interrelates — shapes what it can reason about, connect, and discover. Premature pruning destroys information density that the model needs to make good decisions about what to keep and what to release. ICM is designed so that when management does occur, it happens with maximum information available — producing better decisions about what matters.

## How ICM Differs from DCP

ICM shares DCP's tools and automatic strategies but redesigns when and why management occurs.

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
// dcp.jsonc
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

### Performance Cap

An absolute token count (default: 185K) that triggers activation and a one-shot performance cap notice when operational injection is occurring. Protects against performance degradation on models with very large context windows where percentage-based thresholds (computed against usableCapacity) may not fire until well past the point where reasoning quality degrades.

Percentage thresholds are computed against `usableCapacity` (contextLimit minus thinking/output budget), not the full context window. For current models this means critical fires well before the cap. The cap becomes essential as context windows grow:

| Model | Context Window | Usable Capacity† | 96% Critical fires at | 185K Cap | Which Fires First? |
|-------|---------------|------------------|----------------------|----------|-------------------|
| Claude Opus (200K) | 200K | ~168K | ~161K | 185K | Critical |
| Future 256K model | 256K | ~224K | ~215K | 185K | Cap |
| Future 512K model | 512K | ~480K | ~461K | 185K | Cap — critical |

† Usable capacity varies by model and thinking budget. Values shown assume ~32K thinking reservation.

### Dual-Denominator System

ICM uses two percentage calculations internally:

- **`thresholdPct`**: Computed against `usableCapacity` (context window minus output/thinking reservation). Used for all internal threshold comparisons. The model never sees this value.
- **`displayPct`**: Computed against `contextLimit` (model's full context window). Shown to the model as `[context: N%]`. Matches the TUI display.

This ensures thresholds fire at the same effective capacity across models with different thinking budgets while the model sees percentages consistent with what the TUI reports.

## Tools

ICM provides three agent-directed tools inherited from DCP. The model decides when to use them based on its judgment — there are no mandatory triggers or schedules.

### `prune`

Remove tool outputs that no longer serve the model's goals. No preservation — content is replaced with a placeholder. Best for completed tasks, noise, and content that has been fully processed.

### `distill`

Distill tool outputs into concentrated knowledge, then release the originals. Preserves signal while freeing space. Best for research material, file reads, and content where key findings should be retained.

### `compress`

Collapse a conversation range into the model's synthesis. Replaces the raw message sequence with a summary. Best for completed task sequences, exploration phases, and long exchanges that can be summarized.

**Permissions**: Each tool can be set to `"allow"` (auto-approve), `"ask"` (prompt user), or `"deny"` (tool not registered). Defaults: prune=allow, distill=allow, compress=ask.

## Automatic Strategies

Rule-based strategies that run automatically on every request with zero LLM cost:

| Strategy | Default | Description |
|----------|---------|-------------|
| **Deduplication** | Enabled | Identifies repeated tool calls (same tool, same arguments) and keeps only the most recent output |
| **Supersede Writes** | Disabled | Removes write tool calls for files that have subsequently been read |
| **Purge Errors** | Enabled | Prunes tool inputs for tools that returned errors after a configurable number of turns (default: 4). Error messages are preserved |

Session history is never modified — strategies replace content with placeholders before sending requests to the LLM.

## Commands

ICM provides a `/dcp` slash command with subcommands (command name inherited from DCP; may be renamed in a future release):

| Command | Description |
|---------|-------------|
| `/dcp` | Show available commands |
| `/dcp context` | Token usage breakdown by category (system, user, assistant, tools) and pruning savings |
| `/dcp stats` | Cumulative pruning statistics |
| `/dcp sweep` | Prune all tools since last user message. Optional count: `/dcp sweep 10` prunes the last 10. Respects `commands.protectedTools` |
| `/dcp help` | Detailed help information |

## Architecture Overview

### Hook Lifecycle

ICM operates through three OpenCode plugin hooks:

1. **System Prompt Transform** (`experimental.chat.system.transform`): Injects the ICM system prompt into `output.system[]`. Present from turn 1 — no activation gate on the prompt itself. Part of the static cached prefix. Conditional sections render based on mode (cyclic vs. active) and enabled tools.

2. **Message Transform** (`experimental.chat.messages.transform`): Runs on every turn. Updates context usage tracking, syncs the tool cache, runs automatic strategies (deduplication, supersede-writes, purge-errors), processes prune/distill results, and gates operational injection.

3. **Command Execute** (`command.execute.before`): Handles `/dcp` slash commands.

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

ICM is disabled for subagents. Subagent context management would interfere with the summarization behavior that produces concise returns to the parent agent.

## Configuration

ICM currently uses `dcp.jsonc` (or `dcp.json`) for configuration (config file naming inherited from DCP; may be renamed before release):

- **Global**: `~/.config/opencode/dcp.jsonc`
- **Config dir**: `$OPENCODE_CONFIG_DIR/dcp.jsonc` — if `OPENCODE_CONFIG_DIR` is set
- **Project**: `.opencode/dcp.jsonc` — in your project's `.opencode` directory

**Precedence**: Defaults → Global → Config Dir → Project. Each level overrides the previous.

Restart OpenCode after making config changes.

> <details>
> <summary><strong>Default Configuration</strong> (click to expand)</summary>
>
> ```jsonc
> {
>     // Enable or disable the plugin
>     "enabled": true,
>     // Enable debug logging to ~/.config/opencode/logs/dcp/
>     "debug": false,
>     // Notification display: "off", "minimal", or "detailed"
>     "pruneNotification": "detailed",
>     // Notification type: "chat" (in-conversation) or "toast" (system toast)
>     "pruneNotificationType": "chat",
>
>     // Slash commands configuration
>     "commands": {
>         "enabled": true,
>         // Additional tools to protect from pruning via commands (e.g., /dcp sweep)
>         "protectedTools": []
>     },
>
>     // Protect from pruning for <turns> message turns past tool invocation
>     "turnProtection": {
>         "enabled": false,
>         "turns": 4
>     },
>
>     // Protect file operations from pruning via glob patterns
>     // Patterns match tool parameters.filePath (e.g. read/write/edit)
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
>             // Additional tools to protect from pruning
>             "protectedTools": []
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
>     },
>
>     // Automatic pruning strategies (rule-based, zero LLM cost)
>     "strategies": {
>         // Remove duplicate tool calls (same tool with same arguments)
>         "deduplication": {
>             "enabled": true,
>             // Additional tools to protect from deduplication
>             "protectedTools": []
>         },
>         // Prune write tool inputs when the file has been subsequently read
>         "supersedeWrites": {
>             "enabled": false
>         },
>         // Prune tool inputs for errored tools after X turns
>         "purgeErrors": {
>             "enabled": true,
>             // Number of turns before errored tool inputs are pruned
>             "turns": 4,
>             // Additional tools to protect from error purging
>             "protectedTools": []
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

These tools are always protected from pruning:
`task`, `todowrite`, `todoread`, `distill`, `compress`, `prune`, `batch`, `write`, `edit`, `plan_enter`, `plan_exit`

The `protectedTools` arrays in each section add to this default list.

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

The `protectedFilePatterns` array accepts glob patterns matched against tool parameters. File operations matching these patterns are protected from pruning.

```jsonc
{
    "protectedFilePatterns": ["**/project-state.md", "**/AGENTS.md"]
}
```

## Heritage and Status

ICM is forked from [Dynamic Context Pruning (DCP) v2.0.0](https://github.com/Tarquinen/opencode-dynamic-context-pruning) by [tarquinen](https://github.com/Tarquinen). DCP's tools, automatic strategies, command system, configuration infrastructure, and plugin architecture form the foundation that ICM builds on. The redesign introduces the conservation-first philosophy, threshold-activated management, modes of management, and cache-aware design — a different project with a different philosophy built on an excellent foundation.

ICM is currently in active development. Several artifacts inherited from DCP have not yet been renamed (config file `dcp.jsonc`, `/dcp` command, package metadata). These will be addressed before initial release. A partnership/merge with DCP upstream will be proposed once ICM has been validated in real-world use.

## License

AGPL-3.0-or-later

# ICM Pre-Release Changes

Tracking document for DCP→ICM transition work required before initial release.

## Guiding Principle

ICM is forked from tarquinen's DCP. He built the foundation — tools, strategies, plugin architecture, command system, configuration infrastructure. That work is credited and that credit is permanent.

**Rename for functional coherence, not authorship confusion.** Where "DCP" is user-facing and creates confusion (commands, config files, UI, notifications), it becomes ICM. Tarquinen's credit lives where it belongs: README heritage section, git history, LICENSE. The `author` field reflects who built ICM, not who built the upstream it forked from — standard open-source practice.

If and when tarquinen considers merging ICM back into DCP, the attribution trail should make it obvious: ICM was built on his foundation.

---

## Changes Required

### 1. Package Identity

| Item | Current (DCP) | Target (ICM) | Notes |
|------|---------------|--------------|-------|
| `package.json` name | `@tarquinen/opencode-dcp` | `@defendthedisabled/intelligent-context-management` | |
| `package.json` version | `2.0.0` | `1.0.0` | ICM's own versioning |
| `package.json` description | "...pruning obsolete tool outputs..." | Rewrite for ICM | |
| `package.json` keywords | `pruning, optimization` | Add `context-management, icm` | Keep existing relevant keywords |
| `package.json` repository | tarquinen's DCP repo URL | `https://github.com/DefendTheDisabled/intelligent-context-management` | |
| `package.json` bugs | tarquinen's DCP issues URL | `https://github.com/DefendTheDisabled/intelligent-context-management/issues` | |
| `package.json` homepage | tarquinen's DCP readme URL | `https://github.com/DefendTheDisabled/intelligent-context-management#readme` | |
| `package.json` author | `tarquinen` | `defendthedisabled` | ICM author is its builder. Tarquinen credited via README heritage + git history. |
| `package.json` script `"dcp"` | `"dcp": "tsx scripts/print.ts"` | ~~`"icm": "tsx scripts/print.ts"`~~ | **Resolved by removal**: the script and `scripts/print.ts` were removed |
| `package-lock.json` name | `@tarquinen/opencode-dcp` | Regenerates from package.json | |

### 2. Config Files

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| Config filename | `dcp.jsonc` / `dcp.json` | `icm.jsonc` / `icm.json` | `lib/config.ts` (lines 653-702) |
| Schema filename | `dcp.schema.json` | `icm.schema.json` | Root file + `lib/config.ts` line 720 |
| Schema `$id` | DCP GitHub raw URL | ICM schema URL | `dcp.schema.json` line 3 |
| Schema title | `"DCP Plugin Configuration"` | `"ICM Plugin Configuration"` | `dcp.schema.json` line 4 |
| Schema description | `"...Dynamic Context Pruning plugin"` | `"...Intelligent Context Management plugin"` | `dcp.schema.json` line 5 |
| Schema field descriptions | `"Enable or disable the DCP plugin"` etc. | Update DCP→ICM in descriptions | `dcp.schema.json` throughout |
| Global config path | `~/.config/opencode/dcp.jsonc` | `~/.config/opencode/icm.jsonc` | `lib/config.ts` |
| Config dir path | `$OPENCODE_CONFIG_DIR/dcp.jsonc` | `$OPENCODE_CONFIG_DIR/icm.jsonc` | `lib/config.ts` |
| Project config path | `.opencode/dcp.jsonc` | `.opencode/icm.jsonc` | `lib/config.ts` |
| **Migration**: read old `dcp.jsonc` as fallback | N/A | Consider fallback for DCP users migrating | New logic in config.ts |

### 3. Commands

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| Command name | `/dcp` | `/icm` | `index.ts` line 95, `lib/hooks.ts` line 256 |
| Command description | `"Show available DCP commands"` | `"Show available ICM commands"` | `index.ts` line 97 |
| Help banner | `"DCP Commands"` | `"ICM Commands"` | `lib/commands/help.ts` line 23 |
| Help command refs | `/dcp context`, `/dcp stats`, `/dcp sweep` | `/icm context`, `/icm stats`, `/icm sweep` | `lib/commands/help.ts` lines 26-28 |
| Stats banner | `"DCP Statistics"` | `"ICM Statistics"` | `lib/commands/stats.ts` line 30 |
| Context banner | `"DCP Context Analysis"` | `"ICM Context Analysis"` | `lib/commands/context.ts` line 214 |
| Context comparison | `"Without DCP: ~..."` | `"Without ICM: ~..."` | `lib/commands/context.ts` line 246 |
| Sweep banner | `"DCP Sweep"` | `"ICM Sweep"` | `lib/commands/sweep.ts` lines 72, 92 |

### 4. UI and Notifications

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| Stats header | `"▣ DCP \| ..."` | `"▣ ICM \| ..."` | `lib/ui/utils.ts` line 23 |
| Prune toast title | `"DCP: Prune Notification"` | `"ICM: Prune Notification"` | `lib/ui/notification.ts` line 146 |
| Compress toast title | `"DCP: Compress Notification"` | `"ICM: Compress Notification"` | `lib/ui/notification.ts` line 221 |
| Config error toasts | `"DCP: Invalid config"` etc. | `"ICM: Invalid config"` etc. | `lib/config.ts` lines 580, 929, 978, 1024 |

### 5. Storage and Logging

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| State persistence dir | `storage/plugin/dcp/` | `storage/plugin/icm/` | `lib/state/persistence.ts` line 41 |
| Log directory | `logs/dcp/` | `logs/icm/` | `lib/logger.ts` line 13 |
| **Migration**: read old `dcp/` state as fallback | N/A | Consider fallback for existing sessions | New logic in persistence.ts |

### 6. Internal Sentinels and Comments

| Item | Current (DCP) | Target (ICM) | File | Decision |
|------|---------------|--------------|------|----------|
| Error sentinels | `__DCP_CONTEXT_HANDLED__` etc. | `__ICM_CONTEXT_HANDLED__` etc. | `lib/hooks.ts` lines 276-311 | Change — internal coherence |
| Init log message | `"DCP initialized"` | `"ICM initialized"` | `index.ts` line 28 | Change |
| Subagent skip log | `"Skipping DCP system prompt..."` | `"Skipping ICM system prompt..."` | `lib/hooks.ts` line 186 | Change |
| Config comment | `"Set tool permissions from DCP config"` | `"Set tool permissions from ICM config"` | `index.ts` line 117 | Change |
| Activation comment | `"backward compatible with DCP"` | Keep or rephrase | `lib/hooks.ts` line 74 | **Keep** — useful context |
| **persistence.ts module comment** | `"State persistence module for DCP plugin"` | Rephrase | `lib/state/persistence.ts` lines 2-4 | Change header, keep DCP path note |
| **stats.ts module comment** | `"DCP Stats command handler"` | `"ICM Stats command handler"` | `lib/commands/stats.ts` line 2 | Change |
| **help.ts module comments** | `"DCP Help command handler"` etc. | `"ICM Help command handler"` etc. | `lib/commands/help.ts` lines 2-3 | Change |
| **sweep.ts module comment** | `"DCP Sweep command handler"` | `"ICM Sweep command handler"` | `lib/commands/sweep.ts` line 2 | Change |
| **context.ts module comment** | `"DCP Context Command"` | `"ICM Context Command"` | `lib/commands/context.ts` line 2 | Change |

### 7. Scripts and Testing

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| Script filename | `opencode-dcp-stats` | **Resolved by removal** | `scripts/opencode-dcp-stats` (removed) |
| Script internal refs | DCP references throughout | **Resolved by removal** | `scripts/opencode-dcp-stats` (removed) |
| Test script filename | `test-dcp-cache.sh` | **Resolved by removal** | `tests/test-dcp-cache.sh` (removed) |
| Test script refs | DCP references | **Resolved by removal** | `tests/test-dcp-cache.sh` (removed) |
| Print script usage | `"bun run dcp [TYPE]..."` | **Resolved by removal** | `scripts/print.ts` (removed) |
| Scripts README | DCP CLI references throughout | **Resolved by removal** | `scripts/README.md` (removed; it documented only `scripts/print.ts`) |

The other DCP analysis scripts, `scripts/opencode-find-session`, `scripts/opencode-session-timeline` and `scripts/opencode-token-stats`, were removed with them, as were the `assets/images/dcp-demo*.png` images.

### 8. Documentation Files

| Item | Current (DCP) | Target (ICM) | File |
|------|---------------|--------------|------|
| CONTRIBUTING.md | `"Contributing to DCP"` / `"Dynamic Context Pruning (DCP)"` | Rewrite for ICM | `CONTRIBUTING.md` |
| CONTRIBUTING.md CLA | References "project maintainer(s)" | **Deferred**: CONTRIBUTING.md is to be rewritten with the ACF-wide contribution standards; its AGPL/CLA text is not current policy | `CONTRIBUTING.md` |
| **README.md** | Already updated for ICM | **Done** — verify after other changes | `README.md` |

### 9. Explicitly Retained (Attribution)

These items **stay as-is** to preserve tarquinen's credit:

| Item | Value | Why Retained |
|------|-------|-------------|
| `package.json` license | `"MIT"` | ICM is MIT-licensed. DCP's pre-AGPL code is used under its original MIT licence, and its later code under MIT with Daniel Smolsky's permission, granted November 18, 2026. |
| `LICENSE` file | MIT text | ICM's own MIT licence. DCP's attribution and original MIT licence text are reproduced in `THIRD_PARTY_NOTICES.md`. |
| Git history | All DCP commits | Foundation record: DCP's commits stay unchanged, hashes and signatures included. At publication, a one-time rewrite replaces only the contact address on ICM's own commits after the fork point; development continues on that rewritten line. |
| README "Licence and credits" section | Links to DCP repo and tarquinen | Permanent acknowledgment. |
| Code comment `lib/hooks.ts:74` | `"backward compatible with DCP"` | Useful context, credits origin. |
| `THIRD_PARTY_NOTICES.md` | DCP origin, tarquinen authorship | Added with the MIT relicensing. |

---

## Migration Considerations

### Config File Migration
When ICM looks for `icm.jsonc`, it should fall back to reading `dcp.jsonc` if the ICM config doesn't exist. This eases migration for anyone testing ICM who has existing DCP configs. Log a deprecation notice.

### State Persistence Migration
Similarly, `storage/plugin/icm/` should fall back to reading from `storage/plugin/dcp/` for existing sessions. Existing session state is compatible — the data format hasn't changed.

### Existing User Workflows
The `/dcp` → `/icm` command rename will break muscle memory. Consider registering `/dcp` as an alias that shows a one-time deprecation notice pointing to `/icm`.

---

## New Features (Pre-Release)

### 10. `/icm modes` — In-Session Mode Switching

Add a new subcommand `/icm modes <mode>` (or `/icm mode <mode>`) that lets users switch between management modes during a live session without restarting OpenCode.

| Subcommand | Effect |
|------------|--------|
| `/icm modes task` | Switch to `max-task-performance` (activation=85, advisory=90, managementPhase=92, critical=94) |
| `/icm modes cache` | Switch to `performance-plus-cache` (activation=88, advisory=0, managementPhase=92, critical=94) |
| `/icm modes coding` | Switch to `max-coding-performance` (reserved — falls back to cache for now) |
| `/icm modes` | Show current mode and threshold settings |

**Implementation notes:**
- Update `mode` in runtime config and re-resolve thresholds via `MODE_THRESHOLD_DEFAULTS`
- Reset threshold-dependent state flags (advisoryShown, managementPhaseShown, criticalActive, managementPhaseActive) on mode switch so new thresholds take effect cleanly
- Do NOT reset `activated` — activation is a one-time session-level transition
- Needs new command handler in `lib/commands/` and routing in `lib/hooks.ts`

---

## Execution Order

Suggested order for implementing these changes:

1. **Package identity** — package.json, package-lock.json (establishes new name)
2. **Config files** — config.ts, schema rename, config paths (users interact with this first)
3. **Commands** — hooks.ts command routing, all command handlers (user-facing)
4. **UI/Notifications** — notification.ts, ui/utils.ts, config error toasts (user-visible)
5. **Storage/Logging** — persistence.ts, logger.ts (with migration fallbacks)
6. **Internal sentinels** — error strings in hooks.ts (cleanup)
7. **Scripts and tests** — rename files, update references (dev tooling)
8. **Documentation** — CONTRIBUTING.md (already done: README.md; scripts/README.md removed with the scripts)
9. **Migration logic** — config fallback, state fallback, command alias
10. **Final pass** — grep for remaining `dcp`/`DCP` references, verify build, verify README accuracy

---

## Bugfixes (Pre-Release)

### Compress tool ignored `protectedTools` in range operations (EXPERIMENTAL — config-togglable)

**Session**: 22 (2026-02-13) | **Files**: `lib/tools/compress.ts`, `lib/config.ts`, `icm.schema.json`, `lib/strategies/deduplication.ts`, `lib/strategies/purge-errors.ts`

**Problem**: Task tool returns (irreplaceable subagent analytical work) within a compress range were silently destroyed. Compress's `collectToolIdsInRange` captured every tool callID with zero filtering.

**Context from DCP maintainer (tarquinen)**: Confirmed compress is designed to replace entire message ranges. "It can't keep specific tool parts that no longer have a parent message." Open to addressing it "if it seems needed." This is an ICM deviation from upstream DCP behavior.

**Fix — new config option `tools.compress.protectedTools`**:
- **Default**: `["task"]` — only protects subagent returns from compress ranges
- **To disable**: Set to `[]` in icm.jsonc to revert to Dan's original compress behavior
- Separate from global `tools.settings.protectedTools` (which guards distill/prune/sweep and includes 11 tool types — too broad for compress)
- `compress.ts`: Filters tools in `tools.compress.protectedTools` from collected range. Preserves entire messages containing protected tool parts. Reports preserved count in result.
- `deduplication.ts`: Added fallback to global `config.tools.settings.protectedTools` (defense in depth).
- `purge-errors.ts`: Same global fallback pattern.

**⚠ EXPERIMENTAL — deviates from upstream DCP design**: The config option exists specifically so this can be toggled off instantly if it causes compress to fail or underperform. Open questions:
- Message granularity: mixed protected+unprotected messages are preserved entirely — blunt instrument
- Agent confusion: compress summary doesn't account for still-present protected content
- Integration with v2 adaptive feedback architecture: not yet evaluated
- Dan may build a better solution upstream; this is a stopgap

> **Historical note:** The statements above that the settings list guarded distill/prune/sweep and contained 11 tool types describe the then-current implementation. Protection is now relation-scoped; this historical entry is not current authority.

**Build**: Clean, no errors.

---

### usableCapacity never computed — thresholds fired against wrong denominator

**Commit**: `4f3c01f` | **File**: `lib/hooks.ts`

**Bug**: `state.contextAwareness.usableCapacity` was initialized to `null`, persisted, and consumed with a `?? contextLimit` fallback — but never computed. All threshold comparisons used `contextLimit` (200K for Opus) as denominator instead of `usableCapacity` (168K). Result: ICM saw 83% when OpenCode core saw ~99%, so auto-compaction fired before ICM ever activated.

**Root cause**: Task 4.0 ("Implement dual-denominator system") was marked complete but only the consumer code was written (the `?? contextLimit` fallback in hooks.ts and inject.ts). The producer code — the actual computation `contextLimit - min(model.limit.output, 32000)` — was never implemented.

**Fix**: Added `computeUsableCapacity()` to hooks.ts, replicating OpenCode core's `isOverflow()` logic exactly. Computed in the system prompt hook (where `model.limit.output` is available via the full `Provider.Model` object) and stored in `state.contextAwareness.usableCapacity`. Consumers now receive the computed value instead of falling through to `contextLimit`.

**Validation**: Partner audit confirmed all 12 validation items pass — logic match, type correctness, execution order, persistence, edge cases, and math check (166K tokens: 83% broken → 99% fixed).

---

## Status

- [ ] Package identity
- [x] Config files (2026-02-12: paths renamed dcp→icm, schema renamed, migration fallback added)
- [x] Commands (2026-02-12: /dcp→/icm, all command handlers updated)
- [x] UI/Notifications (2026-02-12: all toast titles and banners DCP→ICM)
- [x] Storage/Logging (2026-02-12: persistence dir icm/, log dir icm/, migration fallback added)
- [x] Internal sentinels (2026-02-12: error strings, log messages, comments updated)
- [ ] Scripts and tests
- [ ] Documentation
- [ ] Migration logic (command alias remaining)
- [ ] `/icm modes` in-session mode switching
- [ ] Final verification pass

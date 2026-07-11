import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "fs"
import { join, dirname } from "path"
import { homedir } from "os"
import { parse } from "jsonc-parser"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ManagementMode } from "./state/types"

export interface PruneTool {
    permission: "ask" | "allow" | "deny"
}

export interface DistillTool {
    permission: "ask" | "allow" | "deny"
    showDistillation: boolean
}

export interface CompressTool {
    permission: "ask" | "allow" | "deny"
    showCompression: boolean
    protectedTools: string[]
}

export interface ToolSettings {
    protectedTools: string[]
}

export interface Tools {
    settings: ToolSettings
    distill: DistillTool
    compress: CompressTool
    prune: PruneTool
}

export interface Commands {
    enabled: boolean
    protectedTools: string[]
}

/**
 * Step-based recency protection for tool outputs.
 * Prevents management of tool outputs from the most recent N steps (LLM API calls).
 * Top-level config: { enabled, steps } for DCP-compatible toggle.
 * contextAwareness.stepProtection: number for v2 (0 = disabled).
 */
export interface StepProtection {
    enabled: boolean
    steps: number
}

export interface AccumulationInterval {
    cyclic: number // 0 = disabled (default for mode-cyclic)
    optimize: number // default 150000
}

export interface HardFloor {
    enabled: boolean
    retentionPct: number // entry-relative (default 0.50)
}

export interface PromotionConfig {
    enabled: boolean
}

export interface ResetConfig {
    enabled: boolean
    cyclicTriggerCount: number // mode-cyclic: reset available after N cycles
}

export interface OverflowProtectionConfig {
    enabled: boolean
    safetyMargin: number
    operationalRoom: number
    deprioritizeBelowTokens: number
    maxWithheldOutputs: number
    reRunSafeTools: string[]
    excludedTools: string[]
    reachBackstopPct?: number
    /** CP-ICM-reasoning-token-overflow-accounting §8/DD-5a: Claude-2→current-Claude correction
     *  factor for the OVERFLOW tokenizer (Claude sessions only). Optional; resolved `?? 1.35` at
     *  use (in resolveOverflowTokenCounter). Validated 1..4 (a bare >= 1 would accept Infinity →
     *  NaN projection). Not in the base defaults object (mirrors reachBackstopPct). */
    anthropicTokenFactor?: number
}

// A fixed token depth does not scale — revisit these tiers as model context windows grow.
export function getDefaultReachBackstopPct(modelContextWindow: number | null | undefined): number {
    const window = modelContextWindow ?? 0
    if (window >= 500_000) return 0.75
    if (window > 400_000) return 0.65
    return 0.55
}

export function resolveReachBackstopPct(
    overflowConfig: OverflowProtectionConfig,
    modelContextWindow: number | null | undefined,
): number {
    return overflowConfig.reachBackstopPct ?? getDefaultReachBackstopPct(modelContextWindow)
}

export interface ContextAwarenessThresholds {
    advisory: number
    managementPhase: number
    critical: number
}

export interface ContextAwarenessConfig {
    enabled: boolean
    mode: ManagementMode | "active" // "active" accepted for backward compat, resolves to "cyclic"
    thresholds: ContextAwarenessThresholds
    accumulationInterval: AccumulationInterval
    assessmentStepLimit: number
    hardFloor: HardFloor
    promotion: PromotionConfig
    reset: ResetConfig
    overflowProtection: OverflowProtectionConfig
    sunsetSteps: number
    /** Step-based recency protection. 0 = disabled, >0 = steps before eligible for management. */
    stepProtection: number
    modeAutoThreshold: number // models >= this context limit get mode-optimize
    modelModes: Record<string, string> // per-model mode overrides
    agentModes: Record<string, string> // per-agent mode overrides
    /** Agent names that should receive ICM context management as subagents.
     *  Primary agent is always managed (not listed here).
     *  Empty array = primary agent only (default, backward compatible). */
    disabledAgents: string[]
    /** Context-status injection cadence (CP-ICM-cache-injection-gating). "event-gated" (default):
     *  inject the [context: N%] status line only at meaningful events (turn starts, phase
     *  transitions, assessment checkpoints, threshold crossings, post-management steps) so
     *  ordinary in-loop steps inject nothing and stay cache-clean. "every-step": legacy per-step
     *  injection (rollback escape + CP-OC-ephemeral-cache-breakpoints adversarial test vector). */
    statusInjection: "event-gated" | "every-step"
    /** Annotate manageable-items list lines (and promote confirmations) with a context-depth
     *  position hint `(pos ~N%)` (CP-ICM-cache-aware-operations F3). Default true. Informs the
     *  agent's judgment about re-processing cost (low % = cache-anchor region); never prohibits. */
    positionHints: boolean
    /** Capacity-scoped manageable-list growth (CP-ICM-capacity-list-refresh). When true (default),
     *  a capacity-threshold management phase grows the manageable map append-only as post-entry
     *  content cools, and surfaces new items via a cache-safe delta notice. In optimize/reset
     *  phases the eligibility MAP stays frozen at entry (no append-only growth); the
     *  manageable-items base list is still DISPLAYED byte-stably every management step (B6) in all
     *  phases — the freeze is of the map, not of display availability. */
    capacityListRefresh: boolean
    /** Max manageable-items lines DISPLAYED (entry list + delta); 0 = uncapped. The eligibility
     *  map is never capped — capped-out items remain valid prune/extract-distill targets. Default 40. */
    manageableListCap: number
    /** Max content-less re-arm notices per capacity phase (CP-ICM-capacity-list-refresh, anti-nag).
     *  New-content delta surfacing is bounded separately by the surfaceInterval rate limit. Default 2. */
    maxRearms: number
}

export interface HostAgentPermissions {
    /** Per-agent tool allow/deny from opencode.json */
    agentToolPermissions: Map<string, { allow?: string[]; deny?: string[] }>
}

export interface PluginConfig {
    enabled: boolean
    debug: boolean
    manageNotification: "off" | "minimal" | "detailed"
    manageNotificationType: "chat" | "toast"
    commands: Commands
    stepProtection: StepProtection
    protectedFilePatterns: string[]
    protectedUserMessages: boolean
    tools: Tools
    contextAwareness: ContextAwarenessConfig
    hostPermissions: HostAgentPermissions
    /** Runtime capture (NOT a user ICM config key): OpenCode's resolved
     *  `config.compaction.reserved`, populated by the `config` plugin hook at bootstrap
     *  (Plugin.init, before the first system.transform). undefined when unset; a captured 0 is a
     *  real value (zero reserve). Consumed by computeUsableCapacity so ICM mirrors isOverflow's
     *  ACTUAL reserve, not a presumed default (CP-ICM-displaypct-input-ceiling DD-2 refinement). */
    compactionReserved?: number
    /** Runtime capture (NOT a user ICM config key): OpenCode's `config.compaction.auto`,
     *  populated by the `config` plugin hook at bootstrap. undefined stays undefined because
     *  OpenCode treats only `false` as disabled; undefined/true means auto-compaction is ON. */
    compactionAuto?: boolean
}

const DEFAULT_PROTECTED_TOOLS = [
    "task",
    "write",
    "edit",
    "multiedit",
    "apply_patch",
    "skill",
    "question",
]

// Valid config keys for validation against user config
export const VALID_CONFIG_KEYS = new Set([
    // Top-level keys
    "$schema",
    "enabled",
    "debug",
    "showUpdateToasts", // Deprecated but kept for backwards compatibility
    "manageNotification",
    "manageNotificationType",
    "stepProtection",
    "stepProtection.enabled",
    "stepProtection.steps",
    // Deprecated aliases (migration fallback — accepted without "unknown key" warning)
    "turnProtection",
    "turnProtection.enabled",
    "turnProtection.turns",
    "pruneNotification", // deprecated alias → manageNotification (CP-ICM-schema-coherence)
    "pruneNotificationType", // deprecated alias → manageNotificationType (CP-ICM-schema-coherence)
    "protectedFilePatterns",
    "protectedUserMessages",
    "commands",
    "commands.enabled",
    "commands.protectedTools",
    "tools",
    "tools.settings",
    "tools.settings.protectedTools",
    "tools.distill",
    "tools.distill.permission",
    "tools.distill.showDistillation",
    "tools.compress",
    "tools.compress.permission",
    "tools.compress.showCompression",
    "tools.compress.protectedTools",
    "tools.prune",
    "tools.prune.permission",
    // contextAwareness
    "contextAwareness",
    "contextAwareness.enabled",
    "contextAwareness.mode",
    "contextAwareness.thresholds",

    "contextAwareness.thresholds.advisory",
    "contextAwareness.thresholds.managementPhase",
    "contextAwareness.thresholds.critical",
    "contextAwareness.accumulationInterval",
    "contextAwareness.accumulationInterval.cyclic",
    "contextAwareness.accumulationInterval.optimize",
    "contextAwareness.assessmentStepLimit",
    "contextAwareness.hardFloor",
    "contextAwareness.hardFloor.enabled",
    "contextAwareness.hardFloor.retentionPct",
    "contextAwareness.promotion",
    "contextAwareness.promotion.enabled",
    "contextAwareness.reset",
    "contextAwareness.reset.enabled",
    "contextAwareness.reset.cyclicTriggerCount",
    "contextAwareness.overflowProtection",
    "contextAwareness.overflowProtection.enabled",
    "contextAwareness.overflowProtection.safetyMargin",
    "contextAwareness.overflowProtection.operationalRoom",
    "contextAwareness.overflowProtection.deprioritizeBelowTokens",
    // Deprecated aliases (accepted so existing deployed configs migrate without unknown-key warnings)
    "contextAwareness.overflowProtection.minHeadroomTokens",
    "contextAwareness.overflowProtection.minWithholdTokens",
    "contextAwareness.overflowProtection.maxWithheldOutputs",
    "contextAwareness.overflowProtection.reRunSafeTools",
    "contextAwareness.overflowProtection.excludedTools",
    "contextAwareness.overflowProtection.reachBackstopPct",
    "contextAwareness.overflowProtection.anthropicTokenFactor",
    "contextAwareness.sunsetSteps",
    "contextAwareness.stepProtection",
    "contextAwareness.turnProtection", // deprecated alias
    "contextAwareness.modeAutoThreshold",
    "contextAwareness.modelModes",
    "contextAwareness.agentModes",
    "contextAwareness.disabledAgents",
    "contextAwareness.statusInjection",
    "contextAwareness.positionHints",
    "contextAwareness.capacityListRefresh",
    "contextAwareness.manageableListCap",
    "contextAwareness.maxRearms",
])

// Extract all key paths from a config object for validation
function getConfigKeyPaths(obj: Record<string, any>, prefix = ""): string[] {
    const keys: string[] = []
    for (const key of Object.keys(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key
        keys.push(fullKey)
        if (obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])) {
            keys.push(...getConfigKeyPaths(obj[key], fullKey))
        }
    }
    return keys
}

// Returns invalid keys found in user config
export function getInvalidConfigKeys(userConfig: Record<string, any>): string[] {
    const userKeys = getConfigKeyPaths(userConfig)
    return userKeys.filter((key) => !VALID_CONFIG_KEYS.has(key))
}

// Type validators for config values
interface ValidationError {
    key: string
    expected: string
    actual: string
}

export function validateConfigTypes(config: Record<string, any>): ValidationError[] {
    const errors: ValidationError[] = []

    // Top-level validators
    if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
        errors.push({ key: "enabled", expected: "boolean", actual: typeof config.enabled })
    }
    if (config.debug !== undefined && typeof config.debug !== "boolean") {
        errors.push({ key: "debug", expected: "boolean", actual: typeof config.debug })
    }
    // CP-ICM-schema-coherence: accept the deprecated pruneNotification* aliases (also validated)
    const manageNotif = config.manageNotification ?? config.pruneNotification
    if (manageNotif !== undefined) {
        const validValues = ["off", "minimal", "detailed"]
        if (!validValues.includes(manageNotif)) {
            errors.push({
                key: "manageNotification",
                expected: '"off" | "minimal" | "detailed"',
                actual: JSON.stringify(manageNotif),
            })
        }
    }

    const manageNotifType = config.manageNotificationType ?? config.pruneNotificationType
    if (manageNotifType !== undefined) {
        const validValues = ["chat", "toast"]
        if (!validValues.includes(manageNotifType)) {
            errors.push({
                key: "manageNotificationType",
                expected: '"chat" | "toast"',
                actual: JSON.stringify(manageNotifType),
            })
        }
    }

    if (
        config.protectedUserMessages !== undefined &&
        typeof config.protectedUserMessages !== "boolean"
    ) {
        errors.push({
            key: "protectedUserMessages",
            expected: "boolean",
            actual: typeof config.protectedUserMessages,
        })
    }
    if (config.protectedFilePatterns !== undefined) {
        if (!Array.isArray(config.protectedFilePatterns)) {
            errors.push({
                key: "protectedFilePatterns",
                expected: "string[]",
                actual: typeof config.protectedFilePatterns,
            })
        } else if (!config.protectedFilePatterns.every((v) => typeof v === "string")) {
            errors.push({
                key: "protectedFilePatterns",
                expected: "string[]",
                actual: "non-string entries",
            })
        }
    }

    // Top-level stepProtection validator (also validates deprecated turnProtection)
    const spObj = config.stepProtection || config.turnProtection
    if (spObj) {
        if (spObj.enabled !== undefined && typeof spObj.enabled !== "boolean") {
            errors.push({
                key: "stepProtection.enabled",
                expected: "boolean",
                actual: typeof spObj.enabled,
            })
        }
        const stepsVal = spObj.steps ?? spObj.turns
        if (stepsVal !== undefined && typeof stepsVal !== "number") {
            errors.push({
                key: "stepProtection.steps",
                expected: "number",
                actual: typeof stepsVal,
            })
        }
    }

    // Commands validator
    const commands = config.commands
    if (commands !== undefined) {
        if (typeof commands === "object") {
            if (commands.enabled !== undefined && typeof commands.enabled !== "boolean") {
                errors.push({
                    key: "commands.enabled",
                    expected: "boolean",
                    actual: typeof commands.enabled,
                })
            }
            if (commands.protectedTools !== undefined && !Array.isArray(commands.protectedTools)) {
                errors.push({
                    key: "commands.protectedTools",
                    expected: "string[]",
                    actual: typeof commands.protectedTools,
                })
            }
        } else {
            errors.push({
                key: "commands",
                expected: "{ enabled: boolean, protectedTools: string[] }",
                actual: typeof commands,
            })
        }
    }

    // Tools validators
    const tools = config.tools
    if (tools) {
        if (tools.settings) {
            if (
                tools.settings.protectedTools !== undefined &&
                !Array.isArray(tools.settings.protectedTools)
            ) {
                errors.push({
                    key: "tools.settings.protectedTools",
                    expected: "string[]",
                    actual: typeof tools.settings.protectedTools,
                })
            }
        }
        if (tools.distill) {
            if (tools.distill.permission !== undefined) {
                const validValues = ["ask", "allow", "deny"]
                if (!validValues.includes(tools.distill.permission)) {
                    errors.push({
                        key: "tools.distill.permission",
                        expected: '"ask" | "allow" | "deny"',
                        actual: JSON.stringify(tools.distill.permission),
                    })
                }
            }
            if (
                tools.distill.showDistillation !== undefined &&
                typeof tools.distill.showDistillation !== "boolean"
            ) {
                errors.push({
                    key: "tools.distill.showDistillation",
                    expected: "boolean",
                    actual: typeof tools.distill.showDistillation,
                })
            }
        }
        if (tools.compress) {
            if (tools.compress.permission !== undefined) {
                const validValues = ["ask", "allow", "deny"]
                if (!validValues.includes(tools.compress.permission)) {
                    errors.push({
                        key: "tools.compress.permission",
                        expected: '"ask" | "allow" | "deny"',
                        actual: JSON.stringify(tools.compress.permission),
                    })
                }
            }
            if (
                tools.compress.showCompression !== undefined &&
                typeof tools.compress.showCompression !== "boolean"
            ) {
                errors.push({
                    key: "tools.compress.showCompression",
                    expected: "boolean",
                    actual: typeof tools.compress.showCompression,
                })
            }
            if (
                tools.compress.protectedTools !== undefined &&
                !Array.isArray(tools.compress.protectedTools)
            ) {
                errors.push({
                    key: "tools.compress.protectedTools",
                    expected: "string[]",
                    actual: typeof tools.compress.protectedTools,
                })
            }
        }
        if (tools.prune) {
            if (tools.prune.permission !== undefined) {
                const validValues = ["ask", "allow", "deny"]
                if (!validValues.includes(tools.prune.permission)) {
                    errors.push({
                        key: "tools.prune.permission",
                        expected: '"ask" | "allow" | "deny"',
                        actual: JSON.stringify(tools.prune.permission),
                    })
                }
            }
        }
    }

    // Context awareness validators
    const contextAwareness = config.contextAwareness
    if (contextAwareness) {
        if (
            contextAwareness.enabled !== undefined &&
            typeof contextAwareness.enabled !== "boolean"
        ) {
            errors.push({
                key: "contextAwareness.enabled",
                expected: "boolean",
                actual: typeof contextAwareness.enabled,
            })
        }
        if (contextAwareness.mode !== undefined) {
            const validModes = [
                "cyclic",
                "optimize",
                "auto",
                "active",
                // Legacy mode names (backward compatibility)
                "performance-plus-cache",
                "max-task-performance",
                "max-coding-performance",
            ]
            if (!validModes.includes(contextAwareness.mode)) {
                errors.push({
                    key: "contextAwareness.mode",
                    expected: '"cyclic" | "optimize" | "auto" | "active"',
                    actual: JSON.stringify(contextAwareness.mode),
                })
            }
        }
        if (contextAwareness.thresholds) {
            for (const key of ["advisory", "managementPhase", "critical"] as const) {
                if (
                    contextAwareness.thresholds[key] !== undefined &&
                    typeof contextAwareness.thresholds[key] !== "number"
                ) {
                    errors.push({
                        key: `contextAwareness.thresholds.${key}`,
                        expected: "number",
                        actual: typeof contextAwareness.thresholds[key],
                    })
                }
            }
            // Range validation: thresholds must be 0-100
            for (const key of ["advisory", "managementPhase", "critical"] as const) {
                const val = contextAwareness.thresholds[key]
                if (typeof val === "number" && (val < 0 || val > 100)) {
                    errors.push({
                        key: `contextAwareness.thresholds.${key}`,
                        expected: "number between 0 and 100",
                        actual: String(val),
                    })
                }
            }
            // Ordering validation: thresholds must maintain logical cascade
            // critical >= managementPhase >= advisory >= activation (when non-zero)
            // Inverted ordering silently breaks behavior (e.g., critical < managementPhase
            // permanently suppresses management-phase notice via inject.ts cascade)
            const t = contextAwareness.thresholds
            if (
                typeof t.critical === "number" &&
                t.critical > 0 &&
                typeof t.managementPhase === "number" &&
                t.managementPhase > 0 &&
                t.critical < t.managementPhase
            ) {
                errors.push({
                    key: "contextAwareness.thresholds",
                    expected: `critical (${t.critical}) >= managementPhase (${t.managementPhase})`,
                    actual: `critical (${t.critical}) < managementPhase (${t.managementPhase}) — inverted ordering will suppress management-phase notice`,
                })
            }
            if (
                typeof t.managementPhase === "number" &&
                t.managementPhase > 0 &&
                typeof t.advisory === "number" &&
                t.advisory > 0 &&
                t.managementPhase < t.advisory
            ) {
                errors.push({
                    key: "contextAwareness.thresholds",
                    expected: `managementPhase (${t.managementPhase}) >= advisory (${t.advisory})`,
                    actual: `managementPhase (${t.managementPhase}) < advisory (${t.advisory}) — inverted ordering will suppress advisory notice`,
                })
            }
        }
        // enabledAgents must be string[]
        if (contextAwareness.disabledAgents !== undefined) {
            if (!Array.isArray(contextAwareness.disabledAgents)) {
                errors.push({
                    key: "contextAwareness.disabledAgents",
                    expected: "string[]",
                    actual: typeof contextAwareness.disabledAgents,
                })
            } else if (!contextAwareness.disabledAgents.every((v: any) => typeof v === "string")) {
                errors.push({
                    key: "contextAwareness.disabledAgents",
                    expected: "string[] (all entries must be strings)",
                    actual: "non-string entries",
                })
            }
        }
        // statusInjection enum (CP-ICM-cache-injection-gating)
        if (contextAwareness.statusInjection !== undefined) {
            const validValues = ["event-gated", "every-step"]
            if (!validValues.includes(contextAwareness.statusInjection)) {
                errors.push({
                    key: "contextAwareness.statusInjection",
                    expected: '"event-gated" | "every-step"',
                    actual: JSON.stringify(contextAwareness.statusInjection),
                })
            }
        }
        // positionHints boolean (CP-ICM-cache-aware-operations)
        if (
            contextAwareness.positionHints !== undefined &&
            typeof contextAwareness.positionHints !== "boolean"
        ) {
            errors.push({
                key: "contextAwareness.positionHints",
                expected: "boolean",
                actual: typeof contextAwareness.positionHints,
            })
        }
        // capacityListRefresh / manageableListCap / maxRearms (CP-ICM-capacity-list-refresh).
        // NOTE: the Path-B surfaceInterval (re-arm/new-ref rate limit) is DERIVED at runtime as
        // max(stepProtection, sunsetSteps) — intentionally NOT a config key — so Path B can never
        // fire faster than content cools into eligibility (the cache-regression floor, must-fix 1).
        if (
            contextAwareness.capacityListRefresh !== undefined &&
            typeof contextAwareness.capacityListRefresh !== "boolean"
        ) {
            errors.push({
                key: "contextAwareness.capacityListRefresh",
                expected: "boolean",
                actual: typeof contextAwareness.capacityListRefresh,
            })
        }
        if (
            contextAwareness.manageableListCap !== undefined &&
            (typeof contextAwareness.manageableListCap !== "number" ||
                contextAwareness.manageableListCap < 0)
        ) {
            errors.push({
                key: "contextAwareness.manageableListCap",
                expected: "number >= 0",
                actual: String(contextAwareness.manageableListCap),
            })
        }
        if (
            contextAwareness.maxRearms !== undefined &&
            (typeof contextAwareness.maxRearms !== "number" || contextAwareness.maxRearms < 0)
        ) {
            errors.push({
                key: "contextAwareness.maxRearms",
                expected: "number >= 0",
                actual: String(contextAwareness.maxRearms),
            })
        }
        if (contextAwareness.overflowProtection !== undefined) {
            const op = contextAwareness.overflowProtection
            if (typeof op !== "object" || Array.isArray(op) || op === null) {
                errors.push({
                    key: "contextAwareness.overflowProtection",
                    expected:
                        "{ enabled, safetyMargin, operationalRoom, deprioritizeBelowTokens, maxWithheldOutputs, reRunSafeTools, excludedTools, reachBackstopPct }",
                    actual: typeof op,
                })
            } else {
                if (op.enabled !== undefined && typeof op.enabled !== "boolean") {
                    errors.push({
                        key: "contextAwareness.overflowProtection.enabled",
                        expected: "boolean",
                        actual: typeof op.enabled,
                    })
                }
                for (const key of [
                    "safetyMargin",
                    "operationalRoom",
                    "deprioritizeBelowTokens",
                    // Deprecated aliases — still type-validated before migration.
                    "minHeadroomTokens",
                    "minWithholdTokens",
                    "maxWithheldOutputs",
                ] as const) {
                    if (op[key] !== undefined && (typeof op[key] !== "number" || op[key] < 0)) {
                        errors.push({
                            key: `contextAwareness.overflowProtection.${key}`,
                            expected: "number >= 0",
                            actual: String(op[key]),
                        })
                    }
                }
                if (
                    op.reachBackstopPct !== undefined &&
                    (typeof op.reachBackstopPct !== "number" ||
                        op.reachBackstopPct <= 0 ||
                        op.reachBackstopPct > 1)
                ) {
                    errors.push({
                        key: "contextAwareness.overflowProtection.reachBackstopPct",
                        expected: "number > 0 and <= 1",
                        actual: String(op.reachBackstopPct),
                    })
                }
                // §8/DD-5a: stricter than reachBackstopPct — Number.isFinite rejects Infinity/NaN
                // (a bare >= 1 would accept Infinity → NaN projection); range 1..4.
                if (
                    op.anthropicTokenFactor !== undefined &&
                    (!Number.isFinite(op.anthropicTokenFactor) ||
                        op.anthropicTokenFactor < 1 ||
                        op.anthropicTokenFactor > 4)
                ) {
                    errors.push({
                        key: "contextAwareness.overflowProtection.anthropicTokenFactor",
                        expected: "number between 1 and 4",
                        actual: String(op.anthropicTokenFactor),
                    })
                }
                for (const key of ["reRunSafeTools", "excludedTools"] as const) {
                    if (op[key] !== undefined) {
                        if (!Array.isArray(op[key])) {
                            errors.push({
                                key: `contextAwareness.overflowProtection.${key}`,
                                expected: "string[]",
                                actual: typeof op[key],
                            })
                        } else if (!op[key].every((v: any) => typeof v === "string")) {
                            errors.push({
                                key: `contextAwareness.overflowProtection.${key}`,
                                expected: "string[] (all entries must be strings)",
                                actual: "non-string entries",
                            })
                        }
                    }
                }
            }
        }

        // === ICM v2.0 config validators ===
        // accumulationInterval
        if (contextAwareness.accumulationInterval) {
            const ai = contextAwareness.accumulationInterval
            if (ai.cyclic !== undefined && (typeof ai.cyclic !== "number" || ai.cyclic < 0)) {
                errors.push({
                    key: "contextAwareness.accumulationInterval.cyclic",
                    expected: "number >= 0",
                    actual: String(ai.cyclic),
                })
            }
            if (ai.optimize !== undefined && (typeof ai.optimize !== "number" || ai.optimize < 0)) {
                errors.push({
                    key: "contextAwareness.accumulationInterval.optimize",
                    expected: "number >= 0",
                    actual: String(ai.optimize),
                })
            }
        }
        // assessmentStepLimit
        if (contextAwareness.assessmentStepLimit !== undefined) {
            if (
                typeof contextAwareness.assessmentStepLimit !== "number" ||
                contextAwareness.assessmentStepLimit < 1
            ) {
                errors.push({
                    key: "contextAwareness.assessmentStepLimit",
                    expected: "number >= 1",
                    actual: String(contextAwareness.assessmentStepLimit),
                })
            }
        }
        // hardFloor
        if (contextAwareness.hardFloor) {
            const hf = contextAwareness.hardFloor
            if (hf.enabled !== undefined && typeof hf.enabled !== "boolean") {
                errors.push({
                    key: "contextAwareness.hardFloor.enabled",
                    expected: "boolean",
                    actual: typeof hf.enabled,
                })
            }
            if (
                hf.retentionPct !== undefined &&
                (typeof hf.retentionPct !== "number" || hf.retentionPct < 0 || hf.retentionPct > 1)
            ) {
                errors.push({
                    key: "contextAwareness.hardFloor.retentionPct",
                    expected: "number between 0.0 and 1.0",
                    actual: String(hf.retentionPct),
                })
            }
        }
        // promotion
        if (contextAwareness.promotion) {
            if (
                contextAwareness.promotion.enabled !== undefined &&
                typeof contextAwareness.promotion.enabled !== "boolean"
            ) {
                errors.push({
                    key: "contextAwareness.promotion.enabled",
                    expected: "boolean",
                    actual: typeof contextAwareness.promotion.enabled,
                })
            }
        }
        // reset
        if (contextAwareness.reset) {
            const rs = contextAwareness.reset
            if (rs.enabled !== undefined && typeof rs.enabled !== "boolean") {
                errors.push({
                    key: "contextAwareness.reset.enabled",
                    expected: "boolean",
                    actual: typeof rs.enabled,
                })
            }
            if (
                rs.cyclicTriggerCount !== undefined &&
                (typeof rs.cyclicTriggerCount !== "number" || rs.cyclicTriggerCount < 2)
            ) {
                errors.push({
                    key: "contextAwareness.reset.cyclicTriggerCount",
                    expected: "number >= 2",
                    actual: String(rs.cyclicTriggerCount),
                })
            }
        }
        // sunsetSteps
        if (contextAwareness.sunsetSteps !== undefined) {
            if (
                typeof contextAwareness.sunsetSteps !== "number" ||
                contextAwareness.sunsetSteps < 1
            ) {
                errors.push({
                    key: "contextAwareness.sunsetSteps",
                    expected: "number >= 1",
                    actual: String(contextAwareness.sunsetSteps),
                })
            }
        }
        // stepProtection (contextAwareness-level — number, not object)
        // Also validates deprecated contextAwareness.turnProtection
        const caStepProt = contextAwareness.stepProtection ?? contextAwareness.turnProtection
        if (caStepProt !== undefined) {
            if (typeof caStepProt !== "number" || caStepProt < 0) {
                errors.push({
                    key: "contextAwareness.stepProtection",
                    expected: "number >= 0",
                    actual: String(caStepProt),
                })
            }
        }
        // modeAutoThreshold
        if (contextAwareness.modeAutoThreshold !== undefined) {
            if (
                typeof contextAwareness.modeAutoThreshold !== "number" ||
                contextAwareness.modeAutoThreshold <= 0
            ) {
                errors.push({
                    key: "contextAwareness.modeAutoThreshold",
                    expected: "number > 0",
                    actual: String(contextAwareness.modeAutoThreshold),
                })
            }
        }
        // modelModes / agentModes — must be objects
        for (const key of ["modelModes", "agentModes"] as const) {
            if (contextAwareness[key] !== undefined) {
                if (
                    typeof contextAwareness[key] !== "object" ||
                    Array.isArray(contextAwareness[key]) ||
                    contextAwareness[key] === null
                ) {
                    errors.push({
                        key: `contextAwareness.${key}`,
                        expected: "Record<string, string>",
                        actual: typeof contextAwareness[key],
                    })
                }
            }
        }
    }

    return errors
}

// Show validation warnings for a config file
function showConfigValidationWarnings(
    ctx: PluginInput,
    configPath: string,
    configData: Record<string, any>,
    isProject: boolean,
): void {
    const invalidKeys = getInvalidConfigKeys(configData)
    const typeErrors = validateConfigTypes(configData)

    if (invalidKeys.length === 0 && typeErrors.length === 0) {
        return
    }

    const configType = isProject ? "project config" : "config"
    const messages: string[] = []

    if (invalidKeys.length > 0) {
        const keyList = invalidKeys.slice(0, 3).join(", ")
        const suffix = invalidKeys.length > 3 ? ` (+${invalidKeys.length - 3} more)` : ""
        messages.push(`Unknown keys: ${keyList}${suffix}`)
    }

    if (typeErrors.length > 0) {
        for (const err of typeErrors.slice(0, 2)) {
            messages.push(`${err.key}: expected ${err.expected}, got ${err.actual}`)
        }
        if (typeErrors.length > 2) {
            messages.push(`(+${typeErrors.length - 2} more type errors)`)
        }
    }

    setTimeout(() => {
        try {
            void ctx.client.tui.showToast({
                body: {
                    title: `ICM: Invalid ${configType}`,
                    message: `${configPath}\n${messages.join("\n")}`,
                    variant: "warning",
                    duration: 7000,
                },
            })
        } catch {}
    }, 7000)
}

export const defaultConfig: PluginConfig = {
    enabled: true,
    debug: false,
    manageNotification: "detailed",
    manageNotificationType: "chat",
    commands: {
        enabled: true,
        protectedTools: [...DEFAULT_PROTECTED_TOOLS],
    },
    stepProtection: {
        enabled: false,
        steps: 4,
    },
    protectedFilePatterns: [],
    protectedUserMessages: true,
    contextAwareness: {
        enabled: true,
        mode: "cyclic",
        thresholds: {
            advisory: 0,
            managementPhase: 90,
            critical: 94,
        },
        accumulationInterval: { cyclic: 0, optimize: 150000 },
        assessmentStepLimit: 6,
        hardFloor: { enabled: true, retentionPct: 0.5 },
        promotion: { enabled: true },
        reset: { enabled: true, cyclicTriggerCount: 4 },
        overflowProtection: {
            enabled: true,
            safetyMargin: 4000,
            operationalRoom: 12000,
            deprioritizeBelowTokens: 8000,
            maxWithheldOutputs: 16,
            reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: [],
        },
        sunsetSteps: 6,
        stepProtection: 4,
        modeAutoThreshold: 300000,
        modelModes: {},
        agentModes: {},
        disabledAgents: [],
        statusInjection: "event-gated",
        positionHints: true,
        capacityListRefresh: true,
        manageableListCap: 40,
        maxRearms: 2,
    },
    tools: {
        settings: {
            protectedTools: [...DEFAULT_PROTECTED_TOOLS],
        },
        distill: {
            permission: "allow",
            showDistillation: false,
        },
        compress: {
            permission: "ask",
            showCompression: false,
            protectedTools: ["task"],
        },
        prune: {
            permission: "allow",
        },
    },
    hostPermissions: { agentToolPermissions: new Map() },
}

const GLOBAL_CONFIG_DIR = process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode")
const GLOBAL_CONFIG_PATH_JSONC = join(GLOBAL_CONFIG_DIR, "icm.jsonc")
const GLOBAL_CONFIG_PATH_JSON = join(GLOBAL_CONFIG_DIR, "icm.json")
// Migration fallback: support legacy dcp.jsonc/json config files
const LEGACY_GLOBAL_CONFIG_PATH_JSONC = join(GLOBAL_CONFIG_DIR, "dcp.jsonc")
const LEGACY_GLOBAL_CONFIG_PATH_JSON = join(GLOBAL_CONFIG_DIR, "dcp.json")

function findOpencodeDir(startDir: string): string | null {
    let current = startDir
    while (current !== "/") {
        const candidate = join(current, ".opencode")
        if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            return candidate
        }
        const parent = dirname(current)
        if (parent === current) break
        current = parent
    }
    return null
}

function getConfigPaths(ctx?: PluginInput): {
    global: string | null
    configDir: string | null
    project: string | null
} {
    // Global: ~/.config/opencode/icm.jsonc|json (falls back to legacy dcp.jsonc|json)
    let globalPath: string | null = null
    if (existsSync(GLOBAL_CONFIG_PATH_JSONC)) {
        globalPath = GLOBAL_CONFIG_PATH_JSONC
    } else if (existsSync(GLOBAL_CONFIG_PATH_JSON)) {
        globalPath = GLOBAL_CONFIG_PATH_JSON
    } else if (existsSync(LEGACY_GLOBAL_CONFIG_PATH_JSONC)) {
        globalPath = LEGACY_GLOBAL_CONFIG_PATH_JSONC
        console.warn("[ICM] Using legacy config dcp.jsonc — rename to icm.jsonc")
    } else if (existsSync(LEGACY_GLOBAL_CONFIG_PATH_JSON)) {
        globalPath = LEGACY_GLOBAL_CONFIG_PATH_JSON
        console.warn("[ICM] Using legacy config dcp.json — rename to icm.json")
    }

    // Custom config directory: $OPENCODE_CONFIG_DIR/icm.jsonc|json (falls back to legacy dcp.jsonc|json)
    let configDirPath: string | null = null
    const opencodeConfigDir = process.env.OPENCODE_CONFIG_DIR
    if (opencodeConfigDir) {
        const configJsonc = join(opencodeConfigDir, "icm.jsonc")
        const configJson = join(opencodeConfigDir, "icm.json")
        const legacyConfigJsonc = join(opencodeConfigDir, "dcp.jsonc")
        const legacyConfigJson = join(opencodeConfigDir, "dcp.json")
        if (existsSync(configJsonc)) {
            configDirPath = configJsonc
        } else if (existsSync(configJson)) {
            configDirPath = configJson
        } else if (existsSync(legacyConfigJsonc)) {
            configDirPath = legacyConfigJsonc
            console.warn(
                "[ICM] Using legacy config dcp.jsonc in $OPENCODE_CONFIG_DIR — rename to icm.jsonc",
            )
        } else if (existsSync(legacyConfigJson)) {
            configDirPath = legacyConfigJson
            console.warn(
                "[ICM] Using legacy config dcp.json in $OPENCODE_CONFIG_DIR — rename to icm.json",
            )
        }
    }

    // Project: <project>/.opencode/icm.jsonc|json (falls back to legacy dcp.jsonc|json)
    let projectPath: string | null = null
    if (ctx?.directory) {
        const opencodeDir = findOpencodeDir(ctx.directory)
        if (opencodeDir) {
            const projectJsonc = join(opencodeDir, "icm.jsonc")
            const projectJson = join(opencodeDir, "icm.json")
            const legacyProjectJsonc = join(opencodeDir, "dcp.jsonc")
            const legacyProjectJson = join(opencodeDir, "dcp.json")
            if (existsSync(projectJsonc)) {
                projectPath = projectJsonc
            } else if (existsSync(projectJson)) {
                projectPath = projectJson
            } else if (existsSync(legacyProjectJsonc)) {
                projectPath = legacyProjectJsonc
                console.warn("[ICM] Using legacy project config dcp.jsonc — rename to icm.jsonc")
            } else if (existsSync(legacyProjectJson)) {
                projectPath = legacyProjectJson
                console.warn("[ICM] Using legacy project config dcp.json — rename to icm.json")
            }
        }
    }

    return { global: globalPath, configDir: configDirPath, project: projectPath }
}

/**
 * Migrate deprecated config key names in-place on parsed config data.
 * Called after validation, before merge — so merge code only sees new names.
 * - turnProtection → stepProtection (top-level)
 * - turnProtection.turns → stepProtection.steps (inner field)
 * - contextAwareness.turnProtection → contextAwareness.stepProtection
 * - pruneNotification → manageNotification (CP-ICM-schema-coherence)
 * - pruneNotificationType → manageNotificationType (CP-ICM-schema-coherence)
 * - contextAwareness.overflowProtection.minHeadroomTokens → operationalRoom
 * - contextAwareness.overflowProtection.minWithholdTokens → deprioritizeBelowTokens
 */
export function migrateConfigData(data: Record<string, any>): void {
    // CP-ICM-schema-coherence: pruneNotification* → manageNotification*
    if (data.pruneNotification !== undefined && data.manageNotification === undefined) {
        console.warn(
            "[ICM] Config key 'pruneNotification' is deprecated — rename to 'manageNotification'",
        )
        data.manageNotification = data.pruneNotification
        delete data.pruneNotification
    }
    if (data.pruneNotificationType !== undefined && data.manageNotificationType === undefined) {
        console.warn(
            "[ICM] Config key 'pruneNotificationType' is deprecated — rename to 'manageNotificationType'",
        )
        data.manageNotificationType = data.pruneNotificationType
        delete data.pruneNotificationType
    }
    // Top-level: turnProtection → stepProtection
    if (data.turnProtection && !data.stepProtection) {
        console.warn(
            "[ICM] Config key 'turnProtection' is deprecated — rename to 'stepProtection' (field 'turns' → 'steps')",
        )
        data.stepProtection = {
            enabled: data.turnProtection.enabled,
            steps: data.turnProtection.turns ?? data.turnProtection.steps,
        }
        delete data.turnProtection
    }
    // contextAwareness: turnProtection → stepProtection
    if (
        data.contextAwareness?.turnProtection !== undefined &&
        data.contextAwareness?.stepProtection === undefined
    ) {
        console.warn(
            "[ICM] Config key 'contextAwareness.turnProtection' is deprecated — rename to 'contextAwareness.stepProtection'",
        )
        data.contextAwareness.stepProtection = data.contextAwareness.turnProtection
        delete data.contextAwareness.turnProtection
    }
    const overflowProtection = data.contextAwareness?.overflowProtection
    if (
        overflowProtection &&
        typeof overflowProtection === "object" &&
        !Array.isArray(overflowProtection)
    ) {
        if (overflowProtection.minHeadroomTokens !== undefined) {
            console.warn(
                "[ICM] Config key 'contextAwareness.overflowProtection.minHeadroomTokens' is deprecated — rename to 'contextAwareness.overflowProtection.operationalRoom'",
            )
            if (overflowProtection.operationalRoom === undefined) {
                overflowProtection.operationalRoom = overflowProtection.minHeadroomTokens
            }
            delete overflowProtection.minHeadroomTokens
        }
        if (overflowProtection.minWithholdTokens !== undefined) {
            console.warn(
                "[ICM] Config key 'contextAwareness.overflowProtection.minWithholdTokens' is deprecated — rename to 'contextAwareness.overflowProtection.deprioritizeBelowTokens'",
            )
            if (overflowProtection.deprioritizeBelowTokens === undefined) {
                overflowProtection.deprioritizeBelowTokens = overflowProtection.minWithholdTokens
            }
            delete overflowProtection.minWithholdTokens
        }
    }
}

function createDefaultConfig(): void {
    if (!existsSync(GLOBAL_CONFIG_DIR)) {
        mkdirSync(GLOBAL_CONFIG_DIR, { recursive: true })
    }

    const configContent = `{
  "$schema": "https://raw.githubusercontent.com/DefendTheDisabled/intelligent-context-management/main/icm.schema.json"
}
`
    writeFileSync(GLOBAL_CONFIG_PATH_JSONC, configContent, "utf-8")
}

interface ConfigLoadResult {
    data: Record<string, any> | null
    parseError?: string
}

function loadConfigFile(configPath: string): ConfigLoadResult {
    let fileContent: string
    try {
        fileContent = readFileSync(configPath, "utf-8")
    } catch {
        // File doesn't exist or can't be read - not a parse error
        return { data: null }
    }

    try {
        const parsed = parse(fileContent)
        if (parsed === undefined || parsed === null) {
            return { data: null, parseError: "Config file is empty or invalid" }
        }
        return { data: parsed }
    } catch (error: any) {
        return { data: null, parseError: error.message || "Failed to parse config" }
    }
}

function mergeTools(
    base: PluginConfig["tools"],
    override?: Partial<PluginConfig["tools"]>,
): PluginConfig["tools"] {
    if (!override) return base

    return {
        settings: {
            protectedTools: [
                ...new Set([
                    ...base.settings.protectedTools,
                    ...(override.settings?.protectedTools ?? []),
                ]),
            ],
        },
        distill: {
            permission: override.distill?.permission ?? base.distill.permission,
            showDistillation: override.distill?.showDistillation ?? base.distill.showDistillation,
        },
        compress: {
            permission: override.compress?.permission ?? base.compress.permission,
            showCompression: override.compress?.showCompression ?? base.compress.showCompression,
            protectedTools: override.compress?.protectedTools ?? base.compress.protectedTools,
        },
        prune: {
            permission: override.prune?.permission ?? base.prune.permission,
        },
    }
}

// Mode-dependent threshold defaults
const MODE_THRESHOLD_DEFAULTS: Record<
    string,
    { advisory: number; managementPhase: number; critical: number }
> = {
    cyclic: { advisory: 0, managementPhase: 90, critical: 94 },
    active: { advisory: 90, managementPhase: 90, critical: 94 },
    optimize: { advisory: 0, managementPhase: 90, critical: 94 },
}

function resolveMode(mode: string | undefined): ManagementMode {
    // Legacy mode name migration
    if (mode === "performance-plus-cache" || mode === "max-coding-performance") {
        console.warn(`[ICM] Mode "${mode}" renamed to "cyclic" — update your config`)
        return "cyclic"
    }
    if (mode === "max-task-performance") {
        console.warn(`[ICM] Mode "${mode}" renamed to "active" — update your config`)
        return "cyclic"
    }
    if (mode === "active") {
        console.warn(
            `[ICM] Mode "active" is deprecated — mapping to "cyclic". Use "optimize" for quality-driven management.`,
        )
        return "cyclic"
    }
    if (mode === "optimize") return "optimize"
    if (mode === "auto") return "auto"
    return "cyclic"
}

function mergeContextAwareness(
    base: PluginConfig["contextAwareness"],
    override?: Partial<PluginConfig["contextAwareness"]>,
): PluginConfig["contextAwareness"] {
    if (!override) return base

    // Resolve mode first — it determines threshold defaults
    const mode = resolveMode(override.mode ?? base.mode)
    // "auto" has no own defaults — falls back to cyclic
    const modeDefaults = MODE_THRESHOLD_DEFAULTS[mode] ?? MODE_THRESHOLD_DEFAULTS["cyclic"]

    return {
        enabled: override.enabled ?? base.enabled,
        mode,
        thresholds: {
            // User-explicit thresholds override mode defaults.
            // If user provides override.thresholds but not a specific key,
            // use mode defaults (not base defaults from prior merge layer).
            advisory:
                override.thresholds?.advisory ??
                (override.mode ? modeDefaults.advisory : base.thresholds.advisory),
            managementPhase:
                override.thresholds?.managementPhase ??
                (override.mode ? modeDefaults.managementPhase : base.thresholds.managementPhase),
            critical:
                override.thresholds?.critical ??
                (override.mode ? modeDefaults.critical : base.thresholds.critical),
        },
        accumulationInterval: {
            cyclic: override.accumulationInterval?.cyclic ?? base.accumulationInterval.cyclic,
            optimize: override.accumulationInterval?.optimize ?? base.accumulationInterval.optimize,
        },
        assessmentStepLimit: override.assessmentStepLimit ?? base.assessmentStepLimit,
        hardFloor: {
            enabled: override.hardFloor?.enabled ?? base.hardFloor.enabled,
            retentionPct: override.hardFloor?.retentionPct ?? base.hardFloor.retentionPct,
        },
        promotion: {
            enabled: override.promotion?.enabled ?? base.promotion.enabled,
        },
        reset: {
            enabled: override.reset?.enabled ?? base.reset.enabled,
            cyclicTriggerCount: override.reset?.cyclicTriggerCount ?? base.reset.cyclicTriggerCount,
        },
        overflowProtection: {
            enabled: override.overflowProtection?.enabled ?? base.overflowProtection.enabled,
            safetyMargin:
                override.overflowProtection?.safetyMargin ?? base.overflowProtection.safetyMargin,
            operationalRoom:
                override.overflowProtection?.operationalRoom ??
                base.overflowProtection.operationalRoom,
            deprioritizeBelowTokens:
                override.overflowProtection?.deprioritizeBelowTokens ??
                base.overflowProtection.deprioritizeBelowTokens,
            maxWithheldOutputs:
                override.overflowProtection?.maxWithheldOutputs ??
                base.overflowProtection.maxWithheldOutputs,
            reRunSafeTools:
                override.overflowProtection?.reRunSafeTools ??
                base.overflowProtection.reRunSafeTools,
            excludedTools:
                override.overflowProtection?.excludedTools ?? base.overflowProtection.excludedTools,
            reachBackstopPct:
                override.overflowProtection?.reachBackstopPct ??
                base.overflowProtection.reachBackstopPct,
            anthropicTokenFactor:
                override.overflowProtection?.anthropicTokenFactor ??
                base.overflowProtection.anthropicTokenFactor,
        },
        sunsetSteps: override.sunsetSteps ?? base.sunsetSteps,
        stepProtection:
            override.stepProtection ?? (override as any).turnProtection ?? base.stepProtection,
        modeAutoThreshold: override.modeAutoThreshold ?? base.modeAutoThreshold,
        modelModes: override.modelModes ?? base.modelModes ?? {},
        agentModes: override.agentModes ?? base.agentModes ?? {},
        disabledAgents: override.disabledAgents ?? base.disabledAgents ?? [],
        statusInjection: override.statusInjection ?? base.statusInjection,
        positionHints: override.positionHints ?? base.positionHints,
        capacityListRefresh: override.capacityListRefresh ?? base.capacityListRefresh,
        manageableListCap: override.manageableListCap ?? base.manageableListCap,
        maxRearms: override.maxRearms ?? base.maxRearms,
    }
}

function mergeCommands(
    base: PluginConfig["commands"],
    override?: Partial<PluginConfig["commands"]>,
): PluginConfig["commands"] {
    if (override === undefined) return base

    return {
        enabled: override.enabled ?? base.enabled,
        protectedTools: [...new Set([...base.protectedTools, ...(override.protectedTools ?? [])])],
    }
}

/**
 * Load per-agent tool permissions from the project's opencode.json.
 * Looks for agents.<name>.tools = { allow?: string[], deny?: string[] }.
 * Returns empty permissions if the file doesn't exist, has no agents key,
 * or can't be parsed — host permissions are always optional.
 */
export function loadHostPermissions(directory?: string): HostAgentPermissions {
    const result: HostAgentPermissions = { agentToolPermissions: new Map() }
    if (!directory) return result

    const configPath = join(directory, "opencode.json")
    if (!existsSync(configPath)) return result

    try {
        const content = readFileSync(configPath, "utf-8")
        const parsed = parse(content) // JSONC parser handles comments

        // OpenCode agent config structure: agents.<name>.tools = { allow?: [], deny?: [] }
        if (parsed?.agents && typeof parsed.agents === "object") {
            for (const [agentName, agentConfig] of Object.entries(parsed.agents)) {
                const cfg = agentConfig as any
                if (cfg?.tools) {
                    result.agentToolPermissions.set(agentName, {
                        allow: Array.isArray(cfg.tools.allow) ? cfg.tools.allow : undefined,
                        deny: Array.isArray(cfg.tools.deny) ? cfg.tools.deny : undefined,
                    })
                }
            }
        }
    } catch {
        // Silently fall through — host permissions are optional
    }

    return result
}

export function deepCloneConfig(config: PluginConfig): PluginConfig {
    return {
        ...config,
        commands: {
            enabled: config.commands.enabled,
            protectedTools: [...config.commands.protectedTools],
        },
        stepProtection: { ...config.stepProtection },
        protectedFilePatterns: [...config.protectedFilePatterns],
        protectedUserMessages: config.protectedUserMessages,
        contextAwareness: {
            enabled: config.contextAwareness.enabled,
            mode: config.contextAwareness.mode,
            thresholds: { ...config.contextAwareness.thresholds },
            accumulationInterval: { ...config.contextAwareness.accumulationInterval },
            assessmentStepLimit: config.contextAwareness.assessmentStepLimit,
            hardFloor: { ...config.contextAwareness.hardFloor },
            promotion: { ...config.contextAwareness.promotion },
            reset: { ...config.contextAwareness.reset },
            overflowProtection: {
                ...config.contextAwareness.overflowProtection,
                reRunSafeTools: [...config.contextAwareness.overflowProtection.reRunSafeTools],
                excludedTools: [...config.contextAwareness.overflowProtection.excludedTools],
            },
            sunsetSteps: config.contextAwareness.sunsetSteps,
            stepProtection: config.contextAwareness.stepProtection,
            modeAutoThreshold: config.contextAwareness.modeAutoThreshold,
            modelModes: { ...config.contextAwareness.modelModes },
            agentModes: { ...config.contextAwareness.agentModes },
            disabledAgents: [...config.contextAwareness.disabledAgents],
            statusInjection: config.contextAwareness.statusInjection,
            positionHints: config.contextAwareness.positionHints,
            capacityListRefresh: config.contextAwareness.capacityListRefresh,
            manageableListCap: config.contextAwareness.manageableListCap,
            maxRearms: config.contextAwareness.maxRearms,
        },
        tools: {
            settings: {
                ...config.tools.settings,
                protectedTools: [...config.tools.settings.protectedTools],
            },
            distill: { ...config.tools.distill },
            compress: {
                ...config.tools.compress,
                protectedTools: [...config.tools.compress.protectedTools],
            },
            prune: { ...config.tools.prune },
        },
        hostPermissions: {
            agentToolPermissions: new Map(config.hostPermissions.agentToolPermissions),
        },
    }
}

export function getConfig(ctx: PluginInput): PluginConfig {
    let config = deepCloneConfig(defaultConfig)
    const configPaths = getConfigPaths(ctx)

    // Load and merge global config
    if (configPaths.global) {
        const result = loadConfigFile(configPaths.global)
        if (result.parseError) {
            setTimeout(() => {
                try {
                    void ctx.client.tui.showToast({
                        body: {
                            title: "ICM: Invalid config",
                            message: `${configPaths.global}\n${result.parseError}\nUsing default values`,
                            variant: "warning",
                            duration: 7000,
                        },
                    })
                } catch {}
            }, 7000)
        } else if (result.data) {
            // Validate config keys and types
            showConfigValidationWarnings(ctx, configPaths.global, result.data, false)
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                manageNotification: result.data.manageNotification ?? config.manageNotification,
                manageNotificationType:
                    result.data.manageNotificationType ?? config.manageNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                stepProtection: {
                    enabled: result.data.stepProtection?.enabled ?? config.stepProtection.enabled,
                    steps: result.data.stepProtection?.steps ?? config.stepProtection.steps,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                protectedUserMessages:
                    result.data.protectedUserMessages ?? config.protectedUserMessages,
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                hostPermissions: config.hostPermissions,
            }
        }
    } else {
        // No config exists, create default
        createDefaultConfig()
    }

    // Load and merge $OPENCODE_CONFIG_DIR/icm.jsonc|json (overrides global)
    if (configPaths.configDir) {
        const result = loadConfigFile(configPaths.configDir)
        if (result.parseError) {
            setTimeout(() => {
                try {
                    void ctx.client.tui.showToast({
                        body: {
                            title: "ICM: Invalid configDir config",
                            message: `${configPaths.configDir}\n${result.parseError}\nUsing global/default values`,
                            variant: "warning",
                            duration: 7000,
                        },
                    })
                } catch {}
            }, 7000)
        } else if (result.data) {
            // Validate config keys and types
            showConfigValidationWarnings(ctx, configPaths.configDir, result.data, true)
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                manageNotification: result.data.manageNotification ?? config.manageNotification,
                manageNotificationType:
                    result.data.manageNotificationType ?? config.manageNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                stepProtection: {
                    enabled: result.data.stepProtection?.enabled ?? config.stepProtection.enabled,
                    steps: result.data.stepProtection?.steps ?? config.stepProtection.steps,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                protectedUserMessages:
                    result.data.protectedUserMessages ?? config.protectedUserMessages,
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                hostPermissions: config.hostPermissions,
            }
        }
    }

    // Load and merge project config (overrides global)
    if (configPaths.project) {
        const result = loadConfigFile(configPaths.project)
        if (result.parseError) {
            setTimeout(() => {
                try {
                    void ctx.client.tui.showToast({
                        body: {
                            title: "ICM: Invalid project config",
                            message: `${configPaths.project}\n${result.parseError}\nUsing global/default values`,
                            variant: "warning",
                            duration: 7000,
                        },
                    })
                } catch {}
            }, 7000)
        } else if (result.data) {
            // Validate config keys and types
            showConfigValidationWarnings(ctx, configPaths.project, result.data, true)
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                manageNotification: result.data.manageNotification ?? config.manageNotification,
                manageNotificationType:
                    result.data.manageNotificationType ?? config.manageNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                stepProtection: {
                    enabled: result.data.stepProtection?.enabled ?? config.stepProtection.enabled,
                    steps: result.data.stepProtection?.steps ?? config.stepProtection.steps,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                protectedUserMessages:
                    result.data.protectedUserMessages ?? config.protectedUserMessages,
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                hostPermissions: config.hostPermissions,
            }
        }
    }

    // Load host permissions from opencode.json (per-agent tool allow/deny)
    config.hostPermissions = loadHostPermissions(ctx.directory)

    // Clamp numeric config values to safe minimums (prevents division-by-zero / infinite loops)
    config.stepProtection.steps = Math.max(1, config.stepProtection.steps)

    return config
}

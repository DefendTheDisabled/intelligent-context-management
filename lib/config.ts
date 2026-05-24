import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "fs"
import { join, dirname } from "path"
import { homedir } from "os"
import { parse } from "jsonc-parser"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ManagementMode } from "./state/types"

export interface Deduplication {
    enabled: boolean
    protectedTools: string[]
}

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
    nudgeEnabled: boolean
    nudgeFrequency: number
    protectedTools: string[]
    contextLimit: number | "model"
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

export interface SupersedeWrites {
    enabled: boolean
}

export interface PurgeErrors {
    enabled: boolean
    turns: number
    protectedTools: string[]
}

export interface TurnProtection {
    enabled: boolean
    turns: number
}

export interface ContextAwarenessThresholds {
    activation: number
    nudge: number
    advisory: number
    managementPhase: number
    critical: number
    overManagementFloor: number
}

export interface ContextAwarenessConfig {
    enabled: boolean
    mode: ManagementMode
    thresholds: ContextAwarenessThresholds
    performanceCap: number
    phase2CycleStart: number
    phase3TargetRange: [number, number]
    /** Agent names that should receive ICM context management as subagents.
     *  Primary agent is always managed (not listed here).
     *  Empty array = primary agent only (default, backward compatible). */
    enabledAgents: string[]
}

export interface PluginConfig {
    enabled: boolean
    debug: boolean
    pruneNotification: "off" | "minimal" | "detailed"
    pruneNotificationType: "chat" | "toast"
    commands: Commands
    turnProtection: TurnProtection
    protectedFilePatterns: string[]
    tools: Tools
    contextAwareness: ContextAwarenessConfig
    strategies: {
        deduplication: Deduplication
        supersedeWrites: SupersedeWrites
        purgeErrors: PurgeErrors
    }
}

const DEFAULT_PROTECTED_TOOLS = [
    "task",
    "todowrite",
    "todoread",
    "distill",
    "compress",
    "prune",
    "batch",
    "write",
    "edit",
    "plan_enter",
    "plan_exit",
]

// Valid config keys for validation against user config
export const VALID_CONFIG_KEYS = new Set([
    // Top-level keys
    "$schema",
    "enabled",
    "debug",
    "showUpdateToasts", // Deprecated but kept for backwards compatibility
    "pruneNotification",
    "pruneNotificationType",
    "turnProtection",
    "turnProtection.enabled",
    "turnProtection.turns",
    "protectedFilePatterns",
    "commands",
    "commands.enabled",
    "commands.protectedTools",
    "tools",
    "tools.settings",
    "tools.settings.nudgeEnabled",
    "tools.settings.nudgeFrequency",
    "tools.settings.protectedTools",
    "tools.settings.contextLimit",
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
    "contextAwareness.performanceCap",
    "contextAwareness.thresholds",
    "contextAwareness.thresholds.activation",
    "contextAwareness.thresholds.nudge",
    "contextAwareness.thresholds.advisory",
    "contextAwareness.thresholds.managementPhase",
    "contextAwareness.thresholds.critical",
    "contextAwareness.thresholds.overManagementFloor",
    "contextAwareness.phase2CycleStart",
    "contextAwareness.phase3TargetRange",
    "contextAwareness.enabledAgents",
    "strategies",
    // strategies.deduplication
    "strategies.deduplication",
    "strategies.deduplication.enabled",
    "strategies.deduplication.protectedTools",
    // strategies.supersedeWrites
    "strategies.supersedeWrites",
    "strategies.supersedeWrites.enabled",
    // strategies.purgeErrors
    "strategies.purgeErrors",
    "strategies.purgeErrors.enabled",
    "strategies.purgeErrors.turns",
    "strategies.purgeErrors.protectedTools",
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
    if (config.pruneNotification !== undefined) {
        const validValues = ["off", "minimal", "detailed"]
        if (!validValues.includes(config.pruneNotification)) {
            errors.push({
                key: "pruneNotification",
                expected: '"off" | "minimal" | "detailed"',
                actual: JSON.stringify(config.pruneNotification),
            })
        }
    }

    if (config.pruneNotificationType !== undefined) {
        const validValues = ["chat", "toast"]
        if (!validValues.includes(config.pruneNotificationType)) {
            errors.push({
                key: "pruneNotificationType",
                expected: '"chat" | "toast"',
                actual: JSON.stringify(config.pruneNotificationType),
            })
        }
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

    // Top-level turnProtection validator
    if (config.turnProtection) {
        if (
            config.turnProtection.enabled !== undefined &&
            typeof config.turnProtection.enabled !== "boolean"
        ) {
            errors.push({
                key: "turnProtection.enabled",
                expected: "boolean",
                actual: typeof config.turnProtection.enabled,
            })
        }
        if (
            config.turnProtection.turns !== undefined &&
            typeof config.turnProtection.turns !== "number"
        ) {
            errors.push({
                key: "turnProtection.turns",
                expected: "number",
                actual: typeof config.turnProtection.turns,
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
                tools.settings.nudgeEnabled !== undefined &&
                typeof tools.settings.nudgeEnabled !== "boolean"
            ) {
                errors.push({
                    key: "tools.settings.nudgeEnabled",
                    expected: "boolean",
                    actual: typeof tools.settings.nudgeEnabled,
                })
            }
            if (
                tools.settings.nudgeFrequency !== undefined &&
                typeof tools.settings.nudgeFrequency !== "number"
            ) {
                errors.push({
                    key: "tools.settings.nudgeFrequency",
                    expected: "number",
                    actual: typeof tools.settings.nudgeFrequency,
                })
            }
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
            if (tools.settings.contextLimit !== undefined) {
                if (
                    typeof tools.settings.contextLimit !== "number" &&
                    tools.settings.contextLimit !== "model"
                ) {
                    errors.push({
                        key: "tools.settings.contextLimit",
                        expected: 'number | "model"',
                        actual: JSON.stringify(tools.settings.contextLimit),
                    })
                }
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
                "active",
                // Legacy mode names (backward compatibility)
                "performance-plus-cache",
                "max-task-performance",
                "max-coding-performance",
            ]
            if (!validModes.includes(contextAwareness.mode)) {
                errors.push({
                    key: "contextAwareness.mode",
                    expected:
                        '"cyclic" | "active"',
                    actual: JSON.stringify(contextAwareness.mode),
                })
            }
        }
        if (
            contextAwareness.performanceCap !== undefined &&
            typeof contextAwareness.performanceCap !== "number"
        ) {
            errors.push({
                key: "contextAwareness.performanceCap",
                expected: "number",
                actual: typeof contextAwareness.performanceCap,
            })
        }
        if (contextAwareness.thresholds) {
            for (const key of ["activation", "nudge", "advisory", "managementPhase", "critical", "overManagementFloor"] as const) {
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
            for (const key of ["activation", "nudge", "advisory", "managementPhase", "critical", "overManagementFloor"] as const) {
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
                typeof t.critical === "number" && t.critical > 0 &&
                typeof t.managementPhase === "number" && t.managementPhase > 0 &&
                t.critical < t.managementPhase
            ) {
                errors.push({
                    key: "contextAwareness.thresholds",
                    expected: `critical (${t.critical}) >= managementPhase (${t.managementPhase})`,
                    actual: `critical (${t.critical}) < managementPhase (${t.managementPhase}) — inverted ordering will suppress management-phase notice`,
                })
            }
            if (
                typeof t.managementPhase === "number" && t.managementPhase > 0 &&
                typeof t.advisory === "number" && t.advisory > 0 &&
                t.managementPhase < t.advisory
            ) {
                errors.push({
                    key: "contextAwareness.thresholds",
                    expected: `managementPhase (${t.managementPhase}) >= advisory (${t.advisory})`,
                    actual: `managementPhase (${t.managementPhase}) < advisory (${t.advisory}) — inverted ordering will suppress advisory notice`,
                })
            }
            if (
                typeof t.advisory === "number" && t.advisory > 0 &&
                typeof t.activation === "number" && t.activation > 0 &&
                t.advisory < t.activation
            ) {
                errors.push({
                    key: "contextAwareness.thresholds",
                    expected: `advisory (${t.advisory}) >= activation (${t.activation})`,
                    actual: `advisory (${t.advisory}) < activation (${t.activation}) — advisory will never fire (activation gates injection)`,
                })
            }
        }
        // enabledAgents must be string[]
        if (contextAwareness.enabledAgents !== undefined) {
            if (!Array.isArray(contextAwareness.enabledAgents)) {
                errors.push({
                    key: "contextAwareness.enabledAgents",
                    expected: "string[]",
                    actual: typeof contextAwareness.enabledAgents,
                })
            } else if (!contextAwareness.enabledAgents.every((v: any) => typeof v === "string")) {
                errors.push({
                    key: "contextAwareness.enabledAgents",
                    expected: "string[] (all entries must be strings)",
                    actual: "non-string entries",
                })
            }
        }

        // performanceCap must be non-negative
        if (
            typeof contextAwareness.performanceCap === "number" &&
            contextAwareness.performanceCap < 0
        ) {
            errors.push({
                key: "contextAwareness.performanceCap",
                expected: "non-negative number",
                actual: String(contextAwareness.performanceCap),
            })
        }
        // phase2CycleStart must be a positive integer
        if (
            contextAwareness.phase2CycleStart !== undefined &&
            (typeof contextAwareness.phase2CycleStart !== "number" ||
                contextAwareness.phase2CycleStart < 2)
        ) {
            errors.push({
                key: "contextAwareness.phase2CycleStart",
                expected: "integer >= 2",
                actual: String(contextAwareness.phase2CycleStart),
            })
        }
        // phase3TargetRange must be [number, number]
        if (contextAwareness.phase3TargetRange !== undefined) {
            if (
                !Array.isArray(contextAwareness.phase3TargetRange) ||
                contextAwareness.phase3TargetRange.length !== 2 ||
                typeof contextAwareness.phase3TargetRange[0] !== "number" ||
                typeof contextAwareness.phase3TargetRange[1] !== "number"
            ) {
                errors.push({
                    key: "contextAwareness.phase3TargetRange",
                    expected: "[number, number]",
                    actual: JSON.stringify(contextAwareness.phase3TargetRange),
                })
            }
        }
    }

    // Strategies validators
    const strategies = config.strategies
    if (strategies) {
        // deduplication
        if (
            strategies.deduplication?.enabled !== undefined &&
            typeof strategies.deduplication.enabled !== "boolean"
        ) {
            errors.push({
                key: "strategies.deduplication.enabled",
                expected: "boolean",
                actual: typeof strategies.deduplication.enabled,
            })
        }
        if (
            strategies.deduplication?.protectedTools !== undefined &&
            !Array.isArray(strategies.deduplication.protectedTools)
        ) {
            errors.push({
                key: "strategies.deduplication.protectedTools",
                expected: "string[]",
                actual: typeof strategies.deduplication.protectedTools,
            })
        }

        // supersedeWrites
        if (strategies.supersedeWrites) {
            if (
                strategies.supersedeWrites.enabled !== undefined &&
                typeof strategies.supersedeWrites.enabled !== "boolean"
            ) {
                errors.push({
                    key: "strategies.supersedeWrites.enabled",
                    expected: "boolean",
                    actual: typeof strategies.supersedeWrites.enabled,
                })
            }
        }

        // purgeErrors
        if (strategies.purgeErrors) {
            if (
                strategies.purgeErrors.enabled !== undefined &&
                typeof strategies.purgeErrors.enabled !== "boolean"
            ) {
                errors.push({
                    key: "strategies.purgeErrors.enabled",
                    expected: "boolean",
                    actual: typeof strategies.purgeErrors.enabled,
                })
            }
            if (
                strategies.purgeErrors.turns !== undefined &&
                typeof strategies.purgeErrors.turns !== "number"
            ) {
                errors.push({
                    key: "strategies.purgeErrors.turns",
                    expected: "number",
                    actual: typeof strategies.purgeErrors.turns,
                })
            }
            if (
                strategies.purgeErrors.protectedTools !== undefined &&
                !Array.isArray(strategies.purgeErrors.protectedTools)
            ) {
                errors.push({
                    key: "strategies.purgeErrors.protectedTools",
                    expected: "string[]",
                    actual: typeof strategies.purgeErrors.protectedTools,
                })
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
            ctx.client.tui.showToast({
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

const defaultConfig: PluginConfig = {
    enabled: true,
    debug: false,
    pruneNotification: "detailed",
    pruneNotificationType: "chat",
    commands: {
        enabled: true,
        protectedTools: [...DEFAULT_PROTECTED_TOOLS],
    },
    turnProtection: {
        enabled: false,
        turns: 4,
    },
    protectedFilePatterns: [],
    contextAwareness: {
        enabled: true,
        mode: "cyclic",
        thresholds: {
            activation: 88,
            nudge: 75,
            advisory: 0,
            managementPhase: 90,
            critical: 94,
            overManagementFloor: 40,
        },
        performanceCap: 185000,
        phase2CycleStart: 4,
        phase3TargetRange: [25, 40],
        enabledAgents: [],
    },
    tools: {
        settings: {
            nudgeEnabled: true,
            nudgeFrequency: 30,
            protectedTools: [...DEFAULT_PROTECTED_TOOLS],
            contextLimit: "model",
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
    strategies: {
        deduplication: {
            enabled: true,
            protectedTools: [],
        },
        supersedeWrites: {
            enabled: false,
        },
        purgeErrors: {
            enabled: true,
            turns: 4,
            protectedTools: [],
        },
    },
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
            console.warn("[ICM] Using legacy config dcp.jsonc in $OPENCODE_CONFIG_DIR — rename to icm.jsonc")
        } else if (existsSync(legacyConfigJson)) {
            configDirPath = legacyConfigJson
            console.warn("[ICM] Using legacy config dcp.json in $OPENCODE_CONFIG_DIR — rename to icm.json")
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

function mergeStrategies(
    base: PluginConfig["strategies"],
    override?: Partial<PluginConfig["strategies"]>,
): PluginConfig["strategies"] {
    if (!override) return base

    return {
        deduplication: {
            enabled: override.deduplication?.enabled ?? base.deduplication.enabled,
            protectedTools: [
                ...new Set([
                    ...base.deduplication.protectedTools,
                    ...(override.deduplication?.protectedTools ?? []),
                ]),
            ],
        },
        supersedeWrites: {
            enabled: override.supersedeWrites?.enabled ?? base.supersedeWrites.enabled,
        },
        purgeErrors: {
            enabled: override.purgeErrors?.enabled ?? base.purgeErrors.enabled,
            turns: override.purgeErrors?.turns ?? base.purgeErrors.turns,
            protectedTools: [
                ...new Set([
                    ...base.purgeErrors.protectedTools,
                    ...(override.purgeErrors?.protectedTools ?? []),
                ]),
            ],
        },
    }
}

function mergeTools(
    base: PluginConfig["tools"],
    override?: Partial<PluginConfig["tools"]>,
): PluginConfig["tools"] {
    if (!override) return base

    return {
        settings: {
            nudgeEnabled: override.settings?.nudgeEnabled ?? base.settings.nudgeEnabled,
            nudgeFrequency: override.settings?.nudgeFrequency ?? base.settings.nudgeFrequency,
            protectedTools: [
                ...new Set([
                    ...base.settings.protectedTools,
                    ...(override.settings?.protectedTools ?? []),
                ]),
            ],
            contextLimit: override.settings?.contextLimit ?? base.settings.contextLimit,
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
    ManagementMode,
    { activation: number; advisory: number; managementPhase: number; critical: number }
> = {
    "cyclic": { activation: 88, advisory: 0, managementPhase: 90, critical: 94 },
    "active": { activation: 85, advisory: 90, managementPhase: 90, critical: 94 },
}

function resolveMode(mode: string | undefined): ManagementMode {
    // Legacy mode name migration
    if (mode === "performance-plus-cache" || mode === "max-coding-performance") {
        console.warn(`[ICM] Mode "${mode}" renamed to "cyclic" — update your config`)
        return "cyclic"
    }
    if (mode === "max-task-performance") {
        console.warn(`[ICM] Mode "${mode}" renamed to "active" — update your config`)
        return "active"
    }
    if (mode === "active") {
        return "active"
    }
    return "cyclic"
}

function mergeContextAwareness(
    base: PluginConfig["contextAwareness"],
    override?: Partial<PluginConfig["contextAwareness"]>,
): PluginConfig["contextAwareness"] {
    if (!override) return base

    // Resolve mode first — it determines threshold defaults
    const mode = resolveMode(override.mode ?? base.mode)
    const modeDefaults = MODE_THRESHOLD_DEFAULTS[mode]

    return {
        enabled: override.enabled ?? base.enabled,
        mode,
        thresholds: {
            // User-explicit thresholds override mode defaults.
            // If user provides override.thresholds but not a specific key,
            // use mode defaults (not base defaults from prior merge layer).
            activation:
                override.thresholds?.activation ?? (override.mode ? modeDefaults.activation : base.thresholds.activation),
            nudge: override.thresholds?.nudge ?? base.thresholds.nudge,
            advisory:
                override.thresholds?.advisory ?? (override.mode ? modeDefaults.advisory : base.thresholds.advisory),
            managementPhase:
                override.thresholds?.managementPhase ?? (override.mode ? modeDefaults.managementPhase : base.thresholds.managementPhase),
            critical:
                override.thresholds?.critical ?? (override.mode ? modeDefaults.critical : base.thresholds.critical),
            overManagementFloor:
                override.thresholds?.overManagementFloor ?? base.thresholds.overManagementFloor,
        },
        performanceCap: override.performanceCap ?? base.performanceCap,
        phase2CycleStart: override.phase2CycleStart ?? base.phase2CycleStart,
        phase3TargetRange: override.phase3TargetRange ?? base.phase3TargetRange,
        enabledAgents: override.enabledAgents ?? base.enabledAgents ?? [],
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

function deepCloneConfig(config: PluginConfig): PluginConfig {
    return {
        ...config,
        commands: {
            enabled: config.commands.enabled,
            protectedTools: [...config.commands.protectedTools],
        },
        turnProtection: { ...config.turnProtection },
        protectedFilePatterns: [...config.protectedFilePatterns],
        contextAwareness: {
            enabled: config.contextAwareness.enabled,
            mode: config.contextAwareness.mode,
            thresholds: { ...config.contextAwareness.thresholds },
            performanceCap: config.contextAwareness.performanceCap,
            phase2CycleStart: config.contextAwareness.phase2CycleStart,
            phase3TargetRange: [...config.contextAwareness.phase3TargetRange] as [number, number],
            enabledAgents: [...config.contextAwareness.enabledAgents],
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
        strategies: {
            deduplication: {
                ...config.strategies.deduplication,
                protectedTools: [...config.strategies.deduplication.protectedTools],
            },
            supersedeWrites: {
                ...config.strategies.supersedeWrites,
            },
            purgeErrors: {
                ...config.strategies.purgeErrors,
                protectedTools: [...config.strategies.purgeErrors.protectedTools],
            },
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
            setTimeout(async () => {
                try {
                    ctx.client.tui.showToast({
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
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                pruneNotification: result.data.pruneNotification ?? config.pruneNotification,
                pruneNotificationType:
                    result.data.pruneNotificationType ?? config.pruneNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                turnProtection: {
                    enabled: result.data.turnProtection?.enabled ?? config.turnProtection.enabled,
                    turns: result.data.turnProtection?.turns ?? config.turnProtection.turns,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                strategies: mergeStrategies(config.strategies, result.data.strategies as any),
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
            setTimeout(async () => {
                try {
                    ctx.client.tui.showToast({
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
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                pruneNotification: result.data.pruneNotification ?? config.pruneNotification,
                pruneNotificationType:
                    result.data.pruneNotificationType ?? config.pruneNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                turnProtection: {
                    enabled: result.data.turnProtection?.enabled ?? config.turnProtection.enabled,
                    turns: result.data.turnProtection?.turns ?? config.turnProtection.turns,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                strategies: mergeStrategies(config.strategies, result.data.strategies as any),
            }
        }
    }

    // Load and merge project config (overrides global)
    if (configPaths.project) {
        const result = loadConfigFile(configPaths.project)
        if (result.parseError) {
            setTimeout(async () => {
                try {
                    ctx.client.tui.showToast({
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
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                pruneNotification: result.data.pruneNotification ?? config.pruneNotification,
                pruneNotificationType:
                    result.data.pruneNotificationType ?? config.pruneNotificationType,
                commands: mergeCommands(config.commands, result.data.commands as any),
                turnProtection: {
                    enabled: result.data.turnProtection?.enabled ?? config.turnProtection.enabled,
                    turns: result.data.turnProtection?.turns ?? config.turnProtection.turns,
                },
                protectedFilePatterns: [
                    ...new Set([
                        ...config.protectedFilePatterns,
                        ...(result.data.protectedFilePatterns ?? []),
                    ]),
                ],
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                strategies: mergeStrategies(config.strategies, result.data.strategies as any),
            }
        }
    }

    // Clamp numeric config values to safe minimums (prevents division-by-zero / infinite loops)
    config.tools.settings.nudgeFrequency = Math.max(1, config.tools.settings.nudgeFrequency)
    config.turnProtection.turns = Math.max(1, config.turnProtection.turns)
    config.strategies.purgeErrors.turns = Math.max(1, config.strategies.purgeErrors.turns)

    return config
}

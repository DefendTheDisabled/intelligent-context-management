import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, realpathSync } from "fs"
import { join, dirname, resolve } from "path"
import { homedir, totalmem } from "os"
import { parse, parseTree, type Node as JsonNode } from "jsonc-parser"
import { sendToast } from "./host/notifications"
import type { EnrolledContextAwarenessPolicy, ManagementMode, SessionState } from "./state/types"
import { parseCompactThreshold, type CompactThreshold } from "./compact-threshold"
import type { Logger } from "./logger"
import { reasoningBindingFamily } from "./reasoning-binding"

/** Host-neutral config-loading input; these are API options, not icm.jsonc keys. */
export interface ConfigInput {
    directory: string
    client: any
    defer?: (callback: () => void, milliseconds: number) => void
    /** Compatibility option, currently inert: getConfig reads no host permission rules.
     * TODO(C-5): v2 obtains per-agent tool effects from the host snapshot. */
    readHostPermissions?: boolean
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
    protectedTools: string[]
    appliedCallPlaceholders: boolean
}

export interface Tools {
    settings: ToolSettings
    distill: DistillTool
    compress: CompressTool
    prune: PruneTool
}

/**
 * CP-ctx-075 C7 — the action ICM writes into OpenCode's permission config for its own tools.
 * ICM's tools never request permission, so an accepted legacy "ask" is written as "allow":
 * a host consumer that acts on `ask` rules (v1 GitLab Duo Workflow) must not prompt for them.
 */
export function hostToolPermissions(
    tools: Pick<Tools, "distill" | "compress" | "prune">,
): Record<"extract-distill" | "compress" | "prune", "allow" | "deny"> &
    Partial<Record<"execute-management", "allow">> {
    const action = (value: CompressTool["permission"]): "allow" | "deny" =>
        value === "deny" ? "deny" : "allow"
    const executeEnabled =
        tools.distill.permission !== "deny" ||
        tools.compress.permission !== "deny" ||
        tools.prune.permission !== "deny"
    return {
        "extract-distill": action(tools.distill.permission),
        compress: action(tools.compress.permission),
        prune: action(tools.prune.permission),
        ...(executeEnabled ? { "execute-management": "allow" as const } : {}),
    }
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
    optimize: number // default 200000
    compact: number // default 250000; zero disables checkpoints, not manual entry
}

export interface PromotionConfig {
    enabled: boolean
}

export interface ResetConfig {
    enabled: boolean
    // mode-cyclic PRESENTATION CADENCE only (DD-13): how many completed management cycles
    // before the E.12 availability notice is offered. It never grants reset. Eligibility is
    // decided first, by the shared predicate in `state/reset-eligibility.ts` — a count that
    // became authority is the R-1 defect class CP-036 closes.
    cyclicTriggerCount: number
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
    /** CP-ICM-reasoning-token-overflow-accounting §8/DD-5a, rescoped by CP-ctx-058 §5.3: the
     *  Claude-2→current-Claude correction factor for the OVERFLOW projection's DECLARED INCUMBENT
     *  counter — reached only by a Claude route for which no qualified body profile is admitted.
     *  It is not a tuning knob over Claude counting generally, and two neighbours are deliberately
     *  outside it: a QUALIFIED profile denominates in its own arithmetic, so scaling it would
     *  double-count (§5.3 fallback selection), and a resumed pre-058 legacy HOLD takes the UNSCALED
     *  descriptor (§5.2 row 4). Optional; resolved `?? 1.35` at use (in resolveOverflowTokenCounter).
     *  Validated 1..4 (a bare >= 1 would accept Infinity → NaN projection). Not in the base defaults
     *  object (mirrors reachBackstopPct). */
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

export interface AgentContextAwarenessOverride {
    mode?: ManagementMode
    thresholds?: Partial<ContextAwarenessThresholds>
    accumulationInterval?: Partial<AccumulationInterval>
    compactThreshold?: CompactThreshold
}

export type AgentContextAwarenessOverrides = Record<string, AgentContextAwarenessOverride>

export interface ContextAwarenessConfig {
    enabled: boolean
    /** Absent when no layer sets it (CP-ctx-089): ICM's own default, `auto` (3.1.0), so a route
     *  `reasoningBindingFamily` covers gets `compact` and any other route follows
     *  `modeAutoThreshold`. An explicit value, `cyclic` included,
     *  applies to every model. "active" is accepted for backward compat and resolves to "cyclic". */
    mode?: ManagementMode | "active"
    thresholds: ContextAwarenessThresholds
    accumulationInterval: AccumulationInterval
    compactThreshold?: CompactThreshold
    assessmentStepLimit: number
    promotion: PromotionConfig
    reset: ResetConfig
    overflowProtection: OverflowProtectionConfig
    sunsetSteps: number
    /** Step-based recency protection. 0 = disabled, >0 = steps before eligible for management. */
    stepProtection: number
    modeAutoThreshold: number // under auto, models >= this context limit get optimize, others cyclic; built-in compact routes excepted (CP-ctx-089)
    modelModes: Record<string, string> // per-model mode overrides
    agentModes: Record<string, string> // per-agent mode overrides
    agentOverrides: AgentContextAwarenessOverrides
    /** Subagent names that should not receive ICM context management.
     *  Primary agent is always managed; an override cannot re-enable a disabled subagent.
     *  Empty array = all agents managed (default). */
    disabledAgents: string[]
    /** Context-status injection cadence (CP-ICM-cache-injection-gating). "event-gated" (default):
     *  inject the volatile [context: N%] line only at meaningful events (turn starts, phase
     *  transitions, assessment checkpoints, threshold crossings, post-management steps). This is
     *  a COST and STALENESS control, not a cache safeguard - the request-only tail is excluded
     *  from breakpoint selection either way (grounding 6.6) - and it does not mean silent steps
     *  inject nothing: U1 still rides every management step. "every-step": legacy per-step
     *  injection (rollback escape + CP-OC-ephemeral-cache-breakpoints adversarial test vector).
     *  Applies to request-only delivery; stored delivery ignores every-step and warns once. */
    statusInjection: "event-gated" | "every-step"
    /** Annotate `icm-cmd enumerate` rows (and promote confirmations) with a context-depth
     *  position hint `(pos ~N%)` (CP-ICM-cache-aware-operations F3). Default true. Tells the agent
     *  where an item sits (0% oldest, 100% newest); never prohibits. CP-ctx-066 retired its use as
     *  a cost signal; grounding §6.6 holds the measured routes and limits. */
    positionHints: boolean
    /** Render the `<context-topology>` composition variant at an assessment checkpoint as well as
     *  during management (CP-ctx-047 U-5). Default false. The variant omits the `body-protected`
     *  column - composition without authority or addresses - and it neither opens a management
     *  phase nor publishes the observation spine `icm-cmd enumerate` browses. Init-only. */
    topologyAtCheckpoint: boolean
}

export interface HostAgentPermissions {
    /**
     * ICM tools that OpenCode's configuration removes for each agent (global plus agent rules,
     * evaluated as `Permission.disabled` does). Session and request overrides are not included.
     */
    agentToolPermissions: Map<string, { allow?: string[]; deny?: string[] }>
}

/** fix4: "auto" (see `memoryLimitBytes`) or a whole number of bytes, honoured as given. */
export type MemoryLimit = "auto" | number

const MEMORY_MiB = 1024 * 1024
/** fix4: "auto" is a fixed fraction of total RAM, clamped; it does not follow free memory or session count.
 * Gap Phase 2 re-measure (outer 1d2c289 section 7): 1.25%, not 1%. The 100-session management mix peaked at 627 MiB
 * of index pool with 26 evictions under 1% (628.5 MiB here), against 746 MiB unbounded; 1.25% (786 MiB here) holds it.
 * The one rule serves both limits: the recovery-retention ceiling peaked at 111 MiB, and a ceiling reserves nothing. */
export const MEMORY_LIMIT_AUTO = { percent: 1.25, minBytes: 256 * MEMORY_MiB, maxBytes: 2048 * MEMORY_MiB } as const
/** fix4: the smallest explicit limit, so a figure meant as MiB is not silently taken as bytes. */
export const MEMORY_LIMIT_MIN_BYTES = MEMORY_MiB

/** fix4: a configured memory limit in bytes. "auto" is 1.25% of total RAM, clamped to 256 MiB-2 GiB. */
export function memoryLimitBytes(limit: MemoryLimit | undefined, totalBytes = totalmem()): number {
    if (typeof limit === "number") return limit
    // Multiplied by 1.25 (5/4, exact in binary) and divided by 100, not multiplied by 0.0125, so an exact boundary
    // (20 GiB, 160 GiB) is not one byte short.
    const share = Math.floor(((Number.isFinite(totalBytes) ? totalBytes : 0) * MEMORY_LIMIT_AUTO.percent) / 100)
    return Math.min(MEMORY_LIMIT_AUTO.maxBytes, Math.max(MEMORY_LIMIT_AUTO.minBytes, share))
}

export interface PluginConfig {
    enabled: boolean
    debug: boolean
    snapshots: "off" | "management" | "all"
    snapshotRetention: {
        plainDays: number
        retainDays: number
        sweepIntervalHours: number
        sessionCapGiB: number
    }
    /**
     * CP-ctx-071: lifecycle of the debug logs under `logs/icm/daily/`. Global config only,
     * like `snapshotRetention`, because every project shares that directory. Applied by the
     * same maintenance sweep, at its `snapshotRetention.sweepIntervalHours` spacing.
     */
    dailyLogRetention: {
        /** Days since a debug log's last write before it is gzip-compressed in place. */
        plainDays: number
        /** Days a compressed debug log is kept: wall-clock AND active days. */
        retainDays: number
    }
    /**
     * fix4: ICM 3.x's process-wide memory admissions on the OpenCode v2 host (unused by ICM 2.x). Global
     * config only: one process holds one stored-row index pool and one recovery-retention ceiling, shared by
     * every activation, and the first activation sizes them. They bound ICM's ESTIMATED retained bytes, not RSS.
     */
    memoryLimits: {
        rowIndexPoolBytes: MemoryLimit
        recoveryRetentionBytes: MemoryLimit
    }
    manageNotification: "off" | "minimal" | "detailed"
    manageNotificationType: "chat" | "toast"
    commands: Commands
    stepProtection: StepProtection
    protectedFilePatterns: string[]
    /**
     * Protect user-authored messages from management operations. Protection is
     * PROMOTION-LIFTABLE, not absolute (CP-037): a user-authored message passes through a
     * compress range until `icm-cmd promote msgNNNN` grants it, or an in-session reset lifts
     * the class. Tool outputs inside user messages remain skipped by extract-distill and prune
     * — that is a separate, part-level guard this key also governs.
     *
     * The current-turn floor is scoped to THIS KEY, and the halves differ (CP-037 §3.4, A-7):
     *   - never promotable — true under both settings. Under `false` a user message is not
     *     promotable at all, since `promote msgNNNN` falls through to the tool-part path.
     *   - compress refuses any range covering it — true only WHILE THIS IS TRUE. Under `false`
     *     the current turn is ordinary content and that floor is scoped out with the class.
     *
     * Why it is conditional, recorded because this is the surface a maintainer reads BEFORE the
     * CP: `false` must behave as it did before CP-037, where the current turn was compressible
     * and no current-turn guard existed anywhere. Making the bar unconditional would be a
     * behavior change, not a preservation. The guard is the innermost floor of a protected
     * class, and this key is what constitutes that class — so disabling the class disables its
     * floors. If field evidence ever shows real incoherence under `false`, the repair is to lift
     * the guard OUT of the protection regime, never to re-tighten it inside.
     */
    protectedUserMessages: boolean
    /**
     * CP-ctx-067 Part A — protect ACTIVE COMPRESSED BLOCKS (`bN`). When true, pruning a block or
     * naming it in compress's `replace` requires `icm-cmd promote bN` first. When false (the
     * default) both act on the block directly. Carrying a block word for word with `(bN)` never
     * needed a promote, and naming it in `replace` stays required to rewrite it either way — that
     * is the deliberate act the schema enforces. Read ONLY through `blockGrantRequired`
     * (`messages/body-protected.ts`), the one home of the relation.
     */
    protectedCompressedBlocks: boolean
    /**
     * CP-ctx-067 Part A — protect EXTRACT-DISTILLED content: a synchronous tool output or Task
     * callback region whose active form is an extract-distill replacement (`journal-body`). When
     * true, distilling or pruning it again requires promoting it first. When false (the default)
     * it is managed directly, subject only to the tool-name lists and the independent holds. Read
     * ONLY through `reRefinementGrantRequired` (`messages/body-protected.ts`), the one home of the
     * relation.
     */
    protectedDistilledOutputs: boolean
    tools: Tools
    contextAwareness: ContextAwarenessConfig
    hostPermissions: HostAgentPermissions
    /** Runtime capture (NOT a user ICM config key): OpenCode's resolved
     *  `config.compaction.reserved`, populated by the `config` plugin hook at bootstrap
     *  (Plugin.init, before the first system.transform). undefined when unset; a captured 0 is a
     *  real value (zero reserve). Consumed by computeUsableCapacity so ICM mirrors isOverflow's
     *  ACTUAL reserve, not a presumed default (CP-ICM-displaypct-input-ceiling DD-2 refinement). */
    compactionReserved?: number
    /** Runtime capture (NOT a user ICM config key): OpenCode's `config.compaction.auto`.
     *  v1 populated it through its `config` plugin hook; undefined/true means auto-compaction is ON,
     *  because OpenCode treats only `false` as disabled. ICM 3.x has no such hook: v2 activation
     *  (host/v2/activation-services.ts) sets it false, since native compaction is off in every
     *  session ICM manages (CP-ctx-074 §2.8). */
    compactionAuto?: boolean
}

/**
 * CP-ctx-067 Part A — the shipped tool-name protection default is EMPTY: the only content
 * protected by default is user-authored messages (`protectedUserMessages`). Seeds both
 * `tools.settings.protectedTools` and `commands.protectedTools` (`/icm sweep`).
 *
 * NOT overflow's storage-only tier. `STORAGE_ONLY_TOOLS` (`messages/overflow-protection.ts`)
 * keeps its seven members: it decides what overflow withholds LAST, a different question, and it
 * never derived from this constant (grounding §3.3). Emptying this must not empty that.
 */
const DEFAULT_PROTECTED_TOOLS: readonly string[] = []

// Valid config keys for validation against user config
export const VALID_CONFIG_KEYS = new Set([
    // Top-level keys
    "$schema",
    "enabled",
    "debug",
    "snapshots",
    "snapshotRetention",
    "snapshotRetention.plainDays",
    "snapshotRetention.retainDays",
    "snapshotRetention.sweepIntervalHours",
    "snapshotRetention.sessionCapGiB",
    "dailyLogRetention",
    "dailyLogRetention.plainDays",
    "dailyLogRetention.retainDays",
    "memoryLimits",
    "memoryLimits.rowIndexPoolBytes",
    "memoryLimits.recoveryRetentionBytes",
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
    "protectedCompressedBlocks",
    "protectedDistilledOutputs",
    "commands",
    "commands.enabled",
    "commands.protectedTools",
    "tools",
    "tools.settings",
    "tools.settings.protectedTools",
    "tools.settings.appliedCallPlaceholders",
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
    "contextAwareness.accumulationInterval.compact",
    "contextAwareness.compactThreshold",
    "contextAwareness.compactThreshold.percent",
    "contextAwareness.compactThreshold.reserveTokens",
    "contextAwareness.assessmentStepLimit",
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
    "contextAwareness.agentOverrides",
    "contextAwareness.disabledAgents",
    "contextAwareness.statusInjection",
    "contextAwareness.positionHints",
    "contextAwareness.topologyAtCheckpoint",
])

const DYNAMIC_CONFIG_MAP_PATHS = new Set([
    "contextAwareness.modelModes",
    "contextAwareness.agentModes",
    "contextAwareness.agentOverrides",
])

const AGENT_OVERRIDE_KEYS = new Set([
    "mode",
    "thresholds",
    "accumulationInterval",
    "compactThreshold",
])
const AGENT_OVERRIDE_THRESHOLD_KEYS = new Set(["advisory", "managementPhase", "critical"])
const AGENT_OVERRIDE_INTERVAL_KEYS = new Set(["cyclic", "optimize", "compact"])
const AGENT_OVERRIDE_NESTED_KEYS = [
    ["thresholds", AGENT_OVERRIDE_THRESHOLD_KEYS],
    ["accumulationInterval", AGENT_OVERRIDE_INTERVAL_KEYS],
] as const
const FORBIDDEN_DYNAMIC_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isObjectRecord(value: unknown): value is Record<string, any> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasSafeObjectPrototype(value: Record<string, any>): boolean {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

// Extract all static key paths from a config object for validation. Dynamic-map keys are opaque.
function getConfigKeyPaths(obj: Record<string, any>, prefix = ""): string[] {
    const keys: string[] = []
    for (const key of Object.keys(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key
        keys.push(fullKey)
        if (DYNAMIC_CONFIG_MAP_PATHS.has(fullKey)) continue
        if (obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])) {
            keys.push(...getConfigKeyPaths(obj[key], fullKey))
        }
    }
    return keys
}

function agentOverrideEntryPath(agentName: string): string {
    return `contextAwareness.agentOverrides[${JSON.stringify(agentName)}]`
}

/**
 * The keys of one agentOverrides entry that ICM does not recognize, as paths within the entry: top level, then in
 * thresholds and accumulationInterval.
 */
function getUnknownAgentOverrideKeys(entry: Record<string, any>): string[] {
    const unknown: string[] = []
    for (const key of Object.keys(entry)) {
        if (!AGENT_OVERRIDE_KEYS.has(key)) unknown.push(key)
    }
    for (const [field, known] of AGENT_OVERRIDE_NESTED_KEYS) {
        const nested = Object.hasOwn(entry, field) ? entry[field] : undefined
        if (!isObjectRecord(nested)) continue
        for (const key of Object.keys(nested)) {
            if (!known.has(key)) unknown.push(`${field}.${key}`)
        }
    }
    return unknown
}

function getInvalidAgentOverrideKeys(userConfig: Record<string, any>): string[] {
    const contextAwareness = userConfig.contextAwareness
    if (
        !isObjectRecord(contextAwareness) ||
        !Object.hasOwn(contextAwareness, "agentOverrides") ||
        !isObjectRecord(contextAwareness.agentOverrides)
    ) {
        return []
    }

    const invalid: string[] = []
    for (const agentName of Object.keys(contextAwareness.agentOverrides)) {
        const entry = contextAwareness.agentOverrides[agentName]
        if (!isObjectRecord(entry)) continue
        const entryPath = agentOverrideEntryPath(agentName)
        for (const path of getUnknownAgentOverrideKeys(entry)) invalid.push(`${entryPath}.${path}`)
    }
    return invalid
}

// Returns invalid keys found in user config
export function getInvalidConfigKeys(userConfig: Record<string, any>): string[] {
    const userKeys = getConfigKeyPaths(userConfig)
    return [
        ...userKeys.filter((key) => !VALID_CONFIG_KEYS.has(key)),
        ...getInvalidAgentOverrideKeys(userConfig),
    ]
}

// Type validators for config values
interface ValidationError {
    key: string
    expected: string
    actual: string
}

function validateAgentOverrides(
    contextAwareness: Record<string, any>,
    errors: ValidationError[],
): void {
    if (!Object.hasOwn(contextAwareness, "agentOverrides")) return

    const overrides = contextAwareness.agentOverrides
    if (!isObjectRecord(overrides) || !hasSafeObjectPrototype(overrides)) {
        errors.push({
            key: "contextAwareness.agentOverrides",
            expected: "plain object with safe dynamic keys",
            actual: Array.isArray(overrides) ? "array" : typeof overrides,
        })
        return
    }

    for (const agentName of Object.keys(overrides)) {
        const entryPath = `contextAwareness.agentOverrides[${JSON.stringify(agentName)}]`
        if (agentName.length === 0 || FORBIDDEN_DYNAMIC_KEYS.has(agentName)) {
            errors.push({
                key: entryPath,
                expected:
                    'non-empty agent name other than "__proto__", "constructor", or "prototype"',
                actual: JSON.stringify(agentName),
            })
            continue
        }

        const entry = overrides[agentName]
        if (!isObjectRecord(entry) || !hasSafeObjectPrototype(entry)) {
            errors.push({
                key: entryPath,
                expected: "plain object",
                actual: Array.isArray(entry) ? "array" : typeof entry,
            })
            continue
        }

        if (Object.hasOwn(entry, "mode")) {
            const validModes: ManagementMode[] = ["cyclic", "optimize", "compact", "auto"]
            if (!validModes.includes(entry.mode)) {
                errors.push({
                    key: `${entryPath}.mode`,
                    expected: '"cyclic" | "optimize" | "compact" | "auto"',
                    actual: JSON.stringify(entry.mode),
                })
            }
        }

        if (Object.hasOwn(entry, "thresholds")) {
            const thresholds = entry.thresholds
            if (!isObjectRecord(thresholds) || !hasSafeObjectPrototype(thresholds)) {
                errors.push({
                    key: `${entryPath}.thresholds`,
                    expected: "plain object",
                    actual: Array.isArray(thresholds) ? "array" : typeof thresholds,
                })
            } else {
                for (const key of ["advisory", "managementPhase", "critical"] as const) {
                    if (!Object.hasOwn(thresholds, key)) continue
                    const value = thresholds[key]
                    if (!Number.isFinite(value) || value < 0 || value > 100) {
                        errors.push({
                            key: `${entryPath}.thresholds.${key}`,
                            expected: "finite number between 0 and 100",
                            actual: String(value),
                        })
                    }
                }

                const critical = thresholds.critical
                const managementPhase = thresholds.managementPhase
                const advisory = thresholds.advisory
                if (
                    Object.hasOwn(thresholds, "critical") &&
                    Object.hasOwn(thresholds, "managementPhase") &&
                    Number.isFinite(critical) &&
                    critical > 0 &&
                    Number.isFinite(managementPhase) &&
                    managementPhase > 0 &&
                    critical < managementPhase
                ) {
                    errors.push({
                        key: `${entryPath}.thresholds`,
                        expected: `critical (${critical}) >= managementPhase (${managementPhase})`,
                        actual: `critical (${critical}) < managementPhase (${managementPhase})`,
                    })
                }
                if (
                    Object.hasOwn(thresholds, "managementPhase") &&
                    Object.hasOwn(thresholds, "advisory") &&
                    Number.isFinite(managementPhase) &&
                    managementPhase > 0 &&
                    Number.isFinite(advisory) &&
                    advisory > 0 &&
                    managementPhase < advisory
                ) {
                    errors.push({
                        key: `${entryPath}.thresholds`,
                        expected: `managementPhase (${managementPhase}) >= advisory (${advisory})`,
                        actual: `managementPhase (${managementPhase}) < advisory (${advisory})`,
                    })
                }
            }
        }

        if (Object.hasOwn(entry, "accumulationInterval")) {
            const intervals = entry.accumulationInterval
            if (!isObjectRecord(intervals) || !hasSafeObjectPrototype(intervals)) {
                errors.push({
                    key: `${entryPath}.accumulationInterval`,
                    expected: "plain object",
                    actual: Array.isArray(intervals) ? "array" : typeof intervals,
                })
            } else {
                for (const key of ["cyclic", "optimize", "compact"] as const) {
                    if (!Object.hasOwn(intervals, key)) continue
                    const value = intervals[key]
                    if (!Number.isFinite(value) || value < 0) {
                        errors.push({
                            key: `${entryPath}.accumulationInterval.${key}`,
                            expected: "finite number >= 0",
                            actual: String(value),
                        })
                    }
                }
            }
        }
        if (
            Object.hasOwn(entry, "compactThreshold") &&
            !parseCompactThreshold(entry.compactThreshold)
        ) {
            errors.push({
                key: `${entryPath}.compactThreshold`,
                expected:
                    "exactly one finite percent (0..100) or nonnegative integer reserveTokens",
                actual: JSON.stringify(entry.compactThreshold),
            })
        }
    }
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
    if (config.snapshots !== undefined) {
        const validValues = ["off", "management", "all"]
        if (!validValues.includes(config.snapshots)) {
            errors.push({
                key: "snapshots",
                expected: '"off" | "management" | "all"',
                actual: JSON.stringify(config.snapshots),
            })
        }
    }
    if (config.snapshotRetention !== undefined) {
        const retention = config.snapshotRetention
        if (!isObjectRecord(retention)) {
            errors.push({
                key: "snapshotRetention",
                expected: "object",
                actual: Array.isArray(retention) ? "array" : typeof retention,
            })
        } else {
            const positiveIntegerFields = ["plainDays", "retainDays", "sweepIntervalHours"] as const
            for (const key of positiveIntegerFields) {
                if (!Object.hasOwn(retention, key)) continue
                const value = retention[key]
                if (!Number.isInteger(value) || value <= 0) {
                    errors.push({
                        key: `snapshotRetention.${key}`,
                        expected: "positive integer",
                        actual: String(value),
                    })
                }
            }

            if (Object.hasOwn(retention, "sessionCapGiB")) {
                const value = retention.sessionCapGiB
                if (!Number.isFinite(value) || value < 0) {
                    errors.push({
                        key: "snapshotRetention.sessionCapGiB",
                        expected: "finite number >= 0",
                        actual: String(value),
                    })
                }
            }

            const plainDays = retention.plainDays ?? 14
            const retainDays = retention.retainDays ?? 45
            if (
                Number.isInteger(plainDays) &&
                plainDays > 0 &&
                Number.isInteger(retainDays) &&
                retainDays > 0 &&
                plainDays > retainDays
            ) {
                errors.push({
                    key: "snapshotRetention",
                    expected: `plainDays (${plainDays}) <= retainDays (${retainDays})`,
                    actual: `plainDays (${plainDays}) > retainDays (${retainDays})`,
                })
            }
        }
    }
    // CP-ctx-071: the same contract as `snapshotRetention`'s two day counts.
    if (config.dailyLogRetention !== undefined) {
        const retention = config.dailyLogRetention
        if (!isObjectRecord(retention)) {
            errors.push({
                key: "dailyLogRetention",
                expected: "object",
                actual: Array.isArray(retention) ? "array" : typeof retention,
            })
        } else {
            for (const key of ["plainDays", "retainDays"] as const) {
                if (!Object.hasOwn(retention, key)) continue
                const value = retention[key]
                if (!Number.isInteger(value) || value <= 0) {
                    errors.push({
                        key: `dailyLogRetention.${key}`,
                        expected: "positive integer",
                        actual: String(value),
                    })
                }
            }
            const plainDays = retention.plainDays ?? defaultConfig.dailyLogRetention.plainDays
            const retainDays = retention.retainDays ?? defaultConfig.dailyLogRetention.retainDays
            if (
                Number.isInteger(plainDays) &&
                plainDays > 0 &&
                Number.isInteger(retainDays) &&
                retainDays > 0 &&
                plainDays > retainDays
            ) {
                errors.push({
                    key: "dailyLogRetention",
                    expected: `plainDays (${plainDays}) <= retainDays (${retainDays})`,
                    actual: `plainDays (${plainDays}) > retainDays (${retainDays})`,
                })
            }
        }
    }
    // fix4: each memory limit is "auto" or a whole number of bytes of at least 1 MiB.
    if (config.memoryLimits !== undefined) {
        const limits = config.memoryLimits
        if (!isObjectRecord(limits)) {
            errors.push({
                key: "memoryLimits",
                expected: "object",
                actual: Array.isArray(limits) ? "array" : typeof limits,
            })
        } else {
            for (const key of ["rowIndexPoolBytes", "recoveryRetentionBytes"] as const) {
                if (!Object.hasOwn(limits, key)) continue
                const value = limits[key]
                if (value !== "auto" && !(Number.isSafeInteger(value) && value >= MEMORY_LIMIT_MIN_BYTES)) {
                    errors.push({
                        key: `memoryLimits.${key}`,
                        expected: `"auto" or a whole number of bytes, at least ${MEMORY_LIMIT_MIN_BYTES} (1 MiB)`,
                        actual: JSON.stringify(value) ?? String(value),
                    })
                }
            }
        }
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
    // CP-ctx-067 Part A — modeled on `protectedUserMessages` above.
    for (const key of ["protectedCompressedBlocks", "protectedDistilledOutputs"] as const) {
        if (config[key] !== undefined && typeof config[key] !== "boolean") {
            errors.push({ key, expected: "boolean", actual: typeof config[key] })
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
            if (tools.settings.appliedCallPlaceholders !== undefined &&
                typeof tools.settings.appliedCallPlaceholders !== "boolean") {
                errors.push({ key: "tools.settings.appliedCallPlaceholders", expected: "boolean",
                    actual: typeof tools.settings.appliedCallPlaceholders })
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
                "compact",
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
                    expected: '"cyclic" | "optimize" | "compact" | "auto" | "active"',
                    actual: JSON.stringify(contextAwareness.mode),
                })
            }
        }
        validateAgentOverrides(contextAwareness, errors)
        if (
            Object.hasOwn(contextAwareness, "compactThreshold") &&
            !parseCompactThreshold(contextAwareness.compactThreshold)
        ) {
            errors.push({
                key: "contextAwareness.compactThreshold",
                expected:
                    "exactly one finite percent (0..100) or nonnegative integer reserveTokens",
                actual: JSON.stringify(contextAwareness.compactThreshold),
            })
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
        // disabledAgents must be string[]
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
        // CP-ctx-047 U-5 / item 13. `topologyAtCheckpoint` is INIT-ONLY like every ICM config
        // value: a change takes effect on the next OpenCode start, never mid-session.
        if (
            contextAwareness.topologyAtCheckpoint !== undefined &&
            typeof contextAwareness.topologyAtCheckpoint !== "boolean"
        ) {
            errors.push({
                key: "contextAwareness.topologyAtCheckpoint",
                expected: "boolean",
                actual: typeof contextAwareness.topologyAtCheckpoint,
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
        const compactInterval = contextAwareness.accumulationInterval?.compact
        if (
            compactInterval !== undefined &&
            (!Number.isFinite(compactInterval) || compactInterval < 0)
        ) {
            errors.push({
                key: "contextAwareness.accumulationInterval.compact",
                expected: "finite number >= 0",
                actual: String(compactInterval),
            })
        }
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
    ctx: ConfigInput,
    configPath: string,
    configData: Record<string, any>,
    isProject: boolean,
    additionalMessages: string[] = [],
    ignoredUnknownKeys: string[] = [],
): void {
    // Unknown agentOverrides keys are left out of the normalized layer, so getInvalidConfigKeys no longer
    // sees them: the normalizer reports them here, once, beside the layer's other unknown keys.
    const invalidKeys = [...getInvalidConfigKeys(configData), ...ignoredUnknownKeys]
    const typeErrors = validateConfigTypes(configData)

    if (invalidKeys.length === 0 && typeErrors.length === 0 && additionalMessages.length === 0) {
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

    if (additionalMessages.length > 0) {
        messages.push(...additionalMessages.slice(0, 3))
        if (additionalMessages.length > 3) {
            messages.push(`(+${additionalMessages.length - 3} more override errors)`)
        }
    }

    ;(ctx.defer ?? setTimeout)(() => {
        try {
            void sendToast(ctx.client, null, {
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
    // CP-ctx-085: diagnostics are opt-in. Snapshots record request content, sensitive text included.
    snapshots: "off",
    snapshotRetention: {
        plainDays: 14,
        retainDays: 45,
        sweepIntervalHours: 24,
        sessionCapGiB: 4,
    },
    dailyLogRetention: {
        plainDays: 7,
        retainDays: 45,
    },
    memoryLimits: {
        rowIndexPoolBytes: "auto",
        recoveryRetentionBytes: "auto",
    },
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
    protectedCompressedBlocks: false,
    protectedDistilledOutputs: false,
    contextAwareness: {
        enabled: true,
        // No `mode`: unset is ICM's own default, distinct from an explicit "cyclic" (CP-ctx-089).
        thresholds: {
            advisory: 0,
            managementPhase: 90,
            critical: 94,
        },
        accumulationInterval: { cyclic: 0, optimize: 200000, compact: 250000 },
        assessmentStepLimit: 6,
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
        agentOverrides: {},
        disabledAgents: [],
        statusInjection: "event-gated",
        positionHints: true,
        topologyAtCheckpoint: false,
    },
    tools: {
        settings: {
            protectedTools: [...DEFAULT_PROTECTED_TOOLS],
            appliedCallPlaceholders: true,
        },
        distill: {
            permission: "allow",
            showDistillation: false,
        },
        compress: {
            permission: "allow",
            showCompression: false,
            // CP-ctx-067 Part A — empty by default: no tool anchors its message against compress.
            // The management-entry notice (`TASK_FOLD_LINE`) discloses what that means for Task
            // returns whenever `task` is absent here.
            protectedTools: [],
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

/**
 * Whether two config paths name one file: their resolved real paths, compared without case on Windows.
 * A path that cannot be resolved (for example, removed between the existence check and here) is
 * compared as its absolute form.
 */
export function isSameConfigFile(
    first: string,
    second: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    const identity = (path: string): string => {
        let resolved: string
        try {
            resolved = realpathSync.native(path)
        } catch {
            resolved = resolve(path)
        }
        return platform === "win32" ? resolved.toLowerCase() : resolved
    }
    return identity(first) === identity(second)
}

function getConfigPaths(ctx?: ConfigInput): {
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
    // A launcher can set $OPENCODE_CONFIG_DIR to the global folder itself. Reading that one file a
    // second time as the config-dir layer would only repeat the global layer and warn about its
    // global-only keys (snapshotRetention, dailyLogRetention, memoryLimits), so the layer is skipped.
    if (configDirPath && globalPath && isSameConfigFile(configDirPath, globalPath)) {
        configDirPath = null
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
  // Applied management-call text defaults to short placeholders. To show full text,
  // set tools.settings.appliedCallPlaceholders to false and restart OpenCode.
  "$schema": "https://raw.githubusercontent.com/DefendTheDisabled/intelligent-context-management/main/icm.schema.json"
}
`
    writeFileSync(GLOBAL_CONFIG_PATH_JSONC, configContent, "utf-8")
}

export interface ConfigLoadResult {
    data: Record<string, any> | null
    parseError?: string
    normalizationWarnings?: string[]
    /** agentOverrides keys ICM does not recognize, as config paths: left out of `data`, reported as unknown keys. */
    ignoredUnknownKeys?: string[]
}

interface JsonObjectProperty {
    key: string
    value: JsonNode | undefined
}

function getJsonObjectProperties(node: JsonNode | undefined): JsonObjectProperty[] {
    if (!node || node.type !== "object") return []
    const properties: JsonObjectProperty[] = []
    for (const property of node.children ?? []) {
        if (property.type !== "property") continue
        const keyNode = property.children?.[0]
        if (keyNode?.type !== "string" || typeof keyNode.value !== "string") continue
        properties.push({ key: keyNode.value, value: property.children?.[1] })
    }
    return properties
}

function inspectRawAgentOverrideTree(node: JsonNode | undefined): {
    invalidContainer: boolean
    invalidAgents: Set<string>
} {
    const result = { invalidContainer: false, invalidAgents: new Set<string>() }
    if (!node || node.type !== "object") return result

    for (const agentProperty of getJsonObjectProperties(node)) {
        if (FORBIDDEN_DYNAMIC_KEYS.has(agentProperty.key)) {
            result.invalidContainer = true
            continue
        }
        if (agentProperty.value?.type !== "object") continue

        for (const entryProperty of getJsonObjectProperties(agentProperty.value)) {
            if (FORBIDDEN_DYNAMIC_KEYS.has(entryProperty.key)) {
                result.invalidAgents.add(agentProperty.key)
                continue
            }
            if (
                (entryProperty.key === "thresholds" ||
                    entryProperty.key === "accumulationInterval") &&
                entryProperty.value?.type === "object"
            ) {
                if (
                    getJsonObjectProperties(entryProperty.value).some((property) =>
                        FORBIDDEN_DYNAMIC_KEYS.has(property.key),
                    )
                ) {
                    result.invalidAgents.add(agentProperty.key)
                }
            }
        }
    }
    return result
}

function inspectAllRawAgentOverrideTrees(tree: JsonNode | undefined): {
    invalidContainer: boolean
    invalidAgents: Set<string>
} {
    const combined = { invalidContainer: false, invalidAgents: new Set<string>() }
    for (const contextProperty of getJsonObjectProperties(tree)) {
        if (contextProperty.key !== "contextAwareness") continue
        for (const mapProperty of getJsonObjectProperties(contextProperty.value)) {
            if (mapProperty.key !== "agentOverrides") continue
            const inspected = inspectRawAgentOverrideTree(mapProperty.value)
            combined.invalidContainer ||= inspected.invalidContainer
            for (const agentName of inspected.invalidAgents) {
                combined.invalidAgents.add(agentName)
            }
        }
    }
    return combined
}

function copyNormalizedAgentOverride(
    agentName: string,
    value: unknown,
    rawInvalid: boolean,
): { entry?: AgentContextAwarenessOverride; reason?: string; unknownKeys: string[] } {
    if (agentName.length === 0) return { reason: "agent name must not be empty", unknownKeys: [] }
    if (FORBIDDEN_DYNAMIC_KEYS.has(agentName)) {
        return { reason: `forbidden dynamic key ${JSON.stringify(agentName)}`, unknownKeys: [] }
    }
    if (rawInvalid) return { reason: "contains a forbidden raw dynamic key", unknownKeys: [] }
    if (!isObjectRecord(value) || !hasSafeObjectPrototype(value)) {
        return {
            reason: "entry must be a plain object with a standard or null prototype",
            unknownKeys: [],
        }
    }
    // An unknown key, such as a typo or a key from a newer ICM, is left out of the copy and reported; the entry's
    // recognized settings still apply, as for unknown keys elsewhere in the file. Only recognized keys are copied.
    // A forbidden dynamic key is not an ordinary unknown key: the raw-tree scan above rejects its whole entry.
    const entryPath = agentOverrideEntryPath(agentName)
    const unknownKeys = getUnknownAgentOverrideKeys(value).map((path) => `${entryPath}.${path}`)
    const reject = (reason: string) => ({ reason, unknownKeys })

    const entry: AgentContextAwarenessOverride = {}
    if (Object.hasOwn(value, "mode")) {
        if (
            value.mode !== "cyclic" &&
            value.mode !== "optimize" &&
            value.mode !== "compact" &&
            value.mode !== "auto"
        ) {
            return reject(`mode must be "cyclic", "optimize", "compact", or "auto"`)
        }
        entry.mode = value.mode
    }

    if (Object.hasOwn(value, "thresholds")) {
        const thresholds = value.thresholds
        if (!isObjectRecord(thresholds) || !hasSafeObjectPrototype(thresholds)) {
            return reject("thresholds must be a plain object")
        }
        const normalizedThresholds: Partial<ContextAwarenessThresholds> = {}
        for (const key of ["advisory", "managementPhase", "critical"] as const) {
            if (!Object.hasOwn(thresholds, key)) continue
            const threshold = thresholds[key]
            if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
                return reject(`${key} threshold must be a finite number between 0 and 100`)
            }
            normalizedThresholds[key] = threshold
        }
        const critical = normalizedThresholds.critical
        const managementPhase = normalizedThresholds.managementPhase
        const advisory = normalizedThresholds.advisory
        if (
            critical !== undefined &&
            critical > 0 &&
            managementPhase !== undefined &&
            managementPhase > 0 &&
            critical < managementPhase
        ) {
            return reject(`critical (${critical}) must be >= managementPhase (${managementPhase})`)
        }
        if (
            managementPhase !== undefined &&
            managementPhase > 0 &&
            advisory !== undefined &&
            advisory > 0 &&
            managementPhase < advisory
        ) {
            return reject(`managementPhase (${managementPhase}) must be >= advisory (${advisory})`)
        }
        entry.thresholds = normalizedThresholds
    }

    if (Object.hasOwn(value, "accumulationInterval")) {
        const intervals = value.accumulationInterval
        if (!isObjectRecord(intervals) || !hasSafeObjectPrototype(intervals)) {
            return reject("accumulationInterval must be a plain object")
        }
        const normalizedIntervals: Partial<AccumulationInterval> = {}
        for (const key of ["cyclic", "optimize", "compact"] as const) {
            if (!Object.hasOwn(intervals, key)) continue
            const interval = intervals[key]
            if (!Number.isFinite(interval) || interval < 0) {
                return reject(`${key} accumulation interval must be a finite number >= 0`)
            }
            normalizedIntervals[key] = interval
        }
        entry.accumulationInterval = normalizedIntervals
    }

    if (Object.hasOwn(value, "compactThreshold")) {
        const threshold = parseCompactThreshold(value.compactThreshold)
        // A malformed leaf inherits; validation already reports it, without deleting unrelated overrides.
        if (threshold) entry.compactThreshold = threshold
    }
    return { entry, unknownKeys }
}

function normalizeParsedAgentOverrides(
    data: Record<string, any>,
    tree: JsonNode | undefined,
): { warnings: string[]; unknownKeys: string[] } {
    const contextAwareness = data.contextAwareness
    if (!isObjectRecord(contextAwareness) || !Object.hasOwn(contextAwareness, "agentOverrides")) {
        return { warnings: [], unknownKeys: [] }
    }

    const warnings: string[] = []
    const unknownKeys: string[] = []
    const source = contextAwareness.agentOverrides
    // Scan every raw occurrence, not only the parsed winner. JSONC permits duplicate keys;
    // a forbidden key in either ordering must not evade layer-level rejection.
    const rawSecurity = inspectAllRawAgentOverrideTrees(tree)
    const parsedForbiddenContainerKey =
        isObjectRecord(source) && Object.keys(source).some((key) => FORBIDDEN_DYNAMIC_KEYS.has(key))
    if (
        !isObjectRecord(source) ||
        !hasSafeObjectPrototype(source) ||
        parsedForbiddenContainerKey ||
        rawSecurity.invalidContainer
    ) {
        warnings.push(
            "contextAwareness.agentOverrides ignored: dynamic map is invalid or contains a forbidden key",
        )
        delete contextAwareness.agentOverrides
        return { warnings, unknownKeys }
    }

    const normalized: AgentContextAwarenessOverrides = Object.create(null)
    for (const agentName of Object.keys(source)) {
        const result = copyNormalizedAgentOverride(
            agentName,
            source[agentName],
            rawSecurity.invalidAgents.has(agentName),
        )
        unknownKeys.push(...result.unknownKeys)
        if (!result.entry) {
            warnings.push(`${agentOverrideEntryPath(agentName)} ignored: ${result.reason}`)
            continue
        }
        normalized[agentName] = result.entry
    }
    contextAwareness.agentOverrides = normalized
    return { warnings, unknownKeys }
}

/** Parse and security-normalize a config layer through the same JSONC path used in production. */
export function parseConfigContent(fileContent: string): ConfigLoadResult {
    try {
        const parsed = parse(fileContent)
        if (parsed === undefined || parsed === null) {
            return { data: null, parseError: "Config file is empty or invalid" }
        }
        const tree = parseTree(fileContent)
        const { warnings, unknownKeys } = normalizeParsedAgentOverrides(parsed, tree)
        return { data: parsed, normalizationWarnings: warnings, ignoredUnknownKeys: unknownKeys }
    } catch (error: any) {
        return { data: null, parseError: error.message || "Failed to parse config" }
    }
}

function loadConfigFile(configPath: string): ConfigLoadResult {
    let fileContent: string
    try {
        fileContent = readFileSync(configPath, "utf-8")
    } catch {
        // File doesn't exist or can't be read - not a parse error
        return { data: null }
    }

    return parseConfigContent(fileContent)
}

function mergeToolNameList(base: string[], override?: string[]): string[] {
    return override === undefined ? base : [...new Set(override)]
}

function mergeTools(
    base: PluginConfig["tools"],
    override?: Partial<PluginConfig["tools"]>,
): PluginConfig["tools"] {
    if (!override) return base

    return {
        settings: {
            appliedCallPlaceholders: override.settings?.appliedCallPlaceholders ?? base.settings.appliedCallPlaceholders,
            protectedTools: mergeToolNameList(
                base.settings.protectedTools,
                override.settings?.protectedTools,
            ),
        },
        distill: {
            permission: override.distill?.permission ?? base.distill.permission,
            showDistillation: override.distill?.showDistillation ?? base.distill.showDistillation,
        },
        compress: {
            permission: override.compress?.permission ?? base.compress.permission,
            showCompression: override.compress?.showCompression ?? base.compress.showCompression,
            protectedTools: mergeToolNameList(
                base.compress.protectedTools,
                override.compress?.protectedTools,
            ),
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
    compact: { advisory: 0, managementPhase: 90, critical: 94 },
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
    if (mode === "compact") return "compact"
    if (mode === "auto") return "auto"
    return "cyclic"
}

function cloneOwnStringMap(source: Record<string, string> | undefined): Record<string, string> {
    const clone: Record<string, string> = Object.create(null)
    if (!isObjectRecord(source)) return clone
    for (const key of Object.keys(source)) {
        const value = source[key]
        if (typeof value === "string") clone[key] = value
    }
    return clone
}

function cloneAgentOverride(entry: AgentContextAwarenessOverride): AgentContextAwarenessOverride {
    const clone: AgentContextAwarenessOverride = {}
    if (Object.hasOwn(entry, "mode")) clone.mode = entry.mode
    if (Object.hasOwn(entry, "thresholds")) {
        const thresholds: Partial<ContextAwarenessThresholds> = {}
        for (const key of ["advisory", "managementPhase", "critical"] as const) {
            if (Object.hasOwn(entry.thresholds ?? {}, key)) thresholds[key] = entry.thresholds![key]
        }
        clone.thresholds = thresholds
    }
    if (Object.hasOwn(entry, "accumulationInterval")) {
        const intervals: Partial<AccumulationInterval> = {}
        for (const key of ["cyclic", "optimize", "compact"] as const) {
            if (Object.hasOwn(entry.accumulationInterval ?? {}, key)) {
                intervals[key] = entry.accumulationInterval![key]
            }
        }
        clone.accumulationInterval = intervals
    }
    if (Object.hasOwn(entry, "compactThreshold")) {
        const threshold = parseCompactThreshold(entry.compactThreshold)
        if (threshold) clone.compactThreshold = threshold
    }
    return clone
}

function cloneAgentOverrides(
    source: AgentContextAwarenessOverrides | undefined,
): AgentContextAwarenessOverrides {
    const clone: AgentContextAwarenessOverrides = Object.create(null)
    if (!isObjectRecord(source)) return clone
    for (const agentName of Object.keys(source)) {
        const entry = source[agentName]
        if (isObjectRecord(entry)) clone[agentName] = cloneAgentOverride(entry)
    }
    return clone
}

function mergeAgentOverrides(
    base: AgentContextAwarenessOverrides | undefined,
    override: AgentContextAwarenessOverrides | undefined,
): AgentContextAwarenessOverrides {
    const merged = cloneAgentOverrides(base)
    if (!isObjectRecord(override) || !hasSafeObjectPrototype(override)) return merged

    for (const agentName of Object.keys(override)) {
        const incoming = override[agentName]
        if (!isObjectRecord(incoming) || !hasSafeObjectPrototype(incoming)) continue
        const entry = Object.hasOwn(merged, agentName) ? cloneAgentOverride(merged[agentName]) : {}

        if (Object.hasOwn(incoming, "mode")) entry.mode = incoming.mode
        if (Object.hasOwn(incoming, "thresholds")) {
            const thresholds = entry.thresholds ?? {}
            for (const key of ["advisory", "managementPhase", "critical"] as const) {
                if (Object.hasOwn(incoming.thresholds ?? {}, key)) {
                    thresholds[key] = incoming.thresholds![key]
                }
            }
            entry.thresholds = thresholds
        }
        if (Object.hasOwn(incoming, "accumulationInterval")) {
            const intervals = entry.accumulationInterval ?? {}
            for (const key of ["cyclic", "optimize", "compact"] as const) {
                if (Object.hasOwn(incoming.accumulationInterval ?? {}, key)) {
                    intervals[key] = incoming.accumulationInterval![key]
                }
            }
            entry.accumulationInterval = intervals
        }
        if (Object.hasOwn(incoming, "compactThreshold")) {
            const threshold = parseCompactThreshold(incoming.compactThreshold)
            if (threshold) entry.compactThreshold = threshold
        }
        merged[agentName] = entry
    }
    return merged
}

function getThresholdOrderingError(thresholds: ContextAwarenessThresholds): string | undefined {
    if (
        thresholds.critical > 0 &&
        thresholds.managementPhase > 0 &&
        thresholds.critical < thresholds.managementPhase
    ) {
        return `critical (${thresholds.critical}) must be >= managementPhase (${thresholds.managementPhase})`
    }
    if (
        thresholds.managementPhase > 0 &&
        thresholds.advisory > 0 &&
        thresholds.managementPhase < thresholds.advisory
    ) {
        return `managementPhase (${thresholds.managementPhase}) must be >= advisory (${thresholds.advisory})`
    }
    return undefined
}

function finalizeAgentOverrides(contextAwareness: ContextAwarenessConfig): string[] {
    const finalized: AgentContextAwarenessOverrides = Object.create(null)
    const warnings: string[] = []

    for (const agentName of Object.keys(contextAwareness.agentOverrides)) {
        const entry = cloneAgentOverride(contextAwareness.agentOverrides[agentName])
        const thresholdKeys = Object.keys(entry.thresholds ?? {})
        if (thresholdKeys.length > 0) {
            const effective: ContextAwarenessThresholds = {
                advisory: entry.thresholds?.advisory ?? contextAwareness.thresholds.advisory,
                managementPhase:
                    entry.thresholds?.managementPhase ??
                    contextAwareness.thresholds.managementPhase,
                critical: entry.thresholds?.critical ?? contextAwareness.thresholds.critical,
            }
            const orderingError = getThresholdOrderingError(effective)
            if (orderingError) {
                warnings.push(
                    `contextAwareness.agentOverrides[${JSON.stringify(agentName)}] ignored after layer merge: ${orderingError}`,
                )
                continue
            }
        }
        finalized[agentName] = entry
    }

    contextAwareness.agentOverrides = finalized
    return warnings
}

function getCanonicalLegacyMode(
    map: Record<string, string>,
    key: string | undefined,
): "cyclic" | "optimize" | "compact" | undefined {
    if (!key || !Object.hasOwn(map, key)) return undefined
    const value = map[key]
    return value === "cyclic" || value === "optimize" || value === "compact" ? value : undefined
}

/**
 * The serving route's provider and API model ID, which CP-ctx-089's built-in choice reads. Passed
 * apart from `providerId` because a `providerId` also reorders the explicit rules (H4); enrollment
 * supplies the route without changing CP039's enrollment order.
 */
export interface ModeResolutionRoute {
    readonly providerId?: string
    readonly apiModelId?: string | null
}

export function resolveEnrolledContextAwarenessPolicy(
    contextAwareness: ContextAwarenessConfig,
    agentName: string,
    modelId?: string,
    providerId?: string,
    route?: ModeResolutionRoute,
): EnrolledContextAwarenessPolicy {
    const agentOverrides = isObjectRecord(contextAwareness.agentOverrides)
        ? contextAwareness.agentOverrides
        : Object.create(null)
    const agentModes = isObjectRecord(contextAwareness.agentModes)
        ? contextAwareness.agentModes
        : Object.create(null)
    const modelModes = isObjectRecord(contextAwareness.modelModes)
        ? contextAwareness.modelModes
        : Object.create(null)
    const agentOverride = Object.hasOwn(agentOverrides, agentName)
        ? agentOverrides[agentName]
        : undefined

    let configuredMode: ManagementMode
    let modeSource: EnrolledContextAwarenessPolicy["modeSource"]
    const modelMode =
        getCanonicalLegacyMode(
            modelModes,
            providerId && modelId ? `${providerId}/${modelId}` : undefined,
        ) ?? getCanonicalLegacyMode(modelModes, modelId)
    // Only H4 supplies a serving provider/model tuple. Legacy enrollment keeps CP039's order.
    if (providerId && modelMode) {
        configuredMode = modelMode
        modeSource = "modelMode"
    } else if (agentOverride?.mode !== undefined) {
        configuredMode = agentOverride.mode
        modeSource = "agentOverride"
    } else {
        const legacyAgentMode = getCanonicalLegacyMode(agentModes, agentName)
        if (legacyAgentMode) {
            configuredMode = legacyAgentMode
            modeSource = "legacyAgentMode"
        } else if (modelMode) {
            configuredMode = modelMode
            modeSource = "modelMode"
        } else {
            // No mode at any level: ICM's own default, `auto` (3.1.0). The config keeps it unset,
            // distinct from an explicit mode (CP-ctx-089).
            configuredMode =
                contextAwareness.mode === undefined ? "auto" : resolveMode(contextAwareness.mode)
            modeSource = "global"
        }
    }

    // CP-ctx-089: where the choice is left to ICM — no mode set at any level, or `auto` — a route
    // whose provider documents dropping reasoning after a prefix edit gets compact; other routes
    // keep `auto`'s window rule. Every explicit mode above, an explicit global `cyclic` included,
    // wins.
    const leftToIcm =
        configuredMode === "auto" || (modeSource === "global" && contextAwareness.mode === undefined)
    if (
        leftToIcm &&
        reasoningBindingFamily({
            providerId: route?.providerId ?? providerId,
            modelId,
            apiModelId: route?.apiModelId,
        })
    ) {
        configuredMode = "compact"
        modeSource = "reasoningBinding"
    }

    const thresholds = Object.freeze({
        advisory: agentOverride?.thresholds?.advisory ?? contextAwareness.thresholds.advisory,
        managementPhase:
            agentOverride?.thresholds?.managementPhase ??
            contextAwareness.thresholds.managementPhase,
        critical: agentOverride?.thresholds?.critical ?? contextAwareness.thresholds.critical,
    })
    const accumulationInterval = Object.freeze({
        cyclic:
            agentOverride?.accumulationInterval?.cyclic ??
            contextAwareness.accumulationInterval.cyclic,
        optimize:
            agentOverride?.accumulationInterval?.optimize ??
            contextAwareness.accumulationInterval.optimize,
        compact:
            agentOverride?.accumulationInterval?.compact ??
            contextAwareness.accumulationInterval.compact ??
            250000,
    })
    const globalCompact = parseCompactThreshold(contextAwareness.compactThreshold)
    const agentCompact = parseCompactThreshold(agentOverride?.compactThreshold)
    return Object.freeze({
        configuredMode,
        modeSource,
        thresholds,
        accumulationInterval,
        ...((agentCompact ?? globalCompact)
            ? { compactThreshold: Object.freeze((agentCompact ?? globalCompact)!) }
            : {}),
        ...(agentCompact && globalCompact
            ? { inheritedCompactThreshold: Object.freeze(globalCompact) }
            : {}),
    })
}

export type EnrollmentInvariantWarning = (
    message: string,
    details?: Record<string, unknown>,
) => void

export function ensureEnrolledContextAwarenessPolicy(
    state: SessionState,
    contextAwareness: ContextAwarenessConfig,
    warn: EnrollmentInvariantWarning,
): EnrolledContextAwarenessPolicy | undefined {
    if (state.enrolledContextAwareness) return state.enrolledContextAwareness

    if (!state.agentName) {
        warn("Enrollment agent identity unavailable; enrolled context-awareness policy is absent", {
            sessionId: state.sessionId,
            modelId: state.modelId,
        })
        return undefined
    }

    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        contextAwareness,
        state.agentName,
        state.modelId,
    )
    warn("Reconstructed missing enrolled context-awareness policy", {
        sessionId: state.sessionId,
        agentName: state.agentName,
        modelId: state.modelId,
    })
    return state.enrolledContextAwareness
}

function mergeContextAwareness(
    base: PluginConfig["contextAwareness"],
    override?: Partial<PluginConfig["contextAwareness"]>,
): PluginConfig["contextAwareness"] {
    if (!override) return base

    // Dynamic maps are untrusted JSONC input. Only an own map property contributes a layer;
    // an inherited value from a polluted parent object must never replace or extend the base.
    const modelModes = Object.hasOwn(override, "modelModes") ? override.modelModes : undefined
    const agentModes = Object.hasOwn(override, "agentModes") ? override.agentModes : undefined
    const agentOverrides = Object.hasOwn(override, "agentOverrides")
        ? override.agentOverrides
        : undefined

    // Resolve mode first — it determines threshold defaults. A mode no layer sets stays unset
    // (CP-ctx-089): ICM's own default, which `resolveEnrolledContextAwarenessPolicy` applies.
    const configured = override.mode ?? base.mode
    const mode = configured === undefined ? undefined : resolveMode(configured)
    // "auto" and an unset mode have no own defaults — they fall back to cyclic's
    const modeDefaults =
        (mode && MODE_THRESHOLD_DEFAULTS[mode]) ?? MODE_THRESHOLD_DEFAULTS["cyclic"]

    return {
        enabled: override.enabled ?? base.enabled,
        ...(mode === undefined ? {} : { mode }),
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
            compact:
                Number.isFinite(override.accumulationInterval?.compact) &&
                override.accumulationInterval!.compact! >= 0
                    ? override.accumulationInterval!.compact!
                    : base.accumulationInterval.compact,
        },
        compactThreshold: Object.hasOwn(override, "compactThreshold")
            ? (parseCompactThreshold(override.compactThreshold) ?? base.compactThreshold)
            : base.compactThreshold,
        assessmentStepLimit: override.assessmentStepLimit ?? base.assessmentStepLimit,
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
        modelModes: cloneOwnStringMap(modelModes ?? base.modelModes),
        agentModes: cloneOwnStringMap(agentModes ?? base.agentModes),
        agentOverrides: mergeAgentOverrides(base.agentOverrides, agentOverrides),
        disabledAgents: override.disabledAgents ?? base.disabledAgents ?? [],
        statusInjection: override.statusInjection ?? base.statusInjection,
        positionHints: override.positionHints ?? base.positionHints,
        topologyAtCheckpoint: override.topologyAtCheckpoint ?? base.topologyAtCheckpoint,
    }
}

function mergeCommands(
    base: PluginConfig["commands"],
    override?: Partial<PluginConfig["commands"]>,
): PluginConfig["commands"] {
    if (override === undefined) return base

    return {
        enabled: override.enabled ?? base.enabled,
        protectedTools: mergeToolNameList(base.protectedTools, override.protectedTools),
    }
}

/**
 * CP-ctx-067 Part A — the two managed-content protection keys, merged per layer.
 *
 * A layer that sets a key overrides the one below, exactly as `protectedUserMessages` does. One
 * deliberate difference: a wrong-typed value is IGNORED (the lower layer's value stands) rather
 * than merged. `validateConfigTypes` has already warned about it; merging a string such as
 * `"false"` would switch protection ON through truthiness, which is the opposite of what was
 * written.
 */
function mergeManagedProtection(
    base: Pick<PluginConfig, "protectedCompressedBlocks" | "protectedDistilledOutputs">,
    data: Record<string, any>,
): Pick<PluginConfig, "protectedCompressedBlocks" | "protectedDistilledOutputs"> {
    return {
        protectedCompressedBlocks:
            typeof data.protectedCompressedBlocks === "boolean"
                ? data.protectedCompressedBlocks
                : base.protectedCompressedBlocks,
        protectedDistilledOutputs:
            typeof data.protectedDistilledOutputs === "boolean"
                ? data.protectedDistilledOutputs
                : base.protectedDistilledOutputs,
    }
}

export interface HostPermissionRule {
    permission: string
    pattern: string
    action: string
}

/** CP-ctx-078: mirror Permission.fromConfig for decoded rules, ignoring malformed values. */
export function rulesFromConfig(permission: unknown): HostPermissionRule[] {
    if (!isObjectRecord(permission) || !hasSafeObjectPrototype(permission)) return []
    const rules: HostPermissionRule[] = []
    for (const [key, value] of Object.entries(permission)) {
        if (typeof value === "string") {
            rules.push({ permission: key, pattern: "*", action: value })
        } else if (isObjectRecord(value) && hasSafeObjectPrototype(value)) {
            for (const [pattern, action] of Object.entries(value)) {
                if (typeof action === "string") {
                    rules.push({ permission: key, pattern, action })
                }
            }
        }
    }
    return rules
}

/** Core util/wildcard.ts at acf-main 59a3033282, with query = false. */
export function matchesPermissionName(name: string, pattern: string): boolean {
    const normalized = name.replaceAll("\\", "/")
    let escaped = pattern
        .replaceAll("\\", "/")
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")

    if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

    return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(
        normalized,
    )
}

const HOST_BUILT_IN_AGENTS = [
    "build",
    "plan",
    "general",
    "explore",
    "compaction",
    "title",
    "summary",
]
const MANAGEMENT_TOOL_NAMES = ["prune", "extract-distill", "compress", "execute-management"]

/**
 * Configured removal only: the same last-name-match test as host Permission.disabled.
 *
 * The view omits OpenCode's default and built-in agent rules. It matches the host's decision
 * for every *registered* ICM tool only because ICM's hook first writes a whole-tool key for
 * each registered tool into the global rules (CP-ctx-075 C7). With all three staging tools
 * denied in ICM's config, `execute-management` is not written and is not registered, and the
 * built-ins' `"*": "deny"` then removes it on the host for `explore`, `compaction`, `title`
 * and `summary` without appearing here; no consumer can observe that. Do not read `deny` as
 * literal host parity for an unregistered tool.
 */
export function hostAgentPermissions(opencodeConfig: unknown): HostAgentPermissions {
    const result: HostAgentPermissions = { agentToolPermissions: new Map() }
    if (!isObjectRecord(opencodeConfig) || !hasSafeObjectPrototype(opencodeConfig)) return result
    const agentConfig = opencodeConfig.agent
    const agents =
        isObjectRecord(agentConfig) && hasSafeObjectPrototype(agentConfig) ? agentConfig : {}
    const globalRules = rulesFromConfig(opencodeConfig.permission)
    const names = new Set([...HOST_BUILT_IN_AGENTS, ...Object.keys(agents)])

    for (const name of names) {
        const agent = agents[name]
        const rules = [
            ...globalRules,
            ...rulesFromConfig(
                isObjectRecord(agent) && hasSafeObjectPrototype(agent)
                    ? agent.permission
                    : undefined,
            ),
        ]
        const deny = MANAGEMENT_TOOL_NAMES.filter((tool) => {
            let rule: HostPermissionRule | undefined
            for (const candidate of rules) {
                if (matchesPermissionName(tool, candidate.permission)) rule = candidate
            }
            return rule?.pattern === "*" && rule.action === "deny"
        })
        if (deny.length > 0) result.agentToolPermissions.set(name, { deny })
    }
    return result
}

/**
 * Armed only by v1's config hook (`applyHostToolPermissions`, which left the 3.x line with the
 * other v1-host orphans, necessity recheck N4). Nothing arms it on 3.x, so the branch below
 * returns `config.hostPermissions` unchanged; v2 permission defaults are installed by
 * `host/v2/activation-services.ts`. Kept, with `hostAgentPermissions`, pending the CP-075/078
 * owners' v2-consumption decision.
 */
const pendingHostPermissions = new WeakMap<PluginConfig, { source: unknown; logger: Logger }>()

/** Evaluate once per arming, at first use after the host's config-hook loop. */
export function currentHostPermissions(config: PluginConfig): HostAgentPermissions {
    const pending = pendingHostPermissions.get(config)
    if (!pending) return config.hostPermissions
    pendingHostPermissions.delete(config)
    try {
        const permissions = hostAgentPermissions(pending.source)
        config.hostPermissions = permissions
    } catch (error) {
        pending.logger.warn(
            "Could not read per-agent tool rules from OpenCode's config; ICM keeps its previous view",
            { error: error instanceof Error ? error.message : String(error) },
        )
    }
    return config.hostPermissions
}

export function deepCloneConfig(config: PluginConfig): PluginConfig {
    return {
        ...config,
        snapshotRetention: { ...config.snapshotRetention },
        dailyLogRetention: { ...config.dailyLogRetention },
        memoryLimits: { ...config.memoryLimits },
        commands: {
            enabled: config.commands.enabled,
            protectedTools: [...config.commands.protectedTools],
        },
        stepProtection: { ...config.stepProtection },
        protectedFilePatterns: [...config.protectedFilePatterns],
        protectedUserMessages: config.protectedUserMessages,
        protectedCompressedBlocks: config.protectedCompressedBlocks,
        protectedDistilledOutputs: config.protectedDistilledOutputs,
        contextAwareness: {
            enabled: config.contextAwareness.enabled,
            ...(config.contextAwareness.mode === undefined
                ? {}
                : { mode: config.contextAwareness.mode }),
            thresholds: { ...config.contextAwareness.thresholds },
            accumulationInterval: { ...config.contextAwareness.accumulationInterval },
            compactThreshold: parseCompactThreshold(config.contextAwareness.compactThreshold),
            assessmentStepLimit: config.contextAwareness.assessmentStepLimit,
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
            modelModes: cloneOwnStringMap(config.contextAwareness.modelModes),
            agentModes: cloneOwnStringMap(config.contextAwareness.agentModes),
            agentOverrides: cloneAgentOverrides(config.contextAwareness.agentOverrides),
            disabledAgents: [...config.contextAwareness.disabledAgents],
            statusInjection: config.contextAwareness.statusInjection,
            positionHints: config.contextAwareness.positionHints,
            topologyAtCheckpoint: config.contextAwareness.topologyAtCheckpoint,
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

function mergeSnapshotMode(
    current: PluginConfig["snapshots"],
    candidate: unknown,
): PluginConfig["snapshots"] {
    return candidate === "off" || candidate === "management" || candidate === "all"
        ? candidate
        : current
}

function mergeSnapshotRetention(
    current: PluginConfig["snapshotRetention"],
    candidate: unknown,
): PluginConfig["snapshotRetention"] {
    if (!isObjectRecord(candidate)) return { ...current }
    const errors = validateConfigTypes({ snapshotRetention: candidate })
    if (errors.some((error) => error.key.startsWith("snapshotRetention"))) {
        return { ...current }
    }
    return {
        plainDays: candidate.plainDays ?? current.plainDays,
        retainDays: candidate.retainDays ?? current.retainDays,
        sweepIntervalHours: candidate.sweepIntervalHours ?? current.sweepIntervalHours,
        sessionCapGiB: candidate.sessionCapGiB ?? current.sessionCapGiB,
    }
}

/** CP-ctx-071: field-wise, and all-or-nothing on a validation error, like `snapshotRetention`. */
function mergeDailyLogRetention(
    current: PluginConfig["dailyLogRetention"],
    candidate: unknown,
): PluginConfig["dailyLogRetention"] {
    if (!isObjectRecord(candidate)) return { ...current }
    const errors = validateConfigTypes({ dailyLogRetention: candidate })
    if (errors.some((error) => error.key.startsWith("dailyLogRetention"))) {
        return { ...current }
    }
    return {
        plainDays: candidate.plainDays ?? current.plainDays,
        retainDays: candidate.retainDays ?? current.retainDays,
    }
}

/** fix4: field-wise, and all-or-nothing on a validation error, like `dailyLogRetention`. */
function mergeMemoryLimits(
    current: PluginConfig["memoryLimits"],
    candidate: unknown,
): PluginConfig["memoryLimits"] {
    if (!isObjectRecord(candidate)) return { ...current }
    const errors = validateConfigTypes({ memoryLimits: candidate })
    if (errors.some((error) => error.key.startsWith("memoryLimits"))) return { ...current }
    return {
        rowIndexPoolBytes: candidate.rowIndexPoolBytes ?? current.rowIndexPoolBytes,
        recoveryRetentionBytes: candidate.recoveryRetentionBytes ?? current.recoveryRetentionBytes,
    }
}

function globalOnlyRetentionWarning(configData: Record<string, any>): string[] {
    const warnings: string[] = []
    if (Object.hasOwn(configData, "snapshotRetention")) {
        warnings.push(
            "snapshotRetention is global config only; this configDir/project occurrence was ignored because the snapshot corpus is shared",
        )
    }
    if (Object.hasOwn(configData, "dailyLogRetention")) {
        warnings.push(
            "dailyLogRetention is global config only; this configDir/project occurrence was ignored because the debug-log directory is shared",
        )
    }
    if (Object.hasOwn(configData, "memoryLimits")) {
        warnings.push(
            "memoryLimits is global config only; this configDir/project occurrence was ignored because one OpenCode process shares these limits",
        )
    }
    return warnings
}

export function getConfig(ctx: ConfigInput): PluginConfig {
    let config = deepCloneConfig(defaultConfig)
    const configPaths = getConfigPaths(ctx)

    // Load and merge global config
    if (configPaths.global) {
        const result = loadConfigFile(configPaths.global)
        if (result.parseError) {
            ;(ctx.defer ?? setTimeout)(() => {
                try {
                    void sendToast(ctx.client, null, {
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
            showConfigValidationWarnings(
                ctx,
                configPaths.global,
                result.data,
                false,
                result.normalizationWarnings,
                result.ignoredUnknownKeys,
            )
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                snapshots: mergeSnapshotMode(config.snapshots, result.data.snapshots),
                snapshotRetention: mergeSnapshotRetention(
                    config.snapshotRetention,
                    result.data.snapshotRetention,
                ),
                dailyLogRetention: mergeDailyLogRetention(
                    config.dailyLogRetention,
                    result.data.dailyLogRetention,
                ),
                memoryLimits: mergeMemoryLimits(config.memoryLimits, result.data.memoryLimits),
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
                ...mergeManagedProtection(config, result.data),
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                hostPermissions: config.hostPermissions,
            }
        }
    } else {
        // CP-ctx-072 D4: the schema-only template is optional. A read-only global
        // folder must not stop defaults or the later configDir/project layers loading.
        try {
            createDefaultConfig()
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN"
            console.warn(
                `[ICM] Could not create default config at ${GLOBAL_CONFIG_PATH_JSONC} (${code}); using defaults and any later config layers`,
            )
        }
    }

    // Load and merge $OPENCODE_CONFIG_DIR/icm.jsonc|json (overrides global)
    if (configPaths.configDir) {
        const result = loadConfigFile(configPaths.configDir)
        if (result.parseError) {
            ;(ctx.defer ?? setTimeout)(() => {
                try {
                    void sendToast(ctx.client, null, {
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
            showConfigValidationWarnings(
                ctx,
                configPaths.configDir,
                result.data,
                true,
                [
                    ...(result.normalizationWarnings ?? []),
                    ...globalOnlyRetentionWarning(result.data),
                ],
                result.ignoredUnknownKeys,
            )
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                snapshots: mergeSnapshotMode(config.snapshots, result.data.snapshots),
                snapshotRetention: config.snapshotRetention,
                dailyLogRetention: config.dailyLogRetention,
                memoryLimits: config.memoryLimits,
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
                ...mergeManagedProtection(config, result.data),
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
            ;(ctx.defer ?? setTimeout)(() => {
                try {
                    void sendToast(ctx.client, null, {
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
            showConfigValidationWarnings(
                ctx,
                configPaths.project,
                result.data,
                true,
                [
                    ...(result.normalizationWarnings ?? []),
                    ...globalOnlyRetentionWarning(result.data),
                ],
                result.ignoredUnknownKeys,
            )
            migrateConfigData(result.data)
            config = {
                enabled: result.data.enabled ?? config.enabled,
                debug: result.data.debug ?? config.debug,
                snapshots: mergeSnapshotMode(config.snapshots, result.data.snapshots),
                snapshotRetention: config.snapshotRetention,
                dailyLogRetention: config.dailyLogRetention,
                memoryLimits: config.memoryLimits,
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
                ...mergeManagedProtection(config, result.data),
                tools: mergeTools(config.tools, result.data.tools as any),
                contextAwareness: mergeContextAwareness(
                    config.contextAwareness,
                    result.data.contextAwareness as any,
                ),
                hostPermissions: config.hostPermissions,
            }
        }
    }

    const finalOverrideWarnings = finalizeAgentOverrides(config.contextAwareness)
    if (finalOverrideWarnings.length > 0) {
        showConfigValidationWarnings(
            ctx,
            "merged ICM config",
            { contextAwareness: { agentOverrides: config.contextAwareness.agentOverrides } },
            false,
            finalOverrideWarnings,
        )
    }

    // Clamp numeric config values to safe minimums (prevents division-by-zero / infinite loops)
    config.stepProtection.steps = Math.max(1, config.stepProtection.steps)

    return config
}

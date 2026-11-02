import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionState } from "../lib/state/state"
import {
    deepCloneConfig,
    defaultConfig,
    getConfig,
    resolveEnrolledContextAwarenessPolicy,
    validateConfigTypes,
} from "../lib/config"
import {
    capacityThresholdHolds,
    parseCompactThreshold,
    resolveCapacityThreshold,
} from "../lib/compact-threshold"
import { effectiveDelivery, readTransformInput } from "../lib/request-context"
import {
    recommendCompactDelivery,
    refreshTransformRequestMode,
    resolveRequestMode,
} from "../lib/request-mode"
import { getCurrentParams } from "../lib/token-utils"
import { getLastUserMessage } from "../lib/shared-utils"
import {
    createSystemPromptHandler,
    enterCapacityPhaseOnFigure,
    hydrateCurrentModelLimits,
    updateContextUsage,
} from "../lib/hooks"
import { createKernelStepFixture as createChatMessageTransformHandler } from "./kernel-step-fixture"
import { assignMessageRefs } from "./message-refs-fixture"
import {
    buildOverflowDirectiveText,
    resolveOverflowCounterIdentity,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection"
import { buildPhaseIndicator, insertManagementContext } from "../lib/messages/inject"
import { buildStarvationClearingLine } from "../lib/messages/starvation-footer"
import { handleInitManagement } from "../lib/commands/init-management"
import { handleContextStatus } from "../lib/commands/context-status"
import { reconcileInitControlRecord } from "../lib/state/init-control"
import { evaluateExitCondition, type ExitEvaluationInput } from "../lib/state/phase-transitions"
import { __setPhysicalWriteForTests, snapshotPersistedSessionState } from "../lib/state/persistence"
import {
    capturePreApplyEvidence,
    qualifiesForCapacityEvidence,
    qualifiesForResetCompletion,
} from "../lib/state/reset-eligibility"
import { createExecuteTool } from "../lib/tools/execute"
import { createCompressTool } from "../lib/tools/compress"
import { loadPrompt, renderSystemPrompt, type ToolFlags } from "../lib/prompts"
import { MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated"
import { MODE_CYCLIC } from "../lib/prompts/_codegen/mode-cyclic.generated"
import { MODE_COMPACT } from "../lib/prompts/_codegen/mode-compact.generated"
import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "../lib/prompts/_codegen/assessment-checkpoint-protocol.generated"
import { beforeCp065 } from "./cp065-prompt-fences"
import { createTestSessionState, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture"

const log: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}
const config = () => deepCloneConfig(defaultConfig)
const sourcePayload = (name: string) =>
    readFileSync(new URL(`../lib/prompts/${name}.md`, import.meta.url), "utf8").replace(
        /^<!--[^\n]*-->\r?\n/,
        "",
    )
const lf = (text: string) => text.replaceAll("\r\n", "\n")
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
function compactState(count: number | null = 500_000): any {
    const state = createTestSessionState() as any
    state.sessionId = "ses_cp065_modes"
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 968_000
    state.contextAwareness.lastTokenCount = count
    state.contextAwareness.lastTokenCountProvenance = count === null ? null : "measured"
    state.contextAwareness.lastUsagePct =
        count === null ? null : Math.round((count / 1_000_000) * 100)
    state.resolvedMode = "compact"
    state.requestContext = { requestOnly: "refuse" }
    const cfg = config()
    cfg.contextAwareness.mode = "compact"
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        cfg.contextAwareness,
        "test-agent",
    )
    return state
}
const invoker = { kind: "tool-call" as const, messageId: "a", partId: "p", callId: "call-init" }
const invocation: any[] = [
    {
        info: { id: "a", role: "assistant", time: { created: 1000 } },
        parts: [
            {
                id: "p",
                type: "tool",
                tool: "bash",
                callID: "call-init",
                state: { status: "completed", input: {}, output: "entered" },
            },
        ],
    },
]
const exitDefaults: ExitEvaluationInput = {
    thresholdPct: 60,
    managementPhaseThreshold: 90,
    turnBoundaryExit: false,
    turnBoundaryGeneration: 1,
    turnBoundaryVoluntary: true,
    managementActivityGeneration: 1,
    lastStepHadManagementTool: false,
    lastManagementSucceeded: false,
    stepsSinceManagement: 7,
    sunsetTurns: 6,
    cliManagementOccurred: false,
    executeCompleted: false,
    stagedOpsEmpty: true,
}
after(() => __setPhysicalWriteForTests(null))

describe("CP065 §4.1/4.8 — effective policy and serving-model authority", () => {
    it("config-hook defaults exact compact routes only, preserves explicit allow/refuse and model settings", () => {
        const cfg = config()
        cfg.contextAwareness.modelModes = {
            "anthropic/compact-a": "compact",
            "anthropic/compact-b": "compact",
            "anthropic/ordinary": "optimize",
            short: "compact",
        }
        const host: any = {
            provider: {
                anthropic: {
                    models: {
                        "compact-a": {
                            limit: { context: 1_000_000 },
                            notices: { requestOnly: "allow" },
                        },
                        "compact-b": { notices: { requestOnly: "refuse" } },
                        ordinary: {},
                        short: { name: "retain" },
                    },
                },
            },
        }
        recommendCompactDelivery(host, cfg)
        assert.equal(host.provider.anthropic.models["compact-a"].notices.requestOnly, "allow")
        assert.equal(host.provider.anthropic.models["compact-b"].notices.requestOnly, "refuse")
        assert.deepEqual(host.provider.anthropic.models["compact-a"].limit, { context: 1_000_000 })
        assert.equal(host.provider.anthropic.models.short.notices.requestOnly, "refuse")
        assert.equal(host.provider.anthropic.models.short.name, "retain")
        assert.equal(host.provider.anthropic.models.ordinary.notices, undefined)
        const absent: any = {}
        recommendCompactDelivery(absent, cfg)
        assert.equal(absent.provider.anthropic.models["compact-a"].notices.requestOnly, "refuse")
        assert.equal(absent.provider.anthropic.models.ordinary, undefined)
    })
    it("a serving-model rule beats agent preference; fallback changes mode without touching queue/protection/accumulation", () => {
        const cfg = config()
        cfg.contextAwareness.agentOverrides = { "test-agent": { mode: "cyclic" } }
        cfg.contextAwareness.modelModes = {
            "anthropic/selected": "compact",
            "anthropic/fallback": "optimize",
        }
        const state = compactState()
        state.stagedOps = [{ seq: 1 }]
        state.accumulationCounter = 123_456
        state.promotedCallIds.add("retain")
        const queue = state.stagedOps
        state.requestContext = readTransformInput({
            model: { providerID: "anthropic", modelID: "selected" },
            notices: { requestOnly: "refuse" },
        })
        assert.equal(resolveRequestMode(state, cfg, undefined, log.warn), "compact")
        state.requestContext = readTransformInput({
            model: { providerID: "anthropic", modelID: "fallback" },
            notices: { requestOnly: "refuse" },
        })
        assert.equal(resolveRequestMode(state, cfg, undefined, log.warn), "optimize")
        state.requestContext.servingModel.modelID = "unmapped"
        assert.equal(resolveRequestMode(state, cfg, undefined, log.warn), "cyclic")
        assert.equal(state.stagedOps, queue)
        assert.equal(state.accumulationCounter, 123_456)
        assert.ok(state.promotedCallIds.has("retain"))
    })
    it("config defaults are own-safe and treat undefined as unspecified, not an explicit user choice", () => {
        const cfg = config()
        cfg.contextAwareness.modelModes = JSON.parse(
            '{"__proto__/safe":"compact","constructor/safe":"compact","p/m":"compact"}',
        )
        const host: any = {
            provider: { p: { models: { m: { notices: { requestOnly: undefined } } } } },
        }
        recommendCompactDelivery(host, cfg)
        assert.equal(Object.hasOwn(host.provider, "__proto__"), true)
        assert.equal(host.provider["__proto__"].models.safe.notices.requestOnly, "refuse")
        assert.equal(host.provider.constructor.models.safe.notices.requestOnly, "refuse")
        assert.equal(host.provider.p.models.m.notices.requestOnly, "refuse")
        assert.equal(Object.hasOwn(Object.prototype, "models"), false)
    })
    it("without H4 the old enrollment priority and policy object identity stay unchanged", () => {
        const cfg = config()
        cfg.contextAwareness.agentOverrides = { "test-agent": { mode: "cyclic" } }
        cfg.contextAwareness.modelModes = { selected: "optimize" }
        const state = compactState()
        state.requestContext = {}
        const enrolled = resolveEnrolledContextAwarenessPolicy(
            cfg.contextAwareness,
            "test-agent",
            "selected",
        )
        state.enrolledContextAwareness = enrolled
        assert.equal(enrolled.configuredMode, "cyclic")
        assert.equal(resolveRequestMode(state, cfg, { modelID: "selected" }), "cyclic")
        assert.equal(state.enrolledContextAwareness, enrolled)
    })
    it("compact + allow and no supplied policy resolve to optimize, warning only once per process", () => {
        const cfg = config()
        cfg.contextAwareness.mode = "compact"
        const state = compactState()
        const warnings: string[] = []
        const warn = (text: string) => warnings.push(text)
        state.requestContext = { requestOnly: "allow" }
        assert.equal(resolveRequestMode(state, cfg, undefined, warn), "optimize")
        state.requestContext = {}
        assert.equal(effectiveDelivery(state.requestContext), "allow")
        assert.equal(resolveRequestMode(state, cfg, undefined, warn), "optimize")
        state.requestContext = { requestOnly: "allow" }
        resolveRequestMode(state, cfg, undefined, warn)
        assert.equal(warnings.length, 1)
        state.requestContext = { requestOnly: "refuse" }
        assert.equal(resolveRequestMode(state, cfg, undefined, warn), "compact")
    })
    it("H4 model wins selected history for params, limit hydration and incumbent overflow identity", async () => {
        const state = compactState()
        state.modelLimitsFor = null
        state.requestContext = readTransformInput({
            model: { providerID: "openai", modelID: "gpt-5.5" },
            notices: { requestOnly: "refuse" },
        })
        const history: any[] = [
            {
                info: {
                    id: "u",
                    role: "user",
                    sessionID: state.sessionId,
                    time: { created: 1000 },
                    agent: "test-agent",
                    model: { providerID: "anthropic", modelID: "selected" },
                },
                parts: [{ id: "user-text", type: "text", text: "selected model" }],
            },
        ]
        assert.equal(
            getLastUserMessage(history),
            history[0],
            "the selected-model control is a qualified host user",
        )
        assert.equal(getCurrentParams(state, history, log).providerId, "openai")
        assert.equal(getCurrentParams(state, [], log).modelId, "gpt-5.5")
        const client: any = {
            config: {
                providers: async () => ({
                    data: {
                        default: {},
                        providers: [
                            {
                                id: "openai",
                                models: {
                                    "gpt-5.5": {
                                        id: "gpt-5.5",
                                        providerID: "openai",
                                        limit: {
                                            context: 400_000,
                                            input: 258_400,
                                            output: 128_000,
                                        },
                                    },
                                },
                            },
                        ],
                    },
                }),
            },
        }
        assert.equal(
            await hydrateCurrentModelLimits(client, state, config(), log, history),
            "hydrated",
        )
        assert.equal(state.modelLimitsFor.providerId, "openai")
        assert.equal(state.modelContextLimit, 400_000)
        assert.equal(state.contextAwareness.usableCapacity, 238_400)
        assert.equal(
            resolveOverflowCounterIdentity(config(), history, state.requestContext.servingModel)
                .modelId,
            "gpt-5.5",
        )
        state.overflowBoundEffects = null
        assert.equal(resolveStepOverflowCounter(state, config(), history).kind, "o200k")
        state.requestContext = {}
        assert.equal(
            getCurrentParams(state, history, log).providerId,
            "anthropic",
            "{} keeps selected-model fallback",
        )
    })
    it("legacy transforms do not resolve ordinary mode prematurely, but never admit compact without stored policy", () => {
        const cfg = config()
        cfg.contextAwareness.mode = "optimize"
        const state = compactState()
        state.requestContext = {}
        state.resolvedMode = undefined
        const policy = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        state.enrolledContextAwareness = policy
        assert.equal(refreshTransformRequestMode(state, cfg), undefined)
        assert.equal(state.enrolledContextAwareness, policy)
        state.requestContext = { requestOnly: "refuse" }
        assert.equal(refreshTransformRequestMode(state, cfg), "optimize")
        cfg.contextAwareness.mode = "compact"
        state.requestContext = {}
        state.resolvedMode = undefined
        state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            cfg.contextAwareness,
            "test-agent",
        )
        assert.equal(refreshTransformRequestMode(state, cfg), "optimize")
    })
    it("system transform uses the same request delivery/mode and cannot overwrite a supplied tuple", async () => {
        const cfg = config()
        cfg.contextAwareness.modelModes = {
            "anthropic/serving": "compact",
            "anthropic/selected": "optimize",
        }
        const state = compactState()
        state.requestContext = {
            servingModel: { providerID: "anthropic", modelID: "serving" },
            requestOnly: "refuse",
        }
        state.modelLimitsFor = { providerId: "anthropic", modelId: "serving", apiModelId: null }
        const handler = createSystemPromptHandler(
            new Map([[state.sessionId, state]]),
            log,
            cfg,
            {} as any,
        )
        const out: any = { system: [] }
        await handler(
            {
                sessionID: state.sessionId,
                model: {
                    id: "selected",
                    providerID: "anthropic",
                    limit: { context: 100_000, output: 10_000 },
                },
            } as any,
            out,
        )
        assert.equal(state.modelContextLimit, 1_000_000)
        assert.equal(state.modelLimitsFor.modelId, "serving")
        assert.ok(out.system.join("\n").includes("## Structured Context Renewal"))
        assert.ok(
            out.system
                .join("\n")
                .includes("These notices are recorded events, replayed where they first appeared."),
        )
        state.requestContext.requestOnly = "allow"
        state.historyHoldsNotice = true
        const allow: any = { system: [] }
        await handler(
            {
                sessionID: state.sessionId,
                model: {
                    id: "serving",
                    providerID: "anthropic",
                    limit: { context: 1_000_000, output: 128_000 },
                },
            } as any,
            allow,
        )
        assert.equal(state.resolvedMode, "optimize")
        assert.ok(
            allow.system.join("\n").includes("stored notice text counted separately in `notices`"),
        )
        assert.ok(!allow.system.join("\n").includes("These notices are recorded events"))
    })
    it("failed H4 hydration exposes the prior limits precisely; the matching same-request system hook repairs them", async () => {
        const cfg = config()
        cfg.contextAwareness.modelModes = { "anthropic/old": "compact", "openai/new": "optimize" }
        const failures: Array<[string, any]> = [
            ["method-absent", {}],
            [
                "request-error",
                {
                    config: {
                        providers: async () => {
                            throw new Error("catalog fault")
                        },
                    },
                },
            ],
            ["timeout", { config: { providers: () => new Promise(() => {}) } }],
            ["no-data", { config: { providers: async () => ({}) } }],
            [
                "tuple-or-limit-invalid",
                {
                    config: {
                        providers: async () => ({
                            data: {
                                default: {},
                                providers: [
                                    {
                                        id: "openai",
                                        models: {
                                            new: {
                                                id: "new",
                                                providerID: "openai",
                                                limit: { context: 0, output: 128_000 },
                                            },
                                        },
                                    },
                                ],
                            },
                        }),
                    },
                },
            ],
        ]
        for (const [reason, client] of failures) {
            const state = compactState()
            state.modelLimitsFor = { providerId: "anthropic", modelId: "old", apiModelId: null }
            state.requestContext = {
                servingModel: { providerID: "openai", modelID: "new" },
                requestOnly: "refuse",
            }
            const warnings: Array<{ message: string; details: any }> = []
            const logger = {
                ...log,
                warn(message: string, details: any) {
                    warnings.push({ message, details })
                },
            }
            assert.equal(
                resolveRequestMode(state, cfg),
                "optimize",
                "mode already follows the serving model",
            )
            assert.equal(
                await hydrateCurrentModelLimits(client, state, cfg, logger, [], 1),
                "fallback",
            )
            assert.equal(
                state.modelContextLimit,
                1_000_000,
                "this is the unresolved old-denominator exposure, not a remedy",
            )
            assert.equal(state.contextAwareness.usableCapacity, 968_000)
            const diagnostic = warnings.filter((w) =>
                w.message.startsWith("Serving-model limits unavailable"),
            )
            assert.equal(diagnostic.length, 1)
            assert.equal(diagnostic[0].details.reason, reason)
            assert.deepEqual(diagnostic[0].details.servingModel, {
                providerID: "openai",
                modelID: "new",
            })
            assert.equal(diagnostic[0].details.limitsFor.modelId, "old")
            const system = createSystemPromptHandler(
                new Map([[state.sessionId, state]]),
                logger,
                cfg,
                client,
            )
            await system(
                {
                    sessionID: state.sessionId,
                    model: {
                        id: "new",
                        providerID: "openai",
                        limit: { context: 400_000, input: 258_400, output: 128_000 },
                    },
                } as any,
                { system: [] },
            )
            assert.equal(state.modelContextLimit, 400_000)
            assert.equal(state.contextAwareness.usableCapacity, 238_400)
            assert.equal(state.modelLimitsFor.modelId, "new")
        }
        const legacy = compactState()
        legacy.requestContext = {}
        legacy.modelLimitsFor = null
        const user: any[] = [
            {
                info: {
                    id: "u",
                    role: "user",
                    sessionID: legacy.sessionId,
                    time: { created: 1000 },
                    agent: "test-agent",
                    model: { providerID: "anthropic", modelID: "old" },
                },
                parts: [{ id: "t", type: "text", text: "legacy selection" }],
            },
        ]
        assert.equal(getLastUserMessage(user), user[0])
        const warnings: string[] = []
        assert.equal(
            await hydrateCurrentModelLimits(
                {} as any,
                legacy,
                cfg,
                {
                    ...log,
                    warn(text: string) {
                        warnings.push(text)
                    },
                },
                user,
            ),
            "fallback",
        )
        assert.deepEqual(
            warnings,
            [],
            "no-policy legacy hosts keep their existing fallback behavior",
        )
    })
    it("request context is not part of serialized session state", () => {
        const state = compactState()
        state.historyHoldsNotice = true
        state.requestContext = {
            sessionID: state.sessionId,
            requestOnly: "refuse",
            servingModel: { providerID: "anthropic", modelID: "serving" },
        }
        const snapshot = snapshotPersistedSessionState(state)
        assert.equal(Object.hasOwn(snapshot.session, "requestContext"), false)
        assert.equal(Object.hasOwn(snapshot.session, "historyHoldsNotice"), false)
    })
    it("messages transform prefers H4 sessionID and refreshes the context to {} on the legacy fallback", async () => {
        const cfg = config()
        cfg.contextAwareness.enabled = false
        cfg.contextAwareness.overflowProtection.enabled = false
        cfg.snapshots = "off"
        const actual = compactState()
        const selected = compactState()
        selected.sessionId = "ses_selected_history"
        const sessions = new Map([
            [actual.sessionId, actual],
            [selected.sessionId, selected],
        ])
        const client: any = {
            session: {
                get: async () => ({ data: { id: actual.sessionId } }),
                messages: async () => ({ data: [] }),
            },
        }
        const handler = createChatMessageTransformHandler(client, sessions, log, cfg)
        const history: any[] = [
            {
                info: {
                    id: "user",
                    role: "user",
                    sessionID: selected.sessionId,
                    time: { created: 1000 },
                    agent: "test-agent",
                    model: { providerID: "unknown-provider", modelID: "unknown-model" },
                },
                parts: [{ id: "text", type: "text", text: "real user" }],
            },
        ]
        assert.equal(getLastUserMessage(history), history[0])
        await handler(
            {
                sessionID: actual.sessionId,
                model: { providerID: "unknown-provider", modelID: "unknown-model" },
                notices: { requestOnly: "refuse" },
            },
            { messages: history },
        )
        assert.equal(actual.requestContext.sessionID, actual.sessionId)
        assert.equal(actual.requestContext.requestOnly, "refuse")
        selected.requestContext = { requestOnly: "refuse", responseID: "stale" }
        await handler({}, { messages: history })
        assert.deepEqual(selected.requestContext, {})
        assert.equal(
            actual.requestContext.requestOnly,
            "refuse",
            "the unrelated managed session was not selected",
        )
    })
})

describe("CP065 §5.3 — exact compact thresholds and inheritance", () => {
    it("1M with the unchanged 32K usable reserve uses U=968K; reserve and percent have distinct exact boundaries", () => {
        const state = compactState()
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
        const policy = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        const threshold = resolveCapacityThreshold(state, policy)
        assert.deepEqual(threshold, {
            kind: "reserve",
            reserveTokens: 100_000,
            usableCapacity: 968_000,
        })
        assert.equal(capacityThresholdHolds(threshold, 867_999, 968_000), false)
        assert.equal(capacityThresholdHolds(threshold, 868_000, 968_000), true)
        assert.equal(capacityThresholdHolds(threshold, 868_001, 968_000), true)
        assert.equal(capacityThresholdHolds(threshold, null, 968_000), null)
        assert.equal(capacityThresholdHolds(threshold, 868_000, null), null)
        const percent = { kind: "percent" as const, percent: 90, enabled: true }
        assert.equal(capacityThresholdHolds(percent, 866_359, 968_000), false)
        assert.equal(
            capacityThresholdHolds(percent, 866_360, 968_000),
            true,
            "round(89.5) reaches 90",
        )
        cfg.contextAwareness.compactThreshold = { percent: 0 }
        assert.deepEqual(parseCompactThreshold(cfg.contextAwareness.compactThreshold), {
            percent: 0,
        })
        const disabled = resolveCapacityThreshold(
            state,
            resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent"),
        )
        assert.deepEqual(disabled, { kind: "percent", percent: 0, enabled: false })
        for (const count of [0, 968_000, 1_000_000, null]) {
            assert.equal(capacityThresholdHolds(disabled, count, 968_000), false)
            assert.equal(capacityThresholdHolds(disabled, count, null), false)
        }
        cfg.contextAwareness.compactThreshold = { percent: 90 }
        cfg.contextAwareness.agentOverrides = {
            "test-agent": { compactThreshold: { percent: 0 } },
        }
        assert.deepEqual(
            resolveCapacityThreshold(
                state,
                resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent"),
            ),
            disabled,
            "agent zero overrides an enabled global boundary rather than inheriting it",
        )
        cfg.contextAwareness.agentOverrides = {}
        cfg.contextAwareness.compactThreshold = { percent: 1 }
        const onePercent = resolveCapacityThreshold(
            state,
            resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent"),
        )
        assert.deepEqual(onePercent, { kind: "percent", percent: 1, enabled: true })
        assert.equal(capacityThresholdHolds(onePercent, 4_839, 968_000), false)
        assert.equal(capacityThresholdHolds(onePercent, 4_840, 968_000), true)
        cfg.contextAwareness.compactThreshold = { reserveTokens: 0 }
        assert.deepEqual(parseCompactThreshold(cfg.contextAwareness.compactThreshold), {
            reserveTokens: 0,
        })
        const zeroReserve = resolveCapacityThreshold(
            state,
            resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent"),
        )
        assert.deepEqual(zeroReserve, {
            kind: "reserve",
            reserveTokens: 0,
            usableCapacity: 968_000,
        })
        assert.equal(capacityThresholdHolds(zeroReserve, 967_999, 968_000), false)
        assert.equal(capacityThresholdHolds(zeroReserve, 968_000, 968_000), true)
        assert.equal(capacityThresholdHolds(zeroReserve, null, 968_000), null)
        const schema = JSON.parse(
            readFileSync(new URL("../icm.schema.json", import.meta.url), "utf8"),
        )
        assert.match(
            schema.definitions.compactThreshold.description,
            /percent: 0 disables capacity entry and hold/,
        )
        assert.match(
            schema.definitions.compactThreshold.description,
            /reserveTokens: 0 binds at the full usable capacity/,
        )
    })
    it("percent zero disables accounting/late entry and PATH A, preserves checkpoints, and lets empty execute close even before a reading", async () => {
        const cfg = config()
        cfg.contextAwareness.mode = "compact"
        cfg.contextAwareness.compactThreshold = { percent: 0 }
        const policy = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        assert.equal(
            validateConfigTypes({ contextAwareness: cfg.contextAwareness }).some((error) =>
                error.key.endsWith("compactThreshold"),
            ),
            false,
        )
        const state = compactState(0)
        state.enrolledContextAwareness = policy
        state.accumulationAnchor = 0
        const reading = (id: string, count: number): any[] => [
            {
                info: {
                    id,
                    role: "assistant",
                    providerID: "unknown-provider",
                    modelID: "unknown-model",
                    time: { created: Number(id.slice(1)) },
                    tokens: {
                        input: count - 10,
                        output: 10,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]
        updateContextUsage(state, cfg, log, reading("a1", 250_000), new Set(), false)
        assert.equal(state.contextAwareness.lastTokenCount, 250_000)
        assert.equal(state.assessmentCheckpointActive, true, "zero leaves checkpoint scheduling on")
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        updateContextUsage(state, cfg, log, reading("a2", 1_000_000), new Set(), false)
        assert.equal(state.contextAwareness.lastTokenCount, 1_000_000)
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            false,
            "no accounting-time entry",
        )
        state.nextRequestEstimate = {
            count: 1_000_000,
            currency: "zero-percent-current-figure",
            requiresPValuation: false,
            imageMediaTokens: 0,
        }
        enterCapacityPhaseOnFigure(state, cfg, log, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false, "no B3 late entry")
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.assessmentCheckpointActive = false
        state.executeCompletedPendingExit = true
        updateContextUsage(state, cfg, log, reading("a3", 1_000_000), new Set(), false)
        assert.equal(state.cooldownPending, true, "the accounting-time exit admits Tier 0")
        insertManagementContext(state, cfg, log, [])
        assert.equal(state.contextAwareness.managementPhaseActive, false, "no PATH A hold at 1M")
        for (const [count, usableCapacity] of [
            [1_000_000, 968_000],
            [null, null],
        ]) {
            const empty = compactState(count)
            empty.enrolledContextAwareness = policy
            empty.contextAwareness.usableCapacity = usableCapacity
            empty.contextAwareness.managementPhaseActive = true
            const execute = createExecuteTool({
                config: cfg,
                logger: log,
                client: {},
                getState: () => empty,
            } as any)
            assert.equal(
                await execute.execute({}, { sessionID: empty.sessionId } as any),
                "Queue is empty — management phase closed.",
            )
            assert.equal(empty.contextAwareness.managementPhaseActive, false)
            assert.equal(empty.capacityManagementOccurred, false)
            assert.equal(empty.resetCount, 0)
        }
    })
    for (const [name, candidate] of [
        ["both", { percent: 90, reserveTokens: 100_000 }],
        ["empty", {}],
        ["unknown", { other: 90 }],
        ["nonfinite", { percent: NaN }],
        ["negative", { reserveTokens: -1 }],
        ["fractional reserve", { reserveTokens: 1.1 }],
        ["above100", { percent: 101 }],
        ["inherited", Object.create({ percent: 90 })],
    ] as const) {
        it(`rejects ${name} confusable threshold`, () =>
            assert.equal(parseCompactThreshold(candidate), undefined))
    }
    it("invalid agent reserve warns and inherits the global form; malformed leaf retains other agent overrides", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { percent: 92 }
        cfg.contextAwareness.agentOverrides = {
            "test-agent": {
                mode: "compact",
                accumulationInterval: { compact: 77 },
                compactThreshold: { reserveTokens: 968_000 },
            },
        }
        const state = compactState()
        const warnings: string[] = []
        const policy = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        assert.equal(policy.accumulationInterval.compact, 77)
        assert.deepEqual(
            resolveCapacityThreshold(state, policy, (text) => warnings.push(text)),
            { kind: "percent", percent: 92, enabled: true },
        )
        assert.equal(warnings.length, 1)
        cfg.contextAwareness.agentOverrides["test-agent"].compactThreshold = {
            percent: 90,
            reserveTokens: 1,
        } as any
        const inherited = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        assert.equal(inherited.configuredMode, "compact")
        assert.equal(inherited.accumulationInterval.compact, 77)
        assert.deepEqual(inherited.compactThreshold, { percent: 92 })
        assert.ok(
            validateConfigTypes({ contextAwareness: cfg.contextAwareness }).some((e) =>
                e.key.endsWith("compactThreshold"),
            ),
        )
    })
    it("percent form keeps the legacy floating-point operation order at a confusable half-percent", () => {
        assert.equal(Math.round((140_360 / 968_000) * 100), 14)
        assert.equal(
            Math.round((100 * 140_360) / 968_000),
            15,
            "reordering changes this real boundary",
        )
        const threshold = { kind: "percent" as const, percent: 15, enabled: true }
        assert.equal(capacityThresholdHolds(threshold, 140_360, 968_000), false)
        assert.equal(capacityThresholdHolds(threshold, 140_361, 968_000), true)
    })
    it("unknown capacity does not warn; a proven invalid reserve warns once per tuple, setting and denominator", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 968_000 }
        const state = compactState()
        state.requestContext.servingModel = {
            providerID: "test-provider",
            modelID: "warning-control",
        }
        const policy = resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent")
        const warnings: string[] = []
        const warn = (message: string) => warnings.push(message)
        for (const capacity of [null, 0, NaN, Infinity]) {
            state.contextAwareness.usableCapacity = capacity
            const threshold = resolveCapacityThreshold(state, policy, warn)
            assert.equal(capacityThresholdHolds(threshold, 500_000, capacity), null)
        }
        assert.equal(warnings.length, 0)
        state.contextAwareness.usableCapacity = 968_000
        resolveCapacityThreshold(state, policy, warn)
        resolveCapacityThreshold(state, policy, warn)
        assert.equal(warnings.length, 1)
        state.requestContext.servingModel.modelID = "warning-control-other"
        resolveCapacityThreshold(state, policy, warn)
        resolveCapacityThreshold(state, policy, warn)
        assert.equal(warnings.length, 2)
        state.contextAwareness.usableCapacity = 900_000
        resolveCapacityThreshold(state, policy, warn)
        resolveCapacityThreshold(state, policy, warn)
        assert.equal(warnings.length, 3)
    })
    it("an invalid reserve also warns once during an already-active compact phase, but not an ordinary phase", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 968_000 }
        for (const mode of ["compact", "optimize"] as const) {
            const state = compactState(900_000)
            state.resolvedMode = mode
            state.requestContext.servingModel = {
                providerID: "test-provider",
                modelID: `active-reserve-warning-${mode}`,
            }
            state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                cfg.contextAwareness,
                "test-agent",
            )
            state.contextAwareness.activated = true
            state.contextAwareness.managementPhaseActive = true
            state.stepsSinceManagement = 5
            const warnings: { message: string; details: any }[] = []
            const logger = {
                ...log,
                warn(message: string, details: any) {
                    warnings.push({ message, details })
                },
            }
            for (let render = 0; render < 2; render++) {
                insertManagementContext(state, cfg, logger, [])
            }
            assert.equal(state.stepsSinceManagement, 0, "the live PATH A consumer ran")
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(warnings.length, mode === "compact" ? 1 : 0)
            if (mode === "compact") {
                assert.equal(
                    warnings[0].message,
                    "Invalid compactThreshold reserve; using the inherited setting",
                )
                assert.equal(warnings[0].details.reserveTokens, 968_000)
                assert.equal(warnings[0].details.usableCapacity, 968_000)
            }
        }
    })
    it("loads compact, its interval and a valid threshold; invalid project leaves inherit global defaults", () => {
        const root = mkdtempSync(join(tmpdir(), "cp065-modes-config-"))
        try {
            mkdirSync(join(root, ".opencode"))
            writeFileSync(
                join(root, ".opencode", "icm.jsonc"),
                JSON.stringify({
                    contextAwareness: {
                        mode: "compact",
                        accumulationInterval: { compact: 123_456 },
                        compactThreshold: { reserveTokens: 100_000 },
                    },
                }),
            )
            let loaded = getConfig({
                directory: root,
                client: { tui: { showToast: async () => {} } },
            } as any)
            assert.equal(loaded.contextAwareness.mode, "compact")
            assert.equal(loaded.contextAwareness.accumulationInterval.compact, 123_456)
            assert.deepEqual(loaded.contextAwareness.compactThreshold, { reserveTokens: 100_000 })
            writeFileSync(
                join(root, ".opencode", "icm.jsonc"),
                JSON.stringify({
                    contextAwareness: {
                        accumulationInterval: { compact: -1 },
                        compactThreshold: { percent: 90, reserveTokens: 1 },
                    },
                }),
            )
            loaded = getConfig({
                directory: root,
                client: { tui: { showToast: async () => {} } },
            } as any)
            assert.equal(loaded.contextAwareness.accumulationInterval.compact, 250_000)
            assert.equal(loaded.contextAwareness.compactThreshold, undefined)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
    it("B3 late entry applies reserve to the current figure, never rounds it into a percentage", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
        for (const [figure, enters] of [
            [867_999, false],
            [868_000, true],
        ] as const) {
            const state = compactState(500_000)
            state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                cfg.contextAwareness,
                "test-agent",
            )
            state.nextRequestEstimate = {
                count: figure,
                currency: "test-projection",
                requiresPValuation: false,
                imageMediaTokens: 0,
            }
            let entry: any
            enterCapacityPhaseOnFigure(
                state,
                cfg,
                {
                    ...log,
                    info(name: string, details: any) {
                        if (name === "Management cycle entered") entry = details
                    },
                },
                false,
            )
            assert.equal(state.contextAwareness.managementPhaseActive, enters)
            assert.equal(
                state.accumulationAnchor,
                enters ? 500_000 : undefined,
                "entry accumulation anchors the stored ordinary count",
            )
            if (enters)
                assert.deepEqual(entry.capacityThreshold, {
                    kind: "reserve",
                    reserveTokens: 100_000,
                    usableCapacity: 968_000,
                })
        }
    })
    it("reserve capture qualifies capacity and reset completion by exact counts; equality/unknown never recover", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
        for (const count of [867_999, 868_000]) {
            const state = compactState(count)
            const threshold = resolveCapacityThreshold(
                state,
                resolveEnrolledContextAwarenessPolicy(cfg.contextAwareness, "test-agent"),
            )
            const capture = capturePreApplyEvidence(state, 90, "explicit", threshold)
            assert.equal(capture.compactCapacity?.preApplyCount, count)
            assert.equal(qualifiesForCapacityEvidence(capture, 1), count === 868_000)
            assert.equal(qualifiesForCapacityEvidence(capture, 0), false)
            state.resetActive = true
            const reset = capturePreApplyEvidence(state, 90, "explicit", threshold)
            assert.equal(qualifiesForResetCompletion(reset, 1, 89.9, 868_000), false)
            assert.equal(qualifiesForResetCompletion(reset, 1, 89.9, 867_999), true)
            assert.equal(qualifiesForResetCompletion(reset, 1, 0, null), false)
            assert.equal(qualifiesForResetCompletion(reset, 0, 0, 0), false)
        }
    })
    it("accounting uses stored count for compact checkpoints/entry, including the reserve's one-token boundary", () => {
        const cfg = config()
        cfg.contextAwareness.mode = "compact"
        cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
        const state = compactState(0)
        state.accumulationAnchor = 0
        state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            cfg.contextAwareness,
            "test-agent",
        )
        const reading = (id: string, count: number): any[] => [
            {
                info: {
                    id,
                    role: "assistant",
                    providerID: "unknown-provider",
                    modelID: "unknown-model",
                    time: { created: Number(id.slice(1)) },
                    tokens: {
                        input: count - 10,
                        output: 10,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]
        updateContextUsage(state, cfg, log, reading("a1", 249_999), new Set(), false)
        assert.equal(state.assessmentCheckpointActive, false)
        updateContextUsage(state, cfg, log, reading("a2", 250_000), new Set(), false)
        assert.equal(state.assessmentCheckpointActive, true)
        updateContextUsage(state, cfg, log, reading("a3", 867_999), new Set(), false)
        assert.equal(state.contextAwareness.lastTokenCount, 867_999)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        updateContextUsage(state, cfg, log, reading("a4", 868_000), new Set(), false)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.assessmentCheckpointActive, false, "capacity preempts the checkpoint")
        assert.equal(state.accumulationAnchor, 868_000)
        assert.equal(state.accumulationCounter, 0)
        const disabled = compactState(0)
        disabled.accumulationAnchor = 0
        cfg.contextAwareness.accumulationInterval.compact = 0
        disabled.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            cfg.contextAwareness,
            "test-agent",
        )
        updateContextUsage(disabled, cfg, log, reading("a5", 500_000), new Set(), false)
        assert.equal(disabled.assessmentCheckpointActive, false)
        assert.equal(disabled.contextAwareness.managementPhaseActive, false)
    })
})

describe("CP065 §5.4/5.5 — manual entry and compact close", () => {
    it("manual entry from inactive and a used interval sets activation in candidate AND live, then undo leaves activation on", async () => {
        const state = compactState()
        state.contextAwareness.activated = false
        state.initManagementUsedThisEpoch = true
        let observed: any
        __setPhysicalWriteForTests(async (_tmp, _file, text) => {
            observed = JSON.parse(text)
            assert.equal(state.contextAwareness.activated, false)
            assert.equal(state.contextAwareness.managementPhaseActive, false)
        })
        const result = await handleInitManagement({
            state,
            config: config(),
            logger: log,
            sessionId: state.sessionId,
            messages: invocation,
            invoker,
        } as any)
        assert.equal(result.success, true)
        assert.equal(observed.session.contextAwareness.activated, true)
        assert.equal(state.contextAwareness.activated, true)
        assert.equal(state.phaseReason, "optimization-checkpoint")
        assert.equal(reconcileInitControlRecord(state, [], log), "restored-boundary-gone")
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.activated, true)
        assert.equal(state.initManagementUsedThisEpoch, true, "undo restores pre-command used flag")
    })
    it("persistence failure installs no compact activation, phase or record", async () => {
        const state = compactState()
        state.contextAwareness.activated = false
        __setPhysicalWriteForTests(async () => {
            throw new Error("fault injection")
        })
        const result = await handleInitManagement({
            state,
            config: config(),
            logger: log,
            sessionId: state.sessionId,
            messages: invocation,
            invoker,
        } as any)
        assert.equal(result.success, false)
        assert.equal(state.contextAwareness.activated, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.initControlRecord, null)
        __setPhysicalWriteForTests(null)
    })
    it("ordinary init-management retains both refusals; compact retains already-in-management refusal", async () => {
        const state = compactState()
        const cfg = config()
        const ctx: any = {
            state,
            config: cfg,
            logger: log,
            sessionId: state.sessionId,
            messages: invocation,
            invoker,
        }
        for (const mode of ["optimize", "cyclic"]) {
            state.resolvedMode = mode
            state.contextAwareness.activated = false
            assert.equal((await handleInitManagement(ctx)).success, false)
            state.contextAwareness.activated = true
            state.initManagementUsedThisEpoch = true
            assert.equal((await handleInitManagement(ctx)).success, false)
        }
        state.resolvedMode = "compact"
        state.contextAwareness.managementPhaseActive = true
        assert.match((await handleInitManagement(ctx)).message, /already in management phase/)
    })
    it("compact skips sunset but keeps execute and graded terminal; ordinary modes retain sunset", () => {
        assert.equal(
            evaluateExitCondition({ ...exitDefaults, compact: true, capacityHeld: false })
                .shouldExit,
            false,
        )
        assert.equal(evaluateExitCondition(exitDefaults).exitTier, 3)
        assert.equal(
            evaluateExitCondition({
                ...exitDefaults,
                compact: true,
                capacityHeld: false,
                executeCompleted: true,
            }).exitTier,
            0,
        )
        const terminal = evaluateExitCondition({
            ...exitDefaults,
            compact: true,
            capacityHeld: false,
            turnBoundaryExit: true,
            turnBoundaryVoluntary: false,
            stagedOpsEmpty: false,
        })
        assert.equal(terminal.exitTier, 2)
        assert.equal(terminal.admittedTurnBoundaryGrade, "I")
        assert.equal(
            evaluateExitCondition({
                ...exitDefaults,
                compact: true,
                capacityHeld: true,
                executeCompleted: true,
            }).shouldExit,
            false,
        )
        assert.equal(
            evaluateExitCondition({
                ...exitDefaults,
                compact: true,
                capacityHeld: null,
                executeCompleted: true,
            }).shouldExit,
            false,
        )
    })
    it("empty compact execution closes only below its exact boundary and grants no reset/capacity credit; other modes stay open", async () => {
        for (const [mode, count, closes] of [
            ["compact", 800_000, true],
            ["compact", 868_000, false],
            ["compact", 900_000, false],
            ["compact", null, false],
            ["optimize", 1, false],
            ["cyclic", 1, false],
        ] as const) {
            const state = compactState(count)
            state.resolvedMode = mode
            state.contextAwareness.managementPhaseActive = true
            state.resetActive = true
            state.allPromoted = true
            const cfg = config()
            cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
            state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                cfg.contextAwareness,
                "test-agent",
            )
            const execute = createExecuteTool({
                config: cfg,
                logger: log,
                client: {},
                getState: () => state,
            } as any)
            assert.equal(
                (execute.args.continuity as any).description,
                "Optional addendum to your staged operations: corrections, clarifications or additions that reviewing your queue shows they need, and understanding from this management pass that the work ahead needs but your retained content and summaries do not state. Hold it to **Summary quality**; it stays in your context as part of this call.",
            )
            assert.equal((execute.args.continuity as any).safeParse("   ").success, true)
            assert.equal((execute.args.continuity as any).safeParse(123).success, false)
            const result = await execute.execute({ continuity: "retained addendum" }, {
                sessionID: state.sessionId,
            } as any)
            assert.equal(
                result,
                closes
                    ? "Queue is empty — management phase closed."
                    : "Queue is empty — nothing to execute.",
            )
            assert.equal(state.contextAwareness.managementPhaseActive, !closes)
            assert.equal(state.resetCount, 0)
            assert.equal(state.capacityManagementOccurred, false)
        }
    })
    it("empty close immediately routes prior apply bookkeeping, including applied versus unapplied resets", async () => {
        __setPhysicalWriteForTests(async () => {})
        try {
            for (const reset of [false, true])
                for (const priorApply of [false, true]) {
                    const state = compactState(800_000)
                    const cfg = config()
                    cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
                    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                        cfg.contextAwareness,
                        "test-agent",
                    )
                    assert.equal(
                        (
                            await handleInitManagement({
                                state,
                                config: cfg,
                                logger: log,
                                sessionId: state.sessionId,
                                messages: invocation,
                                invoker,
                            } as any)
                        ).success,
                        true,
                    )
                    const record = state.initControlRecord
                    assert.ok(
                        record,
                        "use the command's actual durable record as the settlement witness",
                    )
                    state.contextAwareness.managementCycleCount = 2
                    state.capacityManagementOccurred = reset
                    state.accumulationCounter = 1000
                    state.resetCount = 1
                    state.resetActive = reset
                    state.allPromoted = reset
                    state.phaseHadManagementTool = priorApply // Only nonempty install writes this flag.
                    state.lastManagementSucceeded = true // Successful staging alone is the confusable negative.
                    const execute = createExecuteTool({
                        config: cfg,
                        logger: log,
                        client: {},
                        getState: () => state,
                    } as any)
                    assert.equal(
                        await execute.execute({}, { sessionID: state.sessionId } as any),
                        "Queue is empty — management phase closed.",
                    )
                    assert.equal(
                        buildPhaseIndicator(state, cfg),
                        "ICM · WORK PHASE",
                        "live phase closes now, not at a later preparation",
                    )
                    assert.equal(
                        state.contextAwareness.lastTokenCount,
                        800_000,
                        "empty execution did not apply or credit a removal",
                    )
                    assert.equal(
                        state.contextAwareness.managementCycleCount,
                        reset && priorApply ? 0 : priorApply ? 3 : 2,
                    )
                    assert.equal(state.resetCount, reset && priorApply ? 2 : 1)
                    assert.equal(state.capacityManagementOccurred, reset && !priorApply)
                    assert.equal(state.accumulationCounter, reset && priorApply ? 0 : 1000)
                    assert.equal(state.initControlRecord, reset && priorApply ? null : record)
                    assert.equal(state.initManagementUsedThisEpoch, !(reset && priorApply))
                    assert.equal(state.resetActive, false)
                    assert.equal(state.allPromoted, false)
                    const cycles = state.contextAwareness.managementCycleCount
                    insertManagementContext(state, cfg, log, [])
                    assert.equal(
                        state.contextAwareness.managementCycleCount,
                        cycles,
                        "next preparation cannot double-count the close",
                    )
                    await assert.rejects(
                        execute.execute({}, { sessionID: state.sessionId } as any),
                        /respect phase boundaries/,
                    )
                }
        } finally {
            __setPhysicalWriteForTests(null)
        }
    })
    it("an in-flight stage cannot commit after empty close; a committed stage reaches the nonempty execute path", async () => {
        __setPhysicalWriteForTests(async () => {})
        try {
            for (const closeBeforeCommit of [false, true]) {
                const cfg = config()
                cfg.protectedUserMessages = false
                cfg.stepProtection.enabled = false
                cfg.tools.settings.protectedTools = []
                cfg.tools.compress.protectedTools = []
                const state = compactState()
                state.currentStep = 100
                state.contextAwareness.managementPhaseActive = true
                let release!: () => void
                let entered!: () => void
                const fetchReleased = new Promise<void>((resolve) => {
                    release = resolve
                })
                const awaitingFetch = new Promise<void>((resolve) => {
                    entered = resolve
                })
                const model = {
                    providerID: TEST_ORDINARY_READING.providerId,
                    modelID: TEST_ORDINARY_READING.modelId,
                }
                const history: any[] = [
                    {
                        info: {
                            id: "u1",
                            sessionID: state.sessionId,
                            role: "user",
                            agent: state.agentName,
                            model,
                            time: { created: 100 },
                        },
                        parts: [{ type: "text", text: "manage this" }],
                    },
                    {
                        info: {
                            id: "a1",
                            sessionID: state.sessionId,
                            role: "assistant",
                            ...model,
                            time: { created: 200 },
                        },
                        parts: [{ type: "text", text: "earlier evidence ".repeat(100) }],
                    },
                ]
                assert.equal(
                    getLastUserMessage(history),
                    history[0],
                    "qualified operational control",
                )
                const client = {
                    session: {
                        messages: async () => {
                            entered()
                            await fetchReleased
                            return { data: history }
                        },
                        prompt: async () => ({}),
                    },
                    tui: { showToast: async () => {} },
                }
                const context = {
                    config: cfg,
                    logger: log,
                    client,
                    workingDirectory: "",
                    getState: () => state,
                }
                assignMessageRefs(state, history)
                const stage = createCompressTool(context as any).execute(
                    {
                        topic: "race control",
                        content: {
                            startId: "msg0001",
                            endId: "msg0001",
                            summary: "retained evidence",
                        },
                    },
                    {
                        sessionID: state.sessionId,
                        messageID: "a1",
                    } as any,
                )
                await awaitingFetch
                assert.equal(
                    state.stagedOps.length,
                    0,
                    "the stage has passed entry, but not committed",
                )
                if (closeBeforeCommit) {
                    assert.equal(
                        await createExecuteTool(context as any).execute({}, {
                            sessionID: state.sessionId,
                        } as any),
                        "Queue is empty — management phase closed.",
                    )
                    assert.equal(state.contextAwareness.managementPhaseActive, false)
                    const rejected = assert.rejects(
                        stage,
                        /Invalid ICM tool use; respect phase boundaries\./,
                    )
                    release()
                    await rejected
                    assert.equal(
                        state.stagedOps.length,
                        0,
                        "no operation can survive outside the phase",
                    )
                    assert.equal(state.phaseHadManagementTool, false)
                } else {
                    release()
                    assert.match(await stage, /^Queued compress/)
                    assert.equal(
                        state.stagedOps.length,
                        1,
                        "positive control really reached queue commit",
                    )
                    let reachedOrdinaryPath = false
                    const execute = createExecuteTool({
                        ...context,
                        client: {
                            session: {
                                messages: async () => {
                                    reachedOrdinaryPath = true
                                    throw new Error("nonempty execution control reached")
                                },
                            },
                        },
                    } as any)
                    await assert.rejects(
                        execute.execute({}, { sessionID: state.sessionId, messageID: "a1" } as any),
                        /nonempty execution control reached/,
                    )
                    assert.equal(reachedOrdinaryPath, true)
                    assert.equal(state.contextAwareness.managementPhaseActive, true)
                    assert.equal(state.stagedOps.length, 1)
                }
            }
        } finally {
            __setPhysicalWriteForTests(null)
        }
    })
    it("phase/readout includes reset before overflow, reads even before usage, and performs no state writes", () => {
        const state = compactState(null)
        const cfg = config()
        state.contextAwareness.managementPhaseActive = true
        state.resetActive = true
        state.phaseReason = "overflow"
        const before = structuredClone(state)
        assert.equal(
            buildPhaseIndicator(state, cfg),
            "ICM · MANAGEMENT PHASE · cycle 1 · reset · overflow",
        )
        const result = handleContextStatus({ state, config: cfg })
        assert.match(result.message, /^ICM · MANAGEMENT PHASE · cycle 1 · reset · overflow\n/)
        assert.deepEqual(state, before)
        state.contextAwareness.managementPhaseActive = false
        assert.equal(buildPhaseIndicator(state, cfg), "ICM · WORK PHASE")
    })
    it("post-overflow compact PATH A uses reserve; below it CP042 keeps an indeterminate queued turn and closes a voluntary one", () => {
        const cfg = config()
        cfg.contextAwareness.compactThreshold = { reserveTokens: 100_000 }
        for (const [figure, voluntary, stays] of [
            [868_000, true, true],
            [867_999, false, true],
            [867_999, true, false],
        ] as const) {
            const state = compactState(500_000)
            state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                cfg.contextAwareness,
                "test-agent",
            )
            state.contextAwareness.managementPhaseActive = true
            state.contextAwareness.activated = true
            state.cooldownPending = true
            state.lastExitTier = 2
            state.turnBoundaryVoluntary = voluntary
            state.turnBoundaryExit = true
            state.nextRequestEstimate = {
                count: figure,
                currency: "projection",
                requiresPValuation: false,
                imageMediaTokens: 0,
            }
            state.stagedOps = [
                { tool: "prune", seq: 1, plannedTokens: 100, targetCallIds: ["prior-target"] },
            ]
            insertManagementContext(state, cfg, log, [])
            assert.equal(
                state.contextAwareness.managementPhaseActive,
                stays,
                `${figure}, grade ${voluntary ? "V" : "I"}`,
            )
            assert.equal(state.stagedOps.length, stays ? 1 : 0)
        }
    })
    it("compact entry uses the approved renewal suffix while ordinary entry keeps its exact suffix", () => {
        const cfg = config()
        for (const mode of ["compact", "optimize", "cyclic"]) {
            const state = compactState()
            state.resolvedMode = mode
            state.contextAwareness.activated = true
            state.contextAwareness.managementPhaseActive = true
            state.managementPhaseEntryThisStep = true
            const messages: any[] = [
                {
                    info: {
                        id: "entry-user",
                        role: "user",
                        sessionID: state.sessionId,
                        time: { created: 1000 },
                        agent: "test-agent",
                        model: { providerID: "test-provider", modelID: "test-model" },
                    },
                    parts: [{ id: "entry-text", type: "text", text: "continue the work" }],
                },
            ]
            assert.equal(
                getLastUserMessage(messages),
                messages[0],
                "entry delivery has a real user carrier",
            )
            const stored = insertManagementContext(state, cfg, log, messages)
            assert.ok(stored?.text || messages.length > 1, "the renderer captured or delivered the directive")
            const texts = stored?.text ?? messages
                .flatMap((m) => m.parts ?? [])
                .map((p) => p.text ?? "")
                .join("\n")
            assert.ok(
                texts.includes(
                    mode === "compact"
                        ? "refining what you hold through **Structured Context Renewal** to strengthen your capacity for the work ahead."
                        : "refining what you hold to strengthen your capacity for the work ahead.",
                ),
            )
        }
    })
})

describe("CP065 §8 — exact prompts and delivery variants", () => {
    it("64 raw rendered optimize/cyclic views equal the captured pre-edit golden after reversing ONLY named all-mode edits", () => {
        // Captured before editing at f5a7bca. Independently executing that commit's renderer with
        // Git's LF prompt bytes reproduced these exact digests; no normalization of actual renders.
        const rows: unknown[] = []
        for (const mode of ["optimize", "cyclic"])
            for (let bits = 0; bits < 8; bits++)
                for (const contextAwareness of [false, true])
                    for (const protection of [false, true]) {
                        const flags: ToolFlags = {
                            distill: !!(bits & 1),
                            prune: !!(bits & 2),
                            compress: !!(bits & 4),
                            contextAwareness,
                            modeOptimize: mode === "optimize",
                            modeCyclic: mode === "cyclic",
                            protectedUserMessages: protection,
                            promotionEnabled: protection,
                            taskCompressAnchored: protection,
                            taskProtected: protection,
                            managedProtected: protection,
                            blocksProtected: protection,
                            bodyProtection: protection,
                        }
                        rows.push([
                            mode,
                            bits,
                            contextAwareness,
                            protection,
                            hash(beforeCp065(renderSystemPrompt(flags), "system.md")),
                        ])
                    }
        assert.equal(rows.length, 64)
        assert.equal(
            hash(JSON.stringify(rows)),
            "2aec1e0849479f440565a680c88878ddf1825939cd9d6efbfd5ee9183e6fa55a",
        )
        assert.notEqual(
            hash(JSON.stringify(rows).replace("optimize", "optimized")),
            "2aec1e0849479f440565a680c88878ddf1825939cd9d6efbfd5ee9183e6fa55a",
            "confusable changes fail",
        )
        assert.equal(
            hash(beforeCp065(MODE_OPTIMIZE, "mode-optimize.md").trim()),
            "d1ecbf8462d0da58eec100ede4fd7f9e7f73bec6a5a3e59c7b8efe0efb7a64ee",
        )
        assert.equal(
            hash(MODE_CYCLIC.trim()),
            "8795e1a06e1a2e0bc8ce5d049865d7ee3b01a9959dbfd0840a666a391e52b305",
        )
        assert.equal(
            hash(beforeCp065(loadPrompt("execute-management-tool-spec"), "execute-management.md")),
            "43d544907ae899eb01d1240ec5f4f07ba2683fb29c49f197869b115f2c2369e6",
        )
    })
    it("ships §8.1's compact source exactly, substitutes its checkpoint once, and keeps shared overflow in every mode", () => {
        const expected = `**Respect phase boundaries.** Apply **Phase Discipline**.

This mode uses periodic **assessment** checkpoints. Between them, focus on the task: context accumulation supplies the working material from which insight emerges.

{{assessment-checkpoint-protocol}}

Whenever you manage, prepare your whole working model through **Structured Context Renewal**. Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.

## Structured Context Renewal

You are preparing the context you will think with next. Preparation covers your whole working model; the edits remain selective. Apply **Context Optimization** and its conservation hierarchy to decide what that context needs.

Use separate summaries where distinct lines of work need them. Coverage of the understanding matters — not changing every item or fitting everything into one summary.

Your reasoning may not carry through management, even beside content you retain — including what you conclude while assessing and planning now. Prepare the next stage to work from what you retain, what you summarize and, where they leave a gap, \`continuity\`. Choose edits for the context they leave, not to keep earlier reasoning in place.

Plan the renewed context, stage its operations, and review the combined result before applying the queue with \`execute-management\`. If capacity still binds afterwards, assess the resulting context for the next batch.
`
        assert.equal(lf(sourcePayload("mode-compact")), expected)
        assert.equal(lf(MODE_COMPACT), expected)
        assert.equal(
            sourcePayload("assessment-checkpoint-protocol").trim(),
            ASSESSMENT_CHECKPOINT_PROTOCOL.trim(),
        )
        for (const mode of ["compact", "optimize", "cyclic"]) {
            const prompt = renderSystemPrompt({
                distill: true,
                prune: true,
                compress: true,
                contextAwareness: true,
                modeCompact: mode === "compact",
                modeOptimize: mode === "optimize",
                noticeHistory: mode === "compact",
                storedNotices: mode === "compact",
            })
            assert.ok(prompt.includes("**Overflow-Threshold.**"))
            assert.ok(!prompt.includes("{{assessment-checkpoint-protocol}}"))
            assert.equal(prompt.includes("## Structured Context Renewal"), mode === "compact")
            assert.equal(
                prompt.includes("It is available whenever this mode is in work phase."),
                mode === "compact",
            )
            assert.equal(prompt.includes("including an empty one"), mode === "compact")
        }
    })
    it("stored communication/legend depend on effective delivery and held notices, not compact mode", () => {
        for (const history of [false, true])
            for (const held of [false, true]) {
                const prompt = renderSystemPrompt({
                    distill: true,
                    prune: true,
                    compress: true,
                    contextAwareness: true,
                    modeOptimize: true,
                    noticeHistory: history,
                    storedNotices: history || held,
                })
                assert.equal(
                    prompt.includes(
                        "These notices are recorded events, replayed where they first appeared.",
                    ),
                    history,
                )
                assert.equal(prompt.includes("reports the latest available usage figure"), !history)
                assert.equal(
                    prompt.includes("stored notice text counted separately in `notices`"),
                    history || held,
                )
                // Built-prompt gate SHOULD-1: the start-state notice's protection (P24) is stated
                // wherever stored notices can exist, inside the protected-user-messages passage.
                assert.equal(
                    prompt.includes(
                        "**User-authored messages are protected.** So is a stored notice that holds the session's starting context. Promoting one warrants",
                    ),
                    history || held,
                )
                if (!(history || held))
                    assert.ok(
                        prompt.includes(
                            "**User-authored messages are protected.** Promoting one warrants",
                        ),
                    )
                const unprotected = renderSystemPrompt({
                    distill: true,
                    prune: true,
                    compress: true,
                    contextAwareness: true,
                    modeOptimize: true,
                    noticeHistory: history,
                    storedNotices: history || held,
                    protectedUserMessages: false,
                })
                assert.ok(!unprotected.includes("holds the session's starting context"))
                assert.ok(
                    prompt.includes(
                        ", or delivers a protocol when you start the capability it governs.",
                    ),
                )
                assert.ok(
                    prompt.includes(
                        "read your current phase, context figure and checkpoint distance",
                    ),
                )
                assert.ok(
                    prompt.includes(
                        "with `· reset` while reset is active, and optionally `· overflow`",
                    ),
                )
                assert.ok(
                    !/<\/?(?:mode-compact|mode-standard|notice-history|notice-request-only|stored-notices)>/.test(
                        prompt,
                    ),
                )
            }
    })
    it("overflow defaults to unchanged request-only wording; stored wording names the live check BEFORE choices", () => {
        const state = compactState()
        state.contextAwareness.managementPhaseActive = true
        state.lastOverflowProjection = {
            projectedTokens: 800_000,
            headroomAfter: 168_000,
            triggerThreshold: 900_000,
        } as any
        state.overflowQueueAppliedThisStep = { opCount: 1, totalDelta: 1000, completedReset: true }
        const ordinary = buildOverflowDirectiveText(state, config())!
        assert.equal(ordinary, buildOverflowDirectiveText(state, config(), "allow"))
        assert.ok(ordinary.includes("was applied first; nothing remains staged."))
        assert.ok(ordinary.includes("overflow recovery continues"))
        assert.ok(ordinary.includes("ICM's preflight projection places this request"))
        const stored = buildOverflowDirectiveText(state, config(), "refuse")!
        for (const text of [
            "was applied first, leaving nothing staged.",
            "overflow recovery continued",
            "ICM's preflight projection placed the request it was then preparing",
            "When ICM wrote this, management tools were licensed;",
            "All of this is as of that request; base what you do next on your current phase and headroom, which `icm-cmd context-status` reports.",
        ])
            assert.ok(stored.includes(text), text)
        assert.ok(
            stored.includes("• Keep working"),
            "the below-threshold projection really selects the margin branch",
        )
        assert.ok(stored.indexOf("base what you do next") < stored.indexOf("• Keep working"))
        assert.ok(!stored.includes("places this request"))
        assert.equal(
            buildStarvationClearingLine({ distill: true, prune: true }),
            "Some tool outputs or Task callback regions currently eligible for extract-distill or prune are not queued.",
        )
        assert.equal(buildStarvationClearingLine({ distill: false, prune: false }), null)
    })
    it("stored overflow's no-output and closed-reset branches use the exact retrospective choices", () => {
        const state = compactState()
        state.contextAwareness.managementPhaseActive = true
        const cfg = config()
        const noOutput = buildOverflowDirectiveText(state, cfg, "refuse")!
        assert.ok(
            noOutput.includes(
                "It opened an overflow management phase so you could recover capacity if possible:",
            ),
        )
        assert.ok(
            noOutput.includes("• Or keep working if the work ahead fits your current headroom."),
        )
        state.contextAwareness.managementPhaseActive = false
        state.overflowQueueAppliedThisStep = { opCount: 1, totalDelta: 100, completedReset: true }
        const closed = buildOverflowDirectiveText(state, cfg, "refuse")!
        assert.ok(
            closed.includes(
                "• The applied queue had already recovered capacity and the management phase had closed; if recovering more would serve, enter management as your mode and configuration provide.",
            ),
        )
        assert.ok(
            closed.includes(
                "The reset completed and this management phase closed; ordinary management authority resumes from the transformed context.",
            ),
        )
    })
})

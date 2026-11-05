import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import type { WithParts } from "../lib/state/types.js"
import { hostSessionClient } from "./host-session-fixture.js"
import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
    createSystemPromptHandler,
    hydrateCurrentModelLimits,
    MODEL_LIMIT_CATALOG_TIMEOUT_MS,
} from "../lib/hooks.js"
import { createKernelStepFixture } from "./kernel-step-fixture"
import { readTransformInput } from "../lib/request-context"
import { checkSession, createSessionState } from "../lib/state/state.js"
import {
    buildOrdinaryCounterEpoch,
    parseOrdinaryCounterEpoch,
} from "../lib/state/ordinary-counter-epoch.js"
import { establishTestOrdinaryEpoch, observeTestReadingRequest } from "./ordinary-epoch-fixture.js"
import { flushPendingPersistence, loadSessionState } from "../lib/state/persistence.js"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"

// STORAGE ISOLATION — this suite reaches ICM persistence, and before this block it wrote
// `ses_bootstrap.json` into the operator's live deployed corpus on every run. Rationale and the
// per-call resolution that makes a top-level assignment sufficient: `persistence.ts`,
// `storageBase()`. Set here rather than in a hook so it precedes every `describe` body.
const TEST_XDG = join(tmpdir(), `icm-ctxboot-${process.pid}-${Date.now()}`)
// DELIBERATELY NOT RESTORED in the hook — see `storageBase()`. A restore hands the live path
// back during `saveSessionState`'s await and the fire-and-forget write lands in the real corpus
// anyway; that is measured, and it is how the first form of this fix failed.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** Catalog resolver COMPONENT fixture only: this suite directly asserts the
 * retained resolver's validation/cache/timeout behavior. It is not Native host
 * hydration, enrollment, storage installation or a replacement v1 transform. */
function createChatMessageTransformHandler(client: any, sessions: Map<string, any>, logger: any, cfg: any,
    timeoutMs = MODEL_LIMIT_CATALOG_TIMEOUT_MS) {
    const kernel = createKernelStepFixture(client, sessions, logger, cfg)
    return async (input: unknown, output: { messages: WithParts[] }) => {
        const state = sessions.get(output.messages[0]?.info.sessionID) ?? sessions.values().next().value
        assert.ok(state, "catalog component has its explicit session input")
        state.requestContext = readTransformInput(input)
        await hydrateCurrentModelLimits(client, state, cfg, logger, output.messages, timeoutMs)
        return kernel(input, output)
    }
}

function config(mode: "auto" | "optimize" | "cyclic" = "auto"): any {
    return {
        compactionAuto: false,
        compactionReserved: 20_000,
        snapshots: "off",
        contextAwareness: {
            enabled: true,
            mode,
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

function state(mode: "auto" | "optimize" | "cyclic" = "auto"): any {
    const value = createSessionState()
    value.sessionId = "ses_bootstrap"
    value.agentName = "test-agent"
    value.modelId = "enrollment-model"
    value.enrolledContextAwareness = Object.freeze({
        configuredMode: mode,
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000, compact: 250_000 }),
    })
    return value
}

function messages(
    providerID = "provider-a",
    modelID = "model-a",
    assistantTokens?: number,
): any[] {
    const result: any[] = [
        {
            info: {
                id: "u1",
                sessionID: "ses_bootstrap",
                role: "user",
                time: { created: 1 },
                agent: "test-agent",
                model: { providerID, modelID },
            },
            parts: [{ type: "text", text: "continue" }],
        },
    ]
    if (assistantTokens !== undefined) {
        result.push({
            info: {
                id: "a1",
                sessionID: "ses_bootstrap",
                role: "assistant",
                providerID,
                modelID,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: {
                    input: assistantTokens - 100,
                    output: 100,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [],
        })
    }
    return result
}

function userMessage(providerID: string, modelID: string, id: string, created: number): any {
    return {
        info: {
            id,
            sessionID: "ses_bootstrap",
            role: "user",
            time: { created },
            agent: "test-agent",
            model: { providerID, modelID },
        },
        parts: [{ type: "text", text: "continue" }],
    }
}

function assistantMessage(id: string, created: number, tokens?: number, parts: any[] = []): any {
    return {
        info: {
            id,
            sessionID: "ses_bootstrap",
            role: "assistant",
            time: { created, completed: created + 1 },
            finish: "stop",
            ...(tokens === undefined
                ? {}
                : {
                      tokens: {
                          input: tokens - 100,
                          output: 100,
                          reasoning: 0,
                          cache: { read: 0, write: 0 },
                      },
                  }),
        },
        parts,
    }
}

function readToolPart(callID: string, output: string): any {
    return {
        type: "tool",
        callID,
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: "large.txt" },
            output,
            time: { start: 1, end: 2 },
        },
    }
}

function catalogState(value: any): any {
    return structuredClone({
        modelContextLimit: value.modelContextLimit,
        modelInputLimit: value.modelInputLimit,
        usableCapacity: value.contextAwareness.usableCapacity,
        modelLimitsFor: value.modelLimitsFor,
        resolvedMode: value.resolvedMode,
        modelId: value.modelId,
        enrolledContextAwareness: value.enrolledContextAwareness,
    })
}

function body(
    limit: { context: number; input?: number; output: number },
    options: {
        providerID?: string
        modelID?: string
        embeddedProviderID?: string
        embeddedModelID?: string
        apiModelID?: unknown
    } = {},
): any {
    const providerID = options.providerID ?? "provider-a"
    const modelID = options.modelID ?? "model-a"
    return {
        providers: [
            {
                id: providerID,
                key: "must-not-escape",
                options: { apiKey: "must-not-escape" },
                models: {
                    [modelID]: {
                        id: options.embeddedModelID ?? modelID,
                        providerID: options.embeddedProviderID ?? providerID,
                        api: {
                            id:
                                options.apiModelID === undefined
                                    ? modelID
                                    : options.apiModelID,
                        },
                        limit,
                        options: { secret: "must-not-escape" },
                    },
                },
            },
        ],
        default: { [providerID]: modelID },
    }
}

function clientWith(data: any, counter?: { calls: number }): any {
    return {
        config: {
            providers: async () => {
                if (counter) counter.calls++
                return { data, request: {}, response: {} }
            },
        },
    }
}

function captureLogger(): any {
    const entries: any[] = []
    const logger: any = {
        entries,
        debug(message: string, details?: any) { entries.push({ level: "debug", message, details }) },
        info(message: string, details?: any) { entries.push({ level: "info", message, details }) },
        warn(message: string, details?: any) { entries.push({ level: "warn", message, details }) },
        error(message: string, details?: any) { entries.push({ level: "error", message, details }) },
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

describe("CP-046 catalog model-limit prerequisite", () => {
    it("retains accepted identity through an actual compaction/no-reading transform and then moves A1 to A2", async () => {
        const current = state("optimize")
        const cfg = config("optimize")
        const logger = captureLogger()
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 1_000_000, output: 32_000 })),
            new Map([[current.sessionId, current]]),
            logger,
            cfg,
        )
        const identity = { providerId: "provider-a", modelId: "model-a", apiModelId: "exact-a" }
        await observeTestReadingRequest(current, "a1", identity)
        await handler({}, { messages: messages("provider-a", "model-a", 80_000) })
        const accepted = current.acceptedReadingBinding
        const epoch = current.ordinaryCounterEpoch
        assert.equal(accepted?.reading.messageId, "a1", "enrolled transform actually accepted A1")
        assert.equal(accepted?.identity.apiModelId, identity.apiModelId)

        const summary = assistantMessage("compacted", 4, undefined, [
            { type: "text", id: "summary-part", text: "Compacted fixture." },
        ])
        summary.info.summary = true
        // CP-ctx-068 R3 step 1: a compaction counts only when completed - a finished summary
        // whose parent is the user message carrying the `compaction` part.
        const compactionUser = userMessage("provider-a", "model-a", "cmp-user", 3)
        compactionUser.parts = [{ id: "cmp-part", type: "compaction", auto: false }]
        summary.info.parentID = "cmp-user"
        const compacted = [compactionUser, summary, userMessage("provider-a", "model-a", "u2", 5)]
        // The retained compaction reconciler is under assertion directly; this
        // component fixture does not impersonate the retired v1 installing actor.
        await checkSession(current, logger, compacted)
        await handler({}, { messages: compacted })
        assert.equal(current.lastCompaction, 4, "real checkSession/reset path ran")
        assert.ok(logger.entries.some((entry: any) => entry.message === "Detected compaction - reset stale state"))
        assert.equal(current.ordinaryRequestObservations.size, 0)
        assert.deepEqual(current.acceptedReadingBinding, accepted)
        assert.equal(current.ordinaryCounterEpoch, epoch)
        assert.equal(current.contextAwareness.lastTokenCount, 80_000)
        assert.equal(current.overflowBoundEffects?.fullProjectionRequired, true)
        assert.equal(current.overflowBoundEffects?.reading, null)

        await observeTestReadingRequest(current, "a2", identity)
        const next = assistantMessage("a2", 6, 90_000, [
            { type: "step-finish", id: "a2-finish" },
        ])
        Object.assign(next.info, { providerID: identity.providerId, modelID: identity.modelId })
        await handler({}, { messages: [...compacted, next] })
        assert.equal(current.acceptedReadingBinding?.reading.messageId, "a2")
        assert.equal(current.acceptedReadingBinding?.reading.stepFinishPartId, "a2-finish")
        assert.equal(current.ordinaryCounterEpoch, epoch)
        assert.equal(current.contextAwareness.lastTokenCount, 90_000)
    })

    it("hydrates the exact tuple from the fields envelope and resolves auto before accounting", async () => {
        const current = state("auto")
        const logger = captureLogger()
        const result = await hydrateCurrentModelLimits(
            clientWith(body({ context: 400_000, input: 258_400, output: 128_000 })),
            current,
            config("auto"),
            logger,
            messages(),
        )

        assert.equal(result, "hydrated")
        assert.equal(current.modelContextLimit, 400_000)
        assert.equal(current.modelInputLimit, 258_400)
        assert.equal(current.contextAwareness.usableCapacity, 238_400)
        assert.deepEqual(current.modelLimitsFor, {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: "model-a",
        })
        assert.equal(current.resolvedMode, "optimize")
        assert.equal(current.modelId, "enrollment-model", "enrollment identity is immutable")
        assert.equal("modelOutputLimit" in current, false)
        assert.doesNotMatch(JSON.stringify(logger.entries), /must-not-escape/)
    })

    it("resolves all current aliases exactly and keeps API-equal aliases in one epoch", async () => {
        for (const [alias, apiModelId] of [
            ["opus-5-thinking", "claude-opus-5"],
            ["sonnet-5-thinking", "claude-sonnet-5"],
            ["fable-5-1-thinking", "claude-fable-5-1"],
        ] as const) {
            const current = state("optimize")
            await hydrateCurrentModelLimits(
                clientWith(
                    body(
                        { context: 400_000, output: 32_000 },
                        { providerID: "anthropic", modelID: alias, apiModelID: apiModelId },
                    ),
                ),
                current,
                config("optimize"),
                captureLogger(),
                messages("anthropic", alias),
            )
            assert.deepEqual(current.modelLimitsFor, {
                providerId: "anthropic",
                modelId: alias,
                apiModelId,
            })
        }

        const first = state("optimize")
        const second = state("optimize")
        for (const [current, alias, context] of [
            [first, "opus-alias", 200_000],
            [second, "opus-alias-max", 1_000_000],
        ] as const) {
            await hydrateCurrentModelLimits(
                clientWith(
                    body(
                        { context, output: 32_000 },
                        {
                            providerID: "anthropic",
                            modelID: alias,
                            apiModelID: "claude-opus-5",
                        },
                    ),
                ),
                current,
                config("optimize"),
                captureLogger(),
                messages("anthropic", alias),
            )
        }
        assert.notEqual(first.modelContextLimit, second.modelContextLimit)
        assert.equal(
            buildOrdinaryCounterEpoch(first.modelLimitsFor!),
            buildOrdinaryCounterEpoch(second.modelLimitsFor!),
        )
    })

    it("keeps valid limits live when API metadata is absent or malformed", async () => {
        for (const apiModelID of [null, "", { not: "an id" }]) {
            const current = state("optimize")
            const logger = captureLogger()
            const handler = createChatMessageTransformHandler(
                clientWith(body({ context: 400_000, output: 32_000 }, { apiModelID })),
                new Map([["ses_bootstrap", current]]),
                logger,
                config("optimize"),
            )

            await handler({}, { messages: messages("provider-a", "model-a", 50_000) })

            assert.equal(current.modelContextLimit, 400_000)
            assert.equal(current.modelLimitsFor?.apiModelId, null)
            assert.equal(
                parseOrdinaryCounterEpoch(current.ordinaryCounterEpoch)?.modelIdentity,
                "alias:model-a",
            )
            assert.doesNotMatch(JSON.stringify(logger.entries), /must-not-escape/)
        }
    })

    it("overflow-only mode accepts and persists forward-bound readings without ordinary phase decisions", { timeout: 5_000 }, async () => {
        const current = state("optimize")
        const cfg = config("optimize")
        cfg.contextAwareness.enabled = false
        const logger = captureLogger()
        // R47 retires the host fire-and-forget tail, NOT same-epoch dirty marking.
        // Drive the real CONDITIONAL flusher and prove a clean second flush writes
        // nothing; an unconditional save here would conceal the duty under test.
        let completeWrites!: () => void
        const writesCompleted = new Promise<void>((resolve) => { completeWrites = resolve })
        let writes = 0
        const logInfo = logger.info
        logger.info = (name: string, detail: unknown) => {
            logInfo(name, detail)
            if (name === "Saved session state to disk" && ++writes === 2) completeWrites()
        }
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 1_000_000, output: 32_000 })),
            new Map([[current.sessionId, current]]),
            logger,
            cfg,
        )
        const identity = { providerId: "provider-a", modelId: "model-a", apiModelId: "exact-model-a" }
        await observeTestReadingRequest(current, "a1", identity)
        current.accumulationCounter = 149_999
        current.accumulationAnchor = 1
        const first = messages("provider-a", "model-a", 950_000)
        await handler({}, { messages: first })
        assert.equal(current.persistPending, true, "first bound usage marked actual state dirty")
        await flushPendingPersistence(current, logger, first)
        assert.equal(writes, 1)
        await flushPendingPersistence(current, logger, first)
        assert.equal(writes, 1, "clean flush cannot manufacture the second write")
        assert.equal(current.ordinaryReadingIdentity.apiModelId, identity.apiModelId)
        assert.equal(current.accumulationCounter, 0)
        assert.equal(current.accumulationAnchor, undefined)
        assert.equal(current.contextAwareness.managementPhaseActive, false)
        assert.equal(current.assessmentCheckpointActive, false)
        assert.equal(current.checkpointEpoch, 0)
        const epoch = current.ordinaryCounterEpoch

        const next = messages("provider-a", "model-a", 960_000)
        next[1].info.id = "a2"
        next[1].info.time.created = 4
        await observeTestReadingRequest(current, "a2", identity)
        await handler({}, { messages: next })
        assert.equal(current.ordinaryCounterEpoch, epoch)
        assert.equal(current.persistPending, true, "new reading in the SAME epoch marks state dirty")
        await flushPendingPersistence(current, logger, next)
        await writesCompleted
        // v7: `loadSessionState` decodes against raw messages and returns an envelope whose
        // non-output metadata lives on `.session`. Same assertion, new access path.
        assert.equal(
            (
                (await loadSessionState(current.sessionId, logger, next))?.session as {
                    acceptedReadingBinding?: { reading: { messageId: string } }
                } | undefined
            )?.acceptedReadingBinding?.reading.messageId,
            "a2",
        )
        assert.equal(current.contextAwareness.managementPhaseActive, false)
    })

    it("overflow-only legacy baseline retention never restores its unverified accumulation", async () => {
        const current = state("optimize")
        const cfg = config("optimize")
        cfg.contextAwareness.enabled = false
        current.contextAwareness.postManagementBaseline = {
            active: true, baselineCount: 40_000, baselineUsagePct: 4,
            anchorMessageId: "a1", anchorCreatedAt: 2, overflowReasoningCarry: 17,
        }
        current.accumulationCounter = 149_999
        current.accumulationAnchor = 1
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 1_000_000, output: 32_000 })),
            new Map([[current.sessionId, current]]),
            captureLogger(),
            cfg,
        )
        await handler({}, { messages: messages("provider-a", "model-a", 80_000) })
        assert.equal(current.ordinaryReadingIdentity.apiModelId, null, "old-host/catalog is not forward evidence")
        assert.equal(current.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(current.accumulationCounter, 0)
        assert.equal(current.accumulationAnchor, undefined)
        assert.equal(current.accumulationAnchorNeedsReset, true)
        assert.equal(current.contextAwareness.managementPhaseActive, false)
    })

    it("binds conservative overflow effects when ordinary identity exceeds epoch bounds", async () => {
        const overBoundProvider = "p".repeat(513)
        const current = state("optimize")
        current.modelContextLimit = 400_000
        current.contextAwareness.usableCapacity = 400_000
        current.modelLimitsFor = {
            providerId: overBoundProvider,
            modelId: "model-a",
            apiModelId: null,
        }
        const transcript = messages(overBoundProvider, "model-a", 50_000)
        transcript[1].info.providerID = overBoundProvider
        transcript[1].info.modelID = "model-a"
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 400_000, output: 32_000 })),
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
        )

        await handler({}, { messages: transcript })

        assert.equal(current.overflowBoundEffects.fullProjectionRequired, true)
        assert.equal(current.overflowBoundEffects.reading, null)
        assert.deepEqual(current.overflowBoundEffects.counter, {
            providerId: overBoundProvider,
            modelId: "model-a",
            anthropicTokenFactor: undefined,
        })
    })

    it("does not add recurring catalog cost for unresolved same-tuple API metadata", async () => {
        const current = state("optimize")
        current.currentStep = 1
        const initialCalls = { calls: 0 }
        await hydrateCurrentModelLimits(
            clientWith(body({ context: 400_000, output: 32_000 }, { apiModelID: null }), initialCalls),
            current,
            config("optimize"),
            captureLogger(),
            messages(),
        )
        assert.equal(initialCalls.calls, 1)
        assert.equal(current.modelLimitsFor?.apiModelId, null)

        const repeatedCalls = { calls: 0 }
        const laterExactCatalog = clientWith(
            body({ context: 400_000, output: 32_000 }, { apiModelID: "exact-model-a" }),
            repeatedCalls,
        )
        current.currentStep = 2
        assert.equal(
            await hydrateCurrentModelLimits(
                laterExactCatalog,
                current,
                config("optimize"),
                captureLogger(),
                messages(),
            ),
            "current",
        )
        assert.equal(repeatedCalls.calls, 0, "ordinary same-tuple steps avoid another full fetch")

        current.currentStep = 8
        assert.equal(
            await hydrateCurrentModelLimits(
                laterExactCatalog,
                current,
                config("optimize"),
                captureLogger(),
                messages(),
            ),
            "current",
        )
        assert.equal(repeatedCalls.calls, 0, "step count does not create a hidden repair cadence")
        assert.equal(current.modelLimitsFor?.apiModelId, null)
    })

    it("treats an absent input limit as valid and performs no same-tuple steady-state fetch", async () => {
        const current = state("optimize")
        const counter = { calls: 0 }
        const client = clientWith(body({ context: 1_048_576, output: 64_000 }), counter)
        assert.equal(
            await hydrateCurrentModelLimits(client, current, config("optimize"), captureLogger(), messages()),
            "hydrated",
        )
        assert.equal(current.modelInputLimit, undefined)
        assert.equal(
            await hydrateCurrentModelLimits(client, current, config("optimize"), captureLogger(), messages()),
            "current",
        )
        assert.equal(counter.calls, 1)
    })

    it("does not fetch a matching input-limited tuple twice", async () => {
        const current = state()
        const counter = { calls: 0 }
        const client = clientWith(body({ context: 400_000, input: 258_400, output: 128_000 }), counter)
        await hydrateCurrentModelLimits(client, current, config(), captureLogger(), messages())
        await hydrateCurrentModelLimits(client, current, config(), captureLogger(), messages())
        assert.equal(counter.calls, 1)
    })

    it("uses both provider and model dimensions and ignores catalog defaults", async () => {
        const current = state()
        const data = {
            providers: [
                body({ context: 111_000, output: 10_000 }, { providerID: "provider-b" }).providers[0],
                body({ context: 444_000, output: 20_000 }).providers[0],
            ],
            default: { "provider-a": "wrong-model" },
        }
        assert.equal(
            await hydrateCurrentModelLimits(clientWith(data), current, config(), captureLogger(), messages()),
            "hydrated",
        )
        assert.equal(current.modelContextLimit, 444_000)
    })

    it("rejects absent, failed, bodyless, mismatched, and malformed catalog responses without writes", async () => {
        const cases: any[] = [
            {},
            { config: { providers: async () => { throw new Error("offline") } } },
            { config: { providers: async () => ({ error: "nope" }) } },
            clientWith({ providers: [], default: {} }),
            clientWith(body({ context: 400_000, output: 10_000 }, { embeddedModelID: "other" })),
            clientWith(body({ context: 400_000, output: 10_000 }, { embeddedProviderID: "other" })),
            clientWith(body({ context: Number.NaN, output: 10_000 })),
            clientWith(body({ context: Number.POSITIVE_INFINITY, output: 10_000 })),
            clientWith(body({ context: 0, output: 10_000 })),
            clientWith(body({ context: -1, output: 10_000 })),
            clientWith(body({ context: 1, output: 0 })),
            clientWith(body({ context: 400_000, output: Number.NaN })),
            clientWith(body({ context: 400_000, output: -1 })),
            clientWith(body({ context: 400_000, input: -1, output: 10_000 })),
            clientWith(body({ context: 400_000, input: Number.NaN, output: 10_000 })),
            clientWith(body({ context: 400_000, input: Number.POSITIVE_INFINITY, output: 10_000 })),
            clientWith(body({ context: 10_000, output: 0 })),
            clientWith(body({ context: 32_000, output: 0 })),
        ]
        for (const candidate of cases) {
            const current = state()
            const before = structuredClone({
                context: current.modelContextLimit,
                input: current.modelInputLimit,
                usable: current.contextAwareness.usableCapacity,
                tuple: current.modelLimitsFor,
                mode: current.resolvedMode,
            })
            assert.equal(
                await hydrateCurrentModelLimits(candidate, current, config(), captureLogger(), messages(), 20),
                "fallback",
            )
            assert.deepEqual(
                {
                    context: current.modelContextLimit,
                    input: current.modelInputLimit,
                    usable: current.contextAwareness.usableCapacity,
                    tuple: current.modelLimitsFor,
                    mode: current.resolvedMode,
                },
                before,
            )
        }
    })

    it("accepts schema-valid zero input/output boundaries when derived capacity stays positive", async () => {
        const zeroInput = state()
        assert.equal(
            await hydrateCurrentModelLimits(
                clientWith(body({ context: 400_000, input: 0, output: 10_000 })),
                zeroInput,
                config(),
                captureLogger(),
                messages(),
            ),
            "hydrated",
        )
        assert.equal(zeroInput.modelInputLimit, 0)
        assert.equal(zeroInput.contextAwareness.usableCapacity, 390_000)

        const zeroOutput = state()
        assert.equal(
            await hydrateCurrentModelLimits(
                clientWith(body({ context: 500_000, input: 500_000, output: 0 })),
                zeroOutput,
                config(),
                captureLogger(),
                messages(),
            ),
            "hydrated",
        )
        assert.equal(zeroOutput.contextAwareness.usableCapacity, 480_000)
    })

    it("times out a pending request and a late settlement cannot commit", async () => {
        const current = state()
        assert.equal(MODEL_LIMIT_CATALOG_TIMEOUT_MS, 2_000)
        let settle!: (value: any) => void
        const pending = new Promise((resolve) => { settle = resolve })
        const client: any = { config: { providers: () => pending } }
        const before = structuredClone(current)

        const started = Date.now()
        assert.equal(
            await hydrateCurrentModelLimits(client, current, config(), captureLogger(), messages(), 10),
            "fallback",
        )
        assert.ok(Date.now() - started < 250, "test timeout remains bounded")
        assert.deepEqual(current, before, "timeout makes no state write")
        settle({ data: body({ context: 400_000, output: 10_000 }) })
        await new Promise((resolve) => setTimeout(resolve, 0))
        assert.deepEqual(current, before, "late settlement cannot commit any state")
    })

    it("continues the real transform tail after a bounded catalog timeout", async () => {
        const current = state("optimize")
        current.contextAwareness.activated = true
        current.managementStatusDueThisStep = true
        const sessions = new Map([["ses_bootstrap", current]])
        let settle!: (value: any) => void
        const pending = new Promise((resolve) => { settle = resolve })
        const client: any = { config: { providers: () => pending } }
        const transcript = [userMessage("provider-a", "model-a", "u1", 1)]
        const handler = createChatMessageTransformHandler(
            client,
            sessions,
            captureLogger(),
            config("optimize"),
            10,
        )
        const beforeCatalog = catalogState(current)

        const started = Date.now()
        await handler({}, { messages: transcript })
        assert.ok(Date.now() - started < 250)
        // R47: no fixture-side reset of a retired host-tail flag. Require actual
        // producer output; Native per-row/first-sight ordering is independently
        // covered by driver-services-guards' semantic-step and stored-lifetime cases.
        assert.ok(transcript.some((message) => message.parts.some((part: any) =>
            part.type === "text" && part.text.includes("ICM · WORK PHASE"))), "real notice producer completed")
        assert.equal(current.lastUserMessageId, "u1")
        assert.deepEqual(catalogState(current), beforeCatalog)

        const afterTimeout = catalogState(current)
        settle({ data: body({ context: 400_000, output: 10_000 }) })
        await new Promise((resolve) => setTimeout(resolve, 0))
        assert.deepEqual(catalogState(current), afterTimeout, "late catalog result remains inert")
    })

    it("clears a stale input ceiling on an exact successful model switch", async () => {
        const current = state("optimize")
        current.modelContextLimit = 400_000
        current.modelInputLimit = 258_400
        current.contextAwareness.usableCapacity = 238_400
        current.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "old-model",
            apiModelId: null,
        }

        assert.equal(
            await hydrateCurrentModelLimits(
                clientWith(body({ context: 1_048_576, output: 64_000 }, { modelID: "new-model" })),
                current,
                config("optimize"),
                captureLogger(),
                messages("provider-a", "new-model"),
            ),
            "hydrated",
        )
        assert.equal(current.modelInputLimit, undefined)
        assert.deepEqual(current.modelLimitsFor, {
            providerId: "provider-a",
            modelId: "new-model",
            apiModelId: "new-model",
        })
    })

    it("runs existing accounting on the first ordinary resumed transform after hydration", async () => {
        const current = state("optimize")
        await observeTestReadingRequest(current, "a1", {
            providerId: "provider-a", modelId: "model-a", apiModelId: "model-a",
        })
        establishTestOrdinaryEpoch(current, {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: "model-a",
        })
        current.contextAwareness.activated = true
        current.accumulationAnchor = 10_000
        current.accumulationNeedsDerive = true
        const sessions = new Map([["ses_bootstrap", current]])
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 400_000, output: 32_000 })),
            sessions,
            captureLogger(),
            config("optimize"),
        )

        await handler({}, { messages: messages("provider-a", "model-a", 50_000) })
        assert.equal(current.modelContextLimit, 400_000)
        assert.equal(current.contextAwareness.lastTokenCount, 50_000)
        assert.equal(current.accumulationCounter, 40_000)
        assert.equal(current.accumulationNeedsDerive, false)
    })

    it("Native cold boundary is available before actual projection/withholding and raw evidence stays unchanged", async () => {
        // R47: current facts replace the v1 SDK catalog prerequisite. Retire only
        // v1's O-writeback D===P claim: Native D/N/P have distinct qualified bases.
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 49000,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            h.window(50000)
            await h.complete("msg_boundary_large", undefined,
                [tool("call_boundary_read", "overflow burst ".repeat(12000))])
            h.runtime.owner.sessions.clear()
            await h.runtime.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: h.sid })
            const raw = structuredClone(await h.core.domain.bodies(h.sid, undefined, { presented: false }))
            const before = await h.prepare("msg_boundary_floor", 0, { finish: false })
            assert.equal(h.state().modelInputLimit, 50000, "actual cold current facts supplied the boundary")
            assert.equal(before.projection.overTrigger, true)
            assert.equal((await h.floor(before)).floor.accepted, "commit")
            const after = await h.prepare("msg_boundary_floor", 0, { promote: false, finish: false })
            assert.equal(h.state().overflowEventThisStep, true)
            assert.ok((h.state().lastOverflowProjection?.withheldCount ?? 0) >= 1)
            assert.equal(h.state().overflowWithheldCallIds.has("call_boundary_read"), true)
            const part: any = after.event.messages.flatMap((message) => message.content)
                .find((part) => part.type === "tool-result" && part.id === "call_boundary_read")
            assert.equal(part?.result.type, "text")
            assert.match(part.result.value, /ICM withheld this tool output/)
            assert.deepEqual(await h.core.domain.bodies(h.sid, undefined, { presented: false }), raw,
                "actual Core presentation never mutates durable raw evidence")
        } finally { await h.close() }
    })

    it("makes the first switched transform an explicit old-numerator/current-limit trade", async () => {
        const current = state("optimize")
        current.contextAwareness.activated = true
        current.modelContextLimit = 100_000
        current.modelInputLimit = 100_000
        current.contextAwareness.usableCapacity = 80_000
        current.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "old-model",
            apiModelId: null,
        }
        current.resolvedMode = "optimize"
        current.lastUserMessageId = "u-old"
        const enrolled = current.enrolledContextAwareness
        const transcript = [
            userMessage("provider-a", "old-model", "u-old", 1),
            assistantMessage("a-old-tokenizer", 2, 80_000),
            userMessage("provider-a", "new-model", "u-new", 4),
        ]
        const handler = createChatMessageTransformHandler(
            clientWith(
                body(
                    { context: 1_000_000, input: 1_000_000, output: 64_000 },
                    { modelID: "new-model" },
                ),
            ),
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
        )

        await handler({}, { messages: transcript })

        assert.equal(current.contextAwareness.lastTokenCount, 80_000, "numerator is the prior model reading")
        assert.equal(current.modelInputLimit, 1_000_000, "denominator follows the current request")
        assert.equal(current.contextAwareness.lastUsagePct, 8, "mixed pair is explicit and direction-pinned")
        assert.deepEqual(current.modelLimitsFor, {
            providerId: "provider-a",
            modelId: "new-model",
            apiModelId: "new-model",
        })
        assert.equal(current.modelId, "enrollment-model")
        assert.equal(current.enrolledContextAwareness, enrolled)
        assert.equal(current.resolvedMode, "optimize", "explicit enrolled mode remains pinned")
    })

    it("preserves the stale coherent tuple when a switched-model lookup fails", async () => {
        const current = state("optimize")
        current.contextAwareness.activated = true
        current.modelContextLimit = 100_000
        current.modelInputLimit = 100_000
        current.contextAwareness.usableCapacity = 80_000
        current.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "old-model",
            apiModelId: null,
        }
        current.resolvedMode = "optimize"
        current.lastUserMessageId = "u-old"
        const enrolled = current.enrolledContextAwareness
        const before = catalogState(current)
        const transcript = [
            userMessage("provider-a", "old-model", "u-old", 1),
            assistantMessage("a-old-tokenizer", 2, 80_000),
            userMessage("provider-a", "new-model", "u-new", 4),
        ]
        const handler = createChatMessageTransformHandler(
            { config: { providers: async () => { throw new Error("catalog unavailable") } } },
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
        )

        await handler({}, { messages: transcript })

        assert.deepEqual(catalogState(current), before, "failed refresh makes no catalog-derived write")
        assert.equal(current.contextAwareness.lastTokenCount, 80_000)
        assert.equal(current.contextAwareness.lastUsagePct, 80, "old numerator and old denominator remain coherent")
        assert.equal(current.enrolledContextAwareness, enrolled)
    })

    // R47 retires ONE H source-order/old-frontdoor test, not the resolver/kernel
    // assertions above. No replacement import/source-order guard is introduced.
    // Current operational order is exercised by actual A3 phase/notice traces and
    // driver-services-guards' "ordinary new rows spend one semantic step...",
    // "post-floor render cannot rearm real stored-notice lifetimes..." and
    // "original real valuer tuple is committed and adopted..." cases. Those
    // witnesses establish Native ordering, not the deleted v1 pipeline's order.
})

describe("CP-046 accepted system observation preservation", () => {
    it("overwrites provisional limits and tuple only after the existing gates", async () => {
        const current = state("auto")
        current.modelContextLimit = 400_000
        current.modelInputLimit = 258_400
        current.contextAwareness.usableCapacity = 238_400
        current.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: "model-a",
        }
        const sessions = new Map([["ses_bootstrap", current]])
        const handler = createSystemPromptHandler(sessions, captureLogger(), config("auto"), hostSessionClient([]))

        await handler(
            {
                sessionID: "ses_bootstrap",
                model: {
                    id: "model-b",
                    providerID: "provider-b",
                    api: { id: "api-model-b" },
                    limit: { context: 200_000, output: 16_000 },
                },
            },
            { system: ["ordinary system"] },
        )
        assert.equal(current.modelContextLimit, 200_000)
        assert.deepEqual(current.modelLimitsFor, {
            providerId: "provider-b",
            modelId: "model-b",
            apiModelId: "api-model-b",
        })
        assert.equal(current.resolvedMode, "cyclic")
    })

    it("updates request observation only; even a later transform cannot label an old reading from it", async () => {
        const current = state("optimize")
        const messagesForStep = messages("provider-a", "model-a", 50_000)
        const chat = createChatMessageTransformHandler(
            clientWith(body({ context: 400_000, output: 32_000 }, { apiModelID: null })),
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
        )
        await chat({}, { messages: messagesForStep })
        const before = structuredClone({
            epoch: current.ordinaryCounterEpoch,
            reading: current.ordinaryReadingIdentity,
            baseline: current.contextAwareness.postManagementBaseline,
            accumulationCounter: current.accumulationCounter,
            accumulationAnchor: current.accumulationAnchor,
            stats: current.stats,
        })
        assert.equal(parseOrdinaryCounterEpoch(before.epoch)?.modelIdentity, "alias:model-a")

        const system = createSystemPromptHandler(
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
            hostSessionClient([]),
        )
        await system(
            {
                sessionID: "ses_bootstrap",
                model: {
                    id: "model-a",
                    providerID: "provider-a",
                    api: { id: "exact-model-a" },
                    limit: { context: 400_000, output: 32_000 },
                },
            },
            { system: ["ordinary system"] },
        )

        assert.deepEqual(current.modelLimitsFor, {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: "exact-model-a",
        })
        assert.deepEqual(
            {
                epoch: current.ordinaryCounterEpoch,
                reading: current.ordinaryReadingIdentity,
                baseline: current.contextAwareness.postManagementBaseline,
                accumulationCounter: current.accumulationCounter,
                accumulationAnchor: current.accumulationAnchor,
                stats: current.stats,
            },
            before,
        )
        await chat({}, { messages: messagesForStep })
        assert.equal(parseOrdinaryCounterEpoch(current.ordinaryCounterEpoch)?.modelIdentity, "alias:model-a")
    })

    it("preserves the internal-agent veto before all system-path writes", async () => {
        const current = state("optimize")
        current.modelContextLimit = 400_000
        current.contextAwareness.usableCapacity = 368_000
        current.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: "model-a",
        }
        current.resolvedMode = "optimize"
        const before = structuredClone({
            context: current.modelContextLimit,
            capacity: current.contextAwareness.usableCapacity,
            tuple: current.modelLimitsFor,
            mode: current.resolvedMode,
        })
        const handler = createSystemPromptHandler(
            new Map([["ses_bootstrap", current]]),
            captureLogger(),
            config("optimize"),
            hostSessionClient([]),
        )
        await handler(
            {
                sessionID: "ses_bootstrap",
                model: {
                    id: "tiny",
                    providerID: "internal",
                    api: { id: "tiny" },
                    limit: { context: 8_000, output: 0 },
                },
            },
            { system: ["You are a title generator"] },
        )
        assert.deepEqual(
            {
                context: current.modelContextLimit,
                capacity: current.contextAwareness.usableCapacity,
                tuple: current.modelLimitsFor,
                mode: current.resolvedMode,
            },
            before,
        )
    })

    it("preserves small-model truthy-context acceptance and unconditional mode assignment", async () => {
        const small = state("auto")
        const smallHandler = createSystemPromptHandler(
            new Map([["ses_bootstrap", small]]),
            captureLogger(),
            config("auto"),
            hostSessionClient([]),
        )
        await smallHandler(
            {
                sessionID: "ses_bootstrap",
                model: {
                    id: "tiny",
                    providerID: "provider-tiny",
                    api: { id: "tiny-api" },
                    limit: { context: 10_000, output: 0 },
                },
            },
            { system: ["ordinary system"] },
        )
        assert.equal(small.modelContextLimit, 10_000)
        assert.equal(small.contextAwareness.usableCapacity, -22_000)
        assert.deepEqual(small.modelLimitsFor, {
            providerId: "provider-tiny",
            modelId: "tiny",
            apiModelId: "tiny-api",
        })
        assert.equal(small.resolvedMode, "cyclic")

        const absent = state("auto")
        const absentHandler = createSystemPromptHandler(
            new Map([["ses_bootstrap", absent]]),
            captureLogger(),
            config("auto"),
            hostSessionClient([]),
        )
        await absentHandler(
            {
                sessionID: "ses_bootstrap",
                model: { id: "unknown", providerID: "provider", limit: { context: 0, output: 0 } },
            },
            { system: ["ordinary system"] },
        )
        assert.equal(absent.modelContextLimit, undefined)
        assert.equal(absent.modelLimitsFor, null)
        assert.equal(absent.resolvedMode, "auto", "mode assignment stays outside the limit gate")
    })
})

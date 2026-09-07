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
    createChatMessageTransformHandler,
    createSystemPromptHandler,
    hydrateCurrentModelLimits,
    MODEL_LIMIT_CATALOG_TIMEOUT_MS,
} from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"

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
    await rm(TEST_XDG, { recursive: true, force: true })
})

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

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
            hardFloor: { enabled: true, retentionPct: 0.5 },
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
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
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
    options: { providerID?: string; modelID?: string; embeddedProviderID?: string; embeddedModelID?: string } = {},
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
        assert.deepEqual(current.modelLimitsFor, { providerId: "provider-a", modelId: "model-a" })
        assert.equal(current.resolvedMode, "optimize")
        assert.equal(current.modelId, "enrollment-model", "enrollment identity is immutable")
        assert.equal("modelOutputLimit" in current, false)
        assert.doesNotMatch(JSON.stringify(logger.entries), /must-not-escape/)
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
        assert.equal(current.managementStatusDueThisStep, false, "post-injection tail completed")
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
        current.modelLimitsFor = { providerId: "provider-a", modelId: "old-model" }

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
        assert.deepEqual(current.modelLimitsFor, { providerId: "provider-a", modelId: "new-model" })
    })

    it("runs existing accounting on the first ordinary resumed transform after hydration", async () => {
        const current = state("optimize")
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

    it("hydrates the first-resume boundary before overflow projection and withholding", async () => {
        const current = state("optimize")
        current.contextAwareness.activated = true
        current.lastUserMessageId = "u-old"
        const sessions = new Map([["ses_bootstrap", current]])
        const cfg = config("optimize")
        cfg.contextAwareness.stepProtection = 0
        const readPart = readToolPart("call-read", "overflow burst ".repeat(12_000))
        const transcript = [
            userMessage("provider-a", "model-a", "u-old", 1),
            assistantMessage("a-tool", 2, undefined, [readPart]),
            assistantMessage("a-anchor", 3, 49_000),
            userMessage("provider-a", "model-a", "u-current", 5),
        ]
        const handler = createChatMessageTransformHandler(
            clientWith(body({ context: 50_000, input: 50_000, output: 0 })),
            sessions,
            captureLogger(),
            cfg,
        )

        await handler({}, { messages: transcript })

        assert.equal(current.modelInputLimit, 50_000, "catalog supplied the missing boundary")
        assert.equal(current.contextAwareness.lastTokenCount, current.lastOverflowProjection?.projectedTokens)
        assert.equal(current.overflowEventThisStep, true)
        assert.ok((current.lastOverflowProjection?.withheldCount ?? 0) >= 1)
        assert.equal(current.overflowWithheldCallIds.has("call-read"), true)
        const renderedPart = transcript.find((message) => message.info.id === "a-tool")?.parts.find((part: WithParts["parts"][number]) => part.type === "tool" && part.callID === "call-read")
        assert.ok(renderedPart?.type === "tool" && renderedPart.state.status === "completed")
        assert.match(renderedPart.state.output, /ICM withheld this tool output/)
        assert.equal(readPart.state.output, "overflow burst ".repeat(12_000), "canonical projection does not mutate the caller's raw part")
    })

    it("makes the first switched transform an explicit old-numerator/current-limit trade", async () => {
        const current = state("optimize")
        current.contextAwareness.activated = true
        current.modelContextLimit = 100_000
        current.modelInputLimit = 100_000
        current.contextAwareness.usableCapacity = 80_000
        current.modelLimitsFor = { providerId: "provider-a", modelId: "old-model" }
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
        assert.deepEqual(current.modelLimitsFor, { providerId: "provider-a", modelId: "new-model" })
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
        current.modelLimitsFor = { providerId: "provider-a", modelId: "old-model" }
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

    it("pins the full material transform order around the new prerequisite", () => {
        const source = readFileSync(join(ROOT, "lib", "hooks.ts"), "utf8")
        const start = source.indexOf("export function createChatMessageTransformHandler")
        const end = source.indexOf("const ICM_MESSAGE_ID_TAG_REGEX", start)
        assert.ok(start >= 0 && end > start)
        const handler = source.slice(start, end)
        const stages = [
            "await checkSession(",
            "validateRestoredBaseline(",
            "stripHallucinations(",
            "const preAccountingSnapshot = deriveCurrentCompressionSnapshot(",
            "const preManagementChronology = stepChronology(",
            "state.currentStep = preManagementChronology.total",
            "assignMessageRefs(",
            "observeTerminalAssistant(",
            "state.lastStepHadManagementTool =",
            "await hydrateCurrentModelLimits(",
            "updateContextUsage(",
            "preflightOverflowAccounting(",
            "state.managementPhaseEntryThisStep =",
            "syncToolCache(",
            "buildToolIdList(",
            // Flat-origin cleanup is retired; canonical revision survival is reconciled
            // before accounting, while this position retains only address-cache maintenance.
            "applyQueueOnOverflowPreflight(",
            "const preManagementClassifications = classifyAsyncCallbacks(output.messages)",
            "const preManagementDeliverySteps = hasRegionCandidate",
            "preManagementChronology.stepAtMessage",
            "const renderSnapshot = applyManagement(",
            "const pendingUserWarnings",
            "applyOverflowProtection(",
            "shouldSaveContextSnapshot(",
            "insertManagementContext(",
            "state.managementPhaseActiveLastStep =",
            "state.managementStatusDueThisStep = false",
            "insertMessageIdContext(",
            "await emitUserFacingWarnings(",
            "await slog.saveContext(",
            "void flushPendingPersistence(",
        ]
        let previous = -1
        for (const stage of stages) {
            const index = handler.indexOf(stage, previous + 1)
            assert.ok(index > previous, `missing or reordered transform stage: ${stage}`)
            previous = index
        }
        assert.equal(
            handler.match(/\bstepChronology\(/g)?.length,
            1,
            "the transform derives one shared pre-management chronology",
        )
        assert.equal(
            handler.match(/\bcountSteps\(/g)?.length ?? 0,
            0,
            "the transform does not repeat the chronology walk through countSteps",
        )
    })
})

describe("CP-046 accepted system observation preservation", () => {
    it("overwrites provisional limits and tuple only after the existing gates", async () => {
        const current = state("auto")
        current.modelContextLimit = 400_000
        current.modelInputLimit = 258_400
        current.contextAwareness.usableCapacity = 238_400
        current.modelLimitsFor = { providerId: "provider-a", modelId: "model-a" }
        const sessions = new Map([["ses_bootstrap", current]])
        const handler = createSystemPromptHandler(sessions, captureLogger(), config("auto"), hostSessionClient([]))

        await handler(
            {
                sessionID: "ses_bootstrap",
                model: {
                    id: "model-b",
                    providerID: "provider-b",
                    limit: { context: 200_000, output: 16_000 },
                },
            },
            { system: ["ordinary system"] },
        )
        assert.equal(current.modelContextLimit, 200_000)
        assert.deepEqual(current.modelLimitsFor, { providerId: "provider-b", modelId: "model-b" })
        assert.equal(current.resolvedMode, "cyclic")
    })

    it("preserves the internal-agent veto before all system-path writes", async () => {
        const current = state("optimize")
        current.modelContextLimit = 400_000
        current.contextAwareness.usableCapacity = 368_000
        current.modelLimitsFor = { providerId: "provider-a", modelId: "model-a" }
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
                    limit: { context: 10_000, output: 0 },
                },
            },
            { system: ["ordinary system"] },
        )
        assert.equal(small.modelContextLimit, 10_000)
        assert.equal(small.contextAwareness.usableCapacity, -22_000)
        assert.deepEqual(small.modelLimitsFor, { providerId: "provider-tiny", modelId: "tiny" })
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

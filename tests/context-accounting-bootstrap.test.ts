import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createChatMessageTransformHandler,
    createSystemPromptHandler,
    hydrateCurrentModelLimits,
} from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"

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
            clientWith(body({ context: 400_000, output: -1 })),
            clientWith(body({ context: 400_000, input: Number.POSITIVE_INFINITY, output: 10_000 })),
            clientWith(body({ context: 10_000, output: 0 })),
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

    it("times out a pending request and a late settlement cannot commit", async () => {
        const current = state()
        let settle!: (value: any) => void
        const pending = new Promise((resolve) => { settle = resolve })
        const client: any = { config: { providers: () => pending } }

        const started = Date.now()
        assert.equal(
            await hydrateCurrentModelLimits(client, current, config(), captureLogger(), messages(), 10),
            "fallback",
        )
        assert.ok(Date.now() - started < 250, "test timeout remains bounded")
        settle({ data: body({ context: 400_000, output: 10_000 }) })
        await new Promise((resolve) => setTimeout(resolve, 0))
        assert.equal(current.modelContextLimit, undefined)
        assert.equal(current.modelLimitsFor, null)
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
})

describe("CP-046 accepted system observation preservation", () => {
    it("overwrites provisional limits and tuple only after the existing gates", async () => {
        const current = state("auto")
        current.modelContextLimit = 400_000
        current.modelInputLimit = 258_400
        current.contextAwareness.usableCapacity = 238_400
        current.modelLimitsFor = { providerId: "provider-a", modelId: "model-a" }
        const sessions = new Map([["ses_bootstrap", current]])
        const handler = createSystemPromptHandler(sessions, captureLogger(), config("auto"))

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

import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import type { WithParts } from "../lib/state/types.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { createKernelStepFixture, fixtureRequestContext } from "./kernel-step-fixture"
import { checkSession, createSessionState } from "../lib/state/state.js"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture.js"
import { loadSessionState, saveSessionState } from "../lib/state/persistence.js"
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

/** Kernel-step fixture with the serving model's limits installed as current facts before each
 * step. v2 supplies them from Core (host/v2/accounting-facts.ts; host-v2-accounting "T-ACC
 * capacity", host-v2-floor "Core supplied ... facts are consumed"). v1's provider-catalog
 * resolver that used to install them here was v1-host only and is retired with the hooks.ts
 * catalog block (necessity R1). The usable capacity is pinned v1's own computeUsableCapacity,
 * so these kernel cases keep the figures they were written against. A null limit leaves limits
 * the case preset, as v1's resolver did for a tuple whose limits were already current. */
async function kernelStep(limit: { context: number; input?: number; output: number } | null,
    sessions: Map<string, any>, logger: any, cfg: any) {
    const kernel = createKernelStepFixture({}, sessions, logger, cfg)
    const v1 = limit ? await pinnedV1(["lib/hooks.ts"]) : undefined
    return async (input: unknown, output: { messages: WithParts[] }) => {
        const state = sessions.get(output.messages[0]?.info.sessionID) ?? sessions.values().next().value
        assert.ok(state, "kernel step has its explicit session input")
        state.requestContext = fixtureRequestContext(input)
        if (limit) {
            const user: any = [...output.messages].reverse().find((message) => message.info.role === "user")
            const { providerID, modelID } = user.info.model
            state.modelContextLimit = limit.context
            state.modelInputLimit = limit.input
            state.contextAwareness.usableCapacity = v1!.computeUsableCapacity({ limit }, cfg.compactionReserved)
            state.modelLimitsFor = { providerId: providerID, modelId: modelID, apiModelId: modelID }
        }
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

// Retired with v1's provider-catalog resolver (hooks.ts catalog block, necessity R1): the
// resolver's own cases (14):
//   - hydrates the exact tuple from the fields envelope and resolves auto before accounting
//   - resolves all current aliases exactly and keeps API-equal aliases in one epoch
//   - keeps valid limits live when API metadata is absent or malformed
//   - does not add recurring catalog cost for unresolved same-tuple API metadata
//   - treats an absent input limit as valid and performs no same-tuple steady-state fetch
//   - does not fetch a matching input-limited tuple twice
//   - uses both provider and model dimensions and ignores catalog defaults
//   - rejects absent, failed, bodyless, mismatched, and malformed catalog responses without writes
//   - accepts schema-valid zero input/output boundaries when derived capacity stays positive
//   - times out a pending request and a late settlement cannot commit
//   - continues the real transform tail after a bounded catalog timeout
//   - clears a stale input ceiling on an exact successful model switch
//   - runs existing accounting on the first ordinary resumed transform after hydration
//   - preserves the stale coherent tuple when a switched-model lookup fails
// v2 takes limits from Core's current facts, not a catalog fetch: host-v2-accounting "T-ACC
// capacity" cases, host-v2-driver "M2b early facts", host-v2-floor "Core supplied ... facts".
describe("CP-046 kernel accounting over current-facts limits", () => {
    it("retains accepted identity through an actual compaction/no-reading transform and then moves A1 to A2", async () => {
        const current = state("optimize")
        const cfg = config("optimize")
        const logger = captureLogger()
        const handler = await kernelStep(
            { context: 1_000_000, output: 32_000 },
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

    it("overflow-only mode accepts and persists forward-bound readings without ordinary phase decisions", { timeout: 5_000 }, async () => {
        const current = state("optimize")
        const cfg = config("optimize")
        cfg.contextAwareness.enabled = false
        const logger = captureLogger()
        // R47 retires the host fire-and-forget tail, NOT same-epoch dirty marking. v1's
        // conditional sidecar flusher (`flushPendingPersistence`) was removed from the 3.x line;
        // v2 clears the mark only when Core accepts the policy event (`host/v2/policy-event.ts`).
        // So this case clears the mark between steps as that acceptance would, and the second
        // step must mark the state dirty AGAIN; the persisted shape is read through the real
        // writer the flusher wrapped (`saveSessionState`).
        const handler = await kernelStep(
            { context: 1_000_000, output: 32_000 },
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
        current.persistPending = false // as an accepted policy commit clears it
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
        assert.equal(await saveSessionState(current, logger, next), true)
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
        const handler = await kernelStep(
            { context: 1_000_000, output: 32_000 },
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
        const handler = await kernelStep(
            null,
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
        const handler = await kernelStep(
            { context: 1_000_000, input: 1_000_000, output: 64_000 },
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

    // R47 retires ONE H source-order/old-frontdoor test, not the resolver/kernel
    // assertions above. No replacement import/source-order guard is introduced.
    // Current operational order is exercised by actual A3 phase/notice traces and
    // driver-services-guards' "ordinary new rows spend one semantic step...",
    // "post-floor render cannot rearm real stored-notice lifetimes..." and
    // "original real valuer tuple is committed and adopted..." cases. Those
    // witnesses establish Native ordering, not the deleted v1 pipeline's order.
})

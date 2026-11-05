/**
 * R41 Phase A - the explicit accumulation-zeroing producer.
 *
 * `state.accumulationZeroing` is a plain, frozen, process-only serial edge written by the code that
 * zeroes v1's accumulation counter. These tests pin WHERE it is written and, as much, where it is
 * not: every source event records once, a zeroing at counter 0 still records, and nothing that only
 * looks like a zeroing does - the settlement half run on a projected or refused candidate, an
 * ordinary phase exit, a cancel or a manual init. Real producers are driven wherever a fixture
 * exists; each negative case sits beside a positive case that is confusable with it.
 */
import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { deepCloneConfig, defaultConfig, ensureEnrolledContextAwarenessPolicy } from "../lib/config"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { setContextCount } from "../lib/state/context-count"
import { createSessionState } from "../lib/state/state"
import { recordAccumulationZeroing, recordPhaseZeroings } from "../lib/state/accumulation-zeroing"
import {
    cancelUnappliedReset,
    closeEmptyCompactPhase,
    closeOrdinaryManagementPhase,
    completeAppliedReset,
    exitManagementPhase,
    settleAppliedReset,
    stayOpenManagementPhase,
} from "../lib/state/phase-lifecycle"
import {
    applyContextUsageTransition,
    enterCapacityPhaseOnFigure,
    updateContextUsage,
} from "../lib/hooks"
import { computeReconciliation } from "../lib/messages/sync"
import { reconcileIcmV2Phases } from "../lib/host/v2/phases"
import { projectOverflow, enterOverflowPhase } from "../lib/messages/overflow-protection"
import { insertManagementContext } from "../lib/messages/inject"
import { handleSweepCommand } from "../lib/commands/sweep"
import { handleInitManagement } from "../lib/commands/init-management"
import { createExecuteTool, projectPostInstallState } from "../lib/tools/execute"
import {
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    stageOperation,
    valueQueueApplication,
} from "../lib/state/staged-queue"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch"
import { __setPhysicalWriteForTests, snapshotPersistedSessionState } from "../lib/state/persistence"
import type { PreApplyEvidenceCapture } from "../lib/state/reset-eligibility"
import type { SessionState, WithParts } from "../lib/state/types"
import {
    A,
    B,
    accept,
    assistantMessage,
    config as fixtureConfig,
    liveState,
    makeLogger,
    newSessionId,
    observe,
    relationOf,
    toolPart,
    userMessage,
} from "./cp068-fixture.js"
import {
    createTestSessionState,
    establishTestAcceptedReading,
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
    TEST_ORDINARY_CURRENCY,
    TEST_ORDINARY_READING,
} from "./ordinary-epoch-fixture.js"
import { hostSessionClient } from "./host-session-fixture.js"

after(() => __setPhysicalWriteForTests(null))

const quiet: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}
const fact = (state: SessionState) => state.accumulationZeroing
const zeroing = (serial: number, cause: string) => ({ serial, cause })

describe("R41 Phase A - the zeroing fact", () => {
    it("is absent until the first event, then a frozen serial edge that is replaced, never mutated", () => {
        const state = createSessionState()
        assert.equal(fact(state), undefined)
        recordAccumulationZeroing(state, "capacity-entry")
        const first = fact(state)
        assert.deepEqual(first, zeroing(1, "capacity-entry"))
        assert.ok(Object.isFrozen(first))
        recordAccumulationZeroing(state, "checkpoint-fire")
        assert.deepEqual(fact(state), zeroing(2, "checkpoint-fire"))
        assert.deepEqual(first, zeroing(1, "capacity-entry"), "the earlier fact was replaced")
    })

    it("records one phase step's events in v1 order, so several coalesce to the last; none record nothing", () => {
        const state = createSessionState()
        const none = { resetsAccumulation: false, checkpointFired: false, capacityEntered: false }
        recordPhaseZeroings(state, none)
        assert.equal(fact(state), undefined)
        recordPhaseZeroings(state, { ...none, resetsAccumulation: true, capacityEntered: true })
        assert.deepEqual(fact(state), zeroing(2, "capacity-entry"))
        recordPhaseZeroings(state, none)
        assert.deepEqual(fact(state), zeroing(2, "capacity-entry"), "an empty step keeps the event")
    })
})

describe("R41 Phase A - reset settlement records on live state only", () => {
    const resetting = (): SessionState => {
        const state = createTestSessionState()
        state.sessionId = "ses_zero_reset"
        state.resetActive = true
        state.phaseHadManagementTool = true
        state.contextAwareness.managementPhaseActive = true
        state.accumulationCounter = 0
        return state
    }

    it("completeAppliedReset records one reset-settlement at counter 0; the settlement on a clone records none", () => {
        const state = resetting()
        const clone: SessionState = { ...state }
        settleAppliedReset(clone, 1)
        assert.equal(clone.resetCount, 1, "premise: the clone really settled")
        assert.equal(fact(clone), undefined)
        assert.equal(fact(state), undefined)
        assert.equal(state.accumulationCounter, 0, "premise: there is no counter to decrease")
        completeAppliedReset(state, 1)
        assert.deepEqual(fact(state), zeroing(1, "reset-settlement"))
        const saved = JSON.stringify(snapshotPersistedSessionState(state))
        assert.ok(saved.includes('"resetCount":1'), "premise: the snapshot names persisted fields")
        assert.equal(saved.includes("accumulationZeroing"), false, "process-only: never saved")
    })

    it("closeEmptyCompactPhase records for an applied reset, not for a cancelled or ordinary close", () => {
        const applied = resetting()
        closeEmptyCompactPhase(applied)
        assert.equal(applied.resetCount, 1, "premise: the applied reset settled")
        assert.deepEqual(fact(applied), zeroing(1, "reset-settlement"))

        const cancelled = resetting()
        cancelled.phaseHadManagementTool = false
        closeEmptyCompactPhase(cancelled)
        assert.equal(cancelled.resetCount, 0, "premise: nothing settled")
        assert.equal(fact(cancelled), undefined)

        const ordinary = resetting()
        ordinary.resetActive = false
        closeEmptyCompactPhase(ordinary)
        assert.equal(fact(ordinary), undefined)
    })

    it("an ordinary exit, a cancel and an unwound exit leave a pending fact identical", () => {
        const exits: Array<[string, (state: SessionState) => unknown]> = [
            ["exitManagementPhase", exitManagementPhase],
            ["closeOrdinaryManagementPhase", closeOrdinaryManagementPhase],
            ["cancelUnappliedReset", cancelUnappliedReset],
            ["stayOpenManagementPhase", stayOpenManagementPhase],
        ]
        for (const [name, exit] of exits) {
            const state = resetting()
            const pending = Object.freeze({ serial: 4, cause: "checkpoint-fire" as const })
            state.accumulationZeroing = pending
            exit(state)
            assert.equal(fact(state), pending, name)
        }
        const state = resetting()
        state.accumulationZeroing = Object.freeze({ serial: 4, cause: "checkpoint-fire" as const })
        completeAppliedReset(state, 1)
        assert.deepEqual(
            fact(state),
            zeroing(5, "reset-settlement"),
            "control: a settlement replaces it",
        )
    })

    // Site (b) through the real injection path, as tests/reset-completion.test.ts drives it.
    const exiting = (tier: number, over: Partial<SessionState> = {}): SessionState => {
        const state = createTestSessionState()
        state.sessionId = "ses_zero_exit"
        state.agentName = "test-agent"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 100_000
        state.contextAwareness.lastUsagePct = 10
        state.resolvedMode = "optimize"
        state.phaseReason = "in-session-reset"
        state.resetActive = true
        state.allPromoted = true
        state.phaseHadManagementTool = true
        state.cooldownPending = true
        state.lastExitTier = tier as SessionState["lastExitTier"]
        return Object.assign(state, over)
    }
    const exitConfig: any = {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
        },
        tools: { settings: { protectedTools: [] }, prune: {}, distill: {}, compress: {} },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
    const closeMessage = (): any[] => [
        {
            info: {
                id: "u-close",
                sessionID: "ses_zero_exit",
                role: "user",
                time: { created: Date.now() },
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-opus-5" },
            },
            parts: [{ type: "text", text: "turn", id: "u-close_p", messageID: "u-close" }],
        },
    ]

    it("the cooldown exit of an applied reset records once at every tier; a cancel and an ordinary exit do not", () => {
        for (const tier of [0, 2, 3]) {
            const state = exiting(tier)
            insertManagementContext(state, exitConfig, quiet, closeMessage())
            assert.equal(state.resetCount, 1, `premise (tier ${tier}): the reset settled`)
            assert.deepEqual(fact(state), zeroing(1, "reset-settlement"), `tier ${tier}`)
        }
        const pending = Object.freeze({ serial: 9, cause: "capacity-entry" as const })
        const cancelled = exiting(2, {
            phaseHadManagementTool: false,
            accumulationZeroing: pending,
        })
        insertManagementContext(cancelled, exitConfig, quiet, closeMessage())
        assert.equal(cancelled.contextAwareness.managementPhaseActive, false, "premise: it closed")
        assert.equal(cancelled.resetCount, 0, "premise: cancelled, not settled")
        assert.equal(fact(cancelled), pending)

        const ordinary = exiting(0, { resetActive: false, accumulationZeroing: pending })
        insertManagementContext(ordinary, exitConfig, quiet, closeMessage())
        assert.equal(ordinary.contextAwareness.managementPhaseActive, false, "premise: it closed")
        assert.equal(fact(ordinary), pending)
    })

    it("a manual init enters a phase without zeroing, so a pending fact stays identical", async () => {
        const state: any = createTestSessionState()
        state.sessionId = "ses_zero_init"
        state.agentName = "test-agent"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 968_000
        state.contextAwareness.lastTokenCount = 500_000
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.resolvedMode = "compact"
        state.requestContext = { requestOnly: "refuse" }
        const cfg: any = deepCloneConfig(defaultConfig)
        cfg.contextAwareness.mode = "compact"
        const pending = Object.freeze({ serial: 3, cause: "checkpoint-fire" as const })
        state.accumulationZeroing = pending
        __setPhysicalWriteForTests(async () => {})
        try {
            const result = await handleInitManagement({
                state,
                config: cfg,
                logger: quiet,
                sessionId: state.sessionId,
                messages: [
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
                ],
                invoker: { kind: "tool-call", messageId: "a", partId: "p", callId: "call-init" },
            } as any)
            assert.equal(result.success, true, result.message)
            assert.equal(state.contextAwareness.managementPhaseActive, true, "premise: it entered")
            assert.equal(fact(state), pending)
        } finally {
            __setPhysicalWriteForTests(null)
        }
    })
})

// The explicit path, as tests/execute-persist-ordering.test.ts builds it: a queue of two staged
// operations over a 25% session, and a reset that completes at the apply.
describe("R41 Phase A - the explicit execute: candidate and refusal record nothing, install records once", () => {
    const resetEvidence = (): PreApplyEvidenceCapture => ({
        wasResetActive: true,
        phaseReason: "in-session-reset",
        preApplyThresholdPct: 25,
        managementPhaseThreshold: 90,
        applyPath: "explicit",
    })
    const config = (): any => ({
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: { enabled: true, stepProtection: 0 },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    })
    const output = (callID: string): any => ({
        type: "tool",
        callID,
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: `${callID}.txt` },
            output: "OUTPUT ".repeat(60),
        },
    })
    const transcript = (): any[] => [
        {
            info: { id: "u1", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "do it" }],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [output("c1"), output("c2"), { type: "step-finish", id: "sf1" }],
        },
    ]
    const resetSession = (sessionId: string): SessionState => {
        const state = createTestSessionState()
        state.sessionId = sessionId
        state.modelContextLimit = 200_000
        state.contextAwareness.lastTokenCount = 50_000
        state.contextAwareness.lastUsagePct = 25
        state.contextAwareness.managementPhaseActive = true
        state.resetActive = true
        state.allPromoted = true
        state.phaseReason = "in-session-reset"
        stageOperation(state, {
            tool: "prune",
            callIDs: ["c1"],
            plannedDelta: 400,
            origins: new Map(),
        } as any)
        stageOperation(state, {
            tool: "extract-distill",
            callID: "c2",
            replacementText: "distilled",
            originalTokens: 500,
            replacementTokens: 20,
            plannedDelta: 480,
            origins: new Map(),
        } as any)
        return state
    }
    const tool = (state: SessionState, raw: any[]) => {
        const reading = raw.find((message) => message.info.id === "a1")
        reading.info.tokens.input =
            state.contextAwareness.lastTokenCount! - reading.info.tokens.output
        establishTestAcceptedReading(state, reading)
        return createExecuteTool({
            client: {
                session: { messages: async () => ({ data: raw }), prompt: async () => {} },
                tui: { showToast: async () => {} },
            },
            config: config(),
            workingDirectory: "",
            logger: quiet,
            getState: () => state,
        } as any) as any
    }

    it("the projected candidate settles the reset yet records nothing, and building it leaves live state alone", () => {
        const live = resetSession("ses_zero_candidate")
        const raw = transcript()
        const prepared = prepareDegradedCommitCandidate(
            live,
            prepareStagedQueue(live, raw, quiet),
            null,
        )
        const projected = projectPostInstallState(
            live,
            prepared,
            null,
            1,
            resetEvidence(),
            config(),
            raw,
            valueQueueApplication(prepared, null),
        )
        assert.equal(projected.resetCount, 1, "premise: the candidate carries the settlement")
        assert.equal(fact(projected), undefined)
        assert.equal(fact(live), undefined)
        assert.equal(live.resetCount, 0)
    })

    it("a refused write installs nothing and records nothing; an accepted write records one settlement", async () => {
        const refused = resetSession("ses_zero_refused")
        __setPhysicalWriteForTests(async () => {
            throw new Error("physical write failed")
        })
        try {
            await assert.rejects(
                tool(refused, transcript()).execute(
                    {},
                    { sessionID: "ses_zero_refused", messageID: "a1" },
                ),
                /Failed to persist the management queue candidate/,
            )
        } finally {
            __setPhysicalWriteForTests(null)
        }
        assert.equal(refused.resetActive, true, "premise: the reset is still active")
        assert.equal(refused.resetCount, 0)
        assert.equal(fact(refused), undefined)

        const accepted = resetSession("ses_zero_accepted")
        __setPhysicalWriteForTests(async () => {})
        try {
            await tool(accepted, transcript()).execute(
                {},
                { sessionID: "ses_zero_accepted", messageID: "a1" },
            )
        } finally {
            __setPhysicalWriteForTests(null)
        }
        assert.equal(accepted.resetCount, 1, "premise: the live install completed the reset")
        assert.deepEqual(fact(accepted), zeroing(1, "reset-settlement"))
    })
})

describe("R41 Phase A - v1 accounting records its zeroings from their source events", () => {
    interface Lineup {
        sid: string
        state: SessionState
        logger: any
        msgs: WithParts[]
        step(count: number, model?: typeof A): Promise<string>
    }
    const lineup = (tag: string): Lineup => {
        const sid = newSessionId(tag)
        const lined: Lineup = {
            sid,
            state: liveState(sid),
            logger: makeLogger(),
            msgs: [],
            async step(count, model = A) {
                const n = lined.msgs.length / 2 + 1
                const id = `a${n}`
                lined.msgs.push(
                    userMessage(sid, `u${n}`, n * 100),
                    assistantMessage(sid, id, n * 100 + 50, {
                        tokens: count,
                        model,
                        tools: [toolPart(`c-${id}`)],
                    }),
                )
                await observe(lined.state, id, model)
                accept(lined.state, lined.logger, [...lined.msgs])
                return id
            },
        }
        return lined
    }

    it("establishing the currency is an event at counter 0; a same-currency step records none; a checkpoint fire does", async () => {
        const p = lineup("zero-cp")
        await p.step(100_003)
        assert.equal(p.state.accumulationCounter, 0, "premise: nothing to decrease")
        assert.deepEqual(fact(p.state), zeroing(1, "currency-transition"))
        await p.step(120_011)
        assert.equal(p.state.accumulationCounter, 20_008, "premise: the step counted")
        assert.deepEqual(fact(p.state), zeroing(1, "currency-transition"))
        await p.step(260_029) // 20,008 + 140,018 passes the 150,000 interval
        assert.equal(p.state.assessmentCheckpointActive, true, "premise: the checkpoint fired")
        assert.deepEqual(fact(p.state), zeroing(2, "checkpoint-fire"))
        const kept = fact(p.state)
        await p.step(261_000)
        assert.equal(p.state.accumulationCounter, 971, "premise: counting resumed from the zeroing")
        assert.equal(fact(p.state), kept, "the open checkpoint's later steps record nothing")
    })

    it("an ordinary capacity entry records; two events of one step coalesce to the last", async () => {
        const entered = lineup("zero-cap")
        await entered.step(100_003)
        await entered.step(120_011)
        await entered.step(910_037)
        assert.equal(entered.state.phaseReason, "capacity-threshold", "premise: capacity entered")
        assert.deepEqual(fact(entered.state), zeroing(2, "capacity-entry"))

        const both = lineup("zero-both")
        await both.step(910_037) // the establishing zeroing, then capacity entry, in one step
        assert.equal(both.state.phaseReason, "capacity-threshold", "premise: capacity entered")
        assert.deepEqual(fact(both.state), zeroing(2, "capacity-entry"), "currency, then capacity")
    })

    it("a true currency transition zeroes a live counter and records", async () => {
        const p = lineup("zero-xition")
        await p.step(100_003)
        await p.step(120_011)
        const before = fact(p.state)
        const id = `a${p.msgs.length / 2 + 1}`
        p.msgs.push(
            userMessage(p.sid, "u-b", 900),
            assistantMessage(p.sid, id, 950, {
                tokens: 90_000,
                model: B,
                tools: [toolPart("c-b")],
            }),
        )
        await observe(p.state, id, B)
        assert.equal(relationOf(p.state, [...p.msgs])?.relation, "transition", "premise")
        accept(p.state, p.logger, [...p.msgs])
        assert.equal(p.state.accumulationCounter, 0, "premise: a counter of 20,008 was zeroed")
        assert.deepEqual(fact(p.state), zeroing((before?.serial ?? 0) + 1, "currency-transition"))
    })

    it("cold establishment preserves resume work without announcing a zero; a later real transition still records", async () => {
        const p = lineup("cold-zeroing")
        p.state.accumulationAnchor = 9000
        p.state.accumulationNeedsDerive = true
        p.msgs.push(assistantMessage(p.sid, "cold-reading", 100, { tokens: 10000, model: A }))
        await observe(p.state, "cold-reading", A)
        updateContextUsage(p.state, fixtureConfig, p.logger, p.msgs, new Set(), false, {
            selected: { message: p.msgs.at(-1)!, info: p.msgs.at(-1)!.info }, resumeUnestablished: true })
        assert.equal(p.state.accumulationCounter, 1000)
        assert.equal(p.state.accumulationNeedsDerive, false)
        assert.equal(fact(p.state), undefined, "establishment did not zero this resumed counter")
        p.msgs.push(assistantMessage(p.sid, "new-currency", 200, { tokens: 11000, model: B }))
        await observe(p.state, "new-currency", B)
        accept(p.state, p.logger, p.msgs)
        assert.equal(p.state.accumulationCounter, 0)
        assert.deepEqual(fact(p.state), zeroing(1, "currency-transition"))
    })

    it("awareness off still records the currency zeroing, once", async () => {
        const off: any = {
            ...fixtureConfig,
            contextAwareness: { ...fixtureConfig.contextAwareness, enabled: false },
        }
        const p = lineup("zero-off")
        p.msgs.push(
            userMessage(p.sid, "u1", 100),
            assistantMessage(p.sid, "a1", 150, { tokens: 50_000, tools: [toolPart("c-a1")] }),
        )
        await observe(p.state, "a1")
        updateContextUsage(p.state, off, p.logger, [...p.msgs], new Set(), false)
        assert.deepEqual(fact(p.state), zeroing(1, "currency-transition"))
        assert.equal(p.state.accumulationAnchorNeedsReset, true, "premise: the off path zeroed")
        await observe(p.state, "a1")
        updateContextUsage(p.state, off, p.logger, [...p.msgs], new Set(), false)
        assert.deepEqual(fact(p.state), zeroing(1, "currency-transition"), "a same-currency pass")
    })

    it("the applier records exactly the typed events it is told of; a bare call records none", () => {
        const cfg: any = {
            contextAwareness: {
                enabled: true,
                mode: "optimize",
                modeAutoThreshold: 400_000,
                thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
                accumulationInterval: { cyclic: 0, optimize: 150_000 },
                assessmentStepLimit: 3,
                sunsetSteps: 6,
            },
        }
        const prepared = (): any => {
            const state: any = createTestSessionState()
            state.agentName = "test-agent"
            state.modelContextLimit = 1_000_000
            state.contextAwareness.usableCapacity = 1_000_000
            state.contextAwareness.activated = true
            state.resolvedMode = "optimize"
            ensureEnrolledContextAwarenessPolicy(state, cfg.contextAwareness, () => {})
            state.contextAwareness.lastTokenCount = 300_000
            state.accumulationCounter = 149_000
            return state
        }
        const source = prepared()
        const outcome = computeReconciliation({
            state: source,
            config: cfg,
            policy: source.enrolledContextAwareness,
            messages: [
                {
                    info: {
                        id: "a1",
                        role: "assistant",
                        tokens: {
                            input: 459_900,
                            output: 100,
                            cache: { read: 0, write: 0 },
                            reasoning: 0,
                        },
                    },
                    parts: [],
                },
            ] as any,
            compressionOmittedMessageIds: new Set<string>(),
            isNewTurn: false,
            ordinaryCurrency: TEST_ORDINARY_CURRENCY,
        })
        assert.equal(outcome.readingUsable, true, "premise")
        if (!outcome.readingUsable) return
        assert.equal(outcome.diagnostics.checkpointFired, true, "premise: the oracle fired it")
        assert.equal(fact(source), undefined, "premise: the oracle is pure")

        const bare = prepared()
        applyContextUsageTransition(bare, outcome.transition)
        assert.equal(bare.accumulationCounter, 0, "premise: the applier did zero the counter")
        assert.equal(fact(bare), undefined)

        const told = prepared()
        applyContextUsageTransition(told, outcome.transition, {
            resetsAccumulation: false,
            checkpointFired: outcome.diagnostics.checkpointFired,
            capacityEntered: outcome.diagnostics.capacityEntered,
        })
        assert.deepEqual(fact(told), zeroing(1, "checkpoint-fire"))
    })

    it("an overflow entry records its capacity-entry fact in the state it mutates", async () => {
        const p = lineup("zero-ovf")
        await p.step(30_011)
        await p.step(40_019)
        Object.assign(p.state, { modelContextLimit: 50_000, modelInputLimit: 50_000 })
        p.state.contextAwareness.usableCapacity = 50_000
        p.msgs.push(
            userMessage(p.sid, "u-big", 900),
            assistantMessage(p.sid, "big", 950, {
                tokens: null,
                tools: [toolPart("c-big", "read", "overflow output ".repeat(8_000))],
            }),
        )
        const cfg: any = deepCloneConfig(defaultConfig)
        cfg.contextAwareness.overflowProtection = {
            enabled: true,
            safetyMargin: 2_000,
            operationalRoom: 4_000,
            deprioritizeBelowTokens: 100,
            maxWithheldOutputs: 16,
            reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: [],
        }
        // R47 retired the v1 request writer. This producer test needs only the real
        // projection and phase-entry kernel, not withholding or a copied host transform.
        const projection = projectOverflow(p.state, cfg, [...p.msgs], new Set())
        const result = { triggered: projection !== null && projection.projected > projection.triggerThreshold }
        if (result.triggered) enterOverflowPhase(p.state, projection!.projected, p.logger)
        assert.equal(result.triggered, true, "premise: overflow triggered")
        assert.equal(p.state.phaseReason, "overflow", "premise: it entered its phase")
        assert.deepEqual(fact(p.state), zeroing(2, "capacity-entry"))
    })
})

describe("R41 Phase A - the v2 forwarder records each source event of its call once", () => {
    const harness = (sessionID = "ses_zero_v2") => {
        const cfg: any = deepCloneConfig(defaultConfig)
        cfg.snapshots = "off"
        cfg.contextAwareness.mode = "optimize"
        cfg.contextAwareness.modelModes = {}
        cfg.contextAwareness.accumulationInterval.optimize = 1000
        cfg.contextAwareness.thresholds = { advisory: 0, managementPhase: 80, critical: 0 }
        const state = createSessionState()
        state.sessionId = sessionID
        applyEnrollmentContextAwarenessPolicy(state, cfg.contextAwareness, {
            sessionID,
            isSubAgent: false,
            agentName: "build",
            modelId: "model-x",
            variant: undefined,
        })
        Object.assign(state, { modelContextLimit: 1_000_000, modelInputLimit: 1_000_000 })
        state.contextAwareness.usableCapacity = 1_000_000
        const count = (value: number) =>
            setContextCount(state, {
                count: value,
                usagePct: value / 10_000,
                provenance: "measured",
                basis: { kind: "establish", removalGuard: null },
            })
        count(1000)
        const run = (input: Partial<Parameters<typeof reconcileIcmV2Phases>[3]> = {}) =>
            reconcileIcmV2Phases(state, cfg, quiet, {
                isNewTurn: false,
                freezeOrdinaryDecisions: false,
                resetsAccumulation: false,
                ...input,
            })
        return { cfg, state, count, run }
    }

    it("a checkpoint fire records once and is not a level latch on the next call", () => {
        const { state, run } = harness()
        state.accumulationCounter = 1000
        assert.equal(run()?.checkpointFired, true, "premise")
        assert.equal(state.accumulationCounter, 0)
        assert.deepEqual(fact(state), zeroing(1, "checkpoint-fire"))
        const kept = fact(state)
        run()
        run({ isNewTurn: true })
        assert.equal(fact(state), kept)
    })

    it("the caller's currency input records once at counter 0; capacity entry coalesces after it", () => {
        const { state, count, run } = harness()
        run({ resetsAccumulation: true })
        assert.equal(state.accumulationCounter, 0, "premise: nothing to decrease")
        assert.deepEqual(fact(state), zeroing(1, "currency-transition"))
        run()
        assert.deepEqual(fact(state), zeroing(1, "currency-transition"), "the input is per call")
        count(900_000)
        assert.equal(run({ resetsAccumulation: true })?.capacityEntered, true, "premise")
        assert.deepEqual(fact(state), zeroing(3, "capacity-entry"), "currency, then capacity")
        run()
        assert.deepEqual(fact(state), zeroing(3, "capacity-entry"), "the open phase records none")
    })

    it("the late capacity entry records once, anchored on the stored count, and only while no phase is active", () => {
        const { state, run } = harness()
        state.nextRequestEstimate = {
            count: 900_000,
            currency: "test-projection",
            requiresPValuation: false,
            imageMediaTokens: 0,
        }
        assert.equal(run()?.capacityEntered, false, "premise: the kernel did not enter")
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "premise: the late entry did",
        )
        assert.equal(state.accumulationAnchor, 1000, "the stored count, not the figure")
        assert.deepEqual(fact(state), zeroing(1, "capacity-entry"))
        run()
        assert.deepEqual(fact(state), zeroing(1, "capacity-entry"))
    })

    it("the late entry follows the step's own events, as in v1: currency, then late capacity coalesces to capacity-entry", () => {
        const { state, run } = harness("ses_zero_v2_order")
        state.nextRequestEstimate = {
            count: 900_000,
            currency: "test-projection",
            requiresPValuation: false,
            imageMediaTokens: 0,
        }
        run({ resetsAccumulation: true })
        assert.deepEqual(fact(state), zeroing(2, "capacity-entry"))
    })

    it("a frozen or image-only late crossing and a call without a figure record nothing", () => {
        const frozen = harness("ses_zero_v2_frozen")
        frozen.state.nextRequestEstimate = {
            count: 900_000,
            currency: "test-projection",
            requiresPValuation: false,
            imageMediaTokens: 0,
        }
        frozen.run({ freezeOrdinaryDecisions: true })
        assert.equal(fact(frozen.state), undefined)

        const image = harness("ses_zero_v2_image")
        image.state.nextRequestEstimate = {
            count: 900_000,
            currency: "test-projection",
            requiresPValuation: false,
            imageMediaTokens: 900_000,
        }
        enterCapacityPhaseOnFigure(image.state, image.cfg, quiet, false)
        assert.equal(image.state.contextAwareness.managementPhaseActive, false)
        assert.equal(fact(image.state), undefined)

        const bare = harness("ses_zero_v2_bare")
        bare.state.contextAwareness.lastTokenCount = null
        assert.equal(bare.run({ resetsAccumulation: true }), undefined, "premise: no figure")
        assert.equal(fact(bare.state), undefined)
    })
})

describe("R41 Phase A - sweep records its currency zeroing", () => {
    const sweepConfig: any = {
        commands: { protectedTools: [] },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        contextAwareness: { enabled: true, stepProtection: 0 },
        stepProtection: { enabled: false, steps: 0 },
        tools: { settings: { protectedTools: [] } },
    }
    const swept = (callID: string): any => ({
        id: `part-${callID}`,
        type: "tool",
        callID,
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: "x" },
            output: "swept output ".repeat(200),
        },
    })
    const transcript = (modelID: string): any[] => [
        {
            info: {
                id: "u1",
                role: "user",
                time: { created: 100 },
                model: { providerID: "anthropic", modelID },
                agent: "build",
            },
            parts: [{ type: "text", text: "go" }],
        },
        {
            info: {
                id: "r1",
                role: "assistant",
                providerID: "anthropic",
                modelID,
                time: { created: 200 },
                tokens: {
                    input: 199_900,
                    output: 100,
                    reasoning: 13,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [swept("t1")],
        },
    ]
    const sweep = (state: SessionState, raw: any[]) =>
        handleSweepCommand({
            client: hostSessionClient(raw),
            state,
            config: sweepConfig,
            logger: quiet,
            sessionId: state.sessionId!,
            messages: raw,
            args: ["1"],
            workingDirectory: "",
        } as any)
    const modelA = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
    const modelB = { providerId: "anthropic", modelId: "alias-b", apiModelId: "claude-sonnet-5" }

    it("a transition sweep zeroes with a measured anchor and records once, at counter 0", async () => {
        const state = createSessionState()
        state.sessionId = "ses_zero_sweep_xition"
        await observeTestReadingRequest(state, "r1", modelB)
        establishTestOrdinaryEpoch(state, modelA)
        Object.assign(state, { modelLimitsFor: modelB, modelContextLimit: 1_000_000 })
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        await sweep(state, transcript("alias-b"))
        assert.equal(state.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(modelB), "premise")
        assert.equal(state.accumulationAnchor, 200_000, "premise: the measured branch zeroed")
        assert.deepEqual(fact(state), zeroing(1, "currency-transition"))
    })

    it("a sweep that preserves a legacy hold zeroes without an anchor and records once", async () => {
        const state = createSessionState()
        state.sessionId = "ses_zero_sweep_legacy"
        await observeTestReadingRequest(state, "r1", modelA)
        Object.assign(state, {
            ordinaryCounterEpoch: null,
            ordinaryReadingIdentity: null,
            modelLimitsFor: modelA,
            modelContextLimit: 1_000_000,
        })
        state.stats.counterEpoch = "legacy-unscoped"
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 220_000
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 220_000,
            baselineUsagePct: 22,
            anchorMessageId: "r1",
            anchorCreatedAt: 200,
            overflowReasoningCarry: 17,
        }
        state.postManagementBaselineNeedsValidation = true
        state.accumulationCounter = 999
        state.accumulationAnchor = 180_000
        state.accumulationNeedsDerive = true
        await sweep(state, transcript("alias-a"))
        assert.equal(state.accumulationAnchor, undefined, "premise: the legacy branch zeroed")
        assert.equal(state.accumulationAnchorNeedsReset, true)
        assert.deepEqual(fact(state), zeroing(1, "currency-transition"))
    })
})

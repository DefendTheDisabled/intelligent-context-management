import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { handleInitManagement } from "./kernel-tool-context.js"
import {
    clearInitControlRecord,
    reconcileInitControlRecord,
} from "../lib/state/init-control.js"
import {
    __setPhysicalWriteForTests,
    PERSISTED_VERSION,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { validatePersistedV4 } from "../lib/state/migration.js"

/**
 * CP-038 §4.12 (B5) + QF-3 + QF-4 + DD-40 — the `InitControlRecord`.
 *
 * Before this, the type existed and nothing else did: no state field, no persistence, no
 * writer, no reconciliation, no clear. The audit's closure was "either implement the CP's
 * mandatory lifecycle or obtain an explicit design revision that removes it".
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const cfg = (): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        modeAutoThreshold: 400_000,
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3,
        sunsetSteps: 6,
    },
})

const INVOKER = {
    kind: "tool-call" as const,
    messageId: "a_bash",
    partId: "prt_bash",
    callId: "call_bash",
}

/** The conversation the invoker boundary lives in. */
function messagesWithInvoker(): any[] {
    return [
        {
            info: { id: "a_bash", role: "assistant", time: { created: 1000 } },
            parts: [
                {
                    id: "prt_bash",
                    type: "tool",
                    callID: "call_bash",
                    tool: "bash",
                    state: { status: "completed", input: {}, output: "Management phase initiated." },
                },
            ],
        },
    ]
}

/** The same conversation after cleanup removed the invoking Bash call. */
function messagesWithoutInvoker(): any[] {
    return [{ info: { id: "a_other", role: "assistant", time: { created: 900 } }, parts: [] }]
}

function activatedState(): any {
    const state = createSessionState() as any
    state.sessionId = "ses_init_control"
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.resolvedMode = "optimize"
    return state
}

function ctxFor(state: any, invoker: any = INVOKER): any {
    return {
        client: { session: { messages: async () => ({ data: messagesWithInvoker() }) } },
        state,
        config: cfg(),
        logger: noopLogger,
        sessionId: state.sessionId,
        messages: messagesWithInvoker(),
        invoker,
    }
}

// ============================================================================
// 1. §4.12 — candidate BEFORE the live swap
// ============================================================================

describe("CP-038 §4.12 — init-management persists its candidate before the live swap", () => {
    after(() => __setPhysicalWriteForTests(null))

    it("the record and the latch are ON DISK while live state is still unswapped", async () => {
        const state = activatedState()
        // `any` deliberately: assigned only inside the write callback, which TypeScript's
        // control-flow analysis cannot see, so a precise union narrows to `never` at the
        // assertions below.
        let observed: any = null
        // The 3.x persist step is the native authority's candidate writer (S-31; v1 wrote a
        // sidecar here). Observed from INSIDE that write: this is the ordering assertion. A
        // mutate-then-save shape would show the live swap already applied here.
        const persistCandidate = async (candidate: any) => {
            observed = {
                written: JSON.parse(JSON.stringify(candidate)),
                livePhaseActive: state.contextAwareness.managementPhaseActive,
                liveLatch: state.initManagementUsedThisEpoch,
            }
            return true
        }

        const result = await handleInitManagement({ ...ctxFor(state), persistCandidate })

        assert.equal(result.success, true)
        assert.ok(observed, "the candidate write must have happened")
        const seen = observed
        assert.deepEqual(seen.written.session.initControlRecord, {
            invoker: INVOKER,
            preCommandInitManagementUsedThisEpoch: false,
            checkpointEpoch: 0,
        })
        assert.equal(seen.written.session.initManagementUsedThisEpoch, true, "latch projected in the candidate")
        assert.equal(seen.livePhaseActive, false, "live phase must NOT be swapped yet")
        assert.equal(seen.liveLatch, false, "live latch must NOT be set yet")

        // ...and installed afterwards.
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.initManagementUsedThisEpoch, true)
        assert.deepEqual(state.initControlRecord, seen.written.session.initControlRecord)
    })

    it("a failed persist installs NOTHING and reports the command unsuccessful", async () => {
        const state = activatedState()
        // The native authority's candidate writer refuses (S-31; v1's sidecar write failed here).
        const result = await handleInitManagement({ ...ctxFor(state), persistCandidate: async () => false })

        assert.equal(result.success, false)
        assert.match(result.message, /could not durably record/)
        assert.equal(state.contextAwareness.managementPhaseActive, false, "no phase swap")
        assert.equal(state.initManagementUsedThisEpoch, false, "the epoch opportunity survives")
        assert.equal(state.phaseReason, null)
        assert.equal(state.initControlRecord, null)
    })

    it("records the PRE-command latch value, not the post-command one", async () => {
        const state = activatedState()
        state.checkpointEpoch = 4
        __setPhysicalWriteForTests(async () => {})

        await handleInitManagement(ctxFor(state))

        assert.equal(state.initControlRecord.preCommandInitManagementUsedThisEpoch, false)
        assert.equal(state.initControlRecord.checkpointEpoch, 4, "scoped to the current epoch")
    })
})

// ============================================================================
// 2. QF-4 + DD-40 — the survivor lifecycle
// ============================================================================

describe("CP-038 QF-4/DD-40 — init control reconciliation", () => {
    function stateWithRecord(): any {
        const state = activatedState()
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "optimization-checkpoint"
        state.initManagementUsedThisEpoch = true
        state.initControlRecord = {
            invoker: INVOKER,
            preCommandInitManagementUsedThisEpoch: false,
            checkpointEpoch: 0,
        }
        return state
    }

    it("NEGATIVE CONTROL: a surviving boundary RETAINS the record and changes nothing", () => {
        const state = stateWithRecord()

        const outcome = reconcileInitControlRecord(state, messagesWithInvoker(), noopLogger)

        assert.equal(outcome, "retained")
        assert.notEqual(state.initControlRecord, null, "reconciliation is not a clear trigger")
        assert.equal(state.initManagementUsedThisEpoch, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })

    it("a removed boundary closes the orphan phase, restores the latch, and clears", () => {
        const state = stateWithRecord()

        const outcome = reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger)

        assert.equal(outcome, "restored-boundary-gone")
        assert.equal(state.initManagementUsedThisEpoch, false, "the epoch opportunity is restored")
        assert.equal(state.contextAwareness.managementPhaseActive, false, "orphan phase closed")
        assert.equal(state.phaseReason, null)
        assert.equal(state.initControlRecord, null, "durably cleared")
        assert.equal(state.persistPending, true, "the clear is durable, not process-local")
    })

    it("restores ONCE — a second pass has nothing left to restore", () => {
        const state = stateWithRecord()
        reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger)
        state.initManagementUsedThisEpoch = true // as a later checkpoint might set it

        const second = reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger)

        assert.equal(second, "absent")
        assert.equal(state.initManagementUsedThisEpoch, true, "not restored a second time")
    })

    it("does NOT close a capacity-entered phase (QF-4 routes it to re-evaluation)", () => {
        const state = stateWithRecord()
        state.phaseReason = "capacity-threshold"

        reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger)

        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "a phase the count still justifies must survive",
        )
        assert.equal(state.initManagementUsedThisEpoch, false, "the latch is still repaired")
    })

    it("a STALE prior-epoch record is cleared WITHOUT altering the current latch", () => {
        const state = stateWithRecord()
        state.checkpointEpoch = 3 // a checkpoint advanced the epoch since the command

        const outcome = reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger)

        assert.equal(outcome, "cleared-epoch-advance")
        assert.equal(state.initControlRecord, null)
        assert.equal(
            state.initManagementUsedThisEpoch,
            true,
            "DD-40: a stale record must not alter the current latch",
        )
        assert.equal(state.contextAwareness.managementPhaseActive, true, "and must close nothing")
    })

    it("no record is a no-op", () => {
        const state = activatedState()
        assert.equal(reconcileInitControlRecord(state, messagesWithoutInvoker(), noopLogger), "absent")
        assert.equal(state.persistPending, false)
    })

    it("part-level cleanup of the invoking message counts as removal (CB-3)", () => {
        const state = stateWithRecord()
        // The message object survives; the Bash part inside it does not.
        const truncated: any[] = [
            { info: { id: "a_bash", role: "assistant", time: { created: 1000 } }, parts: [] },
        ]

        assert.equal(
            reconcileInitControlRecord(state, truncated, noopLogger),
            "restored-boundary-gone",
        )
    })

    it("reset and compaction retire the record without restoring the latch", () => {
        const state = stateWithRecord()

        clearInitControlRecord(state, "reset-retire-init-control")

        assert.equal(state.initControlRecord, null)
        assert.equal(
            state.initManagementUsedThisEpoch,
            true,
            "those events clear the latch on their own terms",
        )
    })
})

// ============================================================================
// 3. QF-3 — persistence round-trip and fail-closed validation
// ============================================================================

describe("CP-038 QF-3 — the one persisted branch control", () => {
    const record = {
        invoker: INVOKER,
        preCommandInitManagementUsedThisEpoch: false,
        checkpointEpoch: 2,
    }

    it("the snapshot carries the record, and omits the key when there is none", () => {
        const state = activatedState()
        assert.equal("initControlRecord" in snapshotPersistedSessionState(state).session, false)

        state.initControlRecord = record
        assert.deepEqual(snapshotPersistedSessionState(state).session.initControlRecord, record)
    })

    it("validation accepts absent and null, and REFUSES a malformed record", () => {
        // CP-040 B4 — the region keys are not incidental padding. This fixture's job is to be
        // a WELL-FORMED CURRENT-VERSION file, so that the only thing under test is the
        // `initControlRecord` branch; `manage: {}` expressed that while the current version
        // required nothing of `manage`. At v6 it stopped: the region stores are required, so
        // the bare fixture became an invalid current file and every `check({})` here threw for
        // a reason this test is not about. Supplying them restores the fixture's actual
        // meaning rather than relaxing the validator to match a stale fixture.
        const base: any = {
            persistedVersion: PERSISTED_VERSION,
            manage: { regionRevisions: {}, regionEvidence: {} },
        }
        const check = (over: any) =>
            validatePersistedV4({ ...base, ...over }, PERSISTED_VERSION, "ses", "/tmp/f.json")

        check({})
        check({ initControlRecord: null })
        check({ initControlRecord: record })

        assert.throws(() => check({ initControlRecord: { invoker: INVOKER } }), /malformed/)
        assert.throws(
            () => check({ initControlRecord: { ...record, invoker: { kind: "after-part" } } }),
            /malformed/,
        )
        assert.throws(
            () => check({ initControlRecord: { ...record, invoker: { ...INVOKER, partId: "" } } }),
            /malformed/,
        )
        assert.throws(() => check({ initControlRecord: { ...record, checkpointEpoch: "2" } }), /malformed/)
    })
})

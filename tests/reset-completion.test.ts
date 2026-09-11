import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { establishTestOrdinaryEpoch } from "./ordinary-epoch-fixture.js"

// ================================================================
// CP-036 §6 — completion versus cancellation.
//
// An applied reset COMPLETES at the successful nonempty queue application that leaves
// capacity BELOW the management threshold — synchronously, in live state, never at a later
// cooldown. Two sites follow: (a) the qualifying apply itself, on both apply paths, and
// (b) an ordinary below-threshold exit with prior applies, covering post-apply estimate lag.
//
// An apply that leaves capacity AT OR ABOVE the threshold does not complete the reset: the
// phase and its full eligibility persist and the agent keeps staging under the same elevation
// (DD-17's capacity-recovery model). Under UD-R4(B) a newer staged tail defers site (b) and
// every passive close.
// ================================================================

import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"

let qualifiesForResetCompletion: any
let postApplyThresholdPct: any
let capturePreApplyEvidence: any
let completeAppliedReset: any
let settleAppliedReset: any
let exitManagementPhase: any
let createRawSessionState: any
let buildOverflowDirectiveText: any
let insertManagementContext: any
let stageOperation: any
let sendExecuteNotification: any
let snapshotPersistedSessionState: any

before(async () => {
    ;({ qualifiesForResetCompletion, postApplyThresholdPct, capturePreApplyEvidence } =
        await import("../lib/state/reset-eligibility.js"))
    ;({ completeAppliedReset, settleAppliedReset, exitManagementPhase } = await import(
        "../lib/state/phase-lifecycle.js"
    ))
    ;({ createSessionState: createRawSessionState } = await import("../lib/state/state.js"))
    ;({ buildOverflowDirectiveText } = await import("../lib/messages/overflow-protection.js"))
    ;({ insertManagementContext } = await import("../lib/messages/inject.js"))
    ;({ stageOperation } = await import("../lib/state/staged-queue.js"))
    ;({ sendExecuteNotification } = await import("../lib/ui/notification.js"))
    ;({ snapshotPersistedSessionState } = await import("../lib/state/persistence.js"))
})

/** Every differing leaf between two objects, as dotted paths. Shape-agnostic on purpose. */
function differingPaths(a: any, b: any, prefix = ""): string[] {
    const out: string[] = []
    const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])
    for (const k of keys) {
        const av = a?.[k]
        const bv = b?.[k]
        const path = prefix ? `${prefix}.${k}` : k
        const bothPlain =
            av && bv && typeof av === "object" && typeof bv === "object" && !Array.isArray(av)
        if (bothPlain) {
            out.push(...differingPaths(av, bv, path))
        } else if (JSON.stringify(av) !== JSON.stringify(bv)) {
            out.push(path)
        }
    }
    return out
}

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const createSessionState = (): any => {
    const state = createRawSessionState()
    establishTestOrdinaryEpoch(state)
    state.agentName = "test-agent"
    state.sessionId = "ses_test"
    return state
}

type Capture = {
    wasResetActive: boolean
    phaseReason: string | null
    preApplyThresholdPct: number
    managementPhaseThreshold: number
    applyPath: "explicit" | "overflow"
}

/** A capture that can complete: a reset apply, explicit path, threshold 90. */
const resetCapture = (over: Partial<Capture> = {}): Capture => ({
    wasResetActive: true,
    phaseReason: "in-session-reset",
    preApplyThresholdPct: 95,
    managementPhaseThreshold: 90,
    applyPath: "explicit",
    ...over,
})

function makeConfig(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
        },
        tools: {
            settings: { protectedTools: ["task", "write"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/**
 * `agent` and `model` are FIXTURE FAITHFULNESS, not decoration (CP-040 DR-1). ICM's turn
 * selector now asks `isIcmTurnBoundaryMessage`, and all TEN sites that persist a `SessionV1.User`
 * carry both fields (verified at `d8c23abcb`; the count was corrected from five, and
 * "constructions" dropped, at CP-040 DD-7 Revision 14 — two of the ten mint no literal `role`).
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            ...PROMPT_FIELDS,
        },
        parts: [
            {
                type: "text",
                text: "user turn",
                id: id + "_p",
                messageID: id,
                sessionID: "ses_test",
            },
        ],
    }
}

function collectInjectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// ================================================================
// §6.1 — the completion boundary
// ================================================================

describe("CP-036 §6.1 — the completion boundary", () => {
    it("CONTROL: a reset apply landing below the threshold completes", () => {
        // Without this the negatives below could all pass because nothing ever completes.
        assert.equal(qualifiesForResetCompletion(resetCapture(), 3, 40), true)
    })

    it("a non-reset apply never completes a reset", () => {
        assert.equal(qualifiesForResetCompletion(resetCapture({ wasResetActive: false }), 3, 40), false)
    })

    it("a zero-op apply never completes — empty execute, validation failure, zero-applied", () => {
        assert.equal(qualifiesForResetCompletion(resetCapture(), 0, 40), false)
    })

    it("threshold boundary: below completes, AT does not, above does not", () => {
        // The whole of DD-17 in three numbers. "Below the management threshold" is strict:
        // sitting exactly at it is still pressure, and reset exists precisely for pressure.
        assert.equal(qualifiesForResetCompletion(resetCapture(), 2, 89.9), true, "below completes")
        assert.equal(qualifiesForResetCompletion(resetCapture(), 2, 90), false, "AT does not")
        assert.equal(qualifiesForResetCompletion(resetCapture(), 2, 90.1), false, "above does not")
    })

    it("a disabled/zero threshold has no boundary, so any nonempty reset apply completes", () => {
        const disabled = resetCapture({ managementPhaseThreshold: 0 })
        assert.equal(qualifiesForResetCompletion(disabled, 1, 99), true)
        // ...but nonemptiness still governs.
        assert.equal(qualifiesForResetCompletion(disabled, 0, 99), false)
    })
})

describe("CP-036 §6.1 — the post-apply estimate uses the MANAGEMENT denominator", () => {
    it("divides by usableCapacity, not by the display ceiling", () => {
        // The two genuinely differ for input-limited models, which is where using the wrong
        // one would silently move the completion boundary.
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 200_000
        state.modelInputLimit = 400_000
        state.modelContextLimit = 400_000
        assert.equal(postApplyThresholdPct(state, 100_000), 50)
    })

    it("falls back to modelContextLimit when usableCapacity is unset", () => {
        const state = createSessionState()
        state.contextAwareness.usableCapacity = null
        state.modelContextLimit = 200_000
        assert.equal(postApplyThresholdPct(state, 50_000), 25)
    })

    it("no reading and no denominator both yield 0, never NaN or Infinity", () => {
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 200_000
        assert.equal(postApplyThresholdPct(state, null), 0, "no reading")

        const blank = createSessionState()
        blank.contextAwareness.usableCapacity = null
        blank.modelContextLimit = null
        assert.equal(postApplyThresholdPct(blank, 10), 0, "no denominator")
    })

    it("agrees with capturePreApplyEvidence's denominator — one rule, both boundaries", () => {
        // The evidence boundary and the completion boundary must be measured the same way, or
        // a reset could be authorized in one denominator and closed in another.
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 250_000
        state.contextAwareness.lastTokenCount = 200_000
        assert.equal(
            capturePreApplyEvidence(state, 90, "explicit").preApplyThresholdPct,
            postApplyThresholdPct(state, 200_000),
        )
    })
})

// ================================================================
// U-4 — non-positive planned delta
// ================================================================

describe("CP-036 §6.1 U-4 — reset persistence must not rest on non-positive-delta work", () => {
    // `installStagedQueue` sets `phaseHadManagementTool` on `ops.length > 0` ALONE, with no
    // test of what the operations achieved, so a zero-delta or net-ADDITIVE queue is observed
    // as a qualifying application. The disposition needs no latch of its own: such a queue's
    // post-apply estimate is `max(0, count - delta)` with `delta <= 0`, which is equal to or
    // HIGHER than the pre-apply count, so it cannot cross a boundary the count did not already
    // sit below.
    const estimate = (count: number, totalDelta: number): number => Math.max(0, count - totalDelta)

    it("CONTROL: at the same numbers, a POSITIVE delta does complete", () => {
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 100_000
        const pct = postApplyThresholdPct(state, estimate(95_000, 40_000))
        assert.equal(qualifiesForResetCompletion(resetCapture(), 1, pct), true)
    })

    it("a ZERO-delta apply above the threshold cannot complete", () => {
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 100_000
        const pct = postApplyThresholdPct(state, estimate(95_000, 0))
        assert.equal(pct, 95, "the estimate is unchanged by work that removed nothing")
        assert.equal(qualifiesForResetCompletion(resetCapture(), 1, pct), false)
    })

    it("a net-ADDITIVE apply raises the estimate, so it cannot complete either", () => {
        // A compress whose range removes little but still injects a summary.
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 100_000
        const pct = postApplyThresholdPct(state, estimate(95_000, -3_000))
        assert.ok(pct > 95, "an additive apply moves the estimate the wrong way")
        assert.equal(qualifiesForResetCompletion(resetCapture(), 1, pct), false)
    })

    it("such a reset persists on CAPACITY authority only — below threshold it earns nothing", () => {
        // The other half of the disposition: nothing about a non-positive apply is
        // reset-specific. Below the threshold the ordinary exit tiers govern, and the phase is
        // a candidate for ordinary closure rather than indefinite elevation.
        const state = createSessionState()
        state.contextAwareness.usableCapacity = 100_000
        const belowPct = postApplyThresholdPct(state, estimate(40_000, 0))
        // Below threshold even a zero-delta apply reaches the boundary — completion tracks
        // CAPACITY, not merit. What U-4 forbids is a reset sustained by such work while
        // pressure stands, which the two cases above pin.
        assert.equal(qualifiesForResetCompletion(resetCapture(), 1, belowPct), true)
    })
})

// ================================================================
// §6.2 / §6.6 — the settlement and the final tuple
// ================================================================

/** Set every §6.6 field to the value completion must overwrite. */
function dirtyResetState(): any {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementCycleCount = 4
    state.contextAwareness.lastManagementTimestamp = 1
    state.resetActive = true
    state.allPromoted = true
    state.phaseHadManagementTool = true
    state.executeCompletedPendingExit = true
    state.turnBoundaryExit = true
    state.turnBoundaryGeneration = 7
    state.turnBoundaryVoluntary = true
    state.turnHasUnresolvedManagementRetry = true
    state.managementActivityGeneration = 9
    state.lastObservedTerminalAssistantId = "msg_terminal"
    state.lastManagementSucceeded = false
    state.capacityManagementOccurred = true
    state.resetNoticeShown = true
    state.initManagementUsedThisEpoch = true
    state.accumulationCounter = 55_000
    state.assessmentCheckpointActive = true
    state.assessmentStepCounter = 3
    state.assessmentCompletePending = true
    state.phaseReason = "in-session-reset"
    return state
}

describe("CP-036 §6.6 — the final applied-reset tuple", () => {
    it("pins every field, after every generic assignment", () => {
        const state = dirtyResetState()
        completeAppliedReset(state, 12_345)

        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.contextAwareness.lastManagementTimestamp, 12_345)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
    })

    it("leaves lastObservedTerminalAssistantId UNCHANGED", () => {
        // Session-level duplicate-observation protection, not phase authority. §6.6 names it
        // explicitly because `exitManagementPhase` clears everything around it.
        const state = dirtyResetState()
        completeAppliedReset(state, 1)
        assert.equal(state.lastObservedTerminalAssistantId, "msg_terminal")
    })

    it("settles the reset epoch: count up, cycles/evidence/latches/accumulation down", () => {
        const state = dirtyResetState()
        const before = state.resetCount
        completeAppliedReset(state, 1)

        assert.equal(state.resetCount, before + 1, "exactly one completion recorded")
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.equal(state.capacityManagementOccurred, false, "the epoch takes its evidence with it")
        assert.equal(state.resetNoticeShown, false, "presentation latch — eligibility may be re-earned")
        assert.equal(state.initManagementUsedThisEpoch, false)
        assert.equal(state.accumulationCounter, 0)
        assert.equal(state.accumulationAnchorNeedsReset, true, "deferred re-anchor armed")
        assert.equal(state.assessmentCheckpointActive, false)
        assert.equal(state.assessmentStepCounter, 0)
        assert.equal(state.assessmentCompletePending, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("preserves applied overlays — completion ends the elevation, it does not undo the work", () => {
        const state = dirtyResetState()
        seedCurrentOutputRepresentation(state, [
            { callId: "call-managed" },
            { callId: "call-d", replacement: "distilled" },
        ])
        state.legacyCompressedMessageIds = ["msg-managed"]
        completeAppliedReset(state, 1)
        assert.equal(state.outputAuthority.outputs.revisions["call-managed"].revisions.at(-1).representation.kind, "prune")
        assert.deepEqual(state.legacyCompressedMessageIds, ["msg-managed"])
        assert.equal(state.outputAuthority.outputs.revisions["call-d"].revisions.at(-1).representation.text, "distilled")
    })

    it("runs once: a second call would double-count, so callers must gate it", () => {
        // Not a defence inside the helper — the helper is a transition, and its precondition
        // (`resetActive`) is false after the first call. This pins the observable consequence
        // so a caller that lost its gate fails here rather than in the field.
        const state = dirtyResetState()
        completeAppliedReset(state, 1)
        assert.equal(state.resetActive, false, "the precondition is consumed")
        assert.equal(state.resetCount, 1)
    })
})

describe("CP-036 §6.2 — the settle/complete split protects the persisted candidate", () => {
    // `projectPostInstallState` builds the candidate over SHALLOW-cloned containers and does
    // not clone `promotedCallIds` or `manageableIdMap`. Running the full completion over that
    // candidate would clear both on the LIVE session, before the persist that is supposed to
    // gate the whole mutation.
    //
    // CP-ctx-047 step 6: this was a THREE-container fixture. `manageableListSurfacedRefs` was
    // the third, and it is deleted with the `<manageable-outputs>` list. The split's contract is
    // unweakened — `manageableIdMap` is NOT retired (§10.3 control 6), so both surviving
    // containers are still asserted positively here and still discriminated by the CONTROL
    // below, which is the assertion that makes this pair mean anything.
    const withContainers = (): any => {
        const state = dirtyResetState()
        state.promotedCallIds.add("call-promoted")
        state.manageableIdMap.set("msg0001-abcdef", "call-x")
        return state
    }

    it("settleAppliedReset leaves every process-local container untouched", () => {
        const state = withContainers()
        settleAppliedReset(state, 1)
        assert.equal(state.promotedCallIds.size, 1, "promotion grants survive the settlement")
        assert.equal(state.manageableIdMap.size, 1)
        // ...while still writing the persisted subset.
        assert.equal(state.resetCount, 1)
        assert.equal(state.capacityManagementOccurred, false)
    })

    it("CONTROL: completeAppliedReset DOES clear them — which is why the split exists", () => {
        const state = withContainers()
        completeAppliedReset(state, 1)
        assert.equal(state.promotedCallIds.size, 0)
        assert.equal(state.manageableIdMap.size, 0)
    })

    it("F-3 — the settlement's PERSISTED BYTES match full completion's, bar one documented field", () => {
        // §13.5 design audit F-3 (MEDIUM). `projectPostInstallState` deliberately avoids field
        // enumeration — "faithfulness is STRUCTURAL, not remembered" — because enumeration is
        // what produced the CP-046 provenance-pair regression. The settle/complete split
        // reintroduces exactly that coupling one layer up: if a future CP adds a PERSISTED field
        // to `exitManagementPhase`, the live path writes it and the candidate silently does not,
        // so the sidecar disagrees with live state after a completion — no error, no failing
        // test. The container fixtures above pin only today's three names.
        //
        // This converts the convention into an invariant. `managementPhaseActive` becomes the
        // single DECLARED difference rather than a comment, and any new persisted field fails
        // here immediately.
        const a = dirtyResetState()
        const b = dirtyResetState()
        settleAppliedReset(a, 12_345)
        completeAppliedReset(b, 12_345)

        const diffs = differingPaths(
            snapshotPersistedSessionState(a, "s"),
            snapshotPersistedSessionState(b, "s"),
        ).filter((p) => !p.endsWith("lastUpdated")) // wall-clock, not a settlement field

        assert.deepEqual(
            diffs,
            ["session.contextAwareness.managementPhaseActive"],
            "the ONLY persisted difference may be the documented write-only diagnostic",
        )
    })

    it("CONTROL: the differ detects a planted persisted difference", () => {
        // Without this, an empty/expected diff could mean the comparison is broken rather than
        // that the states agree — the same silence-vs-absence trap the evidence control closes.
        const a = dirtyResetState()
        const b = dirtyResetState()
        settleAppliedReset(a, 12_345)
        completeAppliedReset(b, 12_345)
        a.resetCount = 99 // a genuinely persisted field

        const diffs = differingPaths(
            snapshotPersistedSessionState(a, "s"),
            snapshotPersistedSessionState(b, "s"),
        ).filter((p) => !p.endsWith("lastUpdated"))

        assert.ok(diffs.includes("session.resetCount"), "the differ must see a planted persisted change")
    })
})

// ================================================================
// §6.4 — the ordering constraint, which fails SILENTLY
// ================================================================

describe("CP-036 §6.4 — the overflow marker survives completion only in the right order", () => {
    it("PRODUCTION ORDER: complete first, then assign — the marker survives", () => {
        const state = dirtyResetState()
        completeAppliedReset(state, 1)
        state.overflowQueueAppliedThisStep = {
            opCount: 2,
            totalDelta: 5_000,
            completedReset: true,
        }
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, true)
    })

    it("THE TRAP: assigning the event BEFORE completion erases it, with no error", () => {
        // This is the failure the constraint exists to prevent, reproduced deliberately.
        // `completeAppliedReset` ends in `exitManagementPhase`, which sets the carrier to
        // `undefined`. Nothing throws; the directive simply never mentions the reset — and a
        // fixture that only asserted the field CAN be set would pass while production was
        // silently broken.
        const state = dirtyResetState()
        state.overflowQueueAppliedThisStep = {
            opCount: 2,
            totalDelta: 5_000,
            completedReset: true,
        }
        completeAppliedReset(state, 1)
        assert.equal(
            state.overflowQueueAppliedThisStep,
            undefined,
            "the wrong order destroys the carrier — this is why the assignment moved",
        )
    })

    it("completion also clears the two sibling overflow fields", () => {
        // NAMED for what it asserts. It previously claimed the siblings "are re-established
        // downstream" while asserting only the clearing — the load-bearing half was never
        // exercised (§13.5 design audit F-5).
        //
        // The rebuild itself is sharpened, too: `applyOverflowProtection` does run later in the
        // same transform, but its rebuild branch is GATED ON `overflowQueueAppliedThisStep`, so
        // the siblings recover *because* the marker was re-assigned, not independently of it.
        // That rebuild is exercised for real in `reset-integration.test.ts`, whose F-1 control
        // asserts the overflow directive renders at all after a completion — which it cannot do
        // unless `overflowEventThisStep` was re-established.
        //
        // Kept here so a reader does not conclude these clears are bugs of the same class as
        // the marker's.
        const state = dirtyResetState()
        state.overflowEventThisStep = true
        state.lastOverflowProjection = { headroomAfter: 10 } as any
        completeAppliedReset(state, 1)
        assert.equal(state.overflowEventThisStep, false)
        assert.equal(state.lastOverflowProjection, undefined)
    })
})

describe("CP-036 §7.4 — the overflow directive discloses reset completion", () => {
    const directiveFor = (completedReset: boolean): string => {
        const state = createSessionState()
        state.overflowQueueAppliedThisStep = { opCount: 3, totalDelta: 12_000, completedReset }
        state.lastOverflowProjection = { headroomAfter: 5_000 } as any
        return buildOverflowDirectiveText(state, makeConfig())
    }

    const RESET_LINE =
        "The staged reset queue applied and reset elevation closed before re-projection; overflow recovery continues from the transformed view."

    it("renders the reset sentence on the EXISTING queue-applied line, not a new channel", () => {
        const text = directiveFor(true)
        assert.ok(text.includes(RESET_LINE), "the §7.4 sentence must render byte-exact")
        assert.ok(
            text.includes("was applied first — your own planned recovery, realized early. " + RESET_LINE),
            "it must extend the queue-applied line rather than open a channel of its own",
        )
    })

    it("CONTROL: an ordinary overflow apply says nothing about reset", () => {
        const text = directiveFor(false)
        assert.ok(text.includes("was applied first"), "the queue-applied line still renders")
        assert.ok(!text.includes(RESET_LINE), "no reset claim when no reset completed")
    })
})

describe("CP-036 §7.4 — the execute NOTIFICATION discloses reset completion", () => {
    // This channel is out-of-model operator telemetry, and nothing else in the suite touches
    // it — which is exactly why the append was written as a parameter and then forgotten:
    // typecheck accepts an unused parameter and no fixture noticed. Behavioural rather than a
    // source scan, so it proves the GATE and not merely the presence of a string.
    const captureNotification = async (completedReset: boolean): Promise<string> => {
        let captured = ""
        const client: any = {
            session: {
                prompt: async (arg: any) => {
                    captured = arg?.body?.parts?.[0]?.text ?? ""
                },
            },
        }
        const applied = {
            opCount: 1,
            totalDelta: 1_000,
            preAnchorDelta: 1_000,
            postAnchorDelta: 0,
            perOpSummaries: [
                {
                    tool: "prune",
                    seq: 1,
                    beforeTokens: 1_200,
                    afterTokens: 200,
                    plannedDelta: 1_000,
                },
            ],
        }
        await sendExecuteNotification(
            client,
            noopLogger,
            makeConfig(),
            createSessionState(),
            "ses_test",
            applied,
            {},
            completedReset,
        )
        return captured
    }

    it("appends the completion line when the apply completed a reset", async () => {
        const text = await captureNotification(true)
        assert.ok(text.includes("Executed management queue"), "ordinary telemetry still renders")
        assert.ok(text.endsWith("\nIn-session reset completed."), "with the §7.4 line appended")
    })

    it("CONTROL: an ordinary execute says nothing about reset", async () => {
        const text = await captureNotification(false)
        assert.ok(text.includes("Executed management queue"))
        assert.ok(!text.includes("In-session reset completed."))
    })
})

// ================================================================
// Site (b) and UD-R4(B), through the real injection path
// ================================================================

/** A reset with prior applies, sitting BELOW the management threshold at a provisional exit. */
function belowThresholdResetExit(exitTier: number): any {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementCycleCount = 2
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 100_000 // 10% — well below the 90 threshold
    state.contextAwareness.lastUsagePct = 10
    state.resolvedMode = "optimize"
    state.phaseReason = "in-session-reset"
    state.resetActive = true
    state.allPromoted = true
    state.phaseHadManagementTool = true
    state.capacityManagementOccurred = true
    state.cooldownPending = true
    state.lastExitTier = exitTier
    return state
}

describe("CP-036 §6.1 — completion SITE (b)", () => {
    it("A,!Q below threshold completes the reset and closes the phase", () => {
        const state = belowThresholdResetExit(2)
        state.turnBoundaryVoluntary = true
        const messages = [makeUserMessage("u-close")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        assert.equal(state.resetCount, 1, "site (b) records the completion")
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.capacityManagementOccurred, false, "the epoch's evidence goes with it")
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assert.match(collectInjectedText(messages), /Management complete/)
    })

    it("same routing under a same-turn Tier-3 sunset, which carries no grade", () => {
        const state = belowThresholdResetExit(3)
        const messages = [makeUserMessage("u-close")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.resetCount, 1)
        assert.equal(state.resetActive, false)
    })

    it("CONTROL: !A is cancellation, not completion — count and evidence survive", () => {
        // The landed CP-042 routing, guarded here because site (b) sits directly beside it and
        // the two branches are distinguished only by `phaseHadManagementTool`.
        const state = belowThresholdResetExit(2)
        state.phaseHadManagementTool = false
        const messages = [makeUserMessage("u-close")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        assert.equal(state.resetCount, 0, "an unapplied reset is never counted")
        assert.equal(state.capacityManagementOccurred, true, "cancellation preserves evidence")
        assert.equal(state.contextAwareness.managementCycleCount, 2, "and maturity")
        assert.equal(state.resetActive, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })
})

describe("CP-036 UD-R4(B) — a newer staged tail defers completion and every passive close", () => {
    const withTail = (state: any): any => {
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-new-tail"],
            plannedDelta: 500,
            origins: new Map(),
        })
        return state
    }

    it("the production path: Tier 2 holds the phase open upstream, queue intact", () => {
        const state = withTail(belowThresholdResetExit(2))
        state.turnBoundaryVoluntary = true
        const messages = [makeUserMessage("u-close")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        assert.equal(state.contextAwareness.managementPhaseActive, true, "the phase stays open")
        assert.equal(state.cooldownPending, false, "the provisional exit is unwound")
        assert.equal(state.resetActive, true, "reset elevation persists")
        assert.equal(state.resetCount, 0, "no completion is recorded")
        assert.equal(state.stagedOps.length, 1, "the newer tail is neither applied nor discarded")
    })

    it("the GUARD: even reached directly, the close branch holds instead of completing", () => {
        // Defence in depth for a state the upstream resolver currently prevents: Tier 0 and
        // Tier 1 both require an empty queue, and Tier 2/3 are held above. §14.1 makes a
        // discarded, stranded, or phase-closing tail a merge blocker, and today that guarantee
        // lives entirely in `resolvePostOverflowDisposition` — the arrangement that breaks
        // silently when one of the two functions is refactored. Constructed deliberately: this
        // is a guard assertion, not a claim about a reachable production state.
        const state = withTail(belowThresholdResetExit(1))
        const messages = [makeUserMessage("u-close")]
        assert.equal(state.cooldownPending, true, "precondition: a provisional exit is pending")
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        // DISCRIMINATOR FIRST. `resetCount === 0` and an open phase are both true of a run
        // that never reached the branch at all — an early return would satisfy them and this
        // test would pass while proving nothing. Only the guard unwinds the provisional exit,
        // so `cooldownPending` flipping is what shows the branch actually ran.
        assert.equal(state.cooldownPending, false, "the guard unwound the provisional exit")
        assert.equal(state.resetCount, 0, "a held tail must never be completed over")
        assert.equal(state.resetActive, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.stagedOps.length, 1, "the tail survives")
    })
})

// ================================================================
// Source-level contracts the unit tests above cannot reach
// ================================================================

describe("CP-036 §6.3 — the explicit path folds completion into the persisted candidate", () => {
    const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib")
    const stripComments = (s: string): string =>
        s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "")
    const execute = (): string =>
        stripComments(readFileSync(path.join(LIB, "tools", "execute.ts"), "utf8"))

    it("CONTROL: the scan discriminates over execute.ts", () => {
        assert.ok(execute().includes("projectPostInstallState"), "the scan finds a token that IS present")
    })

    it("both the candidate and the live install reach the completion verdict", () => {
        // "Did not persist => did not apply" must cover the COMPLETION, or a crash after
        // install would leave bytes claiming an applied queue with the reset still active.
        const verdicts = (execute().match(/qualifiesForResetCompletion\(/g) ?? []).length
        assert.equal(verdicts, 2, "execute.ts must decide completion in the candidate AND on install")
    })

    it("the candidate uses the settlement half, the live install the full completion", () => {
        assert.ok(execute().includes("settleAppliedReset(projected"), "candidate: settlement only")
        assert.ok(execute().includes("completeAppliedReset(state"), "live: full completion")
    })

    it("§7.4 — a completed reset is disclosed in the execute RESULT", () => {
        // Site (a) closes the phase inside the tool call, so `insertManagementContext`'s close
        // notice never fires. This line is the only in-model disclosure it has.
        assert.ok(
            execute().includes(
                "In-session reset completed: the staged queue applied and reset elevation closed.",
            ),
            "the §7.4 result line must be present and byte-exact",
        )
    })
})

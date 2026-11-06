import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// ================================================================
// CP-036 §4 — capacity-management evidence.
//
// Evidence means exactly one thing (§4.1): "at least one nonempty management
// queue has successfully applied in this session, under capacity conditions."
// It is a weak anti-first-action prerequisite, NOT a claim that the context is
// optimized, mature, high-signal, or at a plateau (DD-4).
//
// Three defects close here, and they are separable:
//   R-3  recording at phase EXIT is the wrong boundary
//   R-15 the old exit-time set never tested whether anything was managed, so a
//        capacity phase that timed out having managed NOTHING recorded evidence
//   R-4  a session pinned above the threshold never exits (PATH A), so real
//        management applied inside it could never establish eligibility
// ================================================================

let capturePreApplyEvidence: any
let qualifiesForCapacityEvidence: any
let createSessionState: any

before(async () => {
    ;({ capturePreApplyEvidence, qualifiesForCapacityEvidence } = await import(
        "../lib/state/reset-eligibility.js"
    ))
    ;({ createSessionState } = await import("../lib/state/state.js"))
})

type Capture = {
    wasResetActive: boolean
    phaseReason: string | null
    preApplyThresholdPct: number
    managementPhaseThreshold: number
    applyPath: "explicit" | "overflow"
}

/** A capture that qualifies: explicit path, above threshold, not a reset. */
const qualifying = (over: Partial<Capture> = {}): Capture => ({
    wasResetActive: false,
    phaseReason: "optimization-checkpoint",
    preApplyThresholdPct: 95,
    managementPhaseThreshold: 92,
    applyPath: "explicit",
    ...over,
})

describe("CP-036 §4.2 — the qualification rule", () => {
    it("CONTROL: a qualifying apply records evidence", () => {
        // Without this, every negative below could pass because nothing ever qualifies.
        assert.equal(qualifiesForCapacityEvidence(qualifying(), 3), true)
    })

    it("§4.3 non-events: a zero-op apply never qualifies, on either path", () => {
        // Covers empty execute, validation failure, and any zero-applied result: they all
        // arrive here with opCount 0.
        for (const applyPath of ["explicit", "overflow"] as const) {
            assert.equal(
                qualifiesForCapacityEvidence(qualifying({ applyPath }), 0),
                false,
                `${applyPath}: zero-op apply must record nothing`,
            )
        }
    })

    it("§4.3 — a reset's OWN apply never establishes the prerequisite for entering reset", () => {
        assert.equal(qualifiesForCapacityEvidence(qualifying({ wasResetActive: true }), 5), false)
        // ...and that holds even on the overflow path, which otherwise always qualifies.
        assert.equal(
            qualifiesForCapacityEvidence(
                qualifying({ wasResetActive: true, applyPath: "overflow" }),
                5,
            ),
            false,
        )
    })

    it("the overflow path qualifies by PATH, independent of phase reason and threshold", () => {
        // Overflow only applies a queue when the transport floor is binding, which is a
        // capacity condition by construction whatever the phase is nominally called.
        assert.equal(
            qualifiesForCapacityEvidence(
                qualifying({
                    applyPath: "overflow",
                    phaseReason: "optimization-checkpoint",
                    preApplyThresholdPct: 3,
                    managementPhaseThreshold: 92,
                }),
                1,
            ),
            true,
        )
    })

    it("capacity- and overflow-origin phases qualify regardless of utilization", () => {
        for (const phaseReason of ["capacity-threshold", "overflow"]) {
            assert.equal(
                qualifiesForCapacityEvidence(
                    qualifying({ phaseReason, preApplyThresholdPct: 1 }),
                    2,
                ),
                true,
                `${phaseReason} origin must qualify`,
            )
        }
    })

    it("an optimization-origin apply turns on the threshold BOUNDARY exactly", () => {
        // threshold-1 / at / +1 — the boundary §13.1 names. An off-by-one here would make
        // evidence either unreachable or too easy, and both are silent.
        const at = (pct: number) =>
            qualifiesForCapacityEvidence(
                qualifying({ phaseReason: "optimization-checkpoint", preApplyThresholdPct: pct }),
                1,
            )
        assert.equal(at(91), false, "below threshold must not qualify")
        assert.equal(at(92), true, "AT the threshold qualifies (>=)")
        assert.equal(at(93), true, "above threshold qualifies")
    })

    it("a disabled (zero) threshold qualifies nothing on the optimization path", () => {
        // A zero threshold has no boundary to be "at or above"; §4.2's `> 0` guard is what
        // stops every below-threshold checkpoint apply from recording evidence.
        assert.equal(
            qualifiesForCapacityEvidence(
                qualifying({
                    phaseReason: "optimization-checkpoint",
                    managementPhaseThreshold: 0,
                    preApplyThresholdPct: 99,
                }),
                4,
            ),
            false,
        )
    })
})

describe("CP-036 §4.2 — the capture uses the MANAGEMENT denominator", () => {
    it("threshold pct divides by usableCapacity, not the display ceiling", () => {
        // These differ for input-limited models, and §4.2 is explicit: "come from the same
        // helpers the phase machine uses — never the display ceiling." Chosen so the two
        // answers cannot be confused: 50% against usableCapacity, 25% against the display
        // ceiling. A test where they coincided would prove nothing.
        const state = createSessionState()
        state.contextAwareness.lastTokenCount = 50_000
        state.contextAwareness.usableCapacity = 100_000
        state.modelInputLimit = 200_000
        state.modelContextLimit = 400_000

        const capture = capturePreApplyEvidence(state, 92, "explicit")
        assert.equal(capture.preApplyThresholdPct, 50, "must use usableCapacity")
        assert.notEqual(capture.preApplyThresholdPct, 25, "must NOT use the display ceiling")
    })

    it("falls back to the context limit when usableCapacity is absent, and never divides by zero", () => {
        const state = createSessionState()
        state.contextAwareness.lastTokenCount = 50_000
        state.contextAwareness.usableCapacity = null
        state.modelContextLimit = 200_000
        assert.equal(capturePreApplyEvidence(state, 92, "explicit").preApplyThresholdPct, 25)

        const blank = createSessionState()
        blank.contextAwareness.lastTokenCount = 10
        blank.contextAwareness.usableCapacity = null
        blank.modelContextLimit = null
        assert.equal(
            capturePreApplyEvidence(blank, 92, "explicit").preApplyThresholdPct,
            0,
            "no denominator must yield 0, not NaN or Infinity",
        )
    })

    it("captures the live reset/phase facts as-of the call", () => {
        const state = createSessionState()
        state.resetActive = true
        state.phaseReason = "capacity-threshold"
        const capture = capturePreApplyEvidence(state, 92, "overflow")
        assert.equal(capture.wasResetActive, true)
        assert.equal(capture.phaseReason, "capacity-threshold")
        assert.equal(capture.applyPath, "overflow")
        assert.equal(capture.managementPhaseThreshold, 92)
    })
})

describe("CP-036 change 4 — the exit-time assignment is gone (R-3/R-15)", () => {
    const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib")
    const inject = () => readFileSync(path.join(LIB, "messages", "inject.ts"), "utf8")
    const phaseLifecycle = () => readFileSync(path.join(LIB, "state", "phase-lifecycle.ts"), "utf8")
    const stripComments = (s: string): string =>
        s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "")

    it("inject.ts no longer SETS the evidence flag true", () => {
        // R-15's exact shape: the old site set evidence for every capacity-threshold exit
        // without testing whether anything had been managed.
        assert.ok(
            !stripComments(inject()).includes("capacityManagementOccurred = true"),
            "the exit-time evidence assignment must not return to inject.ts",
        )
    })

    it("CONTROL: the same scan discriminates over inject.ts", () => {
        // Proves the negative above is a fact about the CODE and not about the SEARCH. The
        // original control used `capacityManagementOccurred = false` as its known-present
        // specimen; CP-036 §6 relocated that clear into `settleAppliedReset`, so the control
        // needs a specimen that still lives in this file. `insertManagementContext` is the
        // module's principal export and cannot vanish while this scan is meaningful — if the
        // read, the path or `stripComments` breaks, this fails loudly instead of letting the
        // negative pass vacuously.
        assert.ok(
            stripComments(inject()).includes("insertManagementContext"),
            "control: the scan must find a token that IS present in inject.ts",
        )
    })

    it("CONTROL: the evidence CLEAR still exists, at its relocated home", () => {
        // The other half of the relocation: §6 moved the clear rather than dropping it. Same
        // instrument, applied to the file that now owns it.
        assert.ok(
            stripComments(phaseLifecycle()).includes("capacityManagementOccurred = false"),
            "control: settleAppliedReset must still clear the evidence flag",
        )
    })

    it("§6.2 — the reset settlement no longer lives in inject.ts at all", () => {
        // Stronger than the `= true` negative above, and a different contract: §6.2 single-homes
        // the settlement in `completeAppliedReset` so completion sites (a) and (b) cannot
        // diverge. An assignment of EITHER polarity here would mean the settlement had been
        // re-inlined at the exit path — the same notice/handler drift class (R-1) this CP exists
        // to close. The `capacityManagementOccurred:` log field at the E.12 site is a read, not
        // an assignment, and is deliberately not matched.
        assert.ok(
            !stripComments(inject()).includes("capacityManagementOccurred ="),
            "the reset settlement must stay single-homed in completeAppliedReset",
        )
    })

    it("both apply boundaries now carry the qualification", () => {
        const execute = readFileSync(path.join(LIB, "tools", "execute.ts"), "utf8")
        // The overflow apply boundary is the v2 floor's tier-zero adoption; v1's own tier zero
        // (`hooks.ts` applyQueueOnOverflowPreflight) was removed from the 3.x line.
        const floor = readFileSync(path.join(LIB, "host", "v2", "floor.ts"), "utf8")
        for (const [name, src] of [
            ["tools/execute.ts", execute],
            ["host/v2/floor.ts", floor],
        ] as const) {
            assert.ok(
                stripComments(src).includes("qualifiesForCapacityEvidence"),
                `${name}: the apply boundary must consult §4.2's qualification`,
            )
        }
        // The explicit path must set it in BOTH the persisted candidate and live state, or
        // "did not persist => did not apply" would not cover the evidence.
        const setSites = (stripComments(execute).match(/capacityManagementOccurred = true/g) ?? [])
            .length
        assert.equal(setSites, 2, "execute.ts must set evidence in the candidate AND on install")
    })
})

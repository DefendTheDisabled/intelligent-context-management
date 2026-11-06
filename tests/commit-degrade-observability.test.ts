import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { TEST_ORDINARY_EPOCH } from "./ordinary-epoch-fixture.js"
import { compileQueue } from "../lib/state/staged-queue.js"
import { withBoundEffects } from "../lib/tools/execute.js"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"

/** Real Core rejection/acceptance, not v1's unbound-apply route. An accepted degraded batch's operator
 * warning is drained in the request driver's `prepared` hook (`host-v2-degrade-warning.test.ts`).
 * Legacy imported/degraded-unit disclosure remains an M3 obligation. */
async function nativeRejectedFloor(mode: "commit" | "both") {
    const h = await createA3Fixture({ carrier: "allow", floorFault: mode,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
    try {
        await h.prepare("msg_degrade_warm")
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.stage("Evidence retained as a compact summary.")
        const queue = [...state.stagedOps]
        await h.complete("msg_degrade_large", undefined,
            [tool("call_recovery", "recoverable output ".repeat(40000))])
        h.window(40000)
        const before = await h.prepare("msg_degrade_floor", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true)
        const graph = structuredClone(state.outputAuthority)
        const outcome = await h.floor(before)
        const after = await h.prepare("msg_degrade_floor", 0, { promote: false, finish: false })
        assert.equal(state.stagedOps.length, queue.length)
        queue.forEach((op, index) => assert.equal(state.stagedOps[index], op,
            "rejected primary application never consumes the actual Native plan"))
        assert.deepEqual(state.outputAuthority, graph, "no rejected synthesis is installed")
        assert.equal(state.pendingDegradeWarnings, 0, "atomic refusal is not a degraded apply")
        if (mode === "commit") {
            assert.equal(outcome.floor.accepted, "fallback", JSON.stringify(outcome))
            assert.ok(state.overflowWithheldCallIds.has("call_recovery"))
            assert.ok(after.projection.figure < before.projection.figure)
            assert.ok(after.projection.figure <= 40000, "actual accepted fallback recovers sendability")
        } else {
            assert.equal(outcome.floor.accepted, "none", JSON.stringify(outcome))
            assert.equal(state.overflowWithheldCallIds.size, 0, "rejected fallback is not adopted either")
        }
    } finally { await h.close() }
}

/**
 * CP-038 degrade observability - audit findings F-5, F-6, F-7.
 *
 * A "degrade" is one specific outcome: the queue APPLIES but no journal records prove it, so
 * those compressions are legacy-grade and, in v1, permanently not exact-undoable. On 3.x Core's
 * author-row lifetime undoes them like exact records (`host-v2-floor.test.ts` "FLAG C undo").
 *
 * ICM 3.x: the F-5/F-6/F-7 cases here drove the shared binder through v1's overflow tier zero
 * (`applyQueueOnOverflowPreflight`), which was removed from this line, together with its CB-4
 * `retained-and-withheld` decline and its stale-preserve refusal arm. Their shared-binder duties
 * stay guarded through the live explicit `execute-management` entry:
 *   - F-7 compile-invalid signature (missing authored key -> `Commit boundary unresolved`,
 *     `applied-without-records`, no records, one operator warning): `tool-staging.test.ts`
 *     "falls back to the name scan and degrades when invocation callID is absent", and
 *     `cp054-production-proof.test.ts` A-T10/11/12 `missing-authored-key`;
 *   - F-7/F-6 bound positive control and F-5 "Commit boundary bound" with opCount/keyedOps:
 *     `tool-staging.test.ts` "CP-ctx-055 8.1 - same-message compress attribution", whose
 *     degrading case now also asserts F-5's negative control;
 *   - F-6 channels: `bind-support-exports.test.ts` "noteCommitDegraded";
 *   - stale-preserve refusal atomicity: `cp054-production-proof.test.ts` A-T11/12 execute arm.
 * The v2 floor's own null-bind degraded application and CB-4 retention are
 * `host-v2-floor.test.ts` "M2fix S1 genuine null bind" and "M2fix S1 genuine CB4"; v1's stale-epoch
 * decline returned to the v2 floor as "FLAG A" there.
 */

const AUTHORED_KEY = {
    messageOrdinal: 1,
    messageCreatedAt: 200,
    messageId: "a1",
    partIndex: 1,
    partId: "prt_cmp",
    callId: "call_cmp",
}

describe("R47 replacement for F-6's v1 unbound-apply warning publisher", () => {
    // Native applies through atomic Core receipts; rejection is not an unbound
    // success. These concrete replacements do NOT dispose of M3's disclosure of
    // imported legacy-grade units or the explicit-execute degrade tests named above.
    it("Native rejected primary: accepted fallback retains the plan without a degraded apply", async () => {
        await nativeRejectedFloor("commit")
    })
    it("Native negative control: two rejected batches install neither synthesis nor withholding", async () => {
        await nativeRejectedFloor("both")
    })
})

/**
 * F-25 — a degraded execute must not over-report its savings.
 *
 * §6.2: a target swallowed by a compress in the SAME queue and not explicitly preserved is
 * `subsumed`, and subsumed carries ZERO credit — the output leaves with its parent, so
 * counting it as well counts the same tokens twice. The bound path honours that through
 * `finalSignedDelta`. The degrade path returned `candidate.totalDelta`, which sums every op
 * unconditionally, so a degraded execute containing a prune swallowed by a compress
 * over-reported — in the surface the agent reads.
 */
describe("F-25: the degraded total excludes subsumed intents, as the bound total does", () => {
    const CURRENCY: any = {
        ordinaryCounterId: "c",
        ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
        reading: { messageId: "a1", stepPartId: "sf1", createdAt: 200 },
        overflowCounterId: "o",
        provider: "p",
        model: "m",
        tokenizer: "t",
    }

    /** A prune whose target a compress in the same queue swallows. */
    function swallowedPair(preserved: boolean): any[] {
        return [
            {
                seq: 1,
                counterEpoch: TEST_ORDINARY_EPOCH,
                tool: "prune",
                callIDs: ["call_x"],
                plannedDelta: 100,
                origins: new Map(),
                authoredKey: { ...AUTHORED_KEY, partIndex: 0, partId: "p0", callId: "call_x" },
            },
            {
                seq: 2,
                counterEpoch: TEST_ORDINARY_EPOCH,
                tool: "compress",
                plannedDelta: 900,
                origins: new Map(),
                authoredKey: AUTHORED_KEY,
                anchorMessageId: "u1",
                expandedSummary: "S",
                consumedBlockIds: [],
                manageableToolIds: ["call_x"],
                manageableMessageIds: ["u1"],
                preserveCallIds: preserved ? ["call_x"] : [],
                newSummaryTokens: 20,
                liveRemoved: 920,
            },
        ]
    }

    const appliedWith = (total: number): any => ({
        opCount: 2,
        totalDelta: total,
        preAnchorDelta: 0,
        postAnchorDelta: total,
        perOpSummaries: [],
    })

    /**
     * CP-ctx-058 §5.3 step 4 — `withBoundEffects` now takes the APPLIED RECORD rather than
     * `(bound, ops)`. A record that is not `bound-real` selects the identity branch, which is the
     * same branch `bound === null` used to select, so every duty below is unchanged.
     */
    const degradedRecord = (total: number): any => ({
        representation: "staged-placeholder",
        totalDelta: total,
        preAnchorDelta: 0,
        postAnchorDelta: total,
        legacyTotalDelta: total,
        legacyPreAnchorDelta: 0,
        legacyPostAnchorDelta: total,
        credit: 0,
        perIntentSummaryAfter: new Map(),
        // Kept PRODUCTION-SHAPED even though this literal is `any`. The escape hatch is why the
        // field's absence did not fail typecheck here, and an absent map would throw in the line
        // -item builder the moment this fixture grew a compress row — a defect the current early
        // return happens to hide rather than prevent (technique 11: a fixture literal for a field
        // another module computes is a premise, and premises are asserted, not assumed).
        perIntentSiblingDelta: new Map(),
    })

    it("no longer corrects at this seam — the candidate arrives already reconciled", () => {
        // Gate C re-audit 4 MOVED THIS CORRECTION UPSTREAM, and the move is the finding rather
        // than a refactor. F-25 subtracted the swallowed prune here because the candidate summed
        // every operation unconditionally. That was a late compensating subtraction in a separate
        // arithmetic home, and it reached `totalDelta`/`legacyTotalDelta` ONLY — so the candidate's
        // anchor partitions and its credit still carried the covered operation. Overflow consumed
        // those unreduced V2 deltas (99,371 against a correct 99,483) and the degraded install
        // persisted 629 credit where 517 was owed.
        //
        // `computeQueueApplication` now derives every candidate quantity from
        // `countedContributions`, so by the time a real `applied` reaches this function the
        // swallowed prune is already excluded. Correcting again here would double-subtract.
        // `appliedWith` is a HAND-BUILT total that the producer no longer emits, so what this
        // asserts is the seam's new contract: identity.
        const ops = swallowedPair(false)
        const degraded = withBoundEffects(appliedWith(1000), degradedRecord(1000))
        assert.equal(degraded.totalDelta, 1000, "the seam is identity; it subtracts nothing")

        // The parity invariant itself is unchanged and still asserted against the compiler, which
        // remains the authoritative number. End-to-end parity across explicit-bound,
        // explicit-degraded and overflow auto-apply is pinned by `gatec5-per-target-subsumption`.
        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.valid, true, "precondition: the fixture compiles")
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 900)
    })

    it("POSITIVE CONTROL: an explicitly PRESERVED target still counts, on both paths", () => {
        // Without this the test above could pass by subtracting unconditionally — which would
        // under-report a preserved target instead of over-reporting a subsumed one.
        const ops = swallowedPair(true)
        const degraded = withBoundEffects(appliedWith(1000), degradedRecord(1000))

        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 1000)
        assert.equal(degraded.totalDelta, 1000)
    })

    it("the identity branch reports the INSTALL's numbers, not the record's", () => {
        // SUPERSEDED DUTY, named per gate 2. This case used to be "leaves a queue with nothing
        // subsumed exactly as it was", varying `ops` to show the seam ignored queue shape. `ops`
        // no longer reaches this function at all — CP-ctx-058 §5.3 step 4 replaced `(bound, ops)`
        // with the applied record — so that variation could only have produced a third copy of
        // the two identity assertions above, which a mutation could not tell apart.
        //
        // What replaces it discriminates something the other two cannot. Tests 1 and 2 pass a
        // record whose totals EQUAL `applied`'s, so a mutation making the identity branch
        // substitute from the record would leave both green. Here the two disagree deliberately:
        // only a genuine fall-through returns 900.
        assert.equal(
            withBoundEffects(appliedWith(900), degradedRecord(12_345)).totalDelta,
            900,
            "a non-bound-real record must not have its totals substituted",
        )
    })
})

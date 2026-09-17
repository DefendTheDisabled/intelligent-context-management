import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    assignLegacyBlockIds,
    degradedCompressRecords,
    legacyOmitFloor,
    replayCompressionJournal,
} from "../lib/state/compress-journal.js"
import { computeStoredSummaryFingerprint } from "../lib/state/fingerprints.js"
import {
    intentDispositions,
    settleFailedManagementAttempt,
    stageOperation,
} from "../lib/state/staged-queue.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import type {
    CompressJournal,
    CompressSummary,
    StagedOperation,
    StagedOperationDraft,
} from "../lib/state/types.js"

/**
 * Direct exercise of the compression-journal and staged-queue support exports.
 *
 * Each of these five is a rule that was extracted BECAUSE two call sites had drifted apart,
 * so the property that matters is not "it returns something sensible" but "it returns the
 * answer the second caller needs". The cases below are written against the divergence each
 * one closed: the omit floor that was empty on the bind side, the degrade path that had no
 * compiled plan to read dispositions from, the running maximum that manufactured duplicate
 * block IDs, and the failure settle that performed four acts out of five.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

function summary(over: Record<string, unknown>): CompressSummary {
    return {
        anchorMessageId: "m1",
        summary: "SUMMARY",
        ...over,
    } as unknown as CompressSummary
}

// ---------------------------------------------------------------------------

describe("legacyOmitFloor", () => {
    it("normalizes the durable floor in stable first-seen order", () => {
        const floor = legacyOmitFloor({
            outputAuthority: { legacyCompressedMessageIds: ["seeded-first", "shared", "seeded-first", "seeded-last"] },
        } as any)
        assert.deepEqual(floor, ["seeded-first", "shared", "seeded-last"])
    })

    it("reads a current CB-3 omission from its sole durable authority", () => {
        // CP-ctx-051 B1 moved direct and exact-ancestry omissions into the durable floor before
        // B2 retired the flat writer. A degraded record still carries no record-local omission
        // array, so this field alone must render the omission.
        const floor = legacyOmitFloor({
            outputAuthority: { legacyCompressedMessageIds: ["degraded-omission"] },
        } as any)
        assert.deepEqual(floor, ["degraded-omission"])
    })

    it("ignores planted legacy flat input after the authority switch", () => {
        const floor = legacyOmitFloor({
            manage: { messageIds: ["flat-only"] },
            outputAuthority: { legacyCompressedMessageIds: ["seeded"] },
        } as any)
        assert.deepEqual(floor, ["seeded"])
    })

    it("tolerates the durable floor being absent", () => {
        assert.deepEqual(legacyOmitFloor({ outputAuthority: {}, manage: {} } as any), [])
    })

    it("GOVERNANCE: the durable floor is what a legacy-grade record's omission comes from", () => {
        // ⚠ CP-ctx-058 L6 FIXES — THE ORPHANED RESERVED INTENT, GIVEN ITS HOME. The L6 manifest
        // carried a displaced intent with no test anywhere: "a legacy-grade compression record (no
        // bound commit boundary) is treated as bound, so `legacyOmitFloor` stops governing what it
        // may omit." §7.57 re-aimed the row that used to carry it and recorded the duty as LIVE but
        // homeless. This is the home.
        //
        // ⚠ WHY THE FOUR CASES ABOVE DO NOT ALREADY COVER IT, which is technique 11 exactly: they
        // hand-write a state and call the function, so they establish what `legacyOmitFloor`
        // RETURNS and nothing whatever about whether a consumer reads it. A floor that governed
        // nothing would satisfy all four. This drives the REAL producer of a legacy-grade record
        // and the REAL replay that consumes the floor.
        //
        // The duty, stated exactly: a legacy-grade record carries no record-local omission array,
        // so the durable floor is its SOLE authority for what it may omit.
        const [record] = degradedCompressRecords({
            journal: [] as unknown as CompressJournal,
            created: [
                {
                    blockId: 9,
                    anchorMessageId: "m-legacy-anchor",
                    storedSummary: "LEGACY BODY",
                    consumedBlockIds: [],
                },
            ],
        })
        // PREMISES, not decoration. If the record carried a bound commit boundary it would not be
        // legacy-grade, and if it carried its own omission set the floor would not be its sole
        // authority — either way the assertion below would pass for the wrong reason.
        assert.equal(record.kind, "legacy-compress", "PREMISE: the producer emitted a LEGACY-grade record")
        assert.deepEqual(
            record.commit,
            { kind: "legacy-unanchored" },
            "PREMISE: it carries no bound commit boundary — which is what makes it legacy-grade",
        )
        assert.ok(
            !("omittedMessageIds" in record),
            "PREMISE: a legacy-grade record carries NO record-local omission set, so the floor is the only authority there is",
        )

        const replay = (floor: readonly string[]) =>
            replayCompressionJournal({
                journal: [record] as unknown as CompressJournal,
                legacyCompressedMessageIds: floor,
                commitSurvives: () => true,
            })

        const governed = replay(
            legacyOmitFloor({
                outputAuthority: { legacyCompressedMessageIds: ["omitted-by-floor"] },
            } as any),
        )
        assert.ok(
            governed.activeBlocks.has(9),
            "PREMISE: the legacy record survived replay, so there was a record for the floor to govern",
        )
        assert.equal(
            governed.omittedMessageIds.has("omitted-by-floor"),
            true,
            "the durable floor governs what a legacy-grade record omits",
        )

        // ⚠ THE CONFUSABLE NEGATIVE, ONE VARIABLE CHANGED: the identical record through the
        // identical replay, with the floor carrying nothing. Without it, a replay that omitted the
        // message for some unrelated reason — or one that omitted everything — would satisfy the
        // assertion above just as well.
        const ungoverned = replay(
            legacyOmitFloor({ outputAuthority: { legacyCompressedMessageIds: [] } } as any),
        )
        assert.ok(ungoverned.activeBlocks.has(9), "PREMISE: the control replayed the same record")
        assert.equal(
            ungoverned.omittedMessageIds.has("omitted-by-floor"),
            false,
            "CONTROL: with an empty floor nothing else omits it — so the omission above IS the floor doing work",
        )
    })
})

describe("degradedCompressRecords", () => {
    const journal = [
        {
            kind: "exact-compress",
            createdBlockId: 1,
            anchorMessageId: "m-anchor-1",
            storedSummary: "PRODUCER ONE",
        },
    ] as unknown as CompressJournal

    it("emits a legacy-unanchored record carrying the consumption it recorded", () => {
        const [record] = degradedCompressRecords({
            journal,
            created: [
                {
                    blockId: 7,
                    anchorMessageId: "m-new",
                    storedSummary: "NEW BODY",
                    consumedBlockIds: [1],
                },
            ],
        })

        assert.equal(record.kind, "legacy-compress")
        assert.equal(record.createdBlockId, 7)
        assert.equal(record.anchorMessageId, "m-new")
        assert.equal(record.storedSummary, "NEW BODY")
        // Makes no exactness claim: always survives replay, never exact-undoable.
        assert.deepEqual(record.commit, { kind: "legacy-unanchored" })

        const edges = (record as any).consumedBlocks
        assert.equal(edges.length, 1, "the consumption it records is real")
        assert.equal(edges[0].blockId, 1)
        assert.equal(edges[0].producerKind, "exact-compress", "resolved from the composed journal")
        assert.equal(edges[0].anchorMessageId, "m-anchor-1")
        assert.equal(
            edges[0].storedSummaryFingerprint,
            computeStoredSummaryFingerprint("PRODUCER ONE"),
            "the producer's fingerprint, not the new block's",
        )
    })

    it("yields no edge for a consumed block with no resolvable producer", () => {
        // The discriminating control. Fabricating an edge here would put an unverifiable
        // producer claim into the graph; omitting the record entirely would lose the created
        // block. The contract is that the RECORD is still emitted and the EDGE is dropped.
        const [record] = degradedCompressRecords({
            journal,
            created: [
                {
                    blockId: 8,
                    anchorMessageId: "m-new",
                    storedSummary: "NEW BODY",
                    consumedBlockIds: [999],
                },
            ],
        })

        assert.equal(record.createdBlockId, 8, "the record survives")
        assert.ok(
            !("consumedBlocks" in record),
            "no edges resolved, so the key is omitted rather than emitted empty",
        )
    })
})

describe("assignLegacyBlockIds", () => {
    it("does not manufacture a collision when a later record already holds the low ID", () => {
        // The exact input the replaced running maximum got wrong: it assigned 1 to the first
        // record, advanced to 2, then left the second — already 1 — alone, producing two
        // records holding b1. Under CJ-4.4 a duplicate active block ID now fails closed at
        // load, so this would abort the session rather than degrade quietly.
        const summaries = [summary({}), summary({ blockId: 1 })]
        const { duplicateBlockIds } = assignLegacyBlockIds(summaries)

        assert.equal((summaries[0] as any).blockId, 2, "fills from the lowest UNRESERVED id")
        assert.equal((summaries[1] as any).blockId, 1, "an explicit id is never moved")
        assert.deepEqual(duplicateBlockIds, [], "no collision was created")
    })

    it("fills several gaps from the unused ids, ascending", () => {
        const summaries = [summary({ blockId: 2 }), summary({}), summary({}), summary({ blockId: 4 })]
        assignLegacyBlockIds(summaries)
        assert.deepEqual(
            summaries.map((entry) => (entry as any).blockId),
            [2, 1, 3, 4],
        )
    })

    it("treats 0, negatives, non-integers and non-numbers as absent", () => {
        // None of these can address a block, so each is filled rather than trusted — and a
        // reservation pass that trusted them would reserve nonsense and skew every fill.
        const summaries = [
            summary({ blockId: 0 }),
            summary({ blockId: -3 }),
            summary({ blockId: 1.5 }),
            summary({ blockId: "2" }),
        ]
        assignLegacyBlockIds(summaries)
        assert.deepEqual(
            summaries.map((entry) => (entry as any).blockId),
            [1, 2, 3, 4],
        )
    })

    it("reports a duplicate already on disk without repairing it", () => {
        // Renumbering a record whose id other persisted state may reference would trade a
        // visible collision for a silent mis-binding.
        const summaries = [summary({ blockId: 3 }), summary({ blockId: 3 })]
        const { duplicateBlockIds } = assignLegacyBlockIds(summaries)
        assert.deepEqual(duplicateBlockIds, [3])
        assert.deepEqual(
            summaries.map((entry) => (entry as any).blockId),
            [3, 3],
            "reported, not repaired",
        )
    })
})

describe("settleFailedManagementAttempt", () => {
    function stagedState() {
        const state = createSessionState()
        stageOperation(state, {
            tool: "prune",
            callIDs: ["c0"],
            plannedDelta: 100,
            origins: new Map(),
        } as unknown as StagedOperationDraft)
        stageOperation(state, {
            tool: "prune",
            callIDs: ["c1"],
            plannedDelta: 100,
            origins: new Map(),
        } as unknown as StagedOperationDraft)
        return state
    }

    it("retains the whole queue while marking the attempt unresolved", () => {
        // The central promise, and the one an assertion on the flags alone would miss: a
        // settle that dropped the queue would still set both flags and still be catastrophic,
        // because a queue discarded at phase close is discarded whole.
        const state = stagedState()
        const seqsBefore = state.stagedOps.map((op) => op.seq)

        settleFailedManagementAttempt(state, noopLogger, { stage: "commit", error: new Error("x") })

        assert.deepEqual(state.stagedOps.map((op) => op.seq), seqsBefore, "queue retained whole")
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
    })

    it("reports the failing stage and both queue readings", () => {
        const errors: Array<{ message: string; payload: any }> = []
        const logger: any = {
            info() {},
            debug() {},
            warn() {},
            error(message: string, payload: any) {
                errors.push({ message, payload })
            },
        }
        const state = stagedState()

        settleFailedManagementAttempt(state, logger, { stage: "overflow-commit", error: "boom" })

        assert.equal(errors.length, 1)
        assert.match(errors[0].message, /nothing applied, queue retained whole/)
        assert.equal(errors[0].payload.stage, "overflow-commit", "the failing stage travels")
        assert.deepEqual(errors[0].payload.attempted, [1, 2], "defaults to the staged seqs")
        assert.deepEqual(errors[0].payload.retained, [1, 2])
        assert.equal(errors[0].payload.error, "boom")
    })

    it("is idempotent, so a second settle after prepare already settled costs nothing", () => {
        const state = stagedState()
        const observable = () => ({
            seqs: state.stagedOps.map((op) => op.seq),
            succeeded: state.lastManagementSucceeded,
            retry: state.turnHasUnresolvedManagementRetry,
            cooldown: state.cooldownPending,
            steps: state.stepsSinceManagement,
        })

        settleFailedManagementAttempt(state, noopLogger, { stage: "prepare", error: new Error("a") })
        const afterFirst = observable()
        settleFailedManagementAttempt(state, noopLogger, { stage: "commit", error: new Error("b") })

        assert.deepEqual(observable(), afterFirst, "every act is an assignment to a fixed value")
    })
})

describe("intentDispositions", () => {
    function prune(seq: number, callIDs: string[]): StagedOperation {
        return { seq, tool: "prune", plannedDelta: 10, origins: new Map(), callIDs } as any
    }

    function compress(seq: number, over: Record<string, unknown> = {}): StagedOperation {
        return {
            seq,
            tool: "compress",
            plannedDelta: 900,
            origins: new Map(),
            anchorMessageId: "m2",
            expandedSummary: "s",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: [],
            preserveCallIds: [],
            newSummaryTokens: 50,
            liveRemoved: 950,
            ...over,
        } as any
    }

    it("marks a swallowed, unpreserved target subsumed — the zero-credit case", () => {
        // Subsumed carries ZERO credit: the output leaves with its parent, so counting it as
        // well would count the same tokens twice. This is precisely what the degrade path got
        // wrong when it read `candidate.totalDelta`, which sums every op unconditionally.
        const dispositions = intentDispositions([
            prune(1, ["swallowed"]),
            compress(2, { manageableToolIds: ["swallowed"] }),
        ])
        assert.equal(dispositions.get(1), "subsumed")
        assert.equal(dispositions.get(2), "visible", "the compress itself is visible")
    })

    it("marks the same target preserved when the compress explicitly preserves it", () => {
        // The calibrated discrimination: identical to the case above except for
        // `preserveCallIds`. The parent survives, so the stub is visible in it.
        const dispositions = intentDispositions([
            prune(1, ["swallowed"]),
            compress(2, { manageableToolIds: ["swallowed"], preserveCallIds: ["swallowed"] }),
        ])
        assert.equal(dispositions.get(1), "preserved")
    })

    it("marks an untouched target visible", () => {
        const dispositions = intentDispositions([
            prune(1, ["elsewhere"]),
            compress(2, { manageableToolIds: ["other"] }),
        ])
        assert.equal(dispositions.get(1), "visible")
    })

    it("judges a multi-ID prune by its FIRST target, matching the incumbent rule", () => {
        // Stated as deliberate in the source ("`targets[0]` matches the incumbent rule
        // exactly, including for a multi-ID prune"). Pinned because it is surprising: the
        // second call ID is swallowed and the op is still visible, so a future change to
        // an any-target rule is a behavioural change that must be made knowingly.
        const dispositions = intentDispositions([
            prune(1, ["head", "swallowed-tail"]),
            compress(2, { manageableToolIds: ["swallowed-tail"] }),
        ])
        assert.equal(dispositions.get(1), "visible")
    })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    CompressionGraphError,
    UnrenderableCompressionError,
    assertRenderable,
    deriveCompressionView,
    getParentDisposition,
    legacyRecordsFromV3,
    replayCompressionJournal,
    validateCompressionGraph,
} from "../lib/state/compress-journal.js"
import { computeStoredSummaryFingerprint } from "../lib/state/fingerprints.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import type {
    CommitBoundary,
    CompressJournal,
    ExactCompressCommitRecord,
    LegacyCompressRecord,
    WithParts,
} from "../lib/state/types.js"

// ================================================================
// Fixtures
// ================================================================

function message(id: string, parts: any[] = [], created = 1000): WithParts {
    return { info: { id, time: { created } } as any, parts }
}

function toolPart(id: string, callID: string): any {
    return {
        id,
        sessionID: "ses",
        messageID: "m",
        type: "tool",
        callID,
        tool: "read",
        state: { status: "completed", input: {}, output: "o", title: "t", metadata: {}, time: { start: 1, end: 2 } },
    }
}

const SURVIVES: CommitBoundary = { kind: "legacy-unanchored" }
const alwaysSurvives = () => true

function exact(
    blockId: number,
    opts: Partial<ExactCompressCommitRecord> & { anchor?: string } = {},
): ExactCompressCommitRecord {
    const anchor = opts.anchor ?? `anchor${blockId}`
    const removable = opts.removableMessageIds ?? [`r${blockId}`]
    const retained = opts.retainedMessageIds ?? []
    return {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: blockId,
            messageCreatedAt: 1000 + blockId,
            messageId: `m${blockId}`,
            partIndex: 0,
            partId: `p${blockId}`,
            callId: `c${blockId}`,
        },
        selectedSourceMessageIds: opts.selectedSourceMessageIds ?? [...removable, ...retained],
        removableMessageIds: removable,
        omittedMessageIds: opts.omittedMessageIds ?? [...removable],
        retainedMessageIds: retained,
        marginallyNewlyOmittedMessageIds: opts.marginallyNewlyOmittedMessageIds ?? [],
        inducedOutputIds: opts.inducedOutputIds ?? [],
        createdBlockId: blockId,
        anchorMessageId: anchor,
        storedSummary: opts.storedSummary ?? `[Compressed conversation b${blockId}] body`,
        consumedBlocks: opts.consumedBlocks ?? [],
        preserveEvidence: opts.preserveEvidence ?? [],
        commit: opts.commit ?? SURVIVES,
        originProof: { kind: "bound-candidate", originBoundFingerprint: `origin${blockId}` },
        forkLineage: [],
        recordIntegrityFingerprint: `integrity${blockId}`,
    }
}

function legacy(blockId: number, anchor = `anchor${blockId}`): LegacyCompressRecord {
    return {
        kind: "legacy-compress",
        createdBlockId: blockId,
        anchorMessageId: anchor,
        storedSummary: `[Compressed conversation b${blockId}] legacy body`,
        commit: { kind: "legacy-unanchored" },
        originProof: { kind: "legacy-migration", originMigrationFingerprint: `mig${blockId}` },
        forkLineage: [],
        recordIntegrityFingerprint: `li${blockId}`,
    }
}

/** A consumed edge that matches its producer, so CJ-4.4's checks pass. */
function edgeTo(producer: ExactCompressCommitRecord | LegacyCompressRecord) {
    return {
        blockId: producer.createdBlockId,
        producerKind: producer.kind,
        anchorMessageId: producer.anchorMessageId,
        storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
    }
}

const rawWith = (ids: string[]) => buildRawMessageIndex(ids.map((id) => message(id)))

// ================================================================
// CJ-1 survival-filtered replay
// ================================================================
describe("CJ-1 survival-filtered replay", () => {
    it("legacy records form the ordered active base", () => {
        const journal: CompressJournal = [legacy(2), legacy(1)]
        const r = replayCompressionJournal({
            journal,
            legacyCompressedMessageIds: ["old1"],
            raw: rawWith(["anchor1", "anchor2"]),
            commitSurvives: alwaysSurvives,
        })
        assert.deepEqual([...r.activeBlocks.keys()], [1, 2], "ascending createdBlockId")
        assert.deepEqual([...r.omittedMessageIds], ["old1"])
    })

    it("a surviving exact record adds its block and unions its omissions", () => {
        const r = replayCompressionJournal({
            journal: [exact(1, { omittedMessageIds: ["r1", "extra"] })],
            legacyCompressedMessageIds: ["floor"],
            raw: rawWith(["anchor1"]),
            commitSurvives: alwaysSurvives,
        })
        assert.deepEqual([...r.activeBlocks.keys()], [1])
        assert.deepEqual([...r.omittedMessageIds].sort(), ["extra", "floor", "r1"])
    })

    it("a record whose commit did NOT survive is skipped — that skip IS the undo", () => {
        const r = replayCompressionJournal({
            journal: [exact(1)],
            legacyCompressedMessageIds: [],
            raw: rawWith(["anchor1"]),
            commitSurvives: () => false,
        })
        assert.equal(r.activeBlocks.size, 0)
        assert.equal(r.omittedMessageIds.size, 0, "its omissions stop applying, so the messages re-appear")
        assert.deepEqual(r.skippedBlockIds, [1])
    })

    it("the legacy FLOOR survives an undone exact record (CJ-8: always unioned)", () => {
        const r = replayCompressionJournal({
            journal: [exact(1)],
            legacyCompressedMessageIds: ["floor"],
            raw: rawWith(["anchor1"]),
            commitSurvives: () => false,
        })
        assert.deepEqual([...r.omittedMessageIds], ["floor"])
    })

    // The case that looks like it needs special handling and does not.
    it("deep stack b1→b2→b3, undo ONLY b3 ⇒ active {b2}, not {b1,b2}", () => {
        const b3Commit: CommitBoundary = { kind: "tool-call", messageId: "m3", partId: "p3", callId: "c3" }
        const b1 = exact(1)
        const b2 = exact(2, { consumedBlocks: [edgeTo(b1)] })
        const b3 = exact(3, { consumedBlocks: [edgeTo(b2)], commit: b3Commit })

        const r = replayCompressionJournal({
            journal: [b1, b2, b3],
            legacyCompressedMessageIds: [],
            raw: rawWith(["anchor1", "anchor2", "anchor3"]),
            // Only b3's commit is gone; b1 and b2 keep the shared SURVIVES boundary.
            commitSurvives: (c) => c !== b3Commit,
        })
        // b3 skipped ⇒ b1 never re-added; b2 survives and consumed b1.
        assert.deepEqual([...r.activeBlocks.keys()], [2])
    })

    it("when b2's boundary also disappears, b1 re-enters if it survives", () => {
        const b1 = exact(1)
        const goneCommit: CommitBoundary = { kind: "legacy-message", messageId: "gone" }
        const b2 = exact(2, { consumedBlocks: [edgeTo(b1)], commit: goneCommit })

        const r = replayCompressionJournal({
            journal: [b1, b2],
            legacyCompressedMessageIds: [],
            raw: rawWith(["anchor1", "anchor2"]),
            commitSurvives: (c) => c.kind !== "legacy-message",
        })
        assert.deepEqual([...r.activeBlocks.keys()], [1], "b1 was never consumed, because b2 never applied")
    })

    it("an exact record consuming a LEGACY base block removes it", () => {
        const base = legacy(1)
        const r = replayCompressionJournal({
            journal: [base, exact(2, { consumedBlocks: [edgeTo(base)] })],
            legacyCompressedMessageIds: [],
            raw: rawWith(["anchor1", "anchor2"]),
            commitSurvives: alwaysSurvives,
        })
        assert.deepEqual([...r.activeBlocks.keys()], [2])
    })
})

// ================================================================
// CJ-4 graph validation
// ================================================================
describe("CJ-4 graph validation", () => {
    it("accepts a well-formed stacked graph", () => {
        const b1 = exact(1)
        assert.doesNotThrow(() =>
            validateCompressionGraph([b1, exact(2, { consumedBlocks: [edgeTo(b1)] })]),
        )
    })

    // EX-3: a legacy migration assigning from a running maximum could produce two b1 records.
    // Under CJ-4.4 that must fail closed at load, not be silently absorbed by a Map overwrite.
    it("rejects a duplicate block id", () => {
        assert.throws(() => validateCompressionGraph([legacy(1), legacy(1, "other")]), CompressionGraphError)
    })

    it("rejects a self-edge", () => {
        const b1 = exact(1)
        const selfish = exact(1, { consumedBlocks: [edgeTo(b1)] })
        assert.throws(() => validateCompressionGraph([selfish]), /consumes itself/)
    })

    it("rejects a forward edge", () => {
        const b2 = exact(2)
        assert.throws(
            () => validateCompressionGraph([exact(1, { consumedBlocks: [edgeTo(b2)] }), b2]),
            /consumes higher block/,
        )
    })

    it("rejects a missing consumed producer", () => {
        const ghost = exact(1)
        assert.throws(
            () => validateCompressionGraph([exact(2, { consumedBlocks: [edgeTo(ghost)] })]),
            /consumes missing block/,
        )
    })

    it("rejects a producer-kind mismatch on a consumed edge", () => {
        const b1 = exact(1)
        const lying = { ...edgeTo(b1), producerKind: "legacy-compress" as const }
        assert.throws(
            () => validateCompressionGraph([b1, exact(2, { consumedBlocks: [lying] })]),
            /producer kind mismatch/,
        )
    })

    it("rejects a summary-fingerprint mismatch on a consumed edge", () => {
        const b1 = exact(1)
        const stale = { ...edgeTo(b1), storedSummaryFingerprint: computeStoredSummaryFingerprint("different") }
        assert.throws(
            () => validateCompressionGraph([b1, exact(2, { consumedBlocks: [stale] })]),
            /summary fingerprint mismatch/,
        )
    })

    it("rejects a block id at or above the high-water mark", () => {
        assert.throws(
            () => validateCompressionGraph([exact(5)], { nextCompressBlockId: 5 }),
            /not below the high-water mark/,
        )
        assert.doesNotThrow(() => validateCompressionGraph([exact(4)], { nextCompressBlockId: 5 }))
    })

    it("rejects a message that is both removable and retained", () => {
        assert.throws(
            () =>
                validateCompressionGraph([
                    exact(1, {
                        selectedSourceMessageIds: ["a"],
                        removableMessageIds: ["a"],
                        retainedMessageIds: ["a"],
                        omittedMessageIds: ["a"],
                    }),
                ]),
            /both removable and retained/,
        )
    })

    it("rejects a non-exhaustive partition of the selected domain", () => {
        assert.throws(
            () =>
                validateCompressionGraph([
                    exact(1, {
                        selectedSourceMessageIds: ["a", "b"],
                        removableMessageIds: ["a"],
                        retainedMessageIds: [],
                        omittedMessageIds: ["a"],
                    }),
                ]),
            /not exhaustively partitioned/,
        )
    })

    it("rejects a retained parent that is also omitted", () => {
        assert.throws(
            () =>
                validateCompressionGraph([
                    exact(1, {
                        selectedSourceMessageIds: ["a", "b"],
                        removableMessageIds: ["a"],
                        retainedMessageIds: ["b"],
                        omittedMessageIds: ["a", "b"],
                    }),
                ]),
            /also omitted/,
        )
    })

    it("rejects a removable message missing from omittedMessageIds", () => {
        assert.throws(
            () =>
                validateCompressionGraph([
                    exact(1, {
                        selectedSourceMessageIds: ["a"],
                        removableMessageIds: ["a"],
                        retainedMessageIds: [],
                        omittedMessageIds: [],
                    }),
                ]),
            /missing from omittedMessageIds/,
        )
    })

    it("rejects preserve evidence naming a non-retained parent", () => {
        assert.throws(
            () =>
                validateCompressionGraph([
                    exact(1, {
                        selectedSourceMessageIds: ["a"],
                        removableMessageIds: ["a"],
                        retainedMessageIds: [],
                        omittedMessageIds: ["a"],
                        preserveEvidence: [
                            { callId: "c", parentMessageId: "a", reason: "authored-preserve" },
                        ],
                    }),
                ]),
            /is not retained/,
        )
    })
})

// ================================================================
// CJ-7 renderability
// ================================================================
describe("CJ-7 fail-closed renderability", () => {
    it("accepts an active block whose anchor is present", () => {
        const view = new Map([[1, { blockId: 1, anchorMessageId: "a1", summary: "s" }]])
        assert.doesNotThrow(() => assertRenderable(view, rawWith(["a1"])))
    })

    it("rejects a missing anchor rather than silently dropping the block", () => {
        const view = new Map([[1, { blockId: 1, anchorMessageId: "gone", summary: "s" }]])
        assert.throws(() => assertRenderable(view, rawWith(["a1"])), UnrenderableCompressionError)
    })

    it("rejects an empty stored summary", () => {
        const view = new Map([[1, { blockId: 1, anchorMessageId: "a1", summary: "" }]])
        assert.throws(() => assertRenderable(view, rawWith(["a1"])), UnrenderableCompressionError)
    })

    // EX-2(ii): two blocks on one anchor previously collapsed silently, because summary
    // resolution was a `.find()` on anchorMessageId.
    it("rejects two active blocks sharing an anchor", () => {
        const view = new Map([
            [1, { blockId: 1, anchorMessageId: "a1", summary: "s1" }],
            [2, { blockId: 2, anchorMessageId: "a1", summary: "s2" }],
        ])
        assert.throws(() => assertRenderable(view, rawWith(["a1"])), /shared with active block/)
    })
})

// ================================================================
// deriveCompressionView
// ================================================================
describe("deriveCompressionView", () => {
    it("derives compressedParentCallIds from the omit set", () => {
        const msgs = [message("m1", [toolPart("p1", "c1")]), message("m2", [toolPart("p2", "c2")])]
        const raw = buildRawMessageIndex(msgs)
        const view = deriveCompressionView({
            journal: [],
            legacyCompressedMessageIds: ["m1"],
            raw,
            commitSurvives: alwaysSurvives,
        })
        assert.equal(view.compressedParentCallIds.has("c1"), true, "parent omitted → bodyless by compression")
        assert.equal(view.compressedParentCallIds.has("c2"), false)
    })

    // EX-2(i): a compress removing ZERO messages but at least one output is legal, and its
    // block must still render. Nothing may gate injection on a non-empty flat omit set.
    it("a record with an empty omit set still yields an active block", () => {
        const view = deriveCompressionView({
            journal: [
                exact(1, {
                    selectedSourceMessageIds: ["kept"],
                    removableMessageIds: [],
                    retainedMessageIds: ["kept"],
                    omittedMessageIds: [],
                    anchor: "a1",
                }),
            ],
            legacyCompressedMessageIds: [],
            raw: rawWith(["a1", "kept"]),
            commitSurvives: alwaysSurvives,
        })
        assert.equal(view.omittedMessageIds.size, 0)
        assert.equal(view.activeBlocks.size, 1, "the block renders despite removing no message")
    })

    // The T12 differential: a speculative valuation runs over a message SUBSET, so a block
    // anchored outside it is out of scope rather than anchor loss.
    it("enforceRenderability:false tolerates an anchor outside the provided subset", () => {
        const input = {
            journal: [legacy(1, "anchorOutsideSubset")],
            legacyCompressedMessageIds: [],
            raw: rawWith(["m1"]),
            commitSurvives: alwaysSurvives,
        }
        assert.throws(() => deriveCompressionView(input), UnrenderableCompressionError)
        assert.doesNotThrow(() => deriveCompressionView({ ...input, enforceRenderability: false }))
    })
})

// ================================================================
// getParentDisposition (§2.11's whole-parent column)
// ================================================================
describe("getParentDisposition", () => {
    const raw = buildRawMessageIndex([
        message("mProtected", [toolPart("p1", "cProtected")]),
        message("mPreserved", [toolPart("p2", "cPreserved")]),
        message("mFree", [toolPart("p3", "cFree")]),
    ])
    const none = new Set<string>()

    it("an unpromoted protected occurrence retains the WHOLE parent", () => {
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "mProtected",
                raw,
                unpromotedProtectedCallIds: new Set(["cProtected"]),
                preservedCallIds: none,
                isSynthetic: false,
            }),
            { kind: "retained", reason: "configured-protection" },
        )
    })

    it("CQ-5: an authored preserve retains the whole parent, not just the marked occurrence", () => {
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "mPreserved",
                raw,
                unpromotedProtectedCallIds: none,
                preservedCallIds: new Set(["cPreserved"]),
                isSynthetic: false,
            }),
            { kind: "retained", reason: "authored-preserve" },
        )
    })

    it("a parent with no protected or preserved occurrence is removable", () => {
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "mFree",
                raw,
                unpromotedProtectedCallIds: none,
                preservedCallIds: none,
                isSynthetic: false,
            }),
            { kind: "removable" },
        )
    })

    it("a promoted occurrence no longer retains its parent", () => {
        // The same message, with the protection lifted for this phase.
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "mProtected",
                raw,
                unpromotedProtectedCallIds: none,
                preservedCallIds: none,
                isSynthetic: false,
            }),
            { kind: "removable" },
        )
    })

    it("a synthetic message is retained and never folded again", () => {
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "mFree",
                raw,
                unpromotedProtectedCallIds: none,
                preservedCallIds: none,
                isSynthetic: true,
            }),
            { kind: "retained", reason: "synthetic" },
        )
    })

    it("a parent absent from raw is absent, not removable", () => {
        assert.deepEqual(
            getParentDisposition({
                parentMessageId: "gone",
                raw,
                unpromotedProtectedCallIds: none,
                preservedCallIds: none,
                isSynthetic: false,
            }),
            { kind: "absent" },
        )
    })
})

// ================================================================
// v3 bridge
// ================================================================
describe("legacyRecordsFromV3", () => {
    it("maps v3 summaries to always-surviving legacy-unanchored records", () => {
        const records = legacyRecordsFromV3([
            { blockId: 2, anchorMessageId: "a2", summary: "s2" },
            { blockId: 1, anchorMessageId: "a1", summary: "s1" },
        ])
        assert.equal(records.length, 2)
        for (const r of records) {
            assert.equal(r.kind, "legacy-compress")
            assert.equal(r.commit.kind, "legacy-unanchored")
            assert.equal(r.originProof.kind, "legacy-migration")
        }
    })

    it("replay over the bridge reproduces the v3 active set in block order", () => {
        const r = replayCompressionJournal({
            journal: legacyRecordsFromV3([
                { blockId: 2, anchorMessageId: "a2", summary: "s2" },
                { blockId: 1, anchorMessageId: "a1", summary: "s1" },
            ]),
            legacyCompressedMessageIds: ["omitted1"],
            raw: rawWith(["a1", "a2"]),
            commitSurvives: alwaysSurvives,
        })
        assert.deepEqual([...r.activeBlocks.keys()], [1, 2])
        assert.deepEqual([...r.omittedMessageIds], ["omitted1"])
        assert.deepEqual(r.skippedBlockIds, [], "a legacy record is never skipped — it has no commit to lose")
    })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { rawIndexFixture } from "./raw-index-fixtures.js"
import {
    CANONICAL_SURVIVING_PARENT_BASIS_ORDER,
    OutputAuthorityCandidateError,
    validateExactCompressCommitRecordCandidateTopology,
    validateNoSiblingOutputEffectCollision,
    validateParentBasesCanonicalOrder,
    validateToolRevisionStreamShape,
} from "../lib/state/output-authority-candidate-validators.js"
import type {
    CompressOutputEffect,
    ExactCompressCommitRecordCandidate,
    MigrationBarrierRevision,
    RawMessageIndex,
    SurvivingParentBasis,
    ToolRevision,
    ToolRevisionStream,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 2 — inert output-authority candidate domain.
// These validators are not wired into any live producer/consumer; this suite proves
// the pure functions are correct in isolation, ahead of a later lane wiring them in.
//
// Integration-review pass (2026-09-04): added omitted-vs-removable discrimination,
// stable-uniqueness on every ID array, runtime literal/array-shape guards for malformed
// decoder input, optional raw-index corroboration, and the present-but-empty-stream
// rejection. See lib/state/output-authority-candidate-validators.ts for the rationale.
// ================================================================

function validRecord(): ExactCompressCommitRecordCandidate {
    return {
        kind: "exact-compress",
        originProof: { kind: "bound-candidate", originBoundFingerprint: "fp-origin" },
        forkLineage: [],
        recordIntegrityFingerprint: "fp-record",
        authoredKey: {
            messageOrdinal: 3,
            messageCreatedAt: 1000,
            messageId: "m-exec",
            partIndex: 0,
            partId: "p-exec",
            callId: "call-exec",
        },
        selectedSourceMessageIds: ["m-removed", "m-retained"],
        removableMessageIds: ["m-removed"],
        omittedMessageIds: ["m-removed"],
        retainedMessageIds: ["m-retained"],
        marginallyNewlyOmittedMessageIds: ["m-removed"],
        outputEffects: [
            { callId: "call-subsumed", parentMessageId: "m-removed", disposition: "subsumed-by-parent-removal" },
            {
                callId: "call-surviving",
                parentMessageId: "m-retained",
                disposition: "surviving-revision",
                parentBases: ["authored-retained", "file-hold"],
            },
        ],
        createdBlockId: 1,
        anchorMessageId: "m-anchor",
        storedSummary: "[compressed conversation block b1]",
        consumedBlocks: [],
        preserveEvidence: [{ callId: "call-preserved", parentMessageId: "m-retained", reason: "authored-preserve" }],
        commit: { kind: "tool-call", messageId: "m-exec", partId: "p-exec", callId: "call-exec" },
    }
}

/** Deep-enough clone for these fixtures: arrays of primitives/plain objects only. */
function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value))
}

/** Minimal `RawMessageIndex` naming only the callId→parent mappings a test needs. */
function rawIndexFrom(entries: ReadonlyArray<readonly [string, string]>): RawMessageIndex {
    return rawIndexFixture(entries, ["m-removed", "m-retained"])
}

/** The exact raw index that corroborates `validRecord()`'s effects and preserve evidence. */
function rawIndexForValidRecord(): RawMessageIndex {
    return rawIndexFrom([
        ["call-subsumed", "m-removed"],
        ["call-surviving", "m-retained"],
        ["call-preserved", "m-retained"],
    ])
}

describe("validateParentBasesCanonicalOrder", () => {
    it("accepts the single-basis and full-canonical-order cases", () => {
        assert.doesNotThrow(() => validateParentBasesCanonicalOrder(["authored-retained"]))
        assert.doesNotThrow(() => validateParentBasesCanonicalOrder([...CANONICAL_SURVIVING_PARENT_BASIS_ORDER]))
        assert.doesNotThrow(() => validateParentBasesCanonicalOrder(["configured-protection", "callback-hold"]))
    })

    it("rejects an empty array", () => {
        assert.throws(
            () => validateParentBasesCanonicalOrder([]),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a duplicate entry", () => {
        assert.throws(
            () => validateParentBasesCanonicalOrder(["file-hold", "file-hold"]),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects out-of-canonical-order entries", () => {
        assert.throws(
            () => validateParentBasesCanonicalOrder(["file-hold", "authored-retained"]),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects an unrecognized literal", () => {
        assert.throws(
            () => validateParentBasesCanonicalOrder(["not-a-real-basis" as SurvivingParentBasis]),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a non-array value (malformed-decoder guard)", () => {
        assert.throws(() => validateParentBasesCanonicalOrder(undefined), /is not an array/)
        assert.throws(() => validateParentBasesCanonicalOrder("authored-retained"), /is not an array/)
        assert.throws(() => validateParentBasesCanonicalOrder(null), /is not an array/)
    })

    it("restoring mutation: an out-of-order array fails, and the same array reordered to canonical passes", () => {
        const outOfOrder: SurvivingParentBasis[] = ["step-hold", "authored-retained"]
        assert.throws(() => validateParentBasesCanonicalOrder(outOfOrder), OutputAuthorityCandidateError)
        const restored: SurvivingParentBasis[] = ["authored-retained", "step-hold"]
        assert.doesNotThrow(() => validateParentBasesCanonicalOrder(restored))
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — positive", () => {
    it("accepts a well-formed record with a subsumed output, a surviving output, and preserve evidence", () => {
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(validRecord()))
    })

    it("accepts a surviving-revision effect on a parent outside selection entirely (external-only), with no authored-retained basis", () => {
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-removed"]
        record.removableMessageIds = ["m-removed"]
        record.retainedMessageIds = []
        record.preserveEvidence = []
        record.outputEffects = [
            { callId: "call-subsumed", parentMessageId: "m-removed", disposition: "subsumed-by-parent-removal" },
            {
                callId: "call-external",
                parentMessageId: "m-external-hold",
                disposition: "surviving-revision",
                parentBases: ["configured-protection"],
            },
        ]
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record))
    })

    it("accepts a record with no output effects and no preserve evidence at all", () => {
        const record = validRecord()
        record.outputEffects = []
        record.preserveEvidence = []
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record))
    })

    it("accepts an inherited omission (omitted but not directly removable) that hosts no surviving effect", () => {
        // The omission mechanic itself is legitimate — only PLACING a surviving effect there
        // is invalid (see the negative tests below). A record may carry an inherited omission
        // that no output effect touches at all.
        const record = validRecord()
        record.omittedMessageIds = [...record.omittedMessageIds, "m-inherited"]
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record))
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (partition)", () => {
    it("rejects duplicate selectedSourceMessageIds", () => {
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-removed", "m-removed", "m-retained"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a message that is both removable and retained", () => {
        const record = validRecord()
        record.retainedMessageIds = ["m-retained", "m-removed"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a removable message absent from selectedSourceMessageIds", () => {
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-retained"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a non-exhaustive partition (a selected id in neither removable nor retained)", () => {
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-removed", "m-retained", "m-orphan"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (stable-uniqueness on every ID array)", () => {
    it("rejects duplicate removableMessageIds", () => {
        const record = validRecord()
        record.removableMessageIds = ["m-removed", "m-removed"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), /removableMessageIds contains duplicates/)
    })

    it("rejects duplicate omittedMessageIds", () => {
        const record = validRecord()
        record.omittedMessageIds = ["m-removed", "m-removed"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), /omittedMessageIds contains duplicates/)
    })

    it("rejects duplicate retainedMessageIds", () => {
        const record = validRecord()
        record.retainedMessageIds = ["m-retained", "m-retained"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), /retainedMessageIds contains duplicates/)
    })

    it("rejects duplicate marginallyNewlyOmittedMessageIds", () => {
        const record = validRecord()
        record.marginallyNewlyOmittedMessageIds = ["m-removed", "m-removed"]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /marginallyNewlyOmittedMessageIds contains duplicates/,
        )
    })

    it("a real duplicate is caught even where the exhaustive-partition arithmetic alone would miss it", () => {
        // The discriminating case the review flagged: `removable=["a","a"]` collapses to a
        // Set of size 1, and `retained=["b"]` size 1, so `removable.size + retained.size`
        // equals `selected.size` (2) even though `removableMessageIds` literally repeats "a".
        // Arithmetic on the derived Sets alone cannot see this — only an explicit
        // array-length-vs-Set-size check can.
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-removed", "m-retained"]
        record.removableMessageIds = ["m-removed", "m-removed"]
        record.retainedMessageIds = ["m-retained"]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a non-string element in a stable ID array with a typed error, not a silent membership corruption", () => {
        // A malformed decoder value handing a number (or object/null) into an otherwise
        // string-typed ID array would not itself throw at `new Set(...)` or interpolation —
        // it would silently produce a Set whose membership tests never match the intended
        // string IDs. The shared `assertStableStringIdArray` helper closes this before any
        // such Set is built.
        const record: any = validRecord()
        record.removableMessageIds = ["m-removed", 42]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            (error: unknown) =>
                error instanceof OutputAuthorityCandidateError &&
                /removableMessageIds contains a non-string element 42/.test(error.message),
        )
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (local omission consistency)", () => {
    it("rejects a removable message missing from omittedMessageIds", () => {
        const record = validRecord()
        record.omittedMessageIds = []
        // Keep marginal consistent with the (now-empty) omitted set so this test isolates the
        // removable-vs-omitted rule rather than incidentally tripping the marginal-subset rule.
        record.marginallyNewlyOmittedMessageIds = []
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /removable message m-removed is missing from omittedMessageIds/,
        )
    })

    it("rejects a retained parent that is also present in omittedMessageIds", () => {
        const record = validRecord()
        record.omittedMessageIds = [...record.omittedMessageIds, "m-retained"]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /retained parent m-retained is also omitted/,
        )
    })

    it("rejects marginallyNewlyOmittedMessageIds naming a message this record does not omit", () => {
        const record = validRecord()
        record.marginallyNewlyOmittedMessageIds = ["m-removed", "m-not-omitted"]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /marginally omits m-not-omitted, which this record does not omit/,
        )
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (outputEffects)", () => {
    it("rejects a duplicate callId across outputEffects", () => {
        const record = validRecord()
        record.outputEffects = [
            record.outputEffects[0],
            { ...record.outputEffects[0] },
        ] as CompressOutputEffect[]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a subsumed effect whose parent is not removable", () => {
        const record = validRecord()
        record.outputEffects = [
            { callId: "call-subsumed", parentMessageId: "m-retained", disposition: "subsumed-by-parent-removal" },
        ]
        record.preserveEvidence = []
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a surviving-revision effect whose parent is a directly removed message", () => {
        const record = validRecord()
        record.outputEffects = [
            {
                callId: "call-surviving",
                parentMessageId: "m-removed",
                disposition: "surviving-revision",
                parentBases: ["configured-protection"],
            },
        ]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /is a directly removable \(removed\) message/,
        )
    })

    it("rejects a surviving-revision effect whose parent is an INHERITED omission, not a direct removal — with the omission-specific error", () => {
        // Rev3's actual requirement: non-omitted, which is broader than not-directly-removable.
        // "m-inherited" is never in removableMessageIds — only the old, insufficient check
        // would have let this through.
        const record = validRecord()
        record.omittedMessageIds = [...record.omittedMessageIds, "m-inherited"]
        record.outputEffects = [
            ...record.outputEffects,
            {
                callId: "call-extra",
                parentMessageId: "m-inherited",
                disposition: "surviving-revision",
                parentBases: ["configured-protection"],
            },
        ]
        // CP-ctx-058 L10g — the diagnostic MOVED, it was not deleted. It is now `detail`, read
        // structurally by `execute.ts:371-377` for the operator log, while the agent receives the
        // plain instruction as `message`. Both halves are pinned, because asserting only one
        // would let the other regress silently in either direction: publishing internals to the
        // agent again, or losing the diagnosis the operator needs.
        //
        // PINNED HERE, BY DIRECT VALIDATOR INVOCATION, deliberately. After L10g no producer
        // reaches this throw for the shape that used to reach it, so there is no live tool result
        // to capture; this is the closest reachable shape, and it drives the real validator.
        let thrown: any
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            (error: any) => {
                thrown = error
                return error instanceof OutputAuthorityCandidateError
            },
        )
        assert.match(
            thrown.detail,
            /is omitted \(an inherited omission from a consumed block, not a direct removal\)/,
            "the operator still gets the exact diagnosis",
        )
        assert.equal(
            thrown.message,
            "ICM could not commit one compress in this batch; nothing was applied and your " +
                "queue is retained. Clear the compress operations with `icm-cmd queue-clear " +
                "compress`, then re-stage.",
            "and the agent gets the move that exists, byte for byte",
        )
        assert.doesNotMatch(
            thrown.message,
            /surviving-revision|call-extra|m-inherited|omittedMessageIds/,
            "with no internals, no ref and no vocabulary the agent cannot act on",
        )
    })

    it("restoring mutation: a surviving effect on an inherited-omission parent fails; retargeting it to a non-omitted parent passes", () => {
        const record = validRecord()
        record.omittedMessageIds = [...record.omittedMessageIds, "m-inherited"]
        const extra: CompressOutputEffect = {
            callId: "call-extra",
            parentMessageId: "m-inherited",
            disposition: "surviving-revision",
            parentBases: ["configured-protection"],
        }
        record.outputEffects = [...record.outputEffects, extra]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)

        record.outputEffects = [
            record.outputEffects[0],
            record.outputEffects[1],
            { ...extra, parentMessageId: "m-external-hold" }, // genuinely non-omitted
        ]
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record))
    })

    it("rejects a surviving-revision effect on a retained parent that omits authored-retained", () => {
        const record = validRecord()
        record.outputEffects[1] = { ...record.outputEffects[1], parentBases: ["file-hold"] } as CompressOutputEffect
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("restoring mutation: dropping authored-retained on a retained parent fails, restoring it passes", () => {
        const record = validRecord()
        const original = clone(record.outputEffects[1])
        record.outputEffects[1] = { ...record.outputEffects[1], parentBases: ["file-hold"] } as CompressOutputEffect
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
        record.outputEffects[1] = original as CompressOutputEffect
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(record))
    })

    it("rejects a surviving-revision effect on an external-only parent that wrongly includes authored-retained", () => {
        const record = validRecord()
        record.selectedSourceMessageIds = ["m-removed"]
        record.removableMessageIds = ["m-removed"]
        record.retainedMessageIds = []
        record.preserveEvidence = []
        record.outputEffects = [
            { callId: "call-subsumed", parentMessageId: "m-removed", disposition: "subsumed-by-parent-removal" },
            {
                callId: "call-external",
                parentMessageId: "m-external-hold",
                disposition: "surviving-revision",
                parentBases: ["authored-retained", "configured-protection"],
            },
        ]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects an empty parentBases on a surviving-revision effect (delegates to canonical-order validator)", () => {
        const record = validRecord()
        record.outputEffects[1] = { ...record.outputEffects[1], parentBases: [] } as CompressOutputEffect
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (malformed-decoder runtime guards)", () => {
    const idArrayFields = [
        "selectedSourceMessageIds",
        "removableMessageIds",
        "omittedMessageIds",
        "retainedMessageIds",
        "marginallyNewlyOmittedMessageIds",
        "outputEffects",
        "preserveEvidence",
    ] as const

    for (const field of idArrayFields) {
        it(`rejects a non-array ${field} (e.g. decoded from a malformed sidecar)`, () => {
            const record: any = validRecord()
            record[field] = "not-an-array"
            assert.throws(
                () => validateExactCompressCommitRecordCandidateTopology(record),
                new RegExp(`${field} is not an array`),
            )
            record[field] = null
            assert.throws(
                () => validateExactCompressCommitRecordCandidateTopology(record),
                new RegExp(`${field} is not an array`),
            )
        })
    }

    it("rejects a null entry in outputEffects rather than throwing an untyped TypeError", () => {
        const record: any = validRecord()
        record.outputEffects = [null]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /an outputEffects entry is not an object/,
        )
    })

    it("rejects a null entry in preserveEvidence rather than throwing an untyped TypeError", () => {
        const record: any = validRecord()
        record.preserveEvidence = [null]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /a preserveEvidence entry is not an object/,
        )
    })

    it("rejects a non-string callId/parentMessageId on an outputEffects entry", () => {
        const record: any = validRecord()
        record.outputEffects = [{ callId: 42, parentMessageId: "m-removed", disposition: "subsumed-by-parent-removal" }]
        record.preserveEvidence = []
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /an outputEffects entry has a non-string callId or parentMessageId/,
        )
    })

    it("rejects an unrecognized outputEffects disposition instead of silently treating it as surviving-revision", () => {
        const record: any = validRecord()
        record.outputEffects = [{ callId: "call-x", parentMessageId: "m-retained", disposition: "something-else" }]
        record.preserveEvidence = []
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /has an unrecognized disposition "something-else"/,
        )
    })

    it("rejects a non-array parentBases on a surviving-revision effect", () => {
        const record: any = validRecord()
        record.outputEffects[1] = { ...record.outputEffects[1], parentBases: "authored-retained" }
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), /parentBases is not an array/)
    })

    it("rejects preserveEvidence.reason values other than the exact literal \"authored-preserve\"", () => {
        const record: any = validRecord()
        // "configured-protection" is DD-1B's retired arm — a decoder still carrying it must
        // fail closed rather than silently accept the pre-Rev3 union.
        record.preserveEvidence = [{ callId: "call-preserved", parentMessageId: "m-retained", reason: "configured-protection" }]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /has reason "configured-protection", not "authored-preserve"/,
        )
    })

    it("rejects a non-string callId/parentMessageId on a preserveEvidence entry", () => {
        const record: any = validRecord()
        record.preserveEvidence = [{ callId: "call-preserved", parentMessageId: 7, reason: "authored-preserve" }]
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(record),
            /a preserveEvidence entry has a non-string callId or parentMessageId/,
        )
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — negative (preserveEvidence)", () => {
    it("rejects preserve evidence naming a non-retained parent", () => {
        const record = validRecord()
        record.preserveEvidence = [{ callId: "call-preserved", parentMessageId: "m-removed", reason: "authored-preserve" }]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a duplicate preserveEvidence callId", () => {
        const record = validRecord()
        record.preserveEvidence = [
            { callId: "call-preserved", parentMessageId: "m-retained", reason: "authored-preserve" },
            { callId: "call-preserved", parentMessageId: "m-retained", reason: "authored-preserve" },
        ]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })

    it("rejects a preserved callId that also appears in outputEffects", () => {
        const record = validRecord()
        record.preserveEvidence = [{ callId: "call-surviving", parentMessageId: "m-retained", reason: "authored-preserve" }]
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(record), OutputAuthorityCandidateError)
    })
})

describe("validateExactCompressCommitRecordCandidateTopology — optional raw-index corroboration", () => {
    it("POSITIVE: passes when every effect and preserve-evidence callId resolves and its parent matches raw", () => {
        assert.doesNotThrow(() =>
            validateExactCompressCommitRecordCandidateTopology(validRecord(), rawIndexForValidRecord()),
        )
    })

    it("NEGATIVE (missing-call): rejects when an output-effect callId does not resolve against raw", () => {
        const raw = rawIndexFrom([
            // "call-subsumed" deliberately omitted.
            ["call-surviving", "m-retained"],
            ["call-preserved", "m-retained"],
        ])
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(validRecord(), raw),
            /output call-subsumed does not resolve against the supplied raw index/,
        )
    })

    it("NEGATIVE (missing-call, preserveEvidence): rejects when a preserved callId does not resolve against raw", () => {
        const raw = rawIndexFrom([
            ["call-subsumed", "m-removed"],
            ["call-surviving", "m-retained"],
            // "call-preserved" deliberately omitted.
        ])
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(validRecord(), raw),
            /preserved call call-preserved does not resolve against the supplied raw index/,
        )
    })

    it("NEGATIVE (mismatched-parent): rejects when a resolved parent disagrees with the recorded one", () => {
        const raw = rawIndexFrom([
            ["call-subsumed", "m-removed"],
            ["call-surviving", "m-DIFFERENT-PARENT"], // disagrees with the record's "m-retained"
            ["call-preserved", "m-retained"],
        ])
        assert.throws(
            () => validateExactCompressCommitRecordCandidateTopology(validRecord(), raw),
            /recorded parent m-retained does not match its raw parent m-DIFFERENT-PARENT/,
        )
    })

    it("restoring mutation: a mismatched raw parent fails; correcting the raw index to agree passes", () => {
        const badRaw = rawIndexFrom([
            ["call-subsumed", "m-removed"],
            ["call-surviving", "m-WRONG"],
            ["call-preserved", "m-retained"],
        ])
        assert.throws(() => validateExactCompressCommitRecordCandidateTopology(validRecord(), badRaw), OutputAuthorityCandidateError)
        const fixedRaw = rawIndexFrom([
            ["call-subsumed", "m-removed"],
            ["call-surviving", "m-retained"],
            ["call-preserved", "m-retained"],
        ])
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(validRecord(), fixedRaw))
    })

    it("without a raw index, a record that WOULD fail corroboration still passes on structure alone (opt-in, not implicit)", () => {
        // Same record as the mismatched-parent case above, but called with no `raw` argument —
        // proves the corroboration layer is genuinely additive/opt-in, not silently mandatory.
        assert.doesNotThrow(() => validateExactCompressCommitRecordCandidateTopology(validRecord()))
    })
})

// ----------------------------------------------------------------
// ToolRevisionStream — renderFrom / migration-barrier shape (Addendum §3.11)
// ----------------------------------------------------------------

function toolRevision(callSuffix: string): ToolRevision {
    return {
        representation: { kind: "prune" },
        commit: { kind: "tool-call", messageId: `m-${callSuffix}`, partId: `p-${callSuffix}`, callId: `c-${callSuffix}` },
    }
}

function migrationBarrier(
    commitKind: "legacy-message" | "legacy-unanchored" = "legacy-unanchored",
): MigrationBarrierRevision {
    return {
        source: "migration-barrier",
        representation: { kind: "raw-baseline" },
        commit:
            commitKind === "legacy-message"
                ? { kind: "legacy-message", messageId: "m-barrier" }
                : { kind: "legacy-unanchored" },
    }
}

describe("validateToolRevisionStreamShape — positive", () => {
    it("accepts a non-migrated, NON-EMPTY stream with renderFrom 0 and no barrier", () => {
        const stream: ToolRevisionStream = { revisions: [toolRevision("a"), toolRevision("b")], renderFrom: 0 }
        assert.doesNotThrow(() => validateToolRevisionStreamShape(stream))
    })

    it("accepts a migrated stream with the barrier at index 0 (legacy-unanchored)", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier(), toolRevision("post")], renderFrom: 0 }
        assert.doesNotThrow(() => validateToolRevisionStreamShape(stream))
    })

    it("accepts a migrated stream with the barrier at a later index (legacy-message) and pre-floor history", () => {
        const stream: ToolRevisionStream = {
            revisions: [toolRevision("pre1"), toolRevision("pre2"), migrationBarrier("legacy-message")],
            renderFrom: 2,
        }
        assert.doesNotThrow(() => validateToolRevisionStreamShape(stream))
    })
})

describe("validateToolRevisionStreamShape — negative", () => {
    it("rejects a PRESENT per-call stream with zero revisions (§3.11.1: an empty filtered stream must be omitted, not stored empty)", () => {
        const stream: ToolRevisionStream = { revisions: [], renderFrom: 0 }
        assert.throws(
            () => validateToolRevisionStreamShape(stream),
            /a present per-call stream has zero revisions/,
        )
    })

    it("restoring mutation: an empty stream fails; a genuinely non-empty non-migrated stream at the same renderFrom passes", () => {
        const empty: ToolRevisionStream = { revisions: [], renderFrom: 0 }
        assert.throws(() => validateToolRevisionStreamShape(empty), OutputAuthorityCandidateError)
        const restored: ToolRevisionStream = { revisions: [toolRevision("a")], renderFrom: 0 }
        assert.doesNotThrow(() => validateToolRevisionStreamShape(restored))
    })

    it("rejects a non-array revisions field", () => {
        const stream = { revisions: null, renderFrom: 0 } as unknown as ToolRevisionStream
        assert.throws(() => validateToolRevisionStreamShape(stream), /revisions is not an array/)
    })

    it("rejects a non-migrated stream (no barrier) with renderFrom !== 0", () => {
        const stream: ToolRevisionStream = { revisions: [toolRevision("a")], renderFrom: 1 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects two migration barriers", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier(), migrationBarrier()], renderFrom: 0 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects a negative renderFrom", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier()], renderFrom: -1 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects a fractional (non-safe-integer) renderFrom", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier(), toolRevision("a")], renderFrom: 0.5 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects an out-of-bounds renderFrom (at length)", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier()], renderFrom: 1 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects renderFrom that does not point at the barrier", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier(), toolRevision("a")], renderFrom: 1 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("rejects a migration barrier whose commit.kind is not migration-only", () => {
        const badBarrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            // Intentionally invalid at the type level to prove the runtime guard; the Addendum's
            // own type restricts `commit` to the two migration-only kinds via `Extract<...>`.
            commit: { kind: "after-part", messageId: "m1", partId: "p1" } as unknown as MigrationBarrierRevision["commit"],
        }
        const stream: ToolRevisionStream = { revisions: [badBarrier], renderFrom: 0 }
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
    })

    it("restoring mutation: renderFrom pointing past the barrier fails, restoring it to the barrier index passes", () => {
        const stream: ToolRevisionStream = { revisions: [migrationBarrier(), toolRevision("a")], renderFrom: 0 }
        stream.renderFrom = 1
        assert.throws(() => validateToolRevisionStreamShape(stream), OutputAuthorityCandidateError)
        stream.renderFrom = 0
        assert.doesNotThrow(() => validateToolRevisionStreamShape(stream))
    })
})

// ----------------------------------------------------------------
// Same-commit sibling collisions (Addendum §3.3 / §7 F-A7, F-A8)
// ----------------------------------------------------------------

function siblingRecord(overrides: Partial<ExactCompressCommitRecordCandidate>): ExactCompressCommitRecordCandidate {
    return { ...validRecord(), preserveEvidence: [], ...overrides }
}

describe("validateNoSiblingOutputEffectCollision", () => {
    it("passes for a single record (nothing to compare)", () => {
        assert.doesNotThrow(() => validateNoSiblingOutputEffectCollision([validRecord()]))
    })

    it("passes when two siblings' disjoint effects share only an external-only-held parent (DD-5 positive control)", () => {
        const a = siblingRecord({
            createdBlockId: 1,
            selectedSourceMessageIds: [],
            removableMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [
                {
                    callId: "a1",
                    parentMessageId: "m-shared-external",
                    disposition: "surviving-revision",
                    parentBases: ["configured-protection"],
                },
            ],
        })
        const b = siblingRecord({
            createdBlockId: 2,
            selectedSourceMessageIds: [],
            removableMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [
                {
                    callId: "b1",
                    parentMessageId: "m-shared-external",
                    disposition: "surviving-revision",
                    parentBases: ["configured-protection"],
                },
            ],
        })
        assert.doesNotThrow(() => validateNoSiblingOutputEffectCollision([a, b]))
    })

    it("rejects two siblings claiming the same output callId (F-A7)", () => {
        const a = siblingRecord({
            createdBlockId: 1,
            removableMessageIds: ["mA"],
            selectedSourceMessageIds: ["mA"],
            retainedMessageIds: [],
            outputEffects: [{ callId: "shared", parentMessageId: "mA", disposition: "subsumed-by-parent-removal" }],
        })
        const b = siblingRecord({
            createdBlockId: 2,
            removableMessageIds: ["mB"],
            selectedSourceMessageIds: ["mB"],
            retainedMessageIds: [],
            outputEffects: [{ callId: "shared", parentMessageId: "mB", disposition: "subsumed-by-parent-removal" }],
        })
        assert.throws(() => validateNoSiblingOutputEffectCollision([a, b]), OutputAuthorityCandidateError)
    })

    it("rejects a direct-removal-vs-surviving-parent intersection, order 1 (A removes, B survives)", () => {
        const a = siblingRecord({
            createdBlockId: 1,
            removableMessageIds: ["mX"],
            selectedSourceMessageIds: ["mX"],
            retainedMessageIds: [],
            outputEffects: [{ callId: "a1", parentMessageId: "mX", disposition: "subsumed-by-parent-removal" }],
        })
        const b = siblingRecord({
            createdBlockId: 2,
            removableMessageIds: [],
            selectedSourceMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [
                { callId: "b1", parentMessageId: "mX", disposition: "surviving-revision", parentBases: ["configured-protection"] },
            ],
        })
        assert.throws(() => validateNoSiblingOutputEffectCollision([a, b]), OutputAuthorityCandidateError)
    })

    it("rejects the same direct-removal-vs-surviving-parent intersection in the opposite record order (order 2)", () => {
        const a = siblingRecord({
            createdBlockId: 1,
            removableMessageIds: ["mX"],
            selectedSourceMessageIds: ["mX"],
            retainedMessageIds: [],
            outputEffects: [{ callId: "a1", parentMessageId: "mX", disposition: "subsumed-by-parent-removal" }],
        })
        const b = siblingRecord({
            createdBlockId: 2,
            removableMessageIds: [],
            selectedSourceMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [
                { callId: "b1", parentMessageId: "mX", disposition: "surviving-revision", parentBases: ["configured-protection"] },
            ],
        })
        // Same pair, reversed array order — proves detection is order-independent ("either record order").
        assert.throws(() => validateNoSiblingOutputEffectCollision([b, a]), OutputAuthorityCandidateError)
    })

    it("restoring mutation: an intersecting pair fails, and de-conflicting the shared message passes", () => {
        const a = siblingRecord({
            createdBlockId: 1,
            removableMessageIds: ["mX"],
            selectedSourceMessageIds: ["mX"],
            retainedMessageIds: [],
            outputEffects: [{ callId: "a1", parentMessageId: "mX", disposition: "subsumed-by-parent-removal" }],
        })
        const b = siblingRecord({
            createdBlockId: 2,
            removableMessageIds: [],
            selectedSourceMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [
                { callId: "b1", parentMessageId: "mX", disposition: "surviving-revision", parentBases: ["configured-protection"] },
            ],
        })
        assert.throws(() => validateNoSiblingOutputEffectCollision([a, b]), OutputAuthorityCandidateError)
        // Restore: point b's surviving effect at a different, non-removed parent.
        b.outputEffects = [
            { callId: "b1", parentMessageId: "mY", disposition: "surviving-revision", parentBases: ["configured-protection"] },
        ]
        assert.doesNotThrow(() => validateNoSiblingOutputEffectCollision([a, b]))
    })
})

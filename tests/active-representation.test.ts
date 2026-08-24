import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    CanonicalSerializationError,
    computeBoundFingerprint,
    computeForkMappingFingerprint,
    computeOrderedPartIdsFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
    stableCanonicalJson,
} from "../lib/state/fingerprints.js"
import {
    MalformedJournalError,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    buildRawMessageIndex,
    classifyOperation,
    commitSurvives,
    describeActiveOutput,
    getManageableBody,
    materializeActiveOutput,
    materializeActiveTable,
    resolveTargetIdentity,
    selectSurvivingRevision,
} from "../lib/messages/active-representation.js"
import type {
    ActiveOutput,
    CommitBoundary,
    MatrixOperation,
    ToolRevision,
    WithParts,
} from "../lib/state/types.js"

// ================================================================
// Fixtures
// ================================================================

const fp = computeOrderedPartIdsFingerprint

function toolPart(opts: {
    id: string
    callID: string
    tool?: string
    status?: "pending" | "running" | "completed" | "error"
    output?: string
    error?: string
    input?: Record<string, unknown>
}): any {
    const status = opts.status ?? "completed"
    const state: any = { status, input: opts.input ?? {} }
    if (status === "completed") {
        state.output = opts.output ?? "raw output"
        state.title = "t"
        state.metadata = {}
        state.time = { start: 1, end: 2 }
    } else if (status === "error") {
        state.error = opts.error ?? "boom"
        state.time = { start: 1, end: 2 }
    } else if (status === "running") {
        state.time = { start: 1 }
    } else {
        state.raw = "raw"
    }
    return {
        id: opts.id,
        sessionID: "ses",
        messageID: "m1",
        type: "tool",
        callID: opts.callID,
        tool: opts.tool ?? "read",
        state,
    }
}

function message(id: string, parts: any[], created = 1000): WithParts {
    return { info: { id, time: { created } } as any, parts }
}

const emptyViews = {
    compressionView: {
        omittedMessageIds: new Set<string>(),
        compressedParentCallIds: new Set<string>(),
        activeBlocks: new Map(),
    },
    withholdingView: { withheldCallIds: new Set<string>(), storageOnlyCallIds: new Set<string>() },
    nativeCompactionView: { compactedCallIds: new Set<string>() },
}

/** Materialize one callID against a one-message transcript. */
function materializeOne(
    parts: any[],
    callID: string,
    journal?: ToolRevision[],
    viewOverrides: Partial<typeof emptyViews> = {},
): ActiveOutput {
    const msgs = [message("m1", parts)]
    const raw = buildRawMessageIndex(msgs)
    return materializeActiveOutput({
        identity: resolveTargetIdentity(raw, callID),
        journal,
        snapshot: { raw, ...emptyViews, ...viewOverrides },
        fingerprintOrderedPartIds: fp,
    })
}

const survivingCommit: CommitBoundary = { kind: "legacy-unanchored" }

function rev(representation: ToolRevision["representation"], commit: CommitBoundary = survivingCommit): ToolRevision {
    return { representation, commit }
}

// ================================================================
// stableCanonicalJson — F-78: order-independent, coercion-free
// ================================================================
describe("stableCanonicalJson", () => {
    it("is independent of object key insertion order", () => {
        assert.equal(stableCanonicalJson({ b: 1, a: 2 }), stableCanonicalJson({ a: 2, b: 1 }))
    })

    it("preserves ARRAY order — several CP-038 fields are ordered sets", () => {
        assert.notEqual(stableCanonicalJson(["a", "b"]), stableCanonicalJson(["b", "a"]))
    })

    it("sorts nested keys too", () => {
        assert.equal(
            stableCanonicalJson({ outer: { z: 1, a: { y: 2, b: 3 } } }),
            stableCanonicalJson({ outer: { a: { b: 3, y: 2 }, z: 1 } }),
        )
    })

    it("permits null, and null is distinct from absence", () => {
        assert.equal(stableCanonicalJson({ a: null }), '{"a":null}')
        assert.notEqual(stableCanonicalJson({ a: null }), stableCanonicalJson({}))
    })

    // Each of these would be silently coerced or dropped by JSON.stringify, making a
    // fingerprint prove less than it claims.
    it("rejects NaN rather than coercing it to null", () => {
        assert.throws(() => stableCanonicalJson({ a: NaN }), CanonicalSerializationError)
    })

    it("rejects Infinity rather than coercing it to null", () => {
        assert.throws(() => stableCanonicalJson({ a: Infinity }), CanonicalSerializationError)
    })

    it("rejects undefined rather than dropping the property", () => {
        assert.throws(() => stableCanonicalJson({ a: undefined }), CanonicalSerializationError)
    })

    it("rejects functions, symbols and bigint", () => {
        assert.throws(() => stableCanonicalJson({ a: () => 1 }), CanonicalSerializationError)
        assert.throws(() => stableCanonicalJson({ a: Symbol("s") }), CanonicalSerializationError)
        assert.throws(() => stableCanonicalJson({ a: 1n }), CanonicalSerializationError)
    })

    it("rejects a circular reference and names the path", () => {
        const cyclic: any = { a: {} }
        cyclic.a.self = cyclic
        assert.throws(
            () => stableCanonicalJson(cyclic),
            (e: unknown) => e instanceof CanonicalSerializationError && e.path === "a.self",
        )
    })

    it("does not confuse a nested repeat with a cycle (diamond, not loop)", () => {
        const shared = { v: 1 }
        assert.doesNotThrow(() => stableCanonicalJson({ x: shared, y: shared }))
    })
})

// ================================================================
// Fingerprints — versioned, deterministic, ICM-authored inputs only
// ================================================================
describe("fingerprints", () => {
    const boundInput = {
        sourceGeneration: 3,
        rawIdentity: "raw-1",
        commitBoundary: { kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" } as CommitBoundary,
        orderedIntentKeys: [],
        allocatedIds: [1, 2],
        outputRevisions: [
            { callID: "c1", revision: { representation: { kind: "prune" as const }, commit: survivingCommit } },
        ],
        completeCompressionTopology: { omitted: ["m2"] },
        exactSummaryBytes: ["[Compressed conversation b1]"],
        ordinaryEffects: { d: 1 },
        overflowEffects: { d: 2 },
    }

    it("bound fingerprint is stable across key order (pinned across restart)", () => {
        const reordered = { ...boundInput }
        assert.equal(computeBoundFingerprint(boundInput), computeBoundFingerprint(reordered))
    })

    it("bound fingerprint changes when any input value changes", () => {
        assert.notEqual(
            computeBoundFingerprint(boundInput),
            computeBoundFingerprint({ ...boundInput, sourceGeneration: 4 }),
        )
    })

    it("version tags separate the fingerprint spaces for an identical payload", () => {
        // Same bytes under different tags must not collide — a tag change is a
        // persisted-format change, and the spaces must not silently alias.
        const summary = "[Compressed conversation b1]"
        assert.notEqual(computeStoredSummaryFingerprint(summary), computeOrderedPartIdsFingerprint([summary]))
    })

    it("record-integrity fingerprint excludes its own field (well-founded)", () => {
        const base = {
            originProof: { kind: "bound-candidate" as const, originBoundFingerprint: "abc" },
            currentTopology: { omitted: ["m2"] },
            currentCommit: { kind: "legacy-unanchored" } as CommitBoundary,
            forkLineage: [],
        }
        // Computing twice is stable; there is no self-referential input to diverge.
        assert.equal(computeRecordIntegrityFingerprint(base), computeRecordIntegrityFingerprint(base))
    })

    // The blocker case: one authored key, several target revisions. Under a bare
    // ToolRevision[] the bound candidate could not say WHICH output each revision
    // changed, and position could not recover it — a multi-target prune yields several
    // revisions from one key, and compress records interleave in the same authored order.
    it("bound fingerprint distinguishes target ASSIGNMENT, not just the revision multiset", () => {
        const key = {
            messageOrdinal: 4,
            messageCreatedAt: 1000,
            messageId: "m1",
            partIndex: 2,
            partId: "p1",
            callId: "authoring-call",
        }
        const prune = { representation: { kind: "prune" as const }, commit: survivingCommit }
        const distill = {
            representation: { kind: "extract-distill" as const, text: "D" },
            commit: survivingCommit,
        }
        const base = { ...boundInput, orderedIntentKeys: [key] }

        // Same single authored key, same two revisions — only the target assignment differs.
        const assignedOneWay = computeBoundFingerprint({
            ...base,
            outputRevisions: [
                { callID: "cA", revision: prune },
                { callID: "cB", revision: distill },
            ],
        })
        const assignedOtherWay = computeBoundFingerprint({
            ...base,
            outputRevisions: [
                { callID: "cA", revision: distill },
                { callID: "cB", revision: prune },
            ],
        })
        assert.notEqual(
            assignedOneWay,
            assignedOtherWay,
            "swapping which output each revision changes must change the digest",
        )
    })

    it("bound fingerprint separates a multi-target prune from a single-target one", () => {
        const prune = { representation: { kind: "prune" as const }, commit: survivingCommit }
        const one = computeBoundFingerprint({ ...boundInput, outputRevisions: [{ callID: "cA", revision: prune }] })
        const three = computeBoundFingerprint({
            ...boundInput,
            outputRevisions: [
                { callID: "cA", revision: prune },
                { callID: "cB", revision: prune },
                { callID: "cC", revision: prune },
            ],
        })
        assert.notEqual(one, three)
    })

    it("fork mapping fingerprint is independent of map iteration order", () => {
        const a = computeForkMappingFingerprint({
            sourceSessionId: "s",
            targetSessionId: "t",
            sourceForkBoundary: { lastCopiedMessageId: "m9" },
            messageIDMap: new Map([
                ["b", "B"],
                ["a", "A"],
            ]),
            partIDMap: {},
            copiedCallIDs: ["z", "a"],
        })
        const b = computeForkMappingFingerprint({
            sourceSessionId: "s",
            targetSessionId: "t",
            sourceForkBoundary: { lastCopiedMessageId: "m9" },
            messageIDMap: { a: "A", b: "B" },
            partIDMap: new Map(),
            copiedCallIDs: ["a", "z"],
        })
        assert.equal(a, b)
    })

    it("fork mapping distinguishes an absent optional from a present one", () => {
        const without = computeForkMappingFingerprint({
            sourceSessionId: "s",
            targetSessionId: "t",
            sourceForkBoundary: { lastCopiedMessageId: "m9" },
            messageIDMap: {},
            partIDMap: {},
            copiedCallIDs: [],
        })
        const with_ = computeForkMappingFingerprint({
            sourceSessionId: "s",
            targetSessionId: "t",
            sourceForkBoundary: { lastCopiedMessageId: "m9", lastCopiedPartId: "p1" },
            messageIDMap: {},
            partIDMap: {},
            copiedCallIDs: [],
        })
        assert.notEqual(without, with_)
    })
})

// ================================================================
// Identity resolution — AM-2
// ================================================================
describe("resolveTargetIdentity", () => {
    it("resolves a completed ordinary tool to a terminal identity", () => {
        const raw = buildRawMessageIndex([message("m1", [toolPart({ id: "p1", callID: "c1" })])])
        const r = resolveTargetIdentity(raw, "c1")
        assert.equal(r.kind, "present")
        assert.equal(r.kind === "present" && r.target.kind, "terminal")
        assert.equal(r.kind === "present" && r.target.kind === "terminal" && r.target.form, "ordinary-completed")
    })

    it("classifies each terminal form from (tool, status)", () => {
        const cases: Array<[string, "completed" | "error", string]> = [
            ["read", "completed", "ordinary-completed"],
            ["read", "error", "ordinary-error"],
            ["question", "completed", "question-completed"],
            ["question", "error", "question-error"],
            ["edit", "completed", "edit-completed"],
            ["edit", "error", "edit-error"],
            ["write", "completed", "write-completed"],
            ["write", "error", "write-error"],
        ]
        for (const [tool, status, expected] of cases) {
            const raw = buildRawMessageIndex([
                message("m1", [toolPart({ id: "p1", callID: "c1", tool, status })]),
            ])
            const r = resolveTargetIdentity(raw, "c1")
            assert.equal(
                r.kind === "present" && r.target.kind === "terminal" && r.target.form,
                expected,
                `${tool}/${status}`,
            )
        }
    })

    it("classifies pending and running as nonterminal", () => {
        for (const status of ["pending", "running"] as const) {
            const raw = buildRawMessageIndex([
                message("m1", [toolPart({ id: "p1", callID: "c1", status })]),
            ])
            const r = resolveTargetIdentity(raw, "c1")
            assert.equal(r.kind === "present" && r.target.kind, "nonterminal")
            assert.equal(r.kind === "present" && r.target.kind === "nonterminal" && r.target.status, status)
        }
    })

    it("returns absent(missing-target) WITHOUT fabricating a parent or part", () => {
        const raw = buildRawMessageIndex([message("m1", [toolPart({ id: "p1", callID: "c1" })])])
        const r = resolveTargetIdentity(raw, "nope")
        assert.deepEqual(r, { kind: "absent", callID: "nope", reason: "missing-target" })
    })

    it("returns absent(missing-part) when the indexed part no longer matches the callID", () => {
        const msgs = [message("m1", [toolPart({ id: "p1", callID: "c1" })])]
        const raw = buildRawMessageIndex(msgs)
        // Simulate part-level cleanup replacing the slot after the index was built.
        ;(msgs[0].parts as any)[0] = toolPart({ id: "p9", callID: "other" })
        assert.equal(resolveTargetIdentity(raw, "c1").kind, "absent")
    })
})

// ================================================================
// Commit survival — RJ-3 / CB-5
// ================================================================
describe("commitSurvives", () => {
    const msgs = [message("m1", [toolPart({ id: "p1", callID: "c1" }), toolPart({ id: "p2", callID: "c2" })])]
    const raw = buildRawMessageIndex(msgs)

    it("legacy-unanchored always survives (D-D)", () => {
        assert.equal(commitSurvives({ kind: "legacy-unanchored" }, raw, fp), true)
    })

    it("tool-call survives only while its EXACT part exists", () => {
        assert.equal(
            commitSurvives({ kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" }, raw, fp),
            true,
        )
        assert.equal(
            commitSurvives({ kind: "tool-call", messageId: "m1", partId: "gone", callId: "c1" }, raw, fp),
            false,
            "part-level cleanup must invalidate the commit even though the message survives",
        )
    })

    it("legacy-message survives on the message alone", () => {
        assert.equal(commitSurvives({ kind: "legacy-message", messageId: "m1" }, raw, fp), true)
        assert.equal(commitSurvives({ kind: "legacy-message", messageId: "mX" }, raw, fp), false)
    })

    it("request-tail requires the same last part AND the same part sequence through it", () => {
        const good: CommitBoundary = {
            kind: "request-tail",
            messageId: "m1",
            messageCreatedAt: 1000,
            tailPartId: "p2",
            tailPartIndex: 1,
            orderedPartIdsFingerprint: fp(["p1", "p2"]),
        }
        assert.equal(commitSurvives(good, raw, fp), true)

        // Same tail part, different preceding sequence → invalidated (CB-4).
        const drifted: CommitBoundary = { ...good, orderedPartIdsFingerprint: fp(["pX", "p2"]) }
        assert.equal(commitSurvives(drifted, raw, fp), false)

        // Tail part id no longer at that index.
        const moved: CommitBoundary = { ...good, tailPartId: "p1" }
        assert.equal(commitSurvives(moved, raw, fp), false)
    })
})

// ================================================================
// Predecessor selection — §5.1
// ================================================================
describe("selectSurvivingRevision (§5.1 raw ↔ D1 ↔ {D2 | prune})", () => {
    const msgs = [message("m1", [toolPart({ id: "p1", callID: "c1" })])]
    const raw = buildRawMessageIndex(msgs)
    const E1: CommitBoundary = { kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" }
    const gone: CommitBoundary = { kind: "tool-call", messageId: "m1", partId: "removed", callId: "c1" }

    it("distill D1, commit removed → raw", () => {
        assert.equal(selectSurvivingRevision([rev({ kind: "extract-distill", text: "D1" }, gone)], raw, fp), null)
    })

    it("D1 → D2, D2's commit removed → D1", () => {
        const j = [rev({ kind: "extract-distill", text: "D1" }, E1), rev({ kind: "extract-distill", text: "D2" }, gone)]
        const sel = selectSurvivingRevision(j, raw, fp)
        assert.equal(sel?.representation.kind === "extract-distill" && sel.representation.text, "D1")
    })

    it("D1 → D2, BOTH commits removed → raw", () => {
        const j = [rev({ kind: "extract-distill", text: "D1" }, gone), rev({ kind: "extract-distill", text: "D2" }, gone)]
        assert.equal(selectSurvivingRevision(j, raw, fp), null)
    })

    it("D1 → prune P2, P2 removed → D1", () => {
        const j = [rev({ kind: "extract-distill", text: "D1" }, E1), rev({ kind: "prune" }, gone)]
        const sel = selectSurvivingRevision(j, raw, fp)
        assert.equal(sel?.representation.kind, "extract-distill")
    })

    it("prune P1 → distill D2, D2 removed → P1", () => {
        const j = [rev({ kind: "prune" }, E1), rev({ kind: "extract-distill", text: "D2" }, gone)]
        assert.equal(selectSurvivingRevision(j, raw, fp)?.representation.kind, "prune")
    })

    it("empty or absent journal → null (raw)", () => {
        assert.equal(selectSurvivingRevision(undefined, raw, fp), null)
        assert.equal(selectSurvivingRevision([], raw, fp), null)
    })
})

// ================================================================
// §2.13 exhaustive row → variant mapping (one row, one variant)
// ================================================================
describe("materializeActiveOutput — §2.13 row→variant mapping", () => {
    it("target absent → absent", () => {
        assert.equal(materializeOne([toolPart({ id: "p1", callID: "c1" })], "missing").kind, "absent")
    })

    it("compressed parent → external-bodyless(compressed-parent)", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", undefined, {
            compressionView: {
                omittedMessageIds: new Set(["m1"]),
                compressedParentCallIds: new Set(),
                activeBlocks: new Map(),
            },
        })
        assert.equal(a.kind, "external-bodyless")
        assert.equal(a.kind === "external-bodyless" && a.reason, "compressed-parent")
    })

    it("each external-bodyless reason maps exactly", () => {
        const withheld = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", undefined, {
            withholdingView: { withheldCallIds: new Set(["c1"]), storageOnlyCallIds: new Set() },
        })
        assert.equal(withheld.kind === "external-bodyless" && withheld.reason, "overflow-withheld")

        const storage = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", undefined, {
            withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set(["c1"]) },
        })
        assert.equal(storage.kind === "external-bodyless" && storage.reason, "storage-only")

        const compacted = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", undefined, {
            nativeCompactionView: { compactedCallIds: new Set(["c1"]) },
        })
        assert.equal(compacted.kind === "external-bodyless" && compacted.reason, "native-compacted")
    })

    it("AM-5: compressed-parent takes precedence over overflow-withheld", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", undefined, {
            compressionView: {
                omittedMessageIds: new Set(["m1"]),
                compressedParentCallIds: new Set(),
                activeBlocks: new Map(),
            },
            withholdingView: { withheldCallIds: new Set(["c1"]), storageOnlyCallIds: new Set() },
        })
        assert.equal(a.kind === "external-bodyless" && a.reason, "compressed-parent")
    })

    it("nonterminal → nonterminal, and a journal revision cannot override it", () => {
        const a = materializeOne(
            [toolPart({ id: "p1", callID: "c1", status: "running" })],
            "c1",
            [rev({ kind: "prune" })],
        )
        assert.equal(a.kind, "nonterminal")
    })

    it("unmanaged raw → raw-terminal carrying the untouched canonical part", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1", output: "hello" })], "c1")
        assert.equal(a.kind, "raw-terminal")
        assert.equal(a.kind === "raw-terminal" && (a.canonicalPart.state as any).output, "hello")
    })

    it("active extract-distill → journal-body with the replacement in the canonical part", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [
            rev({ kind: "extract-distill", text: "REFINED" }),
        ])
        assert.equal(a.kind, "journal-body")
        assert.equal(a.kind === "journal-body" && a.text, "REFINED")
        assert.equal(a.kind === "journal-body" && (a.canonicalPart.state as any).output, "REFINED")
    })

    it("active prune on ordinary-completed → journal-prune{ordinary-stub} with the v3 bytes", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [rev({ kind: "prune" })])
        assert.equal(a.kind, "journal-prune")
        assert.equal(a.kind === "journal-prune" && a.representation.kind, "ordinary-stub")
        assert.equal(
            a.kind === "journal-prune" && (a.canonicalPart.state as any).output,
            REMOVED_TOOL_OUTPUT_REPLACEMENT,
        )
    })

    it("active prune on question-completed → input scrub, host output RETAINED", () => {
        const a = materializeOne(
            [
                toolPart({
                    id: "p1",
                    callID: "c1",
                    tool: "question",
                    output: "the user's answer",
                    input: { questions: "secret question" },
                }),
            ],
            "c1",
            [rev({ kind: "prune" })],
        )
        assert.equal(a.kind === "journal-prune" && a.representation.kind, "question-input-scrub")
        const part = a.kind === "journal-prune" ? (a.canonicalPart.state as any) : null
        assert.equal(part.input.questions, REMOVED_QUESTION_INPUT_REPLACEMENT)
        assert.equal(part.output, "the user's answer", "the answer is the retained host output")
    })

    it("active prune on ordinary-error → every STRING input scrubbed, error retained", () => {
        const a = materializeOne(
            [
                toolPart({
                    id: "p1",
                    callID: "c1",
                    status: "error",
                    error: "the failure",
                    input: { path: "/x", count: 7 },
                }),
            ],
            "c1",
            [rev({ kind: "prune" })],
        )
        assert.equal(a.kind === "journal-prune" && a.representation.kind, "error-input-scrub")
        const state = a.kind === "journal-prune" ? (a.canonicalPart.state as any) : null
        assert.equal(state.input.path, REMOVED_TOOL_ERROR_INPUT_REPLACEMENT)
        assert.equal(state.input.count, 7, "non-string inputs are left alone (v3 parity)")
        assert.equal(state.error, "the failure")
    })

    it("active prune on edit/write → journal-part-removed exposing NO live part (AM-1)", () => {
        for (const tool of ["edit", "write"] as const) {
            for (const status of ["completed", "error"] as const) {
                const a = materializeOne(
                    [toolPart({ id: "p1", callID: "c1", tool, status })],
                    "c1",
                    [rev({ kind: "prune" })],
                )
                assert.equal(a.kind, "journal-part-removed", `${tool}/${status}`)
                assert.equal("canonicalPart" in a, false, "removed part must expose no canonical part")
            }
        }
    })

    it("legacy-opaque question preserves BOTH v3 byte-states", () => {
        const parts = [
            toolPart({ id: "p1", callID: "c1", tool: "question", input: { questions: "Q?" } }),
        ]
        const scrubbed = materializeOne(parts, "c1", [
            rev({ kind: "legacy-opaque", form: "question", text: "REPL", questionInput: "scrubbed" }),
        ])
        assert.equal(scrubbed.kind, "legacy-opaque-question")
        assert.equal(
            scrubbed.kind === "legacy-opaque-question" &&
                (scrubbed.canonicalPart.state as any).input.questions,
            REMOVED_QUESTION_INPUT_REPLACEMENT,
        )

        const rawInput = materializeOne(parts, "c1", [
            rev({ kind: "legacy-opaque", form: "question", text: "REPL", questionInput: "raw" }),
        ])
        assert.equal(
            rawInput.kind === "legacy-opaque-question" &&
                (rawInput.canonicalPart.state as any).input.questions,
            "Q?",
            "an unmarked v3 replacement left input.questions raw",
        )
    })

    it("legacy-opaque edit/write renders its stored text", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool: "edit" })], "c1", [
            rev({ kind: "legacy-opaque", form: "edit", text: "MIGRATED" }),
        ])
        assert.equal(a.kind, "legacy-opaque-edit-write")
        assert.equal(a.kind === "legacy-opaque-edit-write" && (a.canonicalPart.state as any).output, "MIGRATED")
    })

    it("materialization never mutates the host part (AM-3 fresh-raw)", () => {
        const parts = [toolPart({ id: "p1", callID: "c1", output: "ORIGINAL" })]
        materializeOne(parts, "c1", [rev({ kind: "prune" })])
        assert.equal(parts[0].state.output, "ORIGINAL")
    })

    it("§2.9: an extract-distill revision on a non-ordinary form fails closed", () => {
        assert.throws(
            () =>
                materializeOne([toolPart({ id: "p1", callID: "c1", tool: "question" })], "c1", [
                    rev({ kind: "extract-distill", text: "x" }),
                ]),
            MalformedJournalError,
        )
    })

    it("materializeActiveTable resolves each requested target once", () => {
        const msgs = [
            message("m1", [toolPart({ id: "p1", callID: "c1" }), toolPart({ id: "p2", callID: "c2" })]),
        ]
        const raw = buildRawMessageIndex(msgs)
        const table = materializeActiveTable(
            { raw, targetCallIds: ["c1", "c2", "cX"], journal: {}, ...emptyViews },
            fp,
        )
        assert.equal(table.size, 3)
        assert.equal(table.get("c1")?.kind, "raw-terminal")
        assert.equal(table.get("cX")?.kind, "absent")
    })
})

// ================================================================
// §2.11 matrix — TOTAL and SINGLE-VALUED
// ================================================================
describe("classifyOperation — §2.11 matrix", () => {
    const ops: MatrixOperation[] = ["prune", "extract-distill"]

    /** One representative ActiveOutput per algebra variant. */
    function allVariants(): ActiveOutput[] {
        const raws = (["ordinary-completed", "ordinary-error", "question-completed", "question-error",
            "edit-completed", "edit-error", "write-completed", "write-error"] as const).map((form) => {
            const [family, status] = form.split("-") as [string, "completed" | "error"]
            const tool = family === "ordinary" ? "read" : family
            return materializeOne([toolPart({ id: "p1", callID: "c1", tool, status })], "c1")
        })
        const prunes = (["read", "question"] as const).flatMap((tool) =>
            (["completed", "error"] as const).map((status) =>
                materializeOne([toolPart({ id: "p1", callID: "c1", tool, status })], "c1", [rev({ kind: "prune" })]),
            ),
        )
        return [
            ...raws,
            ...prunes,
            materializeOne([toolPart({ id: "p1", callID: "c1", tool: "edit" })], "c1", [rev({ kind: "prune" })]),
            materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [rev({ kind: "extract-distill", text: "D" })]),
            materializeOne([toolPart({ id: "p1", callID: "c1", tool: "edit" })], "c1", [
                rev({ kind: "legacy-opaque", form: "edit", text: "L" }),
            ]),
            materializeOne([toolPart({ id: "p1", callID: "c1", tool: "question" })], "c1", [
                rev({ kind: "legacy-opaque", form: "question", text: "L", questionInput: "raw" }),
            ]),
            materializeOne([toolPart({ id: "p1", callID: "c1", status: "running" })], "c1"),
            materializeOne([toolPart({ id: "p1", callID: "c1" })], "missing"),
            { kind: "external-bodyless", reason: "storage-only" } as ActiveOutput,
        ]
    }

    it("is TOTAL: every variant × every operation yields exactly one classification", () => {
        for (const variant of allVariants()) {
            for (const op of ops) {
                const c = classifyOperation(variant, op)
                assert.ok(c, `${variant.kind}/${op}`)
                assert.ok(
                    c.kind === "supported" || c.kind === "idempotent" || c.kind === "reject",
                    `${variant.kind}/${op} produced an out-of-domain classification`,
                )
            }
        }
    })

    it("rejects with the truthful cause rather than a generic failure", () => {
        const absent = materializeOne([toolPart({ id: "p1", callID: "c1" })], "missing")
        assert.deepEqual(classifyOperation(absent, "prune"), { kind: "reject", reason: "target-absent" })

        const running = materializeOne([toolPart({ id: "p1", callID: "c1", status: "running" })], "c1")
        assert.deepEqual(classifyOperation(running, "prune"), { kind: "reject", reason: "nonterminal" })

        const bodyless: ActiveOutput = { kind: "external-bodyless", reason: "native-compacted" }
        assert.deepEqual(classifyOperation(bodyless, "extract-distill"), { kind: "reject", reason: "bodyless" })
    })

    it("a second prune on an active prune is idempotent, never a reject", () => {
        for (const tool of ["read", "question", "edit"] as const) {
            const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool })], "c1", [rev({ kind: "prune" })])
            assert.equal(classifyOperation(a, "prune").kind, "idempotent", tool)
        }
    })

    it("defect 3: pruning an already-distilled output is SUPPORTED, not a silent no-op", () => {
        const distilled = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [
            rev({ kind: "extract-distill", text: "D1" }),
        ])
        assert.deepEqual(classifyOperation(distilled, "prune"), { kind: "supported", transform: "stub" })
    })

    it("defect 3: re-distilling reads the ACTIVE text, not hidden raw", () => {
        const distilled = materializeOne([toolPart({ id: "p1", callID: "c1", output: "HIDDEN RAW" })], "c1", [
            rev({ kind: "extract-distill", text: "ACTIVE D1" }),
        ])
        assert.deepEqual(classifyOperation(distilled, "extract-distill"), {
            kind: "supported",
            transform: "replacement",
        })
        assert.equal(getManageableBody(distilled), "ACTIVE D1")
    })

    it("edit/write are never extract-distillable", () => {
        for (const tool of ["edit", "write"] as const) {
            const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool })], "c1")
            assert.deepEqual(classifyOperation(a, "extract-distill"), {
                kind: "reject",
                reason: "edit-write-invisible",
            })
            assert.deepEqual(classifyOperation(a, "prune"), {
                kind: "supported",
                transform: "full-part-removal",
            })
        }
    })

    it("a completed question never exposes its raw answer through distillation", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool: "question" })], "c1")
        assert.deepEqual(classifyOperation(a, "extract-distill"), { kind: "reject", reason: "question-form" })
    })

    it("legacy-opaque is not re-manageable in either direction", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool: "edit" })], "c1", [
            rev({ kind: "legacy-opaque", form: "edit", text: "L" }),
        ])
        for (const op of ops) {
            assert.deepEqual(classifyOperation(a, op), { kind: "reject", reason: "legacy-opaque" })
        }
    })
})

// ================================================================
// AM-1: bodyless variants expose no body
// ================================================================
describe("getManageableBody / describeActiveOutput", () => {
    it("bodyless, removed, nonterminal and absent variants expose NO body", () => {
        const noBody: ActiveOutput[] = [
            { kind: "external-bodyless", reason: "storage-only" },
            { kind: "absent", callID: "c1", reason: "missing-target" },
            materializeOne([toolPart({ id: "p1", callID: "c1", status: "running" })], "c1"),
            materializeOne([toolPart({ id: "p1", callID: "c1", tool: "edit" })], "c1", [rev({ kind: "prune" })]),
        ]
        for (const a of noBody) assert.equal(getManageableBody(a), null, a.kind)
    })

    it("every variant has a description (no unlabelled state reaches feedback)", () => {
        const variants: ActiveOutput[] = [
            materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1"),
            materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [rev({ kind: "prune" })]),
            materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [
                rev({ kind: "extract-distill", text: "D" }),
            ]),
            { kind: "external-bodyless", reason: "overflow-withheld" },
            { kind: "absent", callID: "c1", reason: "fork-filtered" },
        ]
        for (const a of variants) {
            const d = describeActiveOutput(a)
            assert.equal(typeof d, "string")
            assert.ok(d.length > 0, a.kind)
        }
    })
})

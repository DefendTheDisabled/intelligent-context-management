import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    appendToolRevisionCandidate,
    buildCompressInducedRevisionCandidates,
    buildDirectCB3RevisionCandidate,
    buildSweepRevisionCandidates,
} from "../lib/state/output-authority-graded-revisions.js"
import type { DirectCB3RevisionRequest, SweepRevisionBoundary } from "../lib/state/output-authority-graded-revisions.js"
import { OutputAuthorityCandidateError } from "../lib/state/output-authority-candidate-validators.js"
import type {
    CompressOutputEffect,
    ManageOrigin,
    MigrationBarrierRevision,
    ToolRevision,
    ToolRevisionStream,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 4B — graded non-exact revision producers (Addendum §3.10
// rows 1-3, §9.3 Lane 4 item 1). INERT: nothing under test here is called by any live producer
// or consumer (see the module's own file header). This suite proves the candidate engine in
// isolation, cross-checked against the Addendum's own §3.10 table row for row, and
// mutation-discriminates the claims that matter (never a byte-string match with nothing behind
// it — e.g. the "exact-vs-CB3" control below asserts REPRESENTATION equality alongside COMMIT
// inequality, so a regression that started claiming exactness would fail it).
// ================================================================

function origin(source: ManageOrigin["source"], originMessageId: string): ManageOrigin {
    return { source, originMessageId }
}

// ----------------------------------------------------------------
// buildDirectCB3RevisionCandidate — Addendum §3.10 row 1
// ----------------------------------------------------------------

describe("buildDirectCB3RevisionCandidate", () => {
    it("prune + matching-source origin -> legacy-message anchored to origin.originMessageId", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-1",
            tool: "prune",
            representation: { kind: "prune" },
            origin: origin("prune", "msg-origin"),
        }
        const revision = buildDirectCB3RevisionCandidate(request)
        assert.deepEqual(revision, {
            representation: { kind: "prune" },
            commit: { kind: "legacy-message", messageId: "msg-origin" },
            source: "prune",
        })
    })

    it("extract-distill + matching-source origin -> legacy-message, representation preserved verbatim", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-2",
            tool: "extract-distill",
            representation: { kind: "extract-distill", text: "distilled body" },
            origin: origin("extract-distill", "msg-origin-2"),
        }
        const revision = buildDirectCB3RevisionCandidate(request)
        assert.deepEqual(revision.representation, { kind: "extract-distill", text: "distilled body" })
        assert.deepEqual(revision.commit, { kind: "legacy-message", messageId: "msg-origin-2" })
        assert.equal(revision.source, "extract-distill")
    })

    it("origin.source MISMATCHES the requesting tool -> legacy-unanchored, not legacy-message", () => {
        // The evidence proves a DIFFERENT operation's boundary (e.g. an earlier sweep of the
        // same call), so it must not anchor THIS revision — the discriminating case §3.10's
        // "uniquely/correctly proves that SAME source's" wording exists for.
        const request: DirectCB3RevisionRequest = {
            callId: "call-3",
            tool: "prune",
            representation: { kind: "prune" },
            origin: origin("sweep", "msg-from-sweep"),
        }
        const revision = buildDirectCB3RevisionCandidate(request)
        assert.deepEqual(revision.commit, { kind: "legacy-unanchored" })
    })

    it("origin ABSENT -> legacy-unanchored", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-4",
            tool: "extract-distill",
            representation: { kind: "extract-distill", text: "x" },
            origin: undefined,
        }
        const revision = buildDirectCB3RevisionCandidate(request)
        assert.deepEqual(revision.commit, { kind: "legacy-unanchored" })
    })

    it("origin present but originMessageId is empty -> legacy-unanchored (not a usable anchor)", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-5",
            tool: "prune",
            representation: { kind: "prune" },
            origin: origin("prune", ""),
        }
        const revision = buildDirectCB3RevisionCandidate(request)
        assert.deepEqual(revision.commit, { kind: "legacy-unanchored" })
    })

    it("representation.kind mismatched against the requesting tool throws, laundering nothing", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-6",
            tool: "prune",
            representation: { kind: "extract-distill", text: "wrong shape" } as any,
            origin: undefined,
        }
        assert.throws(() => buildDirectCB3RevisionCandidate(request), OutputAuthorityCandidateError)
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        const request: DirectCB3RevisionRequest = {
            callId: "call-7",
            tool: "prune",
            representation: { kind: "prune" },
            origin: origin("prune", "msg-x"),
        }
        assert.deepEqual(buildDirectCB3RevisionCandidate(request), buildDirectCB3RevisionCandidate(request))
    })
})

// ----------------------------------------------------------------
// buildDirectCB3RevisionCandidate — integration-review runtime hardening
// ----------------------------------------------------------------

describe("buildDirectCB3RevisionCandidate — runtime input hardening", () => {
    it("rejects a non-object request", () => {
        assert.throws(() => buildDirectCB3RevisionCandidate(null as any), OutputAuthorityCandidateError)
        assert.throws(() => buildDirectCB3RevisionCandidate("nope" as any), OutputAuthorityCandidateError)
    })

    it("rejects a non-string/empty callId as OutputAuthorityCandidateError, never a raw TypeError", () => {
        assert.throws(
            () => buildDirectCB3RevisionCandidate({ callId: 123, tool: "prune", representation: { kind: "prune" }, origin: undefined } as any),
            OutputAuthorityCandidateError,
        )
        assert.throws(
            () => buildDirectCB3RevisionCandidate({ callId: "", tool: "prune", representation: { kind: "prune" }, origin: undefined } as any),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects an unrecognized tool literal", () => {
        assert.throws(
            () =>
                buildDirectCB3RevisionCandidate({
                    callId: "c1",
                    tool: "sweep" as any,
                    representation: { kind: "prune" },
                    origin: undefined,
                }),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a non-object representation (would otherwise TypeError on .kind)", () => {
        assert.throws(
            () => buildDirectCB3RevisionCandidate({ callId: "c1", tool: "prune", representation: null as any, origin: undefined }),
            OutputAuthorityCandidateError,
        )
        assert.throws(
            () => buildDirectCB3RevisionCandidate({ callId: "c1", tool: "prune", representation: "prune" as any, origin: undefined }),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a non-object origin (would otherwise TypeError on .source)", () => {
        assert.throws(
            () =>
                buildDirectCB3RevisionCandidate({
                    callId: "c1",
                    tool: "prune",
                    representation: { kind: "prune" },
                    origin: "not-an-object" as any,
                }),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects an origin with an unrecognized source literal", () => {
        assert.throws(
            () =>
                buildDirectCB3RevisionCandidate({
                    callId: "c1",
                    tool: "prune",
                    representation: { kind: "prune" },
                    origin: { source: "not-a-real-source", originMessageId: "m1" } as any,
                }),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects an origin with a non-string originMessageId", () => {
        assert.throws(
            () =>
                buildDirectCB3RevisionCandidate({
                    callId: "c1",
                    tool: "prune",
                    representation: { kind: "prune" },
                    origin: { source: "prune", originMessageId: 42 } as any,
                }),
            OutputAuthorityCandidateError,
        )
    })

    it("a WELL-FORMED origin with a legitimately mismatched source still yields legacy-unanchored, not a throw (hardening narrows what counts as well-formed; it does not change the §3.10 decision)", () => {
        const revision = buildDirectCB3RevisionCandidate({
            callId: "c1",
            tool: "prune",
            representation: { kind: "prune" },
            origin: { source: "extract-distill", originMessageId: "m1" },
        })
        assert.deepEqual(revision.commit, { kind: "legacy-unanchored" })
    })
})

// ----------------------------------------------------------------
// buildCompressInducedRevisionCandidates — Addendum §3.10 row 2
// ----------------------------------------------------------------

describe("buildCompressInducedRevisionCandidates", () => {
    it("surviving-revision -> one prune revision, source compress-induced, always legacy-unanchored", () => {
        const effects: CompressOutputEffect[] = [
            { callId: "s1", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] },
        ]
        const revisions = buildCompressInducedRevisionCandidates(effects)
        assert.equal(revisions.size, 1)
        assert.deepEqual(revisions.get("s1"), {
            representation: { kind: "prune" },
            commit: { kind: "legacy-unanchored" },
            source: "compress-induced",
        })
    })

    it("subsumed-by-parent-removal -> zero revisions for that call", () => {
        const effects: CompressOutputEffect[] = [{ callId: "r1", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }]
        const revisions = buildCompressInducedRevisionCandidates(effects)
        assert.equal(revisions.size, 0)
    })

    it("mixed surviving/subsumed effects produce revisions for surviving calls only", () => {
        const effects: CompressOutputEffect[] = [
            { callId: "r1", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" },
            { callId: "s1", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["configured-protection"] },
            { callId: "r2", parentMessageId: "R2", disposition: "subsumed-by-parent-removal" },
        ]
        const revisions = buildCompressInducedRevisionCandidates(effects)
        assert.deepEqual([...revisions.keys()], ["s1"])
    })

    it("NEVER attaches a narrower boundary than legacy-unanchored, even when the call could look anchorable", () => {
        // §3.10's row-2 rule is unconditional — there is no input shape that produces anything
        // other than legacy-unanchored for a surviving-revision effect.
        const effects: CompressOutputEffect[] = [
            { callId: "s2", parentMessageId: "P2", disposition: "surviving-revision", parentBases: ["file-hold", "step-hold"] },
        ]
        const revision = buildCompressInducedRevisionCandidates(effects).get("s2")!
        assert.equal(revision.commit.kind, "legacy-unanchored")
    })

    it("duplicate callId ownership across effects throws and appends nothing partial", () => {
        const effects: CompressOutputEffect[] = [
            { callId: "dup", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] },
            { callId: "dup", parentMessageId: "P2", disposition: "subsumed-by-parent-removal" },
        ]
        assert.throws(() => buildCompressInducedRevisionCandidates(effects), OutputAuthorityCandidateError)
    })

    it("malformed disposition throws rather than silently building a revision", () => {
        const effects = [{ callId: "bad", parentMessageId: "P1", disposition: "not-a-real-disposition" }] as unknown as CompressOutputEffect[]
        assert.throws(() => buildCompressInducedRevisionCandidates(effects), OutputAuthorityCandidateError)
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        const effects: CompressOutputEffect[] = [
            { callId: "s1", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] },
        ]
        assert.deepEqual(
            [...buildCompressInducedRevisionCandidates(effects).entries()],
            [...buildCompressInducedRevisionCandidates(effects).entries()],
        )
    })
})

// ----------------------------------------------------------------
// buildCompressInducedRevisionCandidates — integration-review runtime hardening
// ----------------------------------------------------------------

describe("buildCompressInducedRevisionCandidates — runtime input hardening", () => {
    it("rejects a non-array outputEffects", () => {
        assert.throws(() => buildCompressInducedRevisionCandidates("nope" as any), OutputAuthorityCandidateError)
    })

    it("rejects a non-object entry (would otherwise TypeError on .callId) — decoder-like null slips through an array trivially", () => {
        assert.throws(() => buildCompressInducedRevisionCandidates([null] as any), OutputAuthorityCandidateError)
        assert.throws(() => buildCompressInducedRevisionCandidates(["not-an-object"] as any), OutputAuthorityCandidateError)
    })

    it("rejects a non-string/empty callId", () => {
        assert.throws(
            () => buildCompressInducedRevisionCandidates([{ callId: 5, parentMessageId: "P1", disposition: "surviving-revision", parentBases: [] }] as any),
            OutputAuthorityCandidateError,
        )
        assert.throws(
            () => buildCompressInducedRevisionCandidates([{ callId: "", parentMessageId: "P1", disposition: "subsumed-by-parent-removal" }] as any),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a non-string parentMessageId", () => {
        assert.throws(
            () => buildCompressInducedRevisionCandidates([{ callId: "c1", parentMessageId: null, disposition: "subsumed-by-parent-removal" }] as any),
            OutputAuthorityCandidateError,
        )
    })
})

// ----------------------------------------------------------------
// buildSweepRevisionCandidates — Addendum §3.10 row 3
// ----------------------------------------------------------------

describe("buildSweepRevisionCandidates", () => {
    const validBoundary: SweepRevisionBoundary = { messageId: "msg-anchor", partId: "part-anchor" }

    it("valid boundary -> every callId gets {kind:prune}/after-part/source:sweep sharing ONE boundary", () => {
        const revisions = buildSweepRevisionCandidates(["c1", "c2"], validBoundary)
        assert.equal(revisions.size, 2)
        for (const callId of ["c1", "c2"]) {
            assert.deepEqual(revisions.get(callId), {
                representation: { kind: "prune" },
                commit: { kind: "after-part", messageId: "msg-anchor", partId: "part-anchor" },
                source: "sweep",
            })
        }
    })

    it("refuses on a null boundary, with no candidate mutation (throws before any entry is built)", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1"], null), OutputAuthorityCandidateError)
    })

    it("refuses on an undefined boundary", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1"], undefined), OutputAuthorityCandidateError)
    })

    it("refuses on an empty messageId", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1"], { messageId: "", partId: "p1" }), OutputAuthorityCandidateError)
    })

    it("refuses on an empty partId", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1"], { messageId: "m1", partId: "" }), OutputAuthorityCandidateError)
    })

    it("never falls back to a flat mark on refusal — the thrown error is the only observable effect", () => {
        let threw = false
        try {
            buildSweepRevisionCandidates(["c1", "c2"], null)
        } catch (error) {
            threw = true
            assert.ok(error instanceof OutputAuthorityCandidateError)
        }
        assert.ok(threw)
    })

    it("duplicate callId in the batch throws", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1", "c1"], validBoundary), OutputAuthorityCandidateError)
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        assert.deepEqual(
            [...buildSweepRevisionCandidates(["c1"], validBoundary).entries()],
            [...buildSweepRevisionCandidates(["c1"], validBoundary).entries()],
        )
    })
})

// ----------------------------------------------------------------
// buildSweepRevisionCandidates — integration-review runtime hardening +
// Lane-6 readiness gap (integration review point 6)
// ----------------------------------------------------------------

describe("buildSweepRevisionCandidates — runtime input hardening", () => {
    const validBoundary: SweepRevisionBoundary = { messageId: "msg-anchor", partId: "part-anchor" }

    it("rejects a non-object boundary (a string, would otherwise slip past a truthiness-only check)", () => {
        assert.throws(() => buildSweepRevisionCandidates(["c1"], "not-an-object" as any), OutputAuthorityCandidateError)
    })

    it("rejects a boundary with a non-string messageId (would otherwise TypeError-free-but-wrong via a bare truthiness/`.length` check)", () => {
        assert.throws(
            () => buildSweepRevisionCandidates(["c1"], { messageId: 123, partId: "p1" } as any),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a boundary with a non-string partId", () => {
        assert.throws(
            () => buildSweepRevisionCandidates(["c1"], { messageId: "m1", partId: null } as any),
            OutputAuthorityCandidateError,
        )
    })

    it("rejects a non-array callIds", () => {
        assert.throws(() => buildSweepRevisionCandidates("nope" as any, validBoundary), OutputAuthorityCandidateError)
    })

    it("rejects a non-string/empty entry in callIds, as OutputAuthorityCandidateError, never a raw TypeError", () => {
        assert.throws(() => buildSweepRevisionCandidates([42] as any, validBoundary), OutputAuthorityCandidateError)
        assert.throws(() => buildSweepRevisionCandidates([""], validBoundary), OutputAuthorityCandidateError)
    })
})

describe("buildSweepRevisionCandidates — Lane-6 readiness gap (integration review point 6)", () => {
    it("SOURCE FACT: current sweep.ts has no {kind:'after-part'} constructor or part identity — this producer correctly REQUIRES a caller-supplied boundary and REFUSES rather than inventing one; a real Lane-6 wiring still needs sweep to acquire a truthful anchor part (or refuse) before it can call this producer at all", () => {
        // This test documents the boundary of what Lane 4B delivers for sweep: a sound pure
        // producer, NOT a solved integration. `sweep.ts` (lib/commands/sweep.ts) tracks only
        // messages/args and derives its own `ManageOrigin` from the last user MESSAGE id — a
        // message-scale fact — never a part-scale `{messageId,partId}` boundary. Wiring this
        // producer into live sweep therefore remains blocked on a Lane-6-owned mechanism sweep
        // does not have today, not merely a call-site change.
        let threw = false
        try {
            buildSweepRevisionCandidates(["c1", "c2"], undefined)
        } catch (error) {
            threw = true
            assert.ok(error instanceof OutputAuthorityCandidateError)
        }
        assert.ok(threw, "absent boundary must refuse")

        // "No mutation" proven directly: a later call with a genuinely valid boundary produces
        // exactly the same result as if the refused call had never been attempted — the refused
        // call left no residue for this (stateless, pure) function to have accumulated.
        const boundary: SweepRevisionBoundary = { messageId: "m1", partId: "p1" }
        const afterRefusal = buildSweepRevisionCandidates(["c1", "c2"], boundary)
        const neverRefused = buildSweepRevisionCandidates(["c1", "c2"], boundary)
        assert.deepEqual([...afterRefusal.entries()], [...neverRefused.entries()])
    })
})

// ----------------------------------------------------------------
// appendToolRevisionCandidate — pure immutable stream append
// ----------------------------------------------------------------

describe("appendToolRevisionCandidate", () => {
    const pruneRevision: ToolRevision = { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "sweep" }

    it("no existing stream -> fresh non-migrated {renderFrom:0} stream", () => {
        const stream = appendToolRevisionCandidate(undefined, pruneRevision)
        assert.deepEqual(stream, { revisions: [pruneRevision], renderFrom: 0 })
    })

    it("existing NON-MIGRATED stream -> appends after, renderFrom stays 0", () => {
        const existing: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        const next = appendToolRevisionCandidate(existing, pruneRevision)
        assert.equal(next.renderFrom, 0)
        assert.equal(next.revisions.length, 2)
        assert.deepEqual(next.revisions[1], pruneRevision)
    })

    it("existing MIGRATED stream (barrier present) -> appends after the barrier, renderFrom UNCHANGED", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-unanchored" },
        }
        const existing: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }, barrier],
            renderFrom: 1,
        }
        const next = appendToolRevisionCandidate(existing, pruneRevision)
        // The floor never moves for an ordinary append — it still points at the SAME barrier,
        // still at index 1; the new revision lands strictly after it at index 2.
        assert.equal(next.renderFrom, 1)
        assert.equal(next.revisions.length, 3)
        assert.deepEqual(next.revisions[1], barrier)
        assert.deepEqual(next.revisions[2], pruneRevision)
    })

    it("does not mutate the input stream's revisions array or object", () => {
        const existing: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        const originalRevisionsRef = existing.revisions
        const originalLength = existing.revisions.length
        const next = appendToolRevisionCandidate(existing, pruneRevision)
        assert.equal(existing.revisions, originalRevisionsRef, "the source array reference must be untouched")
        assert.equal(existing.revisions.length, originalLength, "the source array length must be untouched")
        assert.notEqual(next.revisions, existing.revisions, "the result must be a FRESH array, not the same reference")
    })

    it("rejects a malformed existing stream before appending anything (source validated first)", () => {
        const malformed = { revisions: [], renderFrom: 0 } as unknown as ToolRevisionStream // empty stream is invalid (Lane 2)
        assert.throws(() => appendToolRevisionCandidate(malformed, pruneRevision), OutputAuthorityCandidateError)
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        const existing: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        assert.deepEqual(appendToolRevisionCandidate(existing, pruneRevision), appendToolRevisionCandidate(existing, pruneRevision))
    })
})

// ----------------------------------------------------------------
// Cross-producer control: exact-vs-CB3 initial byte-equivalence but different death claims
// ----------------------------------------------------------------

describe("exact-vs-CB3 candidate-level distinction (Addendum §3.10 discriminating control)", () => {
    it("a CB-3 direct revision and a hypothetical EXACT tool-call revision can share an IDENTICAL representation while their commit boundaries make categorically different death claims", () => {
        // The "no exact/mixed-batch claim" half of §3.10 row 1 made concrete: two revisions
        // whose REPRESENTATION bytes are indistinguishable must still be distinguishable by what
        // they claim about undo, because representation alone cannot carry that claim — only the
        // commit boundary can. A regression that started stamping CB-3 output with an exact-style
        // commit would pass a representation-only check and fail this one.
        const cb3 = buildDirectCB3RevisionCandidate({
            callId: "shared-call",
            tool: "prune",
            representation: { kind: "prune" },
            origin: undefined,
        })
        const exactLike: ToolRevision = {
            representation: { kind: "prune" },
            commit: { kind: "tool-call", messageId: "m1", partId: "p1", callId: "shared-call" },
            source: "prune",
        }
        assert.deepEqual(cb3.representation, exactLike.representation, "representations are byte-identical")
        assert.notDeepEqual(cb3.commit, exactLike.commit, "commit boundaries must differ")
        assert.equal(cb3.commit.kind, "legacy-unanchored", "CB-3 makes no exact/atomic claim")
        assert.equal(exactLike.commit.kind, "tool-call", "an exact revision's boundary is a real, falsifiable tool-call anchor")
    })
})

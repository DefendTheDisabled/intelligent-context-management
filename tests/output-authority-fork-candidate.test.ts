import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    buildForkTargetIndex,
    projectForkedExactCandidateRecord,
    remapToolRevisionStreamCandidate,
} from "../lib/state/output-authority-fork-candidate.js"
import type { SessionForkInfo } from "../lib/state/output-authority-fork-candidate.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { OutputAuthorityCandidateError, validateNoSiblingOutputEffectCollision } from "../lib/state/output-authority-candidate-validators.js"
import type {
    AuthoredMutationKey,
    CommitBoundary,
    ExactCompressCommitRecordCandidate,
    MigrationBarrierRevision,
    RawMessageIndex,
    ToolRevision,
    ToolRevisionStream,
    WithParts,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 4B — numeric-floor fork remap by source-survivor rank
// (Addendum §3.11.1) and the coupled EXACT-RECORD fork projection (§3.12 C5's fork bullet),
// as corrected by integration review (2026-09-04, two rounds). INERT: nothing under test here
// is called by `fork.ts`'s live `createSessionForkedHandler` / `remapForkedState` pipeline (see
// the module's own file header). This suite proves the candidate engine in isolation, PROVES
// the coupling fix directly (a scenario that would fool the pre-fix "any carried stream
// matches" logic), PROVES the round-2 source-validation gate fires before any per-effect
// processing (never merely asserting it does), and demonstrates the Lane-2 validator reuse the
// integration review requires against the REAL validators.
// ================================================================

// ----------------------------------------------------------------
// Harness
// ----------------------------------------------------------------

function forkInfo(messageIDMap: Record<string, string>, copiedCallIDs: readonly string[] = []): SessionForkInfo {
    return {
        sourceSessionID: "src-session",
        targetSessionID: "tgt-session",
        messageIDMap,
        partIDMap: {},
        copiedCallIDs: [...copiedCallIDs],
    }
}

function toolPart(callID: string, id = `prt-${callID}`): any {
    return { id, type: "tool", callID, tool: "read", state: { status: "completed", input: {}, output: "x" } }
}

function targetMessage(id: string, parts: any[] = [], created = 100): WithParts {
    return { info: { id, sessionID: "tgt-session", role: "assistant", time: { created } } as any, parts } as WithParts
}

function authoredKeyFixture(messageId: string, callId: string, overrides: Partial<AuthoredMutationKey> = {}): AuthoredMutationKey {
    return { messageOrdinal: 0, messageCreatedAt: 100, messageId, partIndex: 0, partId: `authkey-part-${messageId}`, callId, ...overrides }
}

/** A real, falsifiable "exact" commit -- the tool-call kind, never legacy-unanchored (that grade
 *  is degraded/CB-3-only and is precisely what `projectForkedExactCandidateRecord` rejects as
 *  malformed input for an EXACT record). */
function exactCommit(messageId: string, partId: string, callId: string): CommitBoundary {
    return { kind: "tool-call", messageId, partId, callId }
}

function exactRecordFixture(overrides: Partial<ExactCompressCommitRecordCandidate> & { createdBlockId: number }): ExactCompressCommitRecordCandidate {
    const id = overrides.createdBlockId
    return {
        kind: "exact-compress",
        authoredKey: authoredKeyFixture("AUTH-MSG", "authoring-call"),
        selectedSourceMessageIds: [],
        removableMessageIds: [],
        omittedMessageIds: [],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        outputEffects: [],
        anchorMessageId: `ANCHOR-${id}`,
        storedSummary: `summary ${id}`,
        consumedBlocks: [],
        preserveEvidence: [],
        commit: exactCommit(`REC-M-${id}`, `REC-P-${id}`, `REC-CALL-${id}`),
        originProof: { kind: "legacy-migration", originMigrationFingerprint: `fp-${id}` },
        forkLineage: [],
        recordIntegrityFingerprint: `record-fp-${id}`,
        ...overrides,
    }
}

/**
 * Standard target scaffolding (messageIDMap entries + target messages) that makes an
 * `exactRecordFixture(id)`'s DEFAULT commit/anchor/authoredKey survive a fork by default. Every
 * test that wants the RECORD ITSELF to survive past the DD-3 commit-survival check merges this
 * in, so the test's own fixture differences stay focused on what it actually exercises rather
 * than repeating this scaffolding — and so a forgotten mapping fails LOUDLY (the record legitimately
 * "drops" and every downstream assertion in the test fails) rather than silently, exactly the
 * shape of bug this scaffold exists to stop recurring.
 */
function recordSurvivalScaffold(id: number): { messageIDMap: Record<string, string>; targetMessages: WithParts[] } {
    return {
        messageIDMap: {
            [`REC-M-${id}`]: `T-REC-M-${id}`,
            [`ANCHOR-${id}`]: `T-ANCHOR-${id}`,
            "AUTH-MSG": "T-AUTH-MSG",
        },
        targetMessages: [
            targetMessage(`T-REC-M-${id}`, [toolPart(`REC-CALL-${id}`)]),
            targetMessage(`T-ANCHOR-${id}`, []),
            targetMessage("T-AUTH-MSG", [toolPart("authoring-call")]),
        ],
    }
}

/**
 * Integration-review round-2 addition. Builds a SOURCE-side `RawMessageIndex` covering exactly
 * the callId->parentMessageId pairs a test's record needs so
 * `validateExactCompressCommitRecordCandidateTopology`'s optional raw corroboration passes (or,
 * deliberately, fails) — the SAME minimal-fixture shape as `exact-candidate-topology.test.ts`'s
 * own `rawIndexFrom` helper (Lane 3), reused rather than reinvented.
 */
function sourceRawFrom(toolParents: ReadonlyArray<readonly [callId: string, parentMessageId: string]>): RawMessageIndex {
    return {
        orderedMessageIds: [],
        messagesById: new Map(),
        toolsByCallId: new Map(
            toolParents.map(([callId, parentMessageId], index) => [callId, { parentMessageId, partIndex: index, partId: `p-${callId}` }]),
        ),
    }
}

const emptyTarget = buildForkTargetIndex([])
const emptyRaw = buildRawMessageIndex([])
const emptySourceRaw = sourceRawFrom([])

// ================================================================
// remapToolRevisionStreamCandidate — §3.11.1 (unchanged behavior; extended with
// `survivingSourceIndices` per integration review round 1's point 3)
// ================================================================

describe("remapToolRevisionStreamCandidate", () => {
    it("non-migrated: filters+remaps in order, nonempty child gets renderFrom=0, survivingSourceIndices matches", () => {
        const source: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "M1" }, source: "prune" },
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "M2" }, source: "prune" },
            ],
            renderFrom: 0,
        }
        const result = remapToolRevisionStreamCandidate(source, forkInfo({ M1: "T-M1", M2: "T-M2" }), emptyTarget)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.equal(result.stream.renderFrom, 0)
        assert.deepEqual(result.survivingSourceIndices, [0, 1])
        assert.deepEqual(
            result.stream.revisions.map((r) => (r as any).commit.messageId),
            ["T-M1", "T-M2"],
        )
    })

    it("non-migrated: every revision drops -> 'dropped', not an empty array (Lane 2 forbids a present-but-empty stream)", () => {
        const source: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "M1" }, source: "prune" }],
            renderFrom: 0,
        }
        const result = remapToolRevisionStreamCandidate(source, forkInfo({}), emptyTarget)
        assert.deepEqual(result, { status: "dropped" })
    })

    it("barrier RETAINED: floor recomputes to source-survivor RANK, not the copied numeric index — rank shift when an earlier row drops, proven via survivingSourceIndices", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-message", messageId: "BAR" },
        }
        const source: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D0" }, source: "prune" }, // index 0 — drops
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D1" }, source: "prune" }, // index 1 — survives
                barrier, // index 2 — survives
            ],
            renderFrom: 2,
        }
        const input = forkInfo({ D1: "T-D1", BAR: "T-BAR" }) // D0 deliberately absent
        const result = remapToolRevisionStreamCandidate(source, input, emptyTarget)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.survivingSourceIndices, [1, 2])
        assert.equal(result.stream.renderFrom, 1) // rank of source index 2 within [1,2] is 1
        assert.notEqual(result.stream.renderFrom, 2, "must NOT be the copied original index")
        const barrierEntry = result.stream.revisions[result.stream.renderFrom] as any
        assert.equal(barrierEntry.source, "migration-barrier")
        assert.deepEqual(barrierEntry.commit, { kind: "legacy-message", messageId: "T-BAR" })
    })

    it("barrier RETAINED with NO earlier drops: rank equals the original index (the non-discriminating baseline), survivingSourceIndices is the full identity sequence", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-unanchored" },
        }
        const source: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D0" }, source: "prune" }, barrier],
            renderFrom: 1,
        }
        const result = remapToolRevisionStreamCandidate(source, forkInfo({ D0: "T-D0" }), emptyTarget)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.survivingSourceIndices, [0, 1])
        assert.equal(result.stream.renderFrom, 1)
    })

    it("barrier DROPPED: drops every row at-or-below the old floor UNCONDITIONALLY — including an individually-mappable dormant predecessor — and retains the remappable post-floor suffix at renderFrom=0, survivingSourceIndices reflects only post-floor survivors", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-message", messageId: "BAR-GONE" }, // will NOT map
        }
        const source: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D0" }, source: "prune" }, // index 0 — mappable but must drop
                barrier, // index 1 — unmappable
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "N1" }, source: "compress-induced" }, // index 2 — post-floor, survives
            ],
            renderFrom: 1,
        }
        const input = forkInfo({ D0: "T-D0", N1: "T-N1" }) // BAR-GONE deliberately absent
        const result = remapToolRevisionStreamCandidate(source, input, emptyTarget)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.equal(result.stream.renderFrom, 0)
        assert.deepEqual(result.survivingSourceIndices, [2], "the mappable D0 (index 0) must NOT survive despite being individually remappable")
        assert.equal((result.stream.revisions[0] as any).commit.messageId, "T-N1")
    })

    it("barrier DROPPED with NO surviving post-floor suffix -> 'dropped', never a dormant pre-floor row surfacing", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-message", messageId: "BAR-GONE" },
        }
        const source: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D0" }, source: "prune" }, barrier],
            renderFrom: 1,
        }
        const input = forkInfo({ D0: "T-D0" }) // D0 mappable, but that must not matter
        const result = remapToolRevisionStreamCandidate(source, input, emptyTarget)
        assert.deepEqual(result, { status: "dropped" })
    })

    it("restart identity control: a trivial identity fork (every ID maps to itself, nothing drops) reproduces the same structure a no-op restart would leave untouched, survivingSourceIndices is the full identity sequence", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-message", messageId: "BAR" },
        }
        const source: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "D0" }, source: "prune" },
                barrier,
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "N1" }, source: "compress-induced" },
            ],
            renderFrom: 1,
        }
        const input = forkInfo({ D0: "D0", BAR: "BAR", N1: "N1" }) // identity map — nothing drops
        const result = remapToolRevisionStreamCandidate(source, input, emptyTarget)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.survivingSourceIndices, [0, 1, 2])
        assert.equal(result.stream.revisions.length, source.revisions.length)
        assert.equal(result.stream.renderFrom, source.renderFrom)
    })

    it("malformed SOURCE stream (present-but-empty) throws before any remap is attempted", () => {
        const malformed = { revisions: [], renderFrom: 0 } as unknown as ToolRevisionStream
        assert.throws(() => remapToolRevisionStreamCandidate(malformed, forkInfo({}), emptyTarget), OutputAuthorityCandidateError)
    })

    it("malformed SOURCE stream (renderFrom out of bounds) throws before any remap is attempted", () => {
        const malformed: ToolRevisionStream = {
            revisions: [{ source: "migration-barrier", representation: { kind: "raw-baseline" }, commit: { kind: "legacy-unanchored" } } as MigrationBarrierRevision],
            renderFrom: 5,
        }
        assert.throws(() => remapToolRevisionStreamCandidate(malformed, forkInfo({}), emptyTarget), OutputAuthorityCandidateError)
    })

    it("malformed SOURCE stream (two barriers) throws before any remap is attempted", () => {
        const barrierA: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-unanchored" },
        }
        const malformed = { revisions: [barrierA, barrierA], renderFrom: 0 } as unknown as ToolRevisionStream
        assert.throws(() => remapToolRevisionStreamCandidate(malformed, forkInfo({}), emptyTarget), OutputAuthorityCandidateError)
    })

    it("delegates non-legacy commit kinds (tool-call) through the reused remapCommitBoundary rather than a second formula", () => {
        const target = buildForkTargetIndex([targetMessage("T-D1", [toolPart("authoring-1")])])
        const source: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: exactCommit("D1", "pD1", "authoring-1"), source: "prune" },
            ],
            renderFrom: 0,
        }
        const result = remapToolRevisionStreamCandidate(source, forkInfo({ D1: "T-D1" }), target)
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.stream.revisions[0].commit, {
            kind: "tool-call",
            messageId: "T-D1",
            partId: "prt-authoring-1",
            callId: "authoring-1",
        })
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: { kind: "legacy-unanchored" },
        }
        const source: ToolRevisionStream = { revisions: [barrier], renderFrom: 0 }
        const input = forkInfo({})
        assert.deepEqual(
            remapToolRevisionStreamCandidate(source, input, emptyTarget),
            remapToolRevisionStreamCandidate(source, input, emptyTarget),
        )
    })
})

// ================================================================
// projectForkedExactCandidateRecord — §3.12 C5, integration-review coupling fix (round 1) +
// source-validation gate / installability brand (round 2)
// ================================================================

describe("projectForkedExactCandidateRecord — SOURCE-RECORD validation gate (integration review round 2, point 1)", () => {
    it("restoring control: a broken selected/removable/retained partition throws BEFORE any remap is attempted — proves the SOURCE gate fires, not merely a final one", () => {
        const record = exactRecordFixture({
            createdBlockId: 30,
            // Broken on purpose: P1 is selected but neither removable nor retained.
            selectedSourceMessageIds: ["P1"],
            removableMessageIds: [],
            retainedMessageIds: [],
            outputEffects: [],
        })
        // Deliberately trivial/unreachable fork-side args. If the SOURCE gate did not fire
        // FIRST, the record's own commit-survival step would legitimately "drop" (REC-M-30
        // is unmapped) rather than throw — silently masking the defect this test exists to
        // catch by returning an ordinary result instead of an error.
        assert.throws(
            () => projectForkedExactCandidateRecord(record, sourceRawFrom([]), new Map(), forkInfo({}, []), emptyTarget, emptyRaw),
            OutputAuthorityCandidateError,
        )
    })

    it("restoring control: an effect whose claimed parent DISAGREES with sourceRaw throws — malformed-parent, distinct from a broken partition", () => {
        const record = exactRecordFixture({
            createdBlockId: 31,
            selectedSourceMessageIds: ["R1"],
            removableMessageIds: ["R1"],
            omittedMessageIds: ["R1"],
            outputEffects: [{ callId: "call-wrong-parent", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }],
        })
        // sourceRaw disagrees: "call-wrong-parent" actually resolves to a DIFFERENT parent in
        // the source raw snapshot than the record claims.
        const mismatchedSourceRaw = sourceRawFrom([["call-wrong-parent", "SOME-OTHER-MESSAGE"]])
        assert.throws(
            () => projectForkedExactCandidateRecord(record, mismatchedSourceRaw, new Map(), forkInfo({}, []), emptyTarget, emptyRaw),
            OutputAuthorityCandidateError,
        )
    })

    it("restoring control: an effect whose call does not resolve in sourceRaw at all throws", () => {
        const record = exactRecordFixture({
            createdBlockId: 32,
            selectedSourceMessageIds: ["R1"],
            removableMessageIds: ["R1"],
            omittedMessageIds: ["R1"],
            outputEffects: [{ callId: "call-not-in-raw", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }],
        })
        assert.throws(
            () => projectForkedExactCandidateRecord(record, sourceRawFrom([]), new Map(), forkInfo({}, []), emptyTarget, emptyRaw),
            OutputAuthorityCandidateError,
        )
    })

    it("a WELL-FORMED source record with matching sourceRaw passes the gate and proceeds to the ordinary DD-3/commit-identity checks (positive control: the gate discriminates, it does not reject everything)", () => {
        const record = exactRecordFixture({ createdBlockId: 33, commit: { kind: "legacy-unanchored" } })
        // Passes source validation (trivial empty topology) but then hits the SEPARATE,
        // domain-specific commit-identity check this function has always had.
        assert.throws(
            () => projectForkedExactCandidateRecord(record, emptySourceRaw, new Map(), forkInfo({}, []), emptyTarget, emptyRaw),
            (error: unknown) => error instanceof OutputAuthorityCandidateError && /degraded-only/.test((error as Error).message),
        )
    })
})

describe("projectForkedExactCandidateRecord — malformed-input throws", () => {
    it("record.commit is legacy-unanchored (degraded-only kind) throws — an exact record must carry a real commit identity", () => {
        const record = exactRecordFixture({ createdBlockId: 1, commit: { kind: "legacy-unanchored" } })
        assert.throws(
            () => projectForkedExactCandidateRecord(record, emptySourceRaw, new Map(), forkInfo({}, []), emptyTarget, emptyRaw),
            OutputAuthorityCandidateError,
        )
    })

    it("duplicate call ownership across outputEffects throws", () => {
        const scaffold = recordSurvivalScaffold(2)
        const record = exactRecordFixture({
            createdBlockId: 2,
            // Both occurrences share a CONSISTENT, well-formed parent basis (P1 retained) so the
            // duplicate-ownership check is what fires, not an unrelated partition inconsistency
            // on the first occurrence.
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [
                { callId: "dup", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] },
                { callId: "dup", parentMessageId: "P1", disposition: "subsumed-by-parent-removal" },
            ],
        })
        const target = buildForkTargetIndex(scaffold.targetMessages)
        const targetRaw = buildRawMessageIndex(scaffold.targetMessages)
        assert.throws(
            () =>
                projectForkedExactCandidateRecord(
                    record,
                    sourceRawFrom([["dup", "P1"]]),
                    new Map(),
                    forkInfo(scaffold.messageIDMap, []),
                    target,
                    targetRaw,
                ),
            OutputAuthorityCandidateError,
        )
    })

    it("subsumed-by-parent-removal effect whose source stream DOES contain a matching compress-induced row throws — a subsumed effect must own none", () => {
        const scaffold = recordSurvivalScaffold(3)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-R1", [toolPart("call-subsumed-bad")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 3,
            selectedSourceMessageIds: ["R1"],
            removableMessageIds: ["R1"],
            omittedMessageIds: ["R1"],
            outputEffects: [{ callId: "call-subsumed-bad", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }],
        })
        // The stream contains a row matching THIS record's own commit identity — self-contradicts
        // "subsumed" (which claims this record owns no revision on the call).
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: record.commit, source: "compress-induced" }],
            renderFrom: 0,
        }
        const input = forkInfo({ ...scaffold.messageIDMap, R1: "T-R1" }, ["call-subsumed-bad"])
        assert.throws(
            () =>
                projectForkedExactCandidateRecord(
                    record,
                    sourceRawFrom([["call-subsumed-bad", "R1"]]),
                    new Map([["call-subsumed-bad", stream]]),
                    input,
                    target,
                    targetRaw,
                ),
            OutputAuthorityCandidateError,
        )
    })

    it("surviving-revision effect whose source stream has ZERO matching compress-induced rows throws", () => {
        const scaffold = recordSurvivalScaffold(4)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-P1", [toolPart("call-zero")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 4,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-zero", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, ["call-zero"])
        // No stream supplied at all -> zero matches.
        assert.throws(
            () => projectForkedExactCandidateRecord(record, sourceRawFrom([["call-zero", "P1"]]), new Map(), input, target, targetRaw),
            OutputAuthorityCandidateError,
        )
    })

    it("surviving-revision effect whose source stream has TWO matching compress-induced rows (ambiguous ownership) throws", () => {
        const scaffold = recordSurvivalScaffold(5)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-P1", [toolPart("call-two")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 5,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-two", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const duplicateRow: ToolRevision = { representation: { kind: "prune" }, commit: record.commit, source: "compress-induced" }
        const stream: ToolRevisionStream = { revisions: [duplicateRow, duplicateRow], renderFrom: 0 }
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, ["call-two"])
        assert.throws(
            () =>
                projectForkedExactCandidateRecord(
                    record,
                    sourceRawFrom([["call-two", "P1"]]),
                    new Map([["call-two", stream]]),
                    input,
                    target,
                    targetRaw,
                ),
            OutputAuthorityCandidateError,
        )
    })
})

describe("projectForkedExactCandidateRecord — record commit survival", () => {
    it("record.commit does not map -> {status:'dropped'} (DD-3 precedent, a legitimate temporal drop)", () => {
        const record = exactRecordFixture({ createdBlockId: 6 })
        const result = projectForkedExactCandidateRecord(record, emptySourceRaw, new Map(), forkInfo({}, []), emptyTarget, emptyRaw)
        assert.deepEqual(result, { status: "dropped" })
    })
})

describe("projectForkedExactCandidateRecord — THE COUPLING FIX: exact-match, not merely any carried stream", () => {
    it("an earlier UNRELATED surviving predecessor plus THIS record's own dropped/mismatched exact-effect row -> fails whole (would have fooled the pre-fix 'any carried stream matches' logic)", () => {
        // Predecessor row (index 0): a DIFFERENT, unrelated compress-induced revision (its own
        // commit identity differs from THIS record's) that WILL survive the fork.
        const predecessorCommit = exactCommit("OLD-M", "OLD-P", "OLD-CALL")
        // This record's OWN row (index 1): commit identity MATCHES the record's own commit, but
        // carries an authoredKey that will NOT map — so `remapRevision` drops it even though its
        // `commit` field alone would have mapped (the record's own commit already proved
        // mappable at the DD-3 step). This is the discriminating construction: byte-identical
        // commit to an already-surviving boundary, yet the row itself still fails to carry.
        const record = exactRecordFixture({
            createdBlockId: 7,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-fooled", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const stream: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: predecessorCommit, source: "compress-induced" },
                {
                    representation: { kind: "prune" },
                    commit: record.commit,
                    source: "compress-induced",
                    authoredKey: authoredKeyFixture("UNMAPPABLE-AUTH-MSG", "irrelevant-authoring-call"),
                },
            ],
            renderFrom: 0,
        }
        const targetMessages = [
            targetMessage("T-P1", [toolPart("call-fooled")]),
            targetMessage("T-OLD-M", [toolPart("OLD-CALL")]),
            targetMessage(record.commit.kind === "tool-call" ? `T-${record.commit.messageId}` : "unused", [
                toolPart(record.commit.kind === "tool-call" ? record.commit.callId : "unused"),
            ]),
        ]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const recordCommit = record.commit as Extract<CommitBoundary, { kind: "tool-call" }>
        const input = forkInfo(
            {
                P1: "T-P1",
                "OLD-M": "T-OLD-M",
                [recordCommit.messageId]: `T-${recordCommit.messageId}`,
                // UNMAPPABLE-AUTH-MSG deliberately absent
            },
            ["call-fooled"],
        )
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-fooled", "P1"]]),
            new Map([["call-fooled", stream]]),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "failed", "the predecessor surviving must NOT be mistaken for this record's own effect carrying")
        if (result.status !== "failed") throw new Error("unreachable")
        assert.match(result.reason, /did not survive/)
    })

    it("a subsumed effect legitimately carries UNRELATED predecessor history forward (never discarded, never required to match)", () => {
        const scaffold = recordSurvivalScaffold(8)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-R1", [toolPart("call-legit-history")]), targetMessage("T-OLD-M", [])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 8,
            selectedSourceMessageIds: ["R1"],
            removableMessageIds: ["R1"],
            omittedMessageIds: ["R1"],
            outputEffects: [{ callId: "call-legit-history", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }],
        })
        // Unrelated, OLDER prune from a totally different operation -- not compress-induced at
        // all, so it is never a candidate match for THIS record's ownership search, and must
        // still be carried forward rather than silently dropped merely because this record
        // subsumes the call.
        const unrelatedStream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "OLD-M" }, source: "prune" }],
            renderFrom: 0,
        }
        const input = forkInfo({ ...scaffold.messageIDMap, R1: "T-R1", "OLD-M": "T-OLD-M" }, ["call-legit-history"])
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-legit-history", "R1"]]),
            new Map([["call-legit-history", unrelatedStream]]),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.validationOnlyCandidate.outputEffects, [
            { callId: "call-legit-history", parentMessageId: "T-R1", disposition: "subsumed-by-parent-removal" },
        ])
        assert.ok(result.revisions["call-legit-history"], "unrelated predecessor history must be carried, not discarded")
        assert.equal((result.revisions["call-legit-history"].revisions[0] as any).commit.messageId, "T-OLD-M")
    })

    it("subsumed effect whose predecessor stream does NOT survive is ordinary attrition, never a failure for this record", () => {
        const scaffold = recordSurvivalScaffold(9)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-R1", [toolPart("call-attrition")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 9,
            selectedSourceMessageIds: ["R1"],
            removableMessageIds: ["R1"],
            omittedMessageIds: ["R1"],
            outputEffects: [{ callId: "call-attrition", parentMessageId: "R1", disposition: "subsumed-by-parent-removal" }],
        })
        const unrelatedStream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "GONE" }, source: "prune" }],
            renderFrom: 0,
        }
        const input = forkInfo({ ...scaffold.messageIDMap, R1: "T-R1" }, ["call-attrition"]) // GONE deliberately unmapped
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-attrition", "R1"]]),
            new Map([["call-attrition", unrelatedStream]]),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.equal(result.revisions["call-attrition"], undefined, "a dropped predecessor stream is simply absent, not a failure")
    })
})

describe("projectForkedExactCandidateRecord — copied parent checks, effect drop coupling, and clean carry", () => {
    it("un-copied CallID drops its effect AND matching stream projection together", () => {
        const scaffold = recordSurvivalScaffold(10)
        const target = buildForkTargetIndex(scaffold.targetMessages)
        const targetRaw = buildRawMessageIndex(scaffold.targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 10,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-uncopied", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: record.commit, source: "compress-induced" }],
            renderFrom: 0,
        }
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, []) // call-uncopied NOT copied
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-uncopied", "P1"]]),
            new Map([["call-uncopied", stream]]),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.validationOnlyCandidate.outputEffects, [])
        assert.deepEqual(Object.keys(result.revisions), [])
        assert.deepEqual([...result.droppedCallIds], ["call-uncopied"])
    })

    // Post-audit correction — `droppedPreserveEvidenceCallIds` diagnostic (see that field's own
    // doc comment on `ForkedExactCandidateRecordCarried`). Three tests: the two distinct drop
    // causes the filter collapses into one silent `false` (call not copied; call copied but
    // parent not mapped), plus a no-drop control proving the diagnostic stays empty when the
    // evidence genuinely survives. All three use `outputEffects: []` to isolate the
    // preserveEvidence path from the output-effect path already covered above.

    it("preserve-evidence call NOT copied is dropped into droppedPreserveEvidenceCallIds, even though its retained parent independently maps", () => {
        const scaffold = recordSurvivalScaffold(20)
        const target = buildForkTargetIndex(scaffold.targetMessages)
        const targetRaw = buildRawMessageIndex(scaffold.targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 20,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [],
            preserveEvidence: [{ callId: "call-not-copied", parentMessageId: "P1", reason: "authored-preserve" }],
        })
        // P1 maps fine; "call-not-copied" itself is simply never in copiedCallIDs.
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, [])
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-not-copied", "P1"]]),
            new Map(),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.validationOnlyCandidate.preserveEvidence, [])
        // The retained parent itself is UNAFFECTED by the dropped evidence — filtered
        // independently, exactly as the field's own doc comment states.
        assert.deepEqual(result.validationOnlyCandidate.retainedMessageIds, ["T-P1"])
        assert.deepEqual([...result.droppedPreserveEvidenceCallIds], ["call-not-copied"])
    })

    it("preserve-evidence call IS copied but its parent does not map — dropped into droppedPreserveEvidenceCallIds", () => {
        const scaffold = recordSurvivalScaffold(21)
        const target = buildForkTargetIndex(scaffold.targetMessages)
        const targetRaw = buildRawMessageIndex(scaffold.targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 21,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [],
            preserveEvidence: [{ callId: "call-copied", parentMessageId: "P1", reason: "authored-preserve" }],
        })
        // "call-copied" IS in copiedCallIDs, but P1 is deliberately absent from messageIDMap.
        const input = forkInfo({ ...scaffold.messageIDMap }, ["call-copied"])
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-copied", "P1"]]),
            new Map(),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.validationOnlyCandidate.preserveEvidence, [])
        assert.deepEqual([...result.droppedPreserveEvidenceCallIds], ["call-copied"])
    })

    it("NO-DROP CONTROL: a preserve-evidence call that is both copied and whose parent maps appears in preserveEvidence with droppedPreserveEvidenceCallIds empty", () => {
        const scaffold = recordSurvivalScaffold(22)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-P1", [toolPart("call-both-map")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 22,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [],
            preserveEvidence: [{ callId: "call-both-map", parentMessageId: "P1", reason: "authored-preserve" }],
        })
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, ["call-both-map"])
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-both-map", "P1"]]),
            new Map(),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        assert.deepEqual(result.validationOnlyCandidate.preserveEvidence, [
            { callId: "call-both-map", parentMessageId: "T-P1", reason: "authored-preserve" },
        ])
        assert.deepEqual([...result.droppedPreserveEvidenceCallIds], [])
    })

    it("copied parent MISMATCH (mapped parent disagrees with target raw) fails WHOLE — not a partial result", () => {
        const scaffold = recordSurvivalScaffold(11)
        const targetMessages = [...scaffold.targetMessages, targetMessage("T-WRONG-PARENT", [toolPart("call-mismatch")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 11,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-mismatch", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const input = forkInfo({ ...scaffold.messageIDMap, P1: "T-P1" }, ["call-mismatch"])
        const result = projectForkedExactCandidateRecord(record, sourceRawFrom([["call-mismatch", "P1"]]), new Map(), input, target, targetRaw)
        assert.equal(result.status, "failed")
        assert.ok(!("validationOnlyCandidate" in result))
    })

    it("full clean carry: matched compress-induced row survives, full stream carried, record commit/anchor/authoredKey all remap, final validation passes, result is branded installable:false", () => {
        const targetMessages = [
            targetMessage("T-P1", [toolPart("call-clean")]),
            targetMessage("T-REC-M-12", [toolPart("REC-CALL-12")]),
            targetMessage("T-ANCHOR-12", []),
            targetMessage("T-AUTH-MSG", [toolPart("authoring-call")]),
        ]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 12,
            selectedSourceMessageIds: ["P1"],
            retainedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-clean", parentMessageId: "P1", disposition: "surviving-revision", parentBases: ["authored-retained"] }],
        })
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: record.commit, source: "compress-induced" }],
            renderFrom: 0,
        }
        const input = forkInfo(
            {
                P1: "T-P1",
                "REC-M-12": "T-REC-M-12",
                "ANCHOR-12": "T-ANCHOR-12",
                "AUTH-MSG": "T-AUTH-MSG",
            },
            ["call-clean"],
        )
        const result = projectForkedExactCandidateRecord(
            record,
            sourceRawFrom([["call-clean", "P1"]]),
            new Map([["call-clean", stream]]),
            input,
            target,
            targetRaw,
        )
        assert.equal(result.status, "carried")
        if (result.status !== "carried") throw new Error("unreachable")
        // The installability brand — literal, not merely documented.
        assert.equal(result.installable, false)
        assert.equal(result.validationOnlyCandidate.anchorMessageId, "T-ANCHOR-12")
        assert.deepEqual(result.validationOnlyCandidate.commit, {
            kind: "tool-call",
            messageId: "T-REC-M-12",
            partId: "prt-REC-CALL-12",
            callId: "REC-CALL-12",
        })
        assert.equal(result.validationOnlyCandidate.authoredKey.messageId, "T-AUTH-MSG")
        assert.deepEqual(result.validationOnlyCandidate.outputEffects, [
            { callId: "call-clean", parentMessageId: "T-P1", disposition: "surviving-revision", parentBases: ["authored-retained"] },
        ])
        assert.equal(result.revisions["call-clean"].revisions.length, 1)
        assert.deepEqual((result.revisions["call-clean"].revisions[0] as any).commit, result.validationOnlyCandidate.commit)
    })

    it("record anchorMessageId does not map -> {status:'failed'}", () => {
        const targetMessages = [targetMessage("T-REC-M-13", [toolPart("REC-CALL-13")])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({ createdBlockId: 13 })
        const input = forkInfo({ "REC-M-13": "T-REC-M-13" }, []) // ANCHOR-13 deliberately unmapped
        const result = projectForkedExactCandidateRecord(record, emptySourceRaw, new Map(), input, target, targetRaw)
        assert.equal(result.status, "failed")
    })

    it("record authoredKey does not map -> {status:'failed'}", () => {
        const targetMessages = [targetMessage("T-REC-M-14", [toolPart("REC-CALL-14")]), targetMessage("T-ANCHOR-14", [])]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({ createdBlockId: 14 })
        const input = forkInfo({ "REC-M-14": "T-REC-M-14", "ANCHOR-14": "T-ANCHOR-14" }, []) // AUTH-MSG deliberately unmapped
        const result = projectForkedExactCandidateRecord(record, emptySourceRaw, new Map(), input, target, targetRaw)
        assert.equal(result.status, "failed")
    })

    it("is deterministic: same input twice produces structurally identical output", () => {
        const targetMessages = [
            targetMessage("T-P1", [toolPart("call-det")]),
            targetMessage("T-REC-M-16", [toolPart("REC-CALL-16")]),
            targetMessage("T-ANCHOR-16", []),
            targetMessage("T-AUTH-MSG", [toolPart("authoring-call")]),
        ]
        const target = buildForkTargetIndex(targetMessages)
        const targetRaw = buildRawMessageIndex(targetMessages)
        const record = exactRecordFixture({
            createdBlockId: 16,
            selectedSourceMessageIds: ["P1"],
            removableMessageIds: ["P1"],
            omittedMessageIds: ["P1"],
            outputEffects: [{ callId: "call-det", parentMessageId: "P1", disposition: "subsumed-by-parent-removal" }],
        })
        const input = forkInfo(
            { P1: "T-P1", "REC-M-16": "T-REC-M-16", "ANCHOR-16": "T-ANCHOR-16", "AUTH-MSG": "T-AUTH-MSG" },
            ["call-det"],
        )
        const src = sourceRawFrom([["call-det", "P1"]])
        const a = projectForkedExactCandidateRecord(record, src, new Map(), input, target, targetRaw)
        const b = projectForkedExactCandidateRecord(record, src, new Map(), input, target, targetRaw)
        assert.deepEqual(a, b)
    })
})

// ================================================================
// Lane-2 validator reuse — the "future live integration point" §9.3 Lane 4 item 4 asks this
// module to document rather than re-implement. `projectForkedExactCandidateRecord` VALIDATES
// internally (both source and remapped-final), so this section demonstrates the SIBLING-
// collision check (which needs multiple projected records grouped by the caller) over
// genuinely projected outputs.
// ================================================================

describe("same-commit sibling collision validation on PROJECTED (not merely hand-authored) candidates", () => {
    it("two forked sibling records that, post-projection, claim the SAME output callId are rejected by validateNoSiblingOutputEffectCollision; a disjoint pair passes (positive control)", () => {
        const targetMessagesA = [targetMessage("T-PA", [toolPart("call-collide")]), targetMessage("T-REC-M-A", [toolPart("REC-CALL-A")]), targetMessage("T-ANCHOR-A", []), targetMessage("T-AUTH-A", [toolPart("auth-a")])]
        const targetA = buildForkTargetIndex(targetMessagesA)
        const targetRawA = buildRawMessageIndex(targetMessagesA)
        const recordA = exactRecordFixture({
            createdBlockId: 20,
            commit: exactCommit("REC-M-A", "REC-P-A", "REC-CALL-A"),
            authoredKey: authoredKeyFixture("AUTH-A", "auth-a"),
            anchorMessageId: "ANCHOR-A",
            selectedSourceMessageIds: ["PA"],
            removableMessageIds: ["PA"],
            omittedMessageIds: ["PA"],
            outputEffects: [{ callId: "call-collide", parentMessageId: "PA", disposition: "subsumed-by-parent-removal" }],
        })
        const inputA = forkInfo({ PA: "T-PA", "REC-M-A": "T-REC-M-A", "ANCHOR-A": "T-ANCHOR-A", "AUTH-A": "T-AUTH-A" }, ["call-collide"])
        const resultA = projectForkedExactCandidateRecord(
            recordA,
            sourceRawFrom([["call-collide", "PA"]]),
            new Map(),
            inputA,
            targetA,
            targetRawA,
        )
        assert.equal(resultA.status, "carried")
        if (resultA.status !== "carried") throw new Error("unreachable")

        // Sibling B independently projects a DIFFERENT source record that, post-projection,
        // claims the SAME target output callId "call-collide".
        const targetMessagesB = [targetMessage("T-PA", [toolPart("call-collide")]), targetMessage("T-REC-M-B", [toolPart("REC-CALL-B")]), targetMessage("T-ANCHOR-B", []), targetMessage("T-AUTH-B", [toolPart("auth-b")])]
        const targetB = buildForkTargetIndex(targetMessagesB)
        const targetRawB = buildRawMessageIndex(targetMessagesB)
        const recordB = exactRecordFixture({
            createdBlockId: 21,
            commit: exactCommit("REC-M-B", "REC-P-B", "REC-CALL-B"),
            authoredKey: authoredKeyFixture("AUTH-B", "auth-b"),
            anchorMessageId: "ANCHOR-B",
            selectedSourceMessageIds: ["QB"],
            removableMessageIds: ["QB"],
            omittedMessageIds: ["QB"],
            outputEffects: [{ callId: "call-collide", parentMessageId: "QB", disposition: "subsumed-by-parent-removal" }],
        })
        const inputB = forkInfo({ QB: "T-PA", "REC-M-B": "T-REC-M-B", "ANCHOR-B": "T-ANCHOR-B", "AUTH-B": "T-AUTH-B" }, ["call-collide"])
        const resultB = projectForkedExactCandidateRecord(
            recordB,
            sourceRawFrom([["call-collide", "QB"]]),
            new Map(),
            inputB,
            targetB,
            targetRawB,
        )
        assert.equal(resultB.status, "carried")
        if (resultB.status !== "carried") throw new Error("unreachable")

        assert.throws(
            () => validateNoSiblingOutputEffectCollision([resultA.validationOnlyCandidate, resultB.validationOnlyCandidate]),
            OutputAuthorityCandidateError,
        )

        // Positive control: a disjoint pair must pass — proving the instrument discriminates
        // rather than rejecting any pair unconditionally.
        const targetMessagesC = [targetMessage("T-ELSEWHERE", [toolPart("call-disjoint")]), targetMessage("T-REC-M-C", [toolPart("REC-CALL-C")]), targetMessage("T-ANCHOR-C", []), targetMessage("T-AUTH-C", [toolPart("auth-c")])]
        const targetC = buildForkTargetIndex(targetMessagesC)
        const targetRawC = buildRawMessageIndex(targetMessagesC)
        const recordC = exactRecordFixture({
            createdBlockId: 22,
            commit: exactCommit("REC-M-C", "REC-P-C", "REC-CALL-C"),
            authoredKey: authoredKeyFixture("AUTH-C", "auth-c"),
            anchorMessageId: "ANCHOR-C",
            selectedSourceMessageIds: ["ZC"],
            removableMessageIds: ["ZC"],
            omittedMessageIds: ["ZC"],
            outputEffects: [{ callId: "call-disjoint", parentMessageId: "ZC", disposition: "subsumed-by-parent-removal" }],
        })
        const inputC = forkInfo({ ZC: "T-ELSEWHERE", "REC-M-C": "T-REC-M-C", "ANCHOR-C": "T-ANCHOR-C", "AUTH-C": "T-AUTH-C" }, ["call-disjoint"])
        const resultC = projectForkedExactCandidateRecord(
            recordC,
            sourceRawFrom([["call-disjoint", "ZC"]]),
            new Map(),
            inputC,
            targetC,
            targetRawC,
        )
        assert.equal(resultC.status, "carried")
        if (resultC.status !== "carried") throw new Error("unreachable")

        assert.doesNotThrow(() =>
            validateNoSiblingOutputEffectCollision([resultA.validationOnlyCandidate, resultC.validationOnlyCandidate]),
        )
    })
})

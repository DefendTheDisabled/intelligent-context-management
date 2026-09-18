import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
    CanonicalSerializationError,
    computeBoundFingerprint,
    computeForkMappingFingerprint,
    computeOrderedPartIdsFingerprint,
    computeOriginMigrationFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
    stableCanonicalJson,
} from "../lib/state/fingerprints.js"
import type { CurrentRecordTopology } from "../lib/state/fingerprints.js"
import {
    MalformedJournalError,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    buildRawMessageIndex,
    classifyOperation,
    commitSurvives,
    describeActiveOutput,
    getCanonicalBody,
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

    // Array.prototype.map SKIPS holes, so a one-hole array would serialize as `[]` and
    // collide with an empty array — a lossy projection the contract promises to reject.
    it("rejects a sparse array rather than collapsing it onto an empty one", () => {
        const sparse = new Array(1)
        assert.throws(() => stableCanonicalJson(sparse), CanonicalSerializationError)
        assert.equal(stableCanonicalJson([]), "[]")
    })

    it("rejects a hole in the middle of an otherwise dense array", () => {
        const withHole: unknown[] = ["a"]
        withHole[2] = "c" // index 1 is a hole
        assert.throws(
            () => stableCanonicalJson(withHole),
            (e: unknown) => e instanceof CanonicalSerializationError && e.path === "[1]",
        )
    })

    // A Map/Set/Date has no enumerable own string keys in this shape, so it would
    // serialize as `{}` and collide with an empty plain object.
    it("rejects non-plain objects rather than collapsing them onto {}", () => {
        for (const value of [new Map([["a", 1]]), new Set([1]), new Date(0)]) {
            assert.throws(() => stableCanonicalJson({ v: value }), CanonicalSerializationError)
        }
        assert.equal(stableCanonicalJson({}), "{}")
    })

    it("accepts a null-prototype object as plain data", () => {
        const bare = Object.create(null) as Record<string, unknown>
        bare.a = 1
        assert.equal(stableCanonicalJson(bare), '{"a":1}')
    })
})

// ================================================================
// Fingerprints — versioned, deterministic, ICM-authored inputs only
// ================================================================
describe("fingerprints", () => {
    const boundInput = {
        managementActivityGeneration: 3,
        // Deliberately UNEQUAL to the lifecycle counter above: the two are different
        // identities (§5.3, G-03), so a fixture that gave them one value would let an
        // implementation that hashed the wrong one — or the same one twice — pass.
        planGeneration: 5,
        rawIdentity: "raw-1",
        commitBoundary: { kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" } as CommitBoundary,
        orderedIntentKeys: [],
        allocatedIds: [1, 2],
        outputRevisions: [
            { callID: "c1", revision: { representation: { kind: "prune" as const }, commit: survivingCommit } },
        ],
        completeCompressionTopology: { omitted: ["m2"] },
        // CP-033 §4.5 — required, so every call site must say what it commits. Empty here
        // because these cases pin the OTHER inputs; that removals actually discriminate is
        // proven separately, with its own positive control, in compressed-block-management.
        removals: [],
        exactSummaryBytes: ["[Compressed conversation b1]"],
        // CP-040 §3.5.2 — required for the reason `removals` above is, and empty for the same
        // reason: these cases pin the OTHER inputs. That region revisions and region evidence
        // actually discriminate is proven separately, each with its own positive control, in
        // async-region-bind.
        regionRevisions: [],
        regionEvidence: [],
        ordinaryEffects: { d: 1 },
        overflowEffects: { d: 2 },
        legacyPathEffects: { d: 3 },
        // Gate C B2a (402bf6d) sealed this as a non-optional `computeBoundFingerprint` input
        // alongside `legacyPathEffects` above; every fixture built from this object needs it to
        // typecheck. A placeholder in the same `{d: N}` style as its three siblings — this
        // fixture only ever tests OTHER fields, never this one directly (see the discrimination
        // probe below, which builds its own `legacyPathEffects` instead of relying on this).
        stagedApplicationEffects: { d: 4 },
    }

    // A spread preserves insertion order, so `{...input}` proves nothing about ordering.
    // These build the same value with genuinely different key orders.
    it("bound fingerprint is stable across a genuinely different key order", () => {
        const a: Record<string, unknown> = {}
        a.managementActivityGeneration = boundInput.managementActivityGeneration
        a.planGeneration = boundInput.planGeneration
        a.rawIdentity = boundInput.rawIdentity
        a.commitBoundary = boundInput.commitBoundary
        a.orderedIntentKeys = boundInput.orderedIntentKeys
        a.allocatedIds = boundInput.allocatedIds
        a.outputRevisions = boundInput.outputRevisions
        a.completeCompressionTopology = boundInput.completeCompressionTopology
        // CP-033 §4.5 — carried in both builders so this case still covers the WHOLE input
        // shape. These objects are `as any` at the call, so the compiler cannot enforce it: a
        // fixture that silently stopped mirroring the type would keep passing while testing
        // less than its own name claims.
        a.removals = boundInput.removals
        // CP-040 §3.5.2 — mirrored here for the identical reason, one class later.
        a.regionRevisions = boundInput.regionRevisions
        a.regionEvidence = boundInput.regionEvidence
        a.exactSummaryBytes = boundInput.exactSummaryBytes
        a.ordinaryEffects = boundInput.ordinaryEffects
        a.overflowEffects = boundInput.overflowEffects

        const b: Record<string, unknown> = {}
        b.overflowEffects = boundInput.overflowEffects
        b.ordinaryEffects = boundInput.ordinaryEffects
        b.exactSummaryBytes = boundInput.exactSummaryBytes
        b.regionEvidence = boundInput.regionEvidence
        b.regionRevisions = boundInput.regionRevisions
        b.removals = boundInput.removals
        b.completeCompressionTopology = boundInput.completeCompressionTopology
        b.outputRevisions = boundInput.outputRevisions
        b.allocatedIds = boundInput.allocatedIds
        b.orderedIntentKeys = boundInput.orderedIntentKeys
        b.commitBoundary = boundInput.commitBoundary
        b.rawIdentity = boundInput.rawIdentity
        b.planGeneration = boundInput.planGeneration
        b.managementActivityGeneration = boundInput.managementActivityGeneration

        assert.equal(computeBoundFingerprint(a as any), computeBoundFingerprint(b as any))
    })

    it("canonical JSON has a pinned byte form (sorted at every level, order-significant arrays)", () => {
        assert.equal(
            stableCanonicalJson({ b: [1, "x"], a: { z: null, y: true } }),
            '{"a":{"y":true,"z":null},"b":[1,"x"]}',
        )
    })

    const pinnedCommit: CommitBoundary = {
        kind: "tool-call",
        messageId: "m1",
        partId: "p1",
        callId: "c1",
    }
    const pinnedKey = {
        messageOrdinal: 1,
        messageCreatedAt: 1000,
        messageId: "m1",
        partIndex: 0,
        partId: "p1",
        callId: "c1",
    }

    /**
     * A WHOLE record projection, replacing the `{ omitted: ["m2"] }` stand-in these vectors
     * used while `currentTopology` was typed `unknown`. That stand-in corresponded to no
     * record ICM can produce, which is the same permissiveness that let four real fields
     * fall out of the digest (G-01); the type now rejects it.
     */
    const pinnedTopology: CurrentRecordTopology = {
        kind: "exact-compress",
        authoredKey: pinnedKey,
        selectedSourceMessageIds: ["m2", "m3"],
        removableMessageIds: ["m2"],
        omittedMessageIds: ["m2"],
        retainedMessageIds: ["m3"],
        marginallyNewlyOmittedMessageIds: ["m2"],
        inducedOutputIds: ["cA"],
        createdBlockId: 1,
        anchorMessageId: "m1",
        storedSummary: "[Compressed conversation b1]",
        consumedBlocks: [],
        preserveEvidence: [],
    }

    // These digests are the PERSISTED format. Calling the implementation twice and
    // comparing proves only repeatability; it cannot detect an accidental format rewrite.
    // Each literal below is a byte vector — if one changes, a persisted-format change has
    // happened and the version tag must change with it.
    describe("pinned digest vectors (persisted byte contract)", () => {
        const commit = pinnedCommit
        const key = pinnedKey

        // v1 → v2: G-03 renamed the payload key `sourceGeneration` →
        // `managementActivityGeneration`. Canonical serialization sorts by key, so the digest
        // bytes move — and this vector is what made that visible rather than silent, which is
        // the whole reason a literal is pinned here instead of calling the implementation
        // twice. Nothing had been persisted under v1 (`PERSISTED_VERSION` is 3), so no corpus
        // was invalidated; the tag moved regardless, per the module's own rule.
        //
        // v2 → v3: the composedPlan sub-wave ADDED a payload key (`planGeneration`, true plan
        // identity per G-03). Same rule, stronger case — an added key moves the bytes at least
        // as surely as a rename. Still nothing persisted under either prior tag.
        // v3 → v4: CP-033 §4.5 ADDS a payload key (`removals`). Same rule again, and this is
        // the first hop taken while a real corpus exists — so it is also the hop that had to
        // establish what "invalidates a corpus" actually requires. It requires that some stored
        // value be RECOMPUTED and COMPARED, and a bound fingerprint never is: it has one
        // production call site, and the only read of a stored one is `migration.ts` asserting it
        // is a non-empty string. A pre-v4 record keeps its v3-derived string and a new record
        // gets a v4-derived one; they never meet. Hence a tag move and no migration, with
        // `PERSISTED_VERSION` untouched at 5. Full reasoning and its positive control sit at the
        // constant in `fingerprints.ts`.
        it("bound-v7", () => {
            assert.equal(
                computeBoundFingerprint({
                    managementActivityGeneration: 1,
                    planGeneration: 2,
                    rawIdentity: "raw-1",
                    commitBoundary: commit,
                    orderedIntentKeys: [key],
                    allocatedIds: [1],
                    outputRevisions: [
                        { callID: "cA", revision: { representation: { kind: "prune" }, commit } },
                    ],
                    completeCompressionTopology: { omitted: ["m2"] },
                    removals: [],
                    // CP-040 §3.5.2 — the v4 → v5 payload keys. Their presence is what moves the
                    // pinned bytes below: canonical serialization sorts by key, so two more keys
                    // is a different value even when both are empty. That is the tag hop working
                    // as designed, not a regression.
                    regionRevisions: [],
                    regionEvidence: [],
                    exactSummaryBytes: ["[Compressed conversation b1]"],
                    ordinaryEffects: { d: 1 },
                    overflowEffects: { d: 2 },
                    // CP-ctx-058 L6b — `legacyPathEffects: { d: 3 }` LEFT THIS VECTOR, and it is
                    // why the tag moved `icm-cp053-bound-v6` → `icm-cp058-bound-v7`
                    // (`fingerprints.ts:115`, applied at `:337`). This is the payload's FIRST
                    // REMOVAL hop — every prior hop ADDED keys — so it is worth stating that the
                    // rule is unchanged rather than merely reused: canonical serialization sorts
                    // by key, so a removed key moves the digest bytes exactly as an added one
                    // does. The pinned value below was regenerated by observing the real
                    // function, not hand-edited: the v6 digest
                    // `6554966dd851a3bc036c22580586f4d0bd47d19cc0f554d1cb60fff07972b71e` was left
                    // in place and this leaf run RED first, which is what demonstrates the
                    // removal reached the hashed bytes at all. A removal that did NOT move them
                    // would have passed unchanged and revealed that the key was never hashed.
                    // Gate C B2a (402bf6d) sealed `stagedApplicationEffects` as a non-optional
                    // input, deliberately OMITTED here rather than added: this vector pins a
                    // PERSISTED byte contract, and `stableCanonicalJson` rejects `undefined`
                    // outright (it cannot stand in for absence the way `JSON.stringify` would),
                    // so any real value added here would move the pinned digest below — exactly
                    // the "must stay untouched" this golden vector exists to guard against. `as
                    // any` bypasses the missing-property check without adding a byte to what gets
                    // hashed; the object, and therefore the digest, is unchanged.
                } as any),
                "a8d3855c61dffd8c359e5500b15d57937c5884c01d3e1af63ec3afa4229991ef",
            )
        })

        it("record-v1", () => {
            assert.equal(
                computeRecordIntegrityFingerprint({
                    originProof: { kind: "bound-candidate", originBoundFingerprint: "abc" },
                    currentTopology: pinnedTopology,
                    currentCommit: { kind: "legacy-unanchored" },
                    forkLineage: [],
                }),
                "ac2b82944f2cfe77053a6fb0d84b1db1363b09c2a5ca31a7571eb497f4b776df",
            )
        })

        it("migration-origin-v1", () => {
            assert.equal(
                computeOriginMigrationFingerprint({
                    legacyBlockId: 1,
                    anchorMessageId: "m1",
                    storedSummary: "[Compressed conversation b1]",
                    legacyFloorEvidence: ["m2", "m3"],
                }),
                "270f24937c971273bd0f68cd2f7d26207d303820c08a37e584e0ff7aa8cbb4e6",
            )
        })

        it("fork-map-v1", () => {
            assert.equal(
                computeForkMappingFingerprint({
                    sourceSessionId: "s",
                    targetSessionId: "t",
                    sourceForkBoundary: { lastCopiedMessageId: "m9" },
                    messageIDMap: { a: "A" },
                    partIDMap: { p: "P" },
                    copiedCallIDs: ["c1"],
                }),
                "f87ace456ebb829419921f12e67123255fffe4b7f2619bb4a30cde0627dccf3b",
            )
        })

        it("summary-v1 and ordered-parts-v1", () => {
            assert.equal(
                computeStoredSummaryFingerprint("[Compressed conversation b1]"),
                "e330ea101b3fc84d33550e641419c03b24999487f6118ea3c51a82c8368d6e5a",
            )
            assert.equal(
                computeOrderedPartIdsFingerprint(["p1", "p2"]),
                "7f8556d53d8d8f32793126e71e6ea22e37d691bdcd1700d9b1cafc70ca859ae3",
            )
        })
    })

    it("bound fingerprint changes when any input value changes", () => {
        assert.notEqual(
            computeBoundFingerprint(boundInput),
            computeBoundFingerprint({ ...boundInput, managementActivityGeneration: 4 }),
        )
    })

    // Gate C GAP-1 (review §3) — an effects blob is hashed as an opaque `unknown`, so nothing
    // enumerates its fields for the digest; a candidate that changed ONLY a currency tag (which
    // counter epoch produced it, which representation it is) while its numeric totals stayed
    // equal would be indistinguishable from the original unless the whole object — tags included
    // — is what gets hashed. This is exactly the class G-01 fixed for record fields: the earlier
    // defect was structural (four fields silently outside the digest); this is the same risk at
    // the call site, where a future caller could build an effects blob from only its numeric
    // members and still compile, since the parameter type is `unknown`.
    //
    // CP-ctx-058 L6b — DUTY RE-HOMED, vehicle retired. GAP-1 was written against
    // `legacyPathEffects`, which §5.5 row 3 removes from the payload. The property is NOT
    // specific to that key: `ordinaryEffects` is the surviving member of the same effects pair,
    // reaches `computeBoundFingerprint` through the identical `unknown` parameter, and carries
    // the identical risk. Re-homed there rather than retired, because deleting it would drop the
    // whole-object hashing guarantee for every remaining opaque input while leaving the tree
    // green — the silent-coverage-loss failure mode this landing is most exposed to.
    it("bound fingerprint separates equal numeric effects carrying a different counter epoch or representation tag", () => {
        const effects = { counterEpoch: "E1", representation: "bound-real", finalSignedDelta: 100 }
        assert.notEqual(
            computeBoundFingerprint({ ...boundInput, ordinaryEffects: effects }),
            computeBoundFingerprint({ ...boundInput, ordinaryEffects: { ...effects, counterEpoch: "E2" } }),
            "equal totals with a different counter epoch must not seal identically",
        )
        assert.notEqual(
            computeBoundFingerprint({ ...boundInput, ordinaryEffects: effects }),
            computeBoundFingerprint({
                ...boundInput,
                ordinaryEffects: { ...effects, representation: "staged-placeholder" },
            }),
            "equal totals with a different representation tag must not seal identically",
        )
    })

    // G-03's discrimination obligation applied to the field it added: the digest must
    // separate two candidates that differ ONLY by which plan revision they bound. Without
    // this, `planGeneration` could be dropped from the hashed payload and every other
    // fingerprint assertion would still pass.
    it("bound fingerprint discriminates plan identity from lifecycle activity", () => {
        assert.notEqual(
            computeBoundFingerprint(boundInput),
            computeBoundFingerprint({ ...boundInput, planGeneration: 6 }),
            "a candidate bound from a different plan revision must not digest identically",
        )
        // And the two identities are not interchangeable: swapping their values changes the
        // digest, which a single shared counter could not detect.
        assert.notEqual(
            computeBoundFingerprint(boundInput),
            computeBoundFingerprint({
                ...boundInput,
                managementActivityGeneration: boundInput.planGeneration,
                planGeneration: boundInput.managementActivityGeneration,
            }),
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
            currentTopology: pinnedTopology,
            currentCommit: { kind: "legacy-unanchored" } as CommitBoundary,
            forkLineage: [],
        }
        // Computing twice is stable; there is no self-referential input to diverge.
        assert.equal(computeRecordIntegrityFingerprint(base), computeRecordIntegrityFingerprint(base))
    })

    // G-01's discrimination matrix. The audit ran this shape as an external probe and got
    // `SAME` for `authoredKey`, `marginallyNewlyOmittedMessageIds`, `inducedOutputIds` and
    // `storedSummary` — four fields the hand-written projection had dropped, so a changed
    // replay-authoritative summary and changed accounting-owned topology both survived
    // recomputation. It lives in the suite now rather than in a scratch file.
    //
    // Coverage is derived from the VALUE's own keys, not from a list written here, so a
    // field added to `ExactCompressCommitRecord` enters both the digest (by subtraction)
    // and this matrix (by iteration) without anyone remembering to extend either.
    it("record-integrity fingerprint moves when ANY owned field changes", () => {
        const of = (topology: CurrentRecordTopology): string =>
            computeRecordIntegrityFingerprint({
                originProof: { kind: "bound-candidate", originBoundFingerprint: "abc" },
                currentTopology: topology,
                currentCommit: { kind: "legacy-unanchored" },
                forkLineage: [],
            })
        const baseline = of(pinnedTopology)

        const mutate = (value: unknown): unknown => {
            if (Array.isArray(value)) return [...value, "MUTANT"]
            if (typeof value === "number") return value + 1
            if (typeof value === "string") return `${value}-MUTANT`
            return { ...(value as Record<string, unknown>), partIndex: 99 }
        }

        // `kind` used to be excluded here, because only exact records computed this digest
        // so no other valid value existed to move it to. F-22 ended that: legacy records now
        // earn real fingerprints, the digest has two kinds in its domain, and `kind` is what
        // keeps their spaces from aliasing. It is exercised with its REAL second value rather
        // than a `-MUTANT` suffix — the aliasing that matters is between the two kinds ICM
        // actually produces, not between a kind and a string that could never occur.
        const owned = Object.keys(pinnedTopology)
        assert.equal(owned.length, 13, "every owned field must be exercised")

        for (const field of owned) {
            const mutated = {
                ...(pinnedTopology as unknown as Record<string, unknown>),
                [field]:
                    field === "kind"
                        ? "legacy-compress"
                        : mutate((pinnedTopology as unknown as Record<string, unknown>)[field]),
            } as unknown as CurrentRecordTopology
            assert.notEqual(of(mutated), baseline, `${field} does not affect the fingerprint`)
        }
    })

    /**
     * F-22 — a legacy record's digest, now that it has one.
     *
     * Legacy records carried `""` for both fingerprints, justified while the in-memory bridge
     * "never persists". Bind installs materialized legacy records into `state.compressJournal`
     * and the CB-3 degrade path writes them too, so at v4 they persist — and §2.15 requires
     * deterministic values while §4.12 has load validate them.
     */
    // `consumedBlocks` is OPTIONAL on a legacy record, and the degraded CB-3 path is what
    // populates it — that record kind exists precisely to carry the consumed edges a degrade
    // would otherwise lose (F-1). `sealLegacyRecord` derives `currentTopology` by rest
    // destructuring, so the edge enters the digest whenever present; a fixture without one
    // therefore leaves the field this record kind was introduced to carry unpinned (D-03).
    // The edge is kept semantically valid — a consumed block has a LOWER id than its
    // consumer — so the fixture cannot be read as licensing a shape the graph rejects.
    const pinnedLegacyTopology: CurrentRecordTopology = {
        kind: "legacy-compress",
        createdBlockId: 2,
        anchorMessageId: "m1",
        storedSummary: "[Compressed conversation b2]",
        consumedBlocks: [
            {
                blockId: 1,
                producerKind: "exact-compress",
                anchorMessageId: "m0",
                storedSummaryFingerprint: "fp-1",
            },
        ],
    }

    it("legacy and exact topologies cannot alias, even sharing every common field", () => {
        const of = (topology: CurrentRecordTopology): string =>
            computeRecordIntegrityFingerprint({
                originProof: { kind: "legacy-migration", originMigrationFingerprint: "abc" },
                currentTopology: topology,
                currentCommit: { kind: "legacy-unanchored" },
                forkLineage: [],
            })
        // Same block, same anchor, same bytes — only the kind differs. Before F-22 this pair
        // could not arise, because one side of it had no digest at all.
        assert.notEqual(
            of(pinnedLegacyTopology),
            of({ ...pinnedLegacyTopology, kind: "exact-compress" } as unknown as CurrentRecordTopology),
        )
    })

    it("a legacy topology's every owned field moves its fingerprint", () => {
        const of = (topology: CurrentRecordTopology): string =>
            computeRecordIntegrityFingerprint({
                originProof: { kind: "legacy-migration", originMigrationFingerprint: "abc" },
                currentTopology: topology,
                currentCommit: { kind: "legacy-unanchored" },
                forkLineage: [],
            })
        const baseline = of(pinnedLegacyTopology)
        const owned = Object.keys(pinnedLegacyTopology)
        assert.equal(owned.length, 5, "every owned field must be exercised")

        for (const field of owned) {
            const current = (pinnedLegacyTopology as unknown as Record<string, unknown>)[field]
            const mutated = {
                ...(pinnedLegacyTopology as unknown as Record<string, unknown>),
                [field]:
                    field === "kind"
                        ? "exact-compress"
                        : // The edge moves WITHIN its own shape rather than being replaced by a
                          // string: stringifying it would change the field's type, which any
                          // serializer distinguishes, so the mutation would pass without
                          // testing that the edge's CONTENTS reach the digest.
                          Array.isArray(current)
                          ? [{ ...(current[0] as object), blockId: 99 }]
                          : typeof current === "number"
                            ? current + 1
                            : `${current}-MUTANT`,
            } as unknown as CurrentRecordTopology
            assert.notEqual(of(mutated), baseline, `${field} does not affect the fingerprint`)
        }
    })

    it("record-integrity fingerprint moves when any field carried BESIDE the topology changes", () => {
        const base = {
            originProof: { kind: "bound-candidate" as const, originBoundFingerprint: "abc" },
            currentTopology: pinnedTopology,
            currentCommit: { kind: "legacy-unanchored" } as CommitBoundary,
            forkLineage: [],
        }
        const baseline = computeRecordIntegrityFingerprint(base)

        assert.notEqual(
            computeRecordIntegrityFingerprint({
                ...base,
                originProof: { kind: "bound-candidate", originBoundFingerprint: "different" },
            }),
            baseline,
        )
        assert.notEqual(
            computeRecordIntegrityFingerprint({ ...base, currentCommit: pinnedCommit }),
            baseline,
        )
        assert.notEqual(
            computeRecordIntegrityFingerprint({
                ...base,
                forkLineage: [
                    {
                        sourceSessionId: "s",
                        targetSessionId: "t",
                        sourceRecordIntegrityFingerprint: "f",
                        sourceForkBoundary: {
                            lastCopiedMessageId: "m9",
                            mappingFingerprint: "mf",
                        },
                    },
                ],
            }),
            baseline,
        )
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
        assert.equal(getManageableBody(distilled, "extract-distill"), "ACTIVE D1")
    })

    it("getManageableBody is gated on the matrix: an ordinary stub is not refinable content", () => {
        const stub = materializeOne([toolPart({ id: "p1", callID: "c1" })], "c1", [rev({ kind: "prune" })])
        // Representation-level access truthfully reports the stub the model sees...
        assert.equal(getCanonicalBody(stub), REMOVED_TOOL_OUTPUT_REPLACEMENT)
        // ...but it must not be offered to extract-distill as a boundary-match source.
        assert.equal(getManageableBody(stub, "extract-distill"), null)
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
        for (const a of noBody) assert.equal(getCanonicalBody(a), null, a.kind)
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

// ================================================================
// Exact-identity and fail-closed hardening
//
// Each case below is DISCRIMINATING: it holds one identity fixed while varying
// another, so a check that consults only the first would pass. That is exactly
// how the earlier under-checks survived a green suite.
// ================================================================
describe("exact identity (AM-2 / CB-5)", () => {
    it("resolver rejects a part at the right index whose part id differs", () => {
        const msgs = [message("m1", [toolPart({ id: "p1", callID: "c1" })])]
        const raw = buildRawMessageIndex(msgs)
        // Same slot, same callID, DIFFERENT part id — the address would otherwise carry a
        // stale identity alongside a live part.
        ;(msgs[0].parts as any)[0] = toolPart({ id: "p-other", callID: "c1" })
        assert.equal(resolveTargetIdentity(raw, "c1").kind, "absent")
    })

    it("tool-call survival requires the callID too, not just the part id", () => {
        const msgs = [message("m1", [toolPart({ id: "p1", callID: "c1" })])]
        const raw = buildRawMessageIndex(msgs)
        const boundary: CommitBoundary = {
            kind: "tool-call",
            messageId: "m1",
            partId: "p1",
            callId: "c1",
        }
        assert.equal(commitSurvives(boundary, raw, fp), true)

        // Same part id, different callID → must NOT survive.
        assert.equal(
            commitSurvives({ ...boundary, callId: "c-other" }, raw, fp),
            false,
            "a part id alone is not the boundary's identity",
        )
    })

    it("tool-call survival rejects a non-tool part sharing the id", () => {
        const msgs = [message("m1", [{ id: "p1", type: "text", text: "hi" } as any])]
        const raw = buildRawMessageIndex(msgs)
        assert.equal(
            commitSurvives({ kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" }, raw, fp),
            false,
        )
    })
})

describe("materializer fail-closed completeness (§2.9)", () => {
    it("rejects a legacy-opaque edit revision sitting on a non-edit target", () => {
        assert.throws(
            () =>
                materializeOne([toolPart({ id: "p1", callID: "c1", tool: "read" })], "c1", [
                    rev({ kind: "legacy-opaque", form: "edit", text: "L" }),
                ]),
            MalformedJournalError,
        )
    })

    it("rejects a legacy-opaque question revision on a question-ERROR target", () => {
        // §16 creates the question variant only for a completed question; an error-status
        // replacement was invisible in v3 and must never become visible (DD-38).
        assert.throws(
            () =>
                materializeOne(
                    [toolPart({ id: "p1", callID: "c1", tool: "question", status: "error" })],
                    "c1",
                    [rev({ kind: "legacy-opaque", form: "question", text: "L", questionInput: "raw" })],
                ),
            MalformedJournalError,
        )
    })

    it("rejects an out-of-domain questionInput instead of silently treating it as raw", () => {
        assert.throws(
            () =>
                materializeOne([toolPart({ id: "p1", callID: "c1", tool: "question" })], "c1", [
                    rev({
                        kind: "legacy-opaque",
                        form: "question",
                        text: "L",
                        questionInput: "future-value" as any,
                    }),
                ]),
            MalformedJournalError,
        )
    })

    it("a legacy-opaque WRITE revision on a write-completed target materializes", () => {
        const a = materializeOne([toolPart({ id: "p1", callID: "c1", tool: "write" })], "c1", [
            rev({ kind: "legacy-opaque", form: "write", text: "MIGRATED-W" }),
        ])
        assert.equal(a.kind, "legacy-opaque-edit-write")
        assert.equal(a.kind === "legacy-opaque-edit-write" && a.form, "write")
        assert.equal(
            a.kind === "legacy-opaque-edit-write" && (a.canonicalPart.state as any).output,
            "MIGRATED-W",
        )
    })

    // Post-audit correction — `null` is the sole raw sentinel in `renderActiveOutputForTarget`;
    // a runtime-malformed `ToolRevision.representation: undefined` (violating its own required
    // type) must reach the representation switch and throw, never get coalesced into `null` and
    // silently rendered as `raw-terminal`. `survivingCommit` (legacy-unanchored) is
    // always-surviving, so `selectSurvivingRevision` selects this malformed revision rather than
    // skipping past it — the malformed data genuinely reaches the render layer.
    it("a malformed live revision with representation: undefined throws at the representation switch rather than silently exposing raw", () => {
        assert.throws(() =>
            materializeOne([toolPart({ id: "p1", callID: "c1", tool: "read" })], "c1", [
                rev(undefined as any),
            ]),
        )
    })

    it("the SAME malformed revision on an ALSO-bodyless (compressed-parent) target still short-circuits without throwing — true AM-5 precedence preserved", () => {
        const a = materializeOne(
            [toolPart({ id: "p1", callID: "c1", tool: "read" })],
            "c1",
            [rev(undefined as any)],
            {
                compressionView: {
                    ...emptyViews.compressionView,
                    compressedParentCallIds: new Set(["c1"]),
                },
            },
        )
        assert.equal(a.kind, "external-bodyless")
        if (a.kind === "external-bodyless") assert.equal(a.reason, "compressed-parent")
    })

    it("the SAME malformed revision on a NONTERMINAL target also short-circuits without throwing", () => {
        const a = materializeOne(
            [toolPart({ id: "p1", callID: "c1", tool: "read", status: "pending" })],
            "c1",
            [rev(undefined as any)],
        )
        assert.equal(a.kind, "nonterminal")
    })
})

describe("v3 byte parity — the subtle scrub conditions", () => {
    it("question prune leaves input untouched when there is no questions key", () => {
        const a = materializeOne(
            [toolPart({ id: "p1", callID: "c1", tool: "question", input: { other: "kept" } })],
            "c1",
            [rev({ kind: "prune" })],
        )
        const input = a.kind === "journal-prune" ? (a.canonicalPart.state as any).input : null
        assert.equal(input.other, "kept")
        assert.equal("questions" in input, false, "no questions key must not be fabricated")
    })

    it("error prune scrubs EVERY string input key, not just one", () => {
        const a = materializeOne(
            [
                toolPart({
                    id: "p1",
                    callID: "c1",
                    status: "error",
                    input: { path: "/x", pattern: "y", depth: 3, flag: true },
                }),
            ],
            "c1",
            [rev({ kind: "prune" })],
        )
        const input = a.kind === "journal-prune" ? (a.canonicalPart.state as any).input : null
        assert.equal(input.path, REMOVED_TOOL_ERROR_INPUT_REPLACEMENT)
        assert.equal(input.pattern, REMOVED_TOOL_ERROR_INPUT_REPLACEMENT, "a second string key must scrub too")
        assert.equal(input.depth, 3)
        assert.equal(input.flag, true)
    })

    it("question-ERROR prune maps to its own variant, distinct from question-completed", () => {
        const a = materializeOne(
            [toolPart({ id: "p1", callID: "c1", tool: "question", status: "error", input: { q: "s" } })],
            "c1",
            [rev({ kind: "prune" })],
        )
        assert.equal(a.kind, "journal-prune")
        assert.equal(
            a.kind === "journal-prune" && a.representation.kind,
            "question-error-input-scrub",
            "an errored question is not the completed-question row",
        )
    })
})

import { createHash } from "node:crypto"

import type {
    AuthoredMutationKey,
    CommitBoundary,
    CompressionOriginProof,
    BlockRemovalRecord,
    ConsumedBlockEvidence,
    ExactCompressCommitRecord,
    ExactCompressCommitRecordCandidate,
    ForkLineageHop,
    LegacyCompressRecord,
    ToolRevision,
} from "./types"
// CP-040 §3.5.2 — TYPE-ONLY, and here that is a hard requirement rather than a convention:
// `async-task-return.ts` imports `stableCanonicalJson` from THIS module at value level, so a
// value edge in this direction would close a real runtime cycle. `import type` is erased.
import type {
    AsyncRegionRevision,
    CooperativePluginWitness,
} from "../messages/async-task-return"

/**
 * CP-038 §2.15 — the versioned, deterministic fingerprint contract.
 *
 * Single-homed by design (§10): "no ad-hoc hashing". Every fingerprint ICM stores is
 * computed here, over a stable canonical serialization, under an explicit version tag.
 *
 * DD-60 — there is deliberately NO host fingerprint. The versioned host-content
 * fingerprint that formerly stood behind `originHostFingerprint`/`currentHostFingerprint`
 * is removed with the source-fidelity evidence subsystem it served. ICM records what it
 * STORED at compression time; it does not fingerprint the host's copy of the source in
 * order to grade the host's later divergence from it. Consequence, stated plainly: the
 * journal can no longer distinguish "the host still holds byte-identical source" from
 * "the host has since altered it". This block used to add "and it no longer needs to, because
 * the restore-time `[Old tool result content cleared]` marker check keeps the result string
 * honest (CJ-6)" — which describes an intent, not an implementation. There is NO restore
 * result surface at all: undo is implicit, by replay skip, and the only executable occurrence
 * of that literal is overflow projection accounting in `overflow-protection.ts`, a different
 * concern. DD-60 named that marker check as the evidence subsystem's replacement, so cutting
 * the subsystem leaves the disclosure need UNSERVED rather than discharged — an open seam
 * recorded in CP-038, not a gap this comment may paper over. Do not reintroduce a host hash
 * here without reopening DD-60.
 *
 * Because every retained input is now ICM-authored, `recordIntegrityFingerprint` changes
 * ONLY under the fork transform — ordinary reconciliation no longer recomputes it at all.
 */

/** Version tags. A tag change is a PERSISTED-FORMAT change, not a local refactor. */
// G-03 — v1 → v2 is a PAYLOAD KEY rename (`sourceGeneration` → `managementActivityGeneration`),
// and the rule above admits no exception for a rename: the canonical serialization sorts by
// key, so the digest bytes move. Nothing had ever been persisted under v1 — at that time
// `PERSISTED_VERSION` was 3 and the journals were process-local — so no corpus was being
// invalidated; the tag moved anyway, because a reader cannot tell that from the code and a
// silent format change is exactly what the tag exists to prevent.
// G-03 (second hop) — v2 → v3 ADDS a payload key (`planGeneration`), which the rule above
// covers a fortiori: if a rename moves the tag, an added key certainly does. The digest bytes
// move regardless, since canonical serialization sorts by key and there is now one more.
// Still nothing persisted under v1 or v2 — at that time `PERSISTED_VERSION` was 3 and the
// journals were process-local — so again no corpus was invalidated. That window has since
// CLOSED: the journals persist from v4 onward, and v4 stores
// `originBoundFingerprint` inside compression records, so changing this payload is no longer
// free.
// CP-033 §4.5 — v3 → v4 ADDS a payload key (`removals`), so the rule above applies and the tag
// moves with it. What does NOT follow is the warning this note used to end with — "a further
// hop now invalidates a real corpus and needs a migration, not just a tag" — which was written
// prospectively and is OVER-BROAD as a general claim. Source-verified at this hop, with a
// positive control:
//   · `computeBoundFingerprint` has exactly ONE production call site (`bind.ts`).
//   · Every read of a stored `originBoundFingerprint` is either a WRITE (bind) or a SHAPE check
//     (`migration.ts` asserts `isNonEmptyString`). Nothing recomputes one, and nothing compares
//     a stored value against a freshly computed one.
//   · The control that makes that negative trustworthy: `computeRecordIntegrityFingerprint`
//     DOES have the recompute shape — three call sites, over persisted inputs — so the same
//     search distinguishes the two cases instead of being blind to both.
// A stored bound fingerprint is therefore write-once PROVENANCE. A pre-v4 record keeps its
// v3-derived string and a new record gets a v4-derived one; the two never meet, so no corpus is
// invalidated and no migration is owed here. `PERSISTED_VERSION` is a different constant and is
// UNCHANGED by this hop. The property to test at the NEXT hop is therefore not "is anything
// persisted" but "is any stored value ever recomputed and compared".
// CP-040 §3.5.2 — v4 → v5 ADDS two payload keys (`regionRevisions`, `regionEvidence`), so the
// rule applies unchanged and the tag moves with them. The note above named the property to test
// at THIS hop, and it was tested rather than inherited:
//   · `computeBoundFingerprint` still has exactly ONE production call site (`bind.ts`).
//   · Every occurrence of `originBoundFingerprint` in `lib/` was enumerated, not sampled: three
//     writes in `bind.ts`, one `isNonEmptyString` SHAPE check in `migration.ts`, one type
//     declaration, two comments. Nothing recomputes a bound fingerprint; nothing compares a
//     stored one against a fresh one. The enumeration is complete by construction, so it does
//     not depend on guessing how a comparison might have been spelled.
//   · The same control still discriminates: `computeRecordIntegrityFingerprint` has the
//     recompute shape at three sites (`bind.ts`, `compress-journal.ts`, `migration.ts`), so an
//     instrument that reports "no recompute" for the bound digest is answering, not silent.
// A stored bound fingerprint remains write-once provenance: a v4-derived string and a v5-derived
// one never meet. `PERSISTED_VERSION` is again UNCHANGED by this hop.
// Phase C seals the paired V3 legacy-path effects into every new bound candidate.
// CP-ctx-058 L6b — v6 → v7 REMOVES a payload key (`legacyPathEffects`), and it is the first hop
// that removes rather than adds. The rule is unchanged and applies for the same reason: canonical
// serialization sorts by key, so a key that is no longer there moves the digest bytes exactly as an
// added one does. The tag therefore moves with it.
//   · The standing property was re-tested at this hop rather than inherited, because it is the one
//     that decides whether a removal is free: `computeBoundFingerprint` still has exactly ONE
//     production call site (`bind.ts`), and every occurrence of `originBoundFingerprint` in `lib/`
//     was enumerated — three WRITES in `bind.ts`, an `isNonEmptyString` SHAPE check in
//     `migration.ts`, a second shape check in `output-authority-historical-v6.ts`, one type
//     declaration, and comments. Nothing recomputes a bound fingerprint; nothing compares a stored
//     one against a fresh one.
//   · The same control still discriminates rather than being silent:
//     `computeRecordIntegrityFingerprint` HAS the recompute shape at three sites, so the search
//     that reports "no recompute" for the bound digest is answering a question it can answer.
// A stored bound fingerprint remains write-once PROVENANCE: a v6-derived string and a v7-derived
// one never meet, so no corpus is invalidated and no migration is owed. Historical ORIGIN digests
// are never rehashed (`migration.ts`, `output-authority-historical-v6.ts`) — they are provenance,
// not integrity. `PERSISTED_VERSION` is UNCHANGED by this hop, and record-integrity validation is
// untouched.
const BOUND_V7 = "icm-cp058-bound-v7"
const RECORD_V1 = "icm-cp038-record-v1"
const MIGRATION_ORIGIN_V1 = "icm-cp038-migration-origin-v1"
const SUMMARY_V1 = "icm-cp038-summary-v1"
const ORDERED_PARTS_V1 = "icm-cp038-ordered-parts-v1"

/**
 * Thrown when a value cannot be canonically serialized. Fail closed rather than hashing
 * a lossy projection: a fingerprint that silently drops or coerces a field proves nothing
 * (F-78).
 */
export class CanonicalSerializationError extends Error {
    constructor(message: string, readonly path: string) {
        super(`${message} (at ${path || "<root>"})`)
        this.name = "CanonicalSerializationError"
    }
}

/**
 * Deterministic JSON with object keys sorted by code unit, so a fingerprint depends on
 * VALUES and never on object insertion order (F-78).
 *
 * Rejected rather than coerced:
 *   - non-finite numbers (NaN / ±Infinity): `JSON.stringify` emits `null`, silently
 *     collapsing three distinct values into one.
 *   - `undefined`, functions and symbols: `JSON.stringify` drops object properties
 *     carrying them, so presence and absence would hash identically.
 *   - bigint: `JSON.stringify` throws; rejecting here names the field.
 *   - cycles: would otherwise throw an error that does not identify the field.
 *
 * `null` IS permitted and is distinct from absence.
 */
export function stableCanonicalJson(value: unknown): string {
    return canonicalAt(value, "")
}

/**
 * The canonical encoding of `value` as if it were found at `rootPath` inside a larger payload: the
 * same text `stableCanonicalJson` writes for that member, and the same error (message and path)
 * thrown at the same node. Gap study X2: the path of a node is kept as a stack of keys and turned
 * into a string only when an error is thrown, so valid input allocates no path strings.
 */
function canonicalAt(value: unknown, rootPath: string): string {
    const seen = new Set<object>()
    const keys: (string | number)[] = []
    // Exactly the path the eager form built: `${path}.${key}` (or `key` at an empty path) for an
    // object member, `${path}[${index}]` for an array element.
    const pathNow = (): string => {
        let path = rootPath
        for (const key of keys) path = typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key
        return path
    }

    const encode = (node: unknown): string => {
        if (node === null) return "null"

        const type = typeof node
        if (type === "number") {
            if (!Number.isFinite(node as number)) {
                throw new CanonicalSerializationError(
                    `non-finite number ${String(node)} cannot be canonically serialized`,
                    pathNow(),
                )
            }
            return JSON.stringify(node)
        }
        if (type === "string" || type === "boolean") return JSON.stringify(node)
        if (type === "undefined" || type === "function" || type === "symbol" || type === "bigint") {
            throw new CanonicalSerializationError(
                `value of type ${type} cannot be canonically serialized`,
                pathNow(),
            )
        }

        const obj = node as object
        if (seen.has(obj)) {
            throw new CanonicalSerializationError("circular reference", pathNow())
        }
        seen.add(obj)
        try {
            if (Array.isArray(node)) {
                // Array ORDER is significant and preserved - several CP-038 fields are
                // ordered sets (selectedSourceMessageIds, forkLineage, orderedIntentKeys).
                //
                // Holes are rejected rather than skipped: `Array.prototype.map` omits them,
                // so a one-hole array would serialize as `[]` and collide with an empty one.
                const encoded: string[] = []
                for (let i = 0; i < node.length; i++) {
                    keys.push(i)
                    if (!Object.prototype.hasOwnProperty.call(node, i)) {
                        throw new CanonicalSerializationError(
                            "sparse array hole cannot be canonically serialized",
                            pathNow(),
                        )
                    }
                    encoded.push(encode(node[i]))
                    keys.pop()
                }
                return `[${encoded.join(",")}]`
            }
            // A Map, Set or Date has no enumerable own string keys in the shape below, so it
            // would serialize as `{}` and collide with an empty plain object. Reject rather
            // than hash a projection that silently discards the value's whole content.
            const proto = Object.getPrototypeOf(node)
            if (proto !== Object.prototype && proto !== null) {
                throw new CanonicalSerializationError(
                    `non-plain object (${(node as any)?.constructor?.name ?? "unknown prototype"}) ` +
                        `cannot be canonically serialized; convert it to plain data first`,
                    pathNow(),
                )
            }
            const record = node as Record<string, unknown>
            const sorted = Object.keys(record).sort()
            const body: string[] = []
            for (const key of sorted) {
                keys.push(key)
                body.push(`${JSON.stringify(key)}:${encode(record[key])}`)
                keys.pop()
            }
            return `{${body.join(",")}}`
        } finally {
            seen.delete(obj)
        }
    }

    return encode(value)
}

/** sha256 over `${tag}\0${stableCanonicalJson(payload)}`, hex-encoded. */
function tagged(tag: string, payload: unknown): string {
    return createHash("sha256").update(`${tag}\0${stableCanonicalJson(payload)}`, "utf8").digest("hex")
}

/**
 * Proves the ORIGINAL bound candidate. Computed once at bind, stored immutably as
 * `originProof:{kind:"bound-candidate"}`, and NEVER recomputed against host state.
 *
 * In scope and retained (§18.6 excepts it from the generic-platform prohibition): it is
 * bounded, computed once, and exists so an asynchronously prepared candidate cannot
 * install stale.
 */
export function computeBoundFingerprint(input: {
    /** CP-042 phase-lifecycle evidence, named for what it is (G-03) — NOT plan identity. */
    managementActivityGeneration: number
    /**
     * §6.1's "generation" — TRUE plan identity (G-03), the `state.planGeneration` this
     * candidate was compiled from.
     *
     * Both counters are hashed because they prove different things and §5.3 forbids treating
     * either as the other. Until plan identity existed, this digest covered only the
     * lifecycle counter while §6.1 described it as covering "generation" — and by §5.3's own
     * disambiguation ("every occurrence outside this note means the plan generation unless it
     * names `managementActivityGeneration` explicitly") that was the wrong one. A candidate
     * must commit to the plan revision it bound, or two candidates built from different plans
     * at the same lifecycle activity would digest identically.
     */
    planGeneration: number
    rawIdentity: string
    commitBoundary: CommitBoundary
    orderedIntentKeys: readonly AuthoredMutationKey[]
    allocatedIds: readonly number[]
    /** Target-bearing, so the digest proves WHICH output each revision changed. */
    outputRevisions: ReadonlyArray<{ callID: string; revision: ToolRevision }>
    
    completeCompressionTopology: unknown
    /**
     * CP-033 §4.5 — the block removals this candidate commits.
     *
     * WHY THE DIGEST MUST COVER THEM AT ALL. This value proves a candidate's IDENTITY. A
     * removal is part of the authored mutation, so omitting it would let two materially
     * different candidates — one that prunes `b3`, one that does not — hash identically. That
     * is an integrity defect, not a cosmetic gap.
     *
     * WHY IT IS NON-OPTIONAL. Omission becomes a compile error at every call site, which is the
     * enforcement form Wave 2 established after a non-optional field caught what a prose
     * enumeration had missed. An optional field would reintroduce exactly the class G-01 fixed,
     * where four record fields sat silently outside the digest and a calibrated probe confirmed
     * each could be mutated without changing the value.
     *
     * WHY IT IS ITS OWN COLLECTION rather than a widened `completeCompressionTopology`. That
     * projection is FLAT — its honesty comes from mapping one record shape completely — so a
     * removal passing through it would emit `undefined` for `anchorMessageId`,
     * `selectedSourceMessageIds`, `storedSummary` and the rest, which is the silent-`undefined`
     * projection G-01's by-subtraction typing exists to prevent. Note this is the opposite call
     * from `CurrentRecordTopology` below, where a third arm by subtraction WAS correct: that
     * type is defined by subtraction and this field by explicit projection. What would reverse
     * it: a later CP giving `compressRecords` a genuinely polymorphic consumer, at which point a
     * discriminated projection becomes the cheaper shape and the two digests should converge.
     */
    removals: ReadonlyArray<{
        createdBlockId: number
        authoredKey: AuthoredMutationKey
        consumedBlocks: readonly ConsumedBlockEvidence[]
    }>
    exactSummaryBytes: readonly string[]
    /**
     * CP-040 §3.5.2 — the async-region revisions this candidate commits.
     *
     * NON-OPTIONAL for the reason `removals` above states, and the reason applies with more
     * force here: a region revision writes no journal record, so it earns no
     * `recordIntegrityFingerprint` of its own. That makes THIS digest the only value proving a
     * region mutation is part of the candidate. Two candidates identical except that one prunes
     * a callback's return would otherwise hash the same.
     *
     * `representation` rides WHOLE rather than by `kind`, so an extract-distill's replacement
     * body is inside the value. The `commit` is deliberately absent: it is `commitBoundary`,
     * already an input above, and a datum hashed through two paths adds nothing while suggesting
     * to a later reader that the two could disagree.
     */
    regionRevisions: ReadonlyArray<{
        key: string
        authoredKey: AuthoredMutationKey
        representation: AsyncRegionRevision["representation"]
        source: AsyncRegionRevision["source"]
    }>
    /**
     * CP-040 §3.5.1 — the durable region evidence this candidate admits, as its own collection.
     *
     * Separate from `regionRevisions` because the cardinalities differ: several revisions in one
     * batch may share one region, and its evidence is admitted once. Covering the witness is what
     * makes the digest sensitive to WHICH raw callback bytes the commit was bound against — the
     * region equivalent of `rawIdentity`, at target granularity.
     */
    regionEvidence: ReadonlyArray<{ key: string; witness: CooperativePluginWitness }>
    ordinaryEffects: unknown
    overflowEffects: unknown
    /**
     * Gate C B2a — V2, the staged-placeholder arithmetic the overflow-preflight path APPLIES.
     *
     * NON-OPTIONAL for the reason `removals` states above, and the omission it closes was live:
     * the digest covered V1, the overflow arm and V3 only. For one counted pre-anchor compress
     * with removed mass `r`, placeholder summary `p` and real summary `s`, preflight
     * applies `r - p` while bind hashed `(r - p) - (s - p) = r - s`. Perturbing `p` alone
     * therefore moved the applied base and left every hashed arm identical, so two
     * candidates with different applied arithmetic shared one bound identity. (The defect was
     * originally measured in the Claude-2 twin's arithmetic, which L6b retired; the mechanism is
     * a property of the two representations, not of the currency, and survives unchanged.)
     *
     * Sealing it does not make V2 a second authority for what a commit COST — V3 remains that.
     * It records what this candidate will actually apply, which is the property a digest proving
     * candidate identity has to cover.
     */
    stagedApplicationEffects: unknown
}): string {
    return tagged(BOUND_V7, input)
}

/**
 * Every field of an exact record except the three carried beside it and its own value.
 *
 * Defined by SUBTRACTION rather than enumeration, and that is the whole point (G-01). The
 * record-field ownership table gives audit authority over *every* record field, but the
 * payload used to be typed `unknown` and projected by hand — so four fields
 * (`authoredKey`, `marginallyNewlyOmittedMessageIds`, `inducedOutputIds`, `storedSummary`)
 * were silently outside the digest, and a calibrated probe confirmed each could be mutated
 * without changing the value. A hand-written projection cannot fail closed on a field
 * nobody remembered to add; this one makes the omission a compile error, and a field added
 * to the record joins the digest without anyone deciding to include it.
 *
 * `kind` is now LOAD-BEARING, and F-22 is what made it so. Legacy records used to carry `""`
 * for both fingerprints; they now earn real ones, so this digest has two kinds in its domain
 * and `kind` is what keeps their spaces from aliasing. It was carried speculatively for
 * exactly this, one release early — the note that used to sit here said it "would
 * discriminate the moment a second record kind earned a real fingerprint," and that moment
 * is this change.
 */
export type CurrentRecordTopology =
    | Omit<
          ExactCompressCommitRecord,
          "recordIntegrityFingerprint" | "originProof" | "forkLineage" | "commit"
      >
    | Omit<
          LegacyCompressRecord,
          "recordIntegrityFingerprint" | "originProof" | "forkLineage" | "commit"
      >
    // CP-033 §4.5 — the third kind, joining by the same subtraction. A removal record's whole
    // topology is its allocated ID, its authored key and its consumed edges, and all three are
    // inside the digest by construction rather than by a projection someone maintains. `kind`
    // does the work the note above anticipated: it keeps three spaces from aliasing, so a
    // removal record and a block-creating record with the same allocated ID cannot collide.
    | Omit<
          BlockRemovalRecord,
          "recordIntegrityFingerprint" | "originProof" | "forkLineage" | "commit"
      >

/**
 * Proves the CURRENT record, and excludes its own field so it is well-founded.
 *
 * Inputs are entirely ICM-authored (DD-60 removed the two host-evidence terms and the
 * fidelity-ledger term), so this changes only under the fork transform — the sole
 * operation permitted to alter mapped identity fields.
 */
export function computeRecordIntegrityFingerprint(input: {
    originProof: CompressionOriginProof
    currentTopology: CurrentRecordTopology
    currentCommit: CommitBoundary
    forkLineage: readonly ForkLineageHop[]
}): string {
    return tagged(RECORD_V1, input)
}

/** CP-ctx-054 P3: inert effect-bearing record domain; never changes the v6 digest. */
export function computeCandidateRecordIntegrity(record: ExactCompressCommitRecordCandidate): string {
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } = record
    void recordIntegrityFingerprint
    return tagged("icm-cp054-output-record-candidate-v1", {
        originProof, currentTopology, currentCommit: commit, forkLineage,
    })
}

/**
 * Gap study X2: `computeCandidateRecordIntegrity` for one record under successive origin proofs,
 * serializing the members the proofs do not change once. `hasher(origin)` returns exactly
 * `computeCandidateRecordIntegrity({ ...record, originProof: origin })`: the payload's keys sort as
 * currentCommit, currentTopology, forkLineage, originProof, so the shared prefix is serialized
 * (and any of its errors thrown) first, in the same order and with the same paths.
 */
export function candidateRecordIntegrityHasher(record: ExactCompressCommitRecordCandidate): (originProof: unknown) => string {
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } = record
    void recordIntegrityFingerprint
    void originProof
    const shared = `"currentCommit":${canonicalAt(commit, "currentCommit")},` +
        `"currentTopology":${canonicalAt(currentTopology, "currentTopology")},` +
        `"forkLineage":${canonicalAt(forkLineage, "forkLineage")}`
    return (origin) => createHash("sha256")
        .update(`icm-cp054-output-record-candidate-v1\0{${shared},"originProof":${canonicalAt(origin, "originProof")}}`, "utf8")
        .digest("hex")
}

/**
 * Deterministic immutable origin proof for a v3-migrated block. Migration cannot
 * fabricate an `originBoundFingerprint` — a legacy record has no bound candidate to
 * prove — so it stores this instead (§16 step 3).
 */
export function computeOriginMigrationFingerprint(input: {
    legacyBlockId: number
    anchorMessageId: string
    storedSummary: string
    legacyFloorEvidence: readonly string[]
}): string {
    return tagged(MIGRATION_ORIGIN_V1, input)
}

/**
 * Fingerprint of a block's exact stored summary bytes, carried in
 * `ConsumedBlockEvidence.storedSummaryFingerprint` so CJ-4.4 can fail closed on a
 * summary-fingerprint mismatch between a consumed edge and its producer record.
 */
export function computeStoredSummaryFingerprint(storedSummary: string): string {
    return tagged(SUMMARY_V1, storedSummary)
}

/**
 * CB-4's `orderedPartIdsFingerprint`: the exact raw authoring-message part sequence
 * through the tail part. Survival requires the same message AND the same sequence, so
 * part-level cleanup of that message invalidates the commit even though the message
 * object survives (CB-5) — which is precisely what stops an overflow-bound batch from
 * surviving a revert of the request that authored it.
 */
export function computeOrderedPartIdsFingerprint(partIds: readonly string[]): string {
    return tagged(ORDERED_PARTS_V1, partIds)
}

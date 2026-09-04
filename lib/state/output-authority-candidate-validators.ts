/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 2 — pure, fail-closed validators for the inert
 * output-authority candidate domain declared in `./types`.
 *
 * Nothing here is wired into any live producer, consumer, or persisted read/write path.
 * These functions exist so a later lane has correct, already-tested validation logic to call
 * once a real producer starts emitting `ExactCompressCommitRecordCandidate`/
 * `ToolRevisionStream` shapes; today nothing constructs one outside this module's own tests.
 * Every live v6 `ExactCompressCommitRecord` / `ToolRevisionJournal` graph-validation path in
 * `./compress-journal.ts` is untouched and behaves identically whether or not this module is
 * imported.
 *
 * Deliberately a LEAF module: it imports only types from `./types` and defines its own error
 * class rather than importing `CompressionGraphError` from `./compress-journal.ts`, so no
 * import cycle can form between this inert domain and the live compression journal.
 *
 * FAIL-CLOSED ON MALFORMED INPUT, NOT JUST MALFORMED-BY-THE-TYPE-SYSTEM'S-OWN-RULES SHAPES.
 * A "candidate" record can arrive from a decoder (e.g. `JSON.parse`) that TypeScript's static
 * types do not actually enforce at runtime. Every array-typed field is therefore confirmed to
 * BE an array, and every field with a closed set of literal values (`disposition`, `reason`)
 * is checked against that exact set, before any operation that would otherwise throw an
 * untyped `TypeError` (`.size`, `.length`, spreading into a `Set`, `for...of`) or silently
 * misclassify a malformed value as one of the two valid arms.
 */
import type {
    ExactCompressCommitRecordCandidate,
    MigrationBarrierRevision,
    RawMessageIndex,
    SurvivingParentBasis,
    ToolRevision,
    ToolRevisionStream,
} from "./types"

/** Raised by every validator in this module on a structurally invalid candidate shape. */
export class OutputAuthorityCandidateError extends Error {
    constructor(
        message: string,
        readonly context?: Readonly<Record<string, unknown>>,
    ) {
        super(context ? `${message} ${JSON.stringify(context)}` : message)
        this.name = "OutputAuthorityCandidateError"
    }
}

function assertIsArray(
    value: unknown,
    fieldName: string,
    context: Readonly<Record<string, unknown>>,
): asserts value is unknown[] {
    if (!Array.isArray(value)) {
        throw new OutputAuthorityCandidateError(`${fieldName} is not an array`, context)
    }
}

function assertIsRecordLike(
    value: unknown,
    description: string,
    context: Readonly<Record<string, unknown>>,
): asserts value is Record<string, unknown> {
    if (value === null || typeof value !== "object") {
        throw new OutputAuthorityCandidateError(`${description} is not an object`, context)
    }
}

/**
 * The shared validator for every record-local ID array whose semantics are stable-unique
 * (`selectedSourceMessageIds`, `removableMessageIds`, `retainedMessageIds`,
 * `omittedMessageIds`, `marginallyNewlyOmittedMessageIds`): confirms `value` is an array,
 * that every element is a string (a malformed decoder value could otherwise hand a number,
 * object, or `null` through to `Set`/template-interpolation call sites that would not
 * themselves throw, silently corrupting membership tests instead), and that no element
 * repeats — then returns the validated `Set<string>` so the caller never re-derives it.
 */
function assertStableStringIdArray(
    value: unknown,
    fieldName: string,
    context: Readonly<Record<string, unknown>>,
): Set<string> {
    assertIsArray(value, fieldName, context)
    for (const element of value) {
        if (typeof element !== "string") {
            throw new OutputAuthorityCandidateError(
                `${fieldName} contains a non-string element ${JSON.stringify(element)}`,
                context,
            )
        }
    }
    const set = new Set(value as string[])
    if (set.size !== value.length) {
        throw new OutputAuthorityCandidateError(`${fieldName} contains duplicates`, context)
    }
    return set
}

/**
 * Addendum §3.8 — canonical `parentBases` order. A `surviving-revision` effect's
 * `parentBases` must list every applicable basis in this exact ascending order, with no
 * duplicates.
 */
export const CANONICAL_SURVIVING_PARENT_BASIS_ORDER: readonly SurvivingParentBasis[] = [
    "authored-retained",
    "configured-protection",
    "file-hold",
    "step-hold",
    "protected-user",
    "callback-hold",
    "message-preserve",
]

const BASIS_RANK = new Map<SurvivingParentBasis, number>(
    CANONICAL_SURVIVING_PARENT_BASIS_ORDER.map((basis, index) => [basis, index]),
)

/**
 * Addendum §3.8 — validates one `surviving-revision` effect's `parentBases` array in
 * isolation: is an array; non-empty; no duplicates; every entry a recognized
 * `SurvivingParentBasis`; and strictly ascending canonical order. Does NOT check
 * `"authored-retained"` presence/absence against the record's retained/selected sets — that
 * requires the whole record and is `validateExactCompressCommitRecordCandidateTopology`'s job.
 */
export function validateParentBasesCanonicalOrder(
    parentBases: unknown,
    context?: Readonly<Record<string, unknown>>,
): asserts parentBases is SurvivingParentBasis[] {
    const ctx = context ?? {}
    assertIsArray(parentBases, "parentBases", ctx)
    if (parentBases.length === 0) {
        throw new OutputAuthorityCandidateError(
            "surviving-revision effect has an empty parentBases array",
            ctx,
        )
    }
    const seen = new Set<unknown>()
    let lastRank = -1
    for (const basis of parentBases) {
        const rank = BASIS_RANK.get(basis as SurvivingParentBasis)
        if (rank === undefined) {
            throw new OutputAuthorityCandidateError(
                `parentBases contains an unrecognized basis ${JSON.stringify(basis)}`,
                ctx,
            )
        }
        if (seen.has(basis)) {
            throw new OutputAuthorityCandidateError(
                `parentBases contains duplicate "${basis}"`,
                ctx,
            )
        }
        seen.add(basis)
        if (rank <= lastRank) {
            throw new OutputAuthorityCandidateError(
                `parentBases is not in canonical order (found "${basis}" out of sequence)`,
                ctx,
            )
        }
        lastRank = rank
    }
}

/**
 * Addendum §3.8 — record-local output-effect topology, plus (when `raw` is supplied) exact
 * corroboration against a raw message/part index.
 *
 * Scope is deliberately bounded to what one record — plus, optionally, one raw snapshot — can
 * prove alone: the selected/removable/retained partition (CJ-4.1's rule, re-derived here
 * because the candidate shape is a distinct type from the live `ExactCompressCommitRecord`
 * that `compress-journal.ts`'s module-private validator checks), stable-uniqueness of every
 * ID array whose semantics are unique/ordered, every `outputEffects` entry's
 * disposition-vs-parent consistency (Rev3: a surviving parent must be NON-OMITTED, which is
 * broader than merely not-directly-removable — see the omission check below) and basis
 * ordering, `preserveEvidence`'s retained-parent-plus-output-effect-disjointness rules, and
 * runtime literal/shape validation of every field a malformed decoder value could otherwise
 * make throw an untyped `TypeError` or silently misclassify.
 *
 * Deliberately does NOT re-validate `omittedMessageIds`'s cross-record consumed-block
 * INHERITANCE EQUALITY (CJ-4.2's `omitted === removable ∪ inherited-from-consumed-blocks`
 * clause, which needs a `byBlockId` map over the whole journal) — that specific equality is a
 * compression-side concern `compress-journal.ts` already owns unchanged for the live type, and
 * this Addendum does not change it. Re-deriving the full equality here would risk a second,
 * driftable implementation of a rule this lane leaves alone. What IS checked locally (below)
 * is the record's own internal consistency among its ID arrays — `removable ⊆ omitted`,
 * `retained ∩ omitted = ∅`, `marginal ⊆ omitted` — which needs no journal context.
 *
 * @param raw When supplied, every `outputEffects` and `preserveEvidence` call ID must resolve
 *   in `raw.toolsByCallId`, and its resolved `parentMessageId` must exactly match the recorded
 *   one. This is a STRICTER, opt-in corroboration than the live replay validator's "absent is
 *   ordinary attrition" tolerance (CJ-7's asymmetry) — appropriate here because a candidate
 *   record paired with a specific raw snapshot (e.g. in a test fixture) is making a claim
 *   about THAT snapshot, not surviving arbitrary later cleanup.
 */
export function validateExactCompressCommitRecordCandidateTopology(
    record: ExactCompressCommitRecordCandidate,
    raw?: RawMessageIndex,
): void {
    const id = record.createdBlockId
    const ctx = (extra?: Record<string, unknown>): Record<string, unknown> => ({
        createdBlockId: id,
        ...extra,
    })

    assertIsArray(record.outputEffects, "outputEffects", ctx())
    assertIsArray(record.preserveEvidence, "preserveEvidence", ctx())

    // Shape, element-type, and stable-uniqueness on every ID array whose semantics are
    // stable-unique, not only the selected domain and the effect/evidence call IDs checked
    // further below.
    const selected = assertStableStringIdArray(record.selectedSourceMessageIds, "selectedSourceMessageIds", ctx())
    const removable = assertStableStringIdArray(record.removableMessageIds, "removableMessageIds", ctx())
    const retained = assertStableStringIdArray(record.retainedMessageIds, "retainedMessageIds", ctx())
    const omitted = assertStableStringIdArray(record.omittedMessageIds, "omittedMessageIds", ctx())
    const marginal = assertStableStringIdArray(
        record.marginallyNewlyOmittedMessageIds,
        "marginallyNewlyOmittedMessageIds",
        ctx(),
    )

    // Partition check (CJ-4.1 equivalent): selected = removable ⊎ retained, exhaustively.
    for (const messageId of removable) {
        if (retained.has(messageId)) {
            throw new OutputAuthorityCandidateError(
                `message ${messageId} is both removable and retained`,
                ctx(),
            )
        }
        if (!selected.has(messageId)) {
            throw new OutputAuthorityCandidateError(`removable message ${messageId} is not selected`, ctx())
        }
    }
    for (const messageId of retained) {
        if (!selected.has(messageId)) {
            throw new OutputAuthorityCandidateError(`retained message ${messageId} is not selected`, ctx())
        }
    }
    if (removable.size + retained.size !== selected.size) {
        throw new OutputAuthorityCandidateError(
            "selected messages are not exhaustively partitioned into removable and retained",
            ctx(),
        )
    }

    // Local omission consistency (no journal/byBlockId context needed): every direct removal
    // is omitted, a retained parent is never omitted, and the marginal subset stays inside it.
    for (const messageId of removable) {
        if (!omitted.has(messageId)) {
            throw new OutputAuthorityCandidateError(
                `removable message ${messageId} is missing from omittedMessageIds`,
                ctx(),
            )
        }
    }
    for (const messageId of retained) {
        if (omitted.has(messageId)) {
            throw new OutputAuthorityCandidateError(`retained parent ${messageId} is also omitted`, ctx())
        }
    }
    for (const messageId of marginal) {
        if (!omitted.has(messageId)) {
            throw new OutputAuthorityCandidateError(
                `marginally omits ${messageId}, which this record does not omit`,
                ctx(),
            )
        }
    }

    // outputEffects: no duplicate callId across the whole array (any disposition), and every
    // entry's disposition/parent consistency.
    const effectCallIds = new Set<string>()
    for (const effect of record.outputEffects) {
        assertIsRecordLike(effect, "an outputEffects entry", ctx())
        if (typeof effect.callId !== "string" || typeof effect.parentMessageId !== "string") {
            throw new OutputAuthorityCandidateError(
                "an outputEffects entry has a non-string callId or parentMessageId",
                ctx(),
            )
        }
        const callId = effect.callId
        const parentMessageId = effect.parentMessageId
        // Read the discriminant into an EXPLICITLY `unknown`-typed local before comparing.
        // `CompressOutputEffect.disposition` is a closed two-literal union, so TypeScript can
        // (and does) prove a THIRD-value check against the narrowed property access itself
        // unreachable and collapse the branch to `never` — which is exactly the malformed-input
        // case this runtime guard exists to catch. Comparing through `rawDisposition: unknown`
        // keeps the check live regardless of what the type system believes the value must be.
        const rawDisposition: unknown = effect.disposition
        if (rawDisposition !== "subsumed-by-parent-removal" && rawDisposition !== "surviving-revision") {
            throw new OutputAuthorityCandidateError(
                `output ${callId} has an unrecognized disposition ${JSON.stringify(rawDisposition)}`,
                ctx(),
            )
        }
        if (effectCallIds.has(callId)) {
            throw new OutputAuthorityCandidateError(`outputEffects contains duplicate callId ${callId}`, ctx())
        }
        effectCallIds.add(callId)

        if (effect.disposition === "subsumed-by-parent-removal") {
            if (!removable.has(parentMessageId)) {
                throw new OutputAuthorityCandidateError(
                    `output ${callId} is subsumed-by-parent-removal but its parent ` +
                        `${parentMessageId} is not a removable message`,
                    ctx(),
                )
            }
            continue
        }

        // Reaching here means `rawDisposition` was already proven to be exactly
        // "surviving-revision" above (the only other option was just excluded), so this is
        // ordinary discriminated-union narrowing on the ALREADY-VALIDATED `effect.disposition`
        // — not a second runtime guard — and safely exposes `effect.parentBases` below.
        //
        // surviving-revision — Rev3 requires the parent be NON-OMITTED, which is broader than
        // "not directly removable": an inherited omission (from a consumed block) also
        // suppresses the parent even though it never appears in `removableMessageIds`. The
        // stricter, more specific direct-removal error is checked and reported first, since it
        // names the more common cause; the broader omission check catches the inherited case
        // the direct-removal check cannot see.
        if (removable.has(parentMessageId)) {
            throw new OutputAuthorityCandidateError(
                `output ${callId} is surviving-revision but its parent ` +
                    `${parentMessageId} is a directly removable (removed) message`,
                ctx(),
            )
        }
        if (omitted.has(parentMessageId)) {
            throw new OutputAuthorityCandidateError(
                `output ${callId} is surviving-revision but its parent ${parentMessageId} is ` +
                    `omitted (an inherited omission from a consumed block, not a direct ` +
                    `removal), so it cannot host a surviving revision`,
                ctx(),
            )
        }
        validateParentBasesCanonicalOrder(effect.parentBases, ctx({ callId }))
        const parentBases = effect.parentBases as SurvivingParentBasis[]
        const hasAuthoredRetained = parentBases.includes("authored-retained")
        const parentIsRetained = retained.has(parentMessageId)
        const parentIsSelected = selected.has(parentMessageId)
        if (parentIsRetained) {
            if (!hasAuthoredRetained) {
                throw new OutputAuthorityCandidateError(
                    `output ${callId}'s parent ${parentMessageId} is a selected, ` +
                        `retained parent, so parentBases must include "authored-retained"`,
                    ctx(),
                )
            }
        } else {
            if (hasAuthoredRetained) {
                throw new OutputAuthorityCandidateError(
                    `output ${callId}'s parent ${parentMessageId} is not a ` +
                        `selected, retained parent, so parentBases must not include ` +
                        `"authored-retained"`,
                    ctx(),
                )
            }
            if (parentIsSelected) {
                // Selected but not retained and not removable is impossible given the
                // exhaustive partition proven above; this branch documents that invariant
                // rather than re-deriving it, and only fires if reached via a malformed
                // partial mutation that skipped the partition check above.
                throw new OutputAuthorityCandidateError(
                    `output ${callId}'s parent ${parentMessageId} is selected ` +
                        `but neither removable nor retained, which the partition check above ` +
                        `should already have rejected`,
                    ctx(),
                )
            }
        }
    }

    // preserveEvidence: is a record; reason is exactly "authored-preserve"; every named parent
    // is retained; no duplicate preserveEvidence callId; and no preserved call ID also carries
    // an output effect (Addendum §3.1 item 4 — a preserved call's body remains unchanged, so
    // it is kept out of the effect set entirely).
    const preservedCallIds = new Set<string>()
    for (const evidence of record.preserveEvidence) {
        assertIsRecordLike(evidence, "a preserveEvidence entry", ctx())
        if (typeof evidence.callId !== "string" || typeof evidence.parentMessageId !== "string") {
            throw new OutputAuthorityCandidateError(
                "a preserveEvidence entry has a non-string callId or parentMessageId",
                ctx(),
            )
        }
        // Same rationale as `rawDisposition` above: `reason` is typed as the single literal
        // `"authored-preserve"`, so comparing the narrowed property directly would let
        // TypeScript prove the mismatch branch unreachable. `rawReason: unknown` keeps this
        // runtime guard live against a decoder value the static type does not actually bind.
        const rawReason: unknown = evidence.reason
        if (rawReason !== "authored-preserve") {
            throw new OutputAuthorityCandidateError(
                `preserveEvidence entry for ${evidence.callId} has reason ` +
                    `${JSON.stringify(rawReason)}, not "authored-preserve"`,
                ctx(),
            )
        }
        const callId = evidence.callId
        const parentMessageId = evidence.parentMessageId
        if (!retained.has(parentMessageId)) {
            throw new OutputAuthorityCandidateError(
                `preserve evidence names ${parentMessageId}, which is not retained`,
                ctx(),
            )
        }
        if (preservedCallIds.has(callId)) {
            throw new OutputAuthorityCandidateError(
                `preserveEvidence contains duplicate callId ${callId}`,
                ctx(),
            )
        }
        preservedCallIds.add(callId)
    }
    for (const callId of preservedCallIds) {
        if (effectCallIds.has(callId)) {
            throw new OutputAuthorityCandidateError(
                `preserved call ${callId} also appears in outputEffects; a preserved call's ` +
                    `body must remain unchanged and outside the compress-owned effect set`,
                ctx(),
            )
        }
    }

    // Optional raw-index corroboration (opt-in, stricter than live replay's attrition
    // tolerance — see the function doc comment).
    if (raw) {
        for (const effect of record.outputEffects as Array<{ callId: string; parentMessageId: string }>) {
            const located = raw.toolsByCallId.get(effect.callId)
            if (!located) {
                throw new OutputAuthorityCandidateError(
                    `output ${effect.callId} does not resolve against the supplied raw index`,
                    ctx(),
                )
            }
            if (located.parentMessageId !== effect.parentMessageId) {
                throw new OutputAuthorityCandidateError(
                    `output ${effect.callId}'s recorded parent ${effect.parentMessageId} does ` +
                        `not match its raw parent ${located.parentMessageId}`,
                    ctx(),
                )
            }
        }
        for (const evidence of record.preserveEvidence as Array<{ callId: string; parentMessageId: string }>) {
            const located = raw.toolsByCallId.get(evidence.callId)
            if (!located) {
                throw new OutputAuthorityCandidateError(
                    `preserved call ${evidence.callId} does not resolve against the supplied raw index`,
                    ctx(),
                )
            }
            if (located.parentMessageId !== evidence.parentMessageId) {
                throw new OutputAuthorityCandidateError(
                    `preserved call ${evidence.callId}'s recorded parent ` +
                        `${evidence.parentMessageId} does not match its raw parent ` +
                        `${located.parentMessageId}`,
                    ctx(),
                )
            }
        }
    }
}

function isMigrationBarrierRevision(
    revision: ToolRevision | MigrationBarrierRevision,
): revision is MigrationBarrierRevision {
    return (revision as MigrationBarrierRevision).source === "migration-barrier"
}

/**
 * Addendum §3.11 — validates one candidate `ToolRevisionStream`'s `renderFrom`/barrier shape:
 * a non-migrated stream has no barrier and `renderFrom === 0`; a migrated stream has exactly
 * one `MigrationBarrierRevision`, a safe-integer `renderFrom` strictly inside bounds, that
 * barrier at `revisions[renderFrom]`, and a barrier `commit.kind` restricted to the two
 * migration-only kinds (`legacy-message` / `legacy-unanchored`).
 *
 * A PRESENT stream with zero revisions is itself invalid (§3.11.1: an empty filtered stream is
 * OMITTED from the map entirely, never represented as an empty array — "valid empty is
 * authoritative" per U-T11 is a property of the surrounding per-callID MAP possibly having no
 * entries, not of one entry's own `revisions` array being empty).
 */
export function validateToolRevisionStreamShape(
    stream: ToolRevisionStream,
    context?: Readonly<Record<string, unknown>>,
): void {
    const ctx = context ?? {}
    assertIsArray(stream.revisions, "revisions", ctx)
    if (stream.revisions.length === 0) {
        throw new OutputAuthorityCandidateError(
            "a present per-call stream has zero revisions; an empty filtered stream must be " +
                "omitted from the map entirely (§3.11.1), never represented as an empty array",
            ctx,
        )
    }

    const barrierIndices: number[] = []
    stream.revisions.forEach((revision, index) => {
        if (isMigrationBarrierRevision(revision)) barrierIndices.push(index)
    })

    if (barrierIndices.length > 1) {
        throw new OutputAuthorityCandidateError(
            `stream has ${barrierIndices.length} migration barriers; exactly one is permitted`,
            ctx,
        )
    }

    if (barrierIndices.length === 0) {
        if (stream.renderFrom !== 0) {
            throw new OutputAuthorityCandidateError(
                `non-migrated stream (no barrier) must have renderFrom === 0, got ${String(stream.renderFrom)}`,
                ctx,
            )
        }
        return
    }

    const [barrierIndex] = barrierIndices
    if (!Number.isSafeInteger(stream.renderFrom)) {
        throw new OutputAuthorityCandidateError(
            `renderFrom ${String(stream.renderFrom)} is not a safe integer`,
            ctx,
        )
    }
    if (stream.renderFrom < 0 || stream.renderFrom >= stream.revisions.length) {
        throw new OutputAuthorityCandidateError(
            `renderFrom ${stream.renderFrom} is out of bounds for ${stream.revisions.length} revisions`,
            ctx,
        )
    }
    if (stream.renderFrom !== barrierIndex) {
        throw new OutputAuthorityCandidateError(
            `renderFrom (${stream.renderFrom}) does not point at the migration barrier ` +
                `(found at index ${barrierIndex})`,
            ctx,
        )
    }
    const barrier = stream.revisions[barrierIndex] as MigrationBarrierRevision
    if (barrier.commit.kind !== "legacy-message" && barrier.commit.kind !== "legacy-unanchored") {
        throw new OutputAuthorityCandidateError(
            `migration barrier commit.kind "${(barrier.commit as { kind: string }).kind}" is ` +
                `not one of the two migration-only kinds`,
            ctx,
        )
    }
}

/**
 * Addendum §3.3 / §7 (F-A7, F-A8) — same-commit sibling checks over a PRE-GROUPED array of
 * candidate records already known to share one commit boundary. Grouping records by commit
 * identity is the caller's job, mirroring `compress-journal.ts`'s existing (module-private)
 * `commitIdentityKey` grouping, which this leaf module does not duplicate or import.
 *
 * Rejects:
 *  (a) two siblings claiming the same output `callId` under any disposition (F-A7), and
 *  (b) a direct-removal-vs-surviving-parent intersection (F-A8): one sibling's
 *      `removableMessageIds` and some sibling's `surviving-revision` `parentMessageId`s
 *      sharing a message, checked across the whole group so both record orders are covered.
 */
export function validateNoSiblingOutputEffectCollision(
    siblings: readonly ExactCompressCommitRecordCandidate[],
): void {
    if (siblings.length < 2) return

    const callIdOwner = new Map<string, number>()
    const survivingParentOwner = new Map<string, number>()
    const removedParentOwner = new Map<string, number>()

    for (const record of siblings) {
        for (const effect of record.outputEffects) {
            const owner = callIdOwner.get(effect.callId)
            if (owner !== undefined) {
                throw new OutputAuthorityCandidateError(
                    `output ${effect.callId} is claimed by sibling records b${owner} and ` +
                        `b${record.createdBlockId} under the same commit`,
                    { callId: effect.callId },
                )
            }
            callIdOwner.set(effect.callId, record.createdBlockId)
            if (effect.disposition === "surviving-revision") {
                survivingParentOwner.set(effect.parentMessageId, record.createdBlockId)
            }
        }
        for (const messageId of record.removableMessageIds) {
            removedParentOwner.set(messageId, record.createdBlockId)
        }
    }

    for (const [messageId, removedBy] of removedParentOwner) {
        const survivingBy = survivingParentOwner.get(messageId)
        if (survivingBy !== undefined) {
            throw new OutputAuthorityCandidateError(
                `message ${messageId} is directly removed by sibling record b${removedBy} and ` +
                    `hosts a surviving-revision output effect in sibling record b${survivingBy} ` +
                    `under the same commit`,
                { messageId },
            )
        }
    }
}

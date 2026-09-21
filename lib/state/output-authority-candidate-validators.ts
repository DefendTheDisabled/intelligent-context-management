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
    CommitBoundary,
    ExactCompressCommitRecordCandidate,
    MigrationBarrierRevision,
    RawMessageIndex,
    SurvivingParentBasis,
    ToolRepresentation,
    ToolRevision,
    ToolRevisionStream,
} from "./types"

/**
 * CP-ctx-058 L10g — the agent-facing sentence for a commit-stage candidate refusal.
 *
 * Single-homed as a function so it has ONE definition to anchor and one place to change, the
 * shape `certifiedClosureAgentText` already established for the sibling refusal next door.
 *
 * Composed under the recipient-action standard: a model-visible string earns its place only if
 * the reader can act differently because of it. Each clause is here on that test —
 *
 *   - WHICH class of operation failed, so the agent knows what to clear;
 *   - that NOTHING was applied and the queue is RETAINED, which the raw diagnostic never said
 *     and without which an agent cannot tell whether its planned work survived;
 *   - the ONE move that exists, in the agent's own grammar (`icm-cmd queue-clear compress` is
 *     the exact accepted form — `lib/commands/queue-clear.ts:46`).
 *
 * Deliberately absent: the callId, the parent, the guard, the disposition vocabulary. After L10g
 * the reachable causes of this refusal are internal invariants the agent did not create and
 * cannot repair by re-ranging, so naming them would spend the agent's attention on a move that
 * cannot succeed — the same defect L10f removed in the other direction.
 */
export function candidateCommitRefusalAgentText(): string {
    return (
        "ICM could not commit one compress in this batch; nothing was applied and your queue " +
        "is retained. Clear the compress operations with `icm-cmd queue-clear compress`, then " +
        "re-stage."
    )
}

/**
 * Raised by every validator in this module on a structurally invalid candidate shape.
 *
 * CP-ctx-058 L10g — OPTIONALLY carries the L10e `detail`/`message` split. Pass `agentMessage`
 * and the composed diagnostic moves to `detail`, where `execute.ts:371-377` picks it up
 * STRUCTURALLY for the operator log while the agent receives the plain instruction instead.
 * Omit it — as all but one of this class's throws do — and the error behaves exactly as before,
 * with no `detail` and the diagnostic as its message.
 *
 * WHY OPT-IN RATHER THAN CLASS-WIDE. The repair-home assessment's blast-radius table proposed
 * the split at the constructor for every throw. Census refused that: this class is raised from
 * 106 sites across six modules, including `output-authority-migration-candidate.ts` (load and
 * restore) and `output-authority-fork-candidate.ts` (fork projection). Those are not commit-stage
 * failures — there is no batch, no staged queue, and no compress to clear — so giving them
 * "clear the compress operations" would offer a move the product would reject, which is exactly
 * the failure L10f's item 3 removed. The capability lives on the class so a later commit-stage
 * guard adopting the split needs one argument and no boundary edit; the POLICY stays per-throw.
 */
export class OutputAuthorityCandidateError extends Error {
    readonly detail?: string
    constructor(
        message: string,
        readonly context?: Readonly<Record<string, unknown>>,
        agentMessage?: string,
    ) {
        const diagnostic = context ? `${message} ${JSON.stringify(context)}` : message
        super(agentMessage ?? diagnostic)
        if (agentMessage !== undefined) this.detail = diagnostic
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
 * @param rawMode Historical bind/load/fork graph validation tolerates absent raw occurrences
 *   after cleanup (CJ-7); any resolvable mismatch or noncanonical surviving order still fails.
 *   Construction remains strict by default. Neither mode reconstructs historical hold policy.
 */
export function validateExactCompressCommitRecordCandidateTopology(
    record: ExactCompressCommitRecordCandidate,
    raw?: RawMessageIndex,
    rawMode: "construction" | "historical" = "construction",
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
            // CP-ctx-058 L10g — THE ONE THROW IN THIS CLASS THAT TAKES THE AGENT SPLIT, because
            // it is the one an agent was actually reaching. The producer no longer emits this
            // effect (`bind.ts`, after the inherited-omission union completes), so this guard is
            // now an internal invariant protecting journal integrity: if it fires, the agent did
            // not cause it and cannot fix it by re-ranging. The diagnosis goes to the operator,
            // who can act on it; the agent gets the move that exists.
            throw new OutputAuthorityCandidateError(
                `output ${callId} is surviving-revision but its parent ${parentMessageId} is ` +
                    `omitted (an inherited omission from a consumed block, not a direct ` +
                    `removal), so it cannot host a surviving revision`,
                ctx(),
                candidateCommitRefusalAgentText(),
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
        if (raw.duplicateToolCallIds.size || raw.duplicateMessageIds.size) {
            throw new OutputAuthorityCandidateError("ambiguous raw call or message identity", ctx())
        }
        const rawMessageRank = raw.messageIndexById
        const rawToolRank = raw.toolRankByCallId
        const assertRawMessageOrder = (fieldName: string, ids: readonly string[]): void => {
            let previous = -1
            for (const messageId of ids) {
                const rank = rawMessageRank.get(messageId)
                if (rank === undefined && rawMode === "historical") continue
                if (rank === undefined) {
                    throw new OutputAuthorityCandidateError(
                        `${fieldName} contains message ${messageId}, which is absent from the supplied raw index`,
                        ctx(),
                    )
                }
                if (rank <= previous) {
                    throw new OutputAuthorityCandidateError(
                        `${fieldName} is not in canonical raw-message order at ${messageId}`,
                        ctx(),
                    )
                }
                previous = rank
            }
        }
        assertRawMessageOrder("selectedSourceMessageIds", record.selectedSourceMessageIds)
        assertRawMessageOrder("removableMessageIds", record.removableMessageIds)
        assertRawMessageOrder("retainedMessageIds", record.retainedMessageIds)

        const assertRawToolOrder = (
            fieldName: string,
            entries: readonly { callId: string }[],
        ): void => {
            let previous = -1
            for (const entry of entries) {
                const rank = rawToolRank.get(entry.callId)
                if (rank === undefined && rawMode === "historical") continue
                if (rank === undefined) {
                    throw new OutputAuthorityCandidateError(
                        `${fieldName} contains call ${entry.callId}, which is absent from the supplied raw index`,
                        ctx(),
                    )
                }
                if (rank <= previous) {
                    throw new OutputAuthorityCandidateError(
                        `${fieldName} is not in canonical raw-tool order at ${entry.callId}`,
                        ctx(),
                    )
                }
                previous = rank
            }
        }

        for (const effect of record.outputEffects as Array<{ callId: string; parentMessageId: string }>) {
            const located = raw.toolsByCallId.get(effect.callId)
            if (!located && rawMode === "historical") continue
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
            if (!located && rawMode === "historical") continue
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
        assertRawToolOrder("outputEffects", record.outputEffects)
        assertRawToolOrder("preserveEvidence", record.preserveEvidence)
    }
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4A self-audit correction (2026-09-04) — validates one
 * `ToolRepresentation` exactly: `prune` (no further fields required), `extract-distill` (`text`
 * a string), and every `legacy-opaque` form — `edit`/`write` (`text` a string) or `question`
 * (`text` a string, `questionInput` exactly `"raw"` or `"scrubbed"`). Shared by both barrier and
 * non-barrier revision validation below, since `MigrationBarrierRepresentation` is exactly
 * `ToolRepresentation | {kind:"raw-baseline"}` — the barrier caller handles the `raw-baseline`
 * arm itself and falls through to this function for everything else.
 */
function assertValidToolRepresentation(
    value: unknown,
    context: Readonly<Record<string, unknown>>,
): asserts value is ToolRepresentation {
    assertIsRecordLike(value, "representation", context)
    // Read through an explicitly `unknown`-typed local before comparing — same rationale as
    // `rawDisposition`/`rawReason` above: a closed literal-typed field would otherwise let
    // TypeScript prove a mismatch branch unreachable and collapse this runtime guard away.
    const kind: unknown = value.kind
    if (kind === "prune") return
    if (kind === "extract-distill") {
        if (typeof value.text !== "string") {
            throw new OutputAuthorityCandidateError("extract-distill representation has a non-string text", context)
        }
        return
    }
    if (kind === "legacy-opaque") {
        if (typeof value.text !== "string") {
            throw new OutputAuthorityCandidateError("legacy-opaque representation has a non-string text", context)
        }
        const form: unknown = value.form
        if (form === "edit" || form === "write") return
        if (form === "question") {
            const questionInput: unknown = value.questionInput
            if (questionInput !== "raw" && questionInput !== "scrubbed") {
                throw new OutputAuthorityCandidateError(
                    `legacy-opaque question representation has an invalid questionInput ${JSON.stringify(questionInput)}`,
                    context,
                )
            }
            return
        }
        throw new OutputAuthorityCandidateError(`legacy-opaque representation has an invalid form ${JSON.stringify(form)}`, context)
    }
    throw new OutputAuthorityCandidateError(`representation has an unrecognized kind ${JSON.stringify(kind)}`, context)
}

/** `MigrationBarrierRepresentation = ToolRepresentation | {kind:"raw-baseline"}` — the
 *  migration-only arm has no further fields; everything else defers to the shared validator. */
function assertValidMigrationBarrierRepresentation(
    value: unknown,
    context: Readonly<Record<string, unknown>>,
): void {
    assertIsRecordLike(value, "representation", context)
    const kind: unknown = value.kind
    if (kind === "raw-baseline") return
    assertValidToolRepresentation(value, context)
}

/**
 * Validates the FULL `CommitBoundary` union structurally (every field's required type per its
 * `kind`), for NON-BARRIER revisions. `messageId`/`partId`/etc. are read via plain property
 * access — task instruction 3's own-property requirement is scoped to the stream's own fields
 * and the barrier's `messageId` specifically (see `assertValidMigrationBarrierCommit`), not to
 * every nested field of every commit-boundary variant.
 */
function assertValidCommitBoundary(value: unknown, context: Readonly<Record<string, unknown>>): asserts value is CommitBoundary {
    assertIsRecordLike(value, "commit", context)
    const kind: unknown = value.kind
    if (kind === "tool-call") {
        if (typeof value.messageId !== "string" || typeof value.partId !== "string" || typeof value.callId !== "string") {
            throw new OutputAuthorityCandidateError("tool-call commit boundary has a non-string messageId/partId/callId", context)
        }
        return
    }
    if (kind === "request-tail") {
        if (
            typeof value.messageId !== "string" ||
            typeof value.messageCreatedAt !== "number" ||
            typeof value.tailPartId !== "string" ||
            typeof value.tailPartIndex !== "number" ||
            typeof value.orderedPartIdsFingerprint !== "string"
        ) {
            throw new OutputAuthorityCandidateError("request-tail commit boundary has a malformed field", context)
        }
        return
    }
    if (kind === "after-part") {
        if (typeof value.messageId !== "string" || typeof value.partId !== "string") {
            throw new OutputAuthorityCandidateError("after-part commit boundary has a non-string messageId/partId", context)
        }
        return
    }
    if (kind === "legacy-message") {
        if (typeof value.messageId !== "string" || value.messageId.length === 0) {
            throw new OutputAuthorityCandidateError("legacy-message commit boundary has an empty/non-string messageId", context)
        }
        return
    }
    if (kind === "legacy-unanchored") return
    throw new OutputAuthorityCandidateError(`commit boundary has an unrecognized kind ${JSON.stringify(kind)}`, context)
}

/**
 * `MigrationBarrierRevision.commit: Extract<CommitBoundary, {kind:"legacy-message"|
 * "legacy-unanchored"}>` — the ONLY two kinds a barrier's commit may carry, and (task
 * instruction 3) a `legacy-message` barrier's `messageId` must be a genuine OWN property, not
 * merely reachable via the prototype chain, and non-empty.
 */
function assertValidMigrationBarrierCommit(value: unknown, context: Readonly<Record<string, unknown>>): void {
    assertIsRecordLike(value, "commit", context)
    const kind: unknown = value.kind
    if (kind === "legacy-unanchored") return
    if (kind === "legacy-message") {
        if (!Object.prototype.hasOwnProperty.call(value, "messageId")) {
            throw new OutputAuthorityCandidateError("legacy-message barrier commit is missing an own messageId", context)
        }
        const messageId: unknown = value.messageId
        if (typeof messageId !== "string" || messageId.length === 0) {
            throw new OutputAuthorityCandidateError("legacy-message barrier commit has an empty/non-string messageId", context)
        }
        return
    }
    throw new OutputAuthorityCandidateError(
        `migration barrier commit.kind ${JSON.stringify(kind)} is not one of the two migration-only kinds`,
        context,
    )
}

/**
 * Addendum §3.11 — validates one candidate `ToolRevisionStream`'s revisions and barrier/
 * `renderFrom` shape, fully fail-closed (CP-ctx-054 Addendum 1 Rev3, Lane 4A self-audit
 * correction, 2026-09-04):
 *
 *  - `stream` itself, and its `revisions`/`renderFrom` fields, must be genuine OWN properties —
 *    a prototype-inherited `revisions` or `renderFrom` never satisfies this schema (task
 *    instruction 3).
 *  - EVERY entry in `revisions` is confirmed to be a plain record BEFORE any property is read
 *    from it, so a malformed `null`/primitive entry fails with a clean
 *    `OutputAuthorityCandidateError` rather than an untyped `TypeError` from
 *    `(revision as MigrationBarrierRevision).source` on `null`.
 *  - The barrier discriminant (`source === "migration-barrier"`, exact match) is read from an
 *    OWN property only — an inherited `source` does not make an ordinary `ToolRevision`
 *    masquerade as a barrier (or vice differently: it is then validated as an ordinary
 *    revision, which requires the FULL `CommitBoundary` union rather than the barrier's
 *    restricted two kinds, so an inherited fake marker cannot relax validation either).
 *  - A migration barrier's `representation` must be a valid `MigrationBarrierRepresentation`
 *    (`raw-baseline`, or a structurally exact `ToolRepresentation` — every `prune`/
 *    `extract-distill`/`legacy-opaque` form validated precisely) and its `commit` must be
 *    `legacy-unanchored` or `legacy-message` with a genuine own, non-empty `messageId`.
 *  - A non-barrier revision's `representation` must be a structurally exact `ToolRepresentation`
 *    and its `commit` a structurally valid member of the FULL `CommitBoundary` union.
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
    assertIsRecordLike(stream, "stream", ctx)
    if (!Object.prototype.hasOwnProperty.call(stream, "revisions")) {
        throw new OutputAuthorityCandidateError("stream is missing an own revisions field", ctx)
    }
    if (!Object.prototype.hasOwnProperty.call(stream, "renderFrom")) {
        throw new OutputAuthorityCandidateError("stream is missing an own renderFrom field", ctx)
    }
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
        const entryCtx = { ...ctx, revisionIndex: index }
        assertIsRecordLike(revision, `revisions[${index}]`, entryCtx)
        const source: unknown = Object.prototype.hasOwnProperty.call(revision, "source") ? revision.source : undefined
        if (source === "migration-barrier") {
            barrierIndices.push(index)
            assertValidMigrationBarrierRepresentation(revision.representation, entryCtx)
            assertValidMigrationBarrierCommit(revision.commit, entryCtx)
        } else {
            assertValidToolRepresentation(revision.representation, entryCtx)
            assertValidCommitBoundary(revision.commit, entryCtx)
        }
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
    // The barrier's own representation/commit shape was already fully validated inside the
    // `forEach` above (both branches of the `source` discriminant validate unconditionally),
    // so no further re-validation is needed here — this block only locates and bounds-checks
    // the floor itself.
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

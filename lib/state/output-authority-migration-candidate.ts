/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4A (2026-09-04) — pure output-authority migration/decoder/
 * barrier candidate engine. INERT: nothing here is called by any live producer, consumer,
 * loader, saver, or restore path. It exists so a later, separately authorized lane (§9.3
 * Lane 6, the indivisible authority cutover) has correct, already-tested migration logic ready
 * to wire in — never called by `state.ts`'s `restoreFromPersistence`, `migration.ts`'s
 * `migratePersistedStateToV4`/`PERSISTED_VERSION` machinery, or `persistence.ts`'s save/load
 * path, all of which remain byte-for-byte unchanged by this file.
 *
 * CORRECTED 2026-09-04 (integration review against Addendum §3.11, lines 2577-2586): latent
 * classification is computed for EVERY resolvable call regardless of its CURRENT visibility
 * (native compaction, overflow withholding, or ICM's own compress omission) — "computes the old
 * latent flat body disposition over raw, then applies compression/bodyless visibility
 * SEPARATELY." This module therefore never gates barrier construction on withholding or
 * compaction; the SEPARATE, EXISTING materializer (`../messages/active-representation.ts`'s
 * `materializeActiveOutput`) remains the higher-priority layer that checks compression,
 * withholding, and native compaction BEFORE it ever reads the journal this migration writes
 * into — see that function's own AM-5 precedence doc comment, and this module's test suite,
 * which invokes it directly as ground-truth proof rather than asserting the claim alone.
 * Unresolved calls retain all validated old history and flat bytes in inactive quarantine.
 * The decoder uses own-property field access
 * throughout (a prototype-inherited `manage`/`toolIds`/`origins`/`revisions`/
 * `extractDistillReplacements`/`overflowWithheldCallIds`/`outputRepresentationAuthority` can
 * never masquerade as a genuine persisted or candidate field).
 *
 * SCOPE (Addendum §3.11/§3.11.1; this session's authorized CP054-only pre-cutover boundary):
 * decode the current v6 output-authority inputs fail-closed; build a candidate
 * `OutputRepresentationState` per call, preserving both the latent flat disposition and any
 * dormant pre-cutover history behind an explicit migration-barrier floor; validate the whole
 * candidate. EXPLICITLY EXCLUDED from this lane (see this module's own report, not restated
 * here): the §3.11.1 fork source-survivor-rank remap — a fork-time operation over an EXISTING
 * candidate/live journal, not a migration-from-legacy-state operation — and CB-3/sweep graded-
 * revision producers, both left for Lane 4B; and the renderer/consumer cutover of Lane 5/6.
 *
 * A LEAF-ISH MODULE FOR PRODUCTION CODE: imports types from `./types`; the whole-state stream
 * validator from `./output-authority-candidate-validators` (Lane 2, reused rather than
 * duplicated); and two functions newly exported from `./migration` for the SAME reason —
 * `classifyLegacyRepresentation` (the single source of truth for "what does the flat
 * five-mutator classification currently compute for one terminal-status call", reused so this
 * migration can never silently drift from the executable mutators in
 * `../messages/apply-management.ts`) and `validateRevisionJournalShape` (the existing
 * fail-closed decoder for one per-call `ToolRevision[]` array, reused for the SAME "old history"
 * input this migration must carry forward unmutated). Raw identity comes from the shared
 * `buildRawMessageIndex`, including duplicate-call/message evidence. The TEST suite imports
 * `../messages/active-representation.ts`'s real materializer, read-only, to prove the
 * visibility-precedence claim above against ground truth.
 */
import type {
    ManageOrigin,
    ManageOriginSource,
    MigrationBarrierRepresentation,
    MigrationBarrierRevision,
    OutputRepresentationState,
    ToolRepresentation,
    ToolRevisionJournal,
    ToolRevision,
    ToolRevisionStream,
    ToolRevisionStreamJournal,
    UnresolvedLegacyOutputBaseline,
    WithParts,
} from "./types"
import { classifyLegacyRepresentation, validateRevisionJournalShape } from "./migration"
import { buildRawMessageIndex } from "../messages/active-representation"
import { OutputAuthorityCandidateError, validateToolRevisionStreamShape } from "./output-authority-candidate-validators"

const KNOWN_MANAGE_ORIGIN_SOURCES = new Set<ManageOriginSource>(["prune", "extract-distill", "sweep"])

/**
 * Arrays are EXCLUDED deliberately, matching `migration.ts#isPlainRecord`'s own rationale:
 * `typeof [] === "object"` and `[] !== null`, so the naive two-clause guard admits an array as a
 * record and an adversarial/malformed JSON value could otherwise reach a `for...in`/property walk
 * as if it were the expected shape.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0
}

/**
 * Own-property-only field read (task instruction 3: own-property fail-closed validation). Never
 * returns a prototype-inherited value: if `key` is present only via `obj`'s prototype chain
 * (e.g. an adversarial or accidental `Object.create({toolIds: [...]})`), this returns
 * `undefined` — the SAME result as `key` being genuinely absent — so a caller's existing
 * `?? default` fallback treats "inherited" and "absent" identically rather than letting an
 * inherited value masquerade as a real persisted JSON field. Plain `Object.entries(...)`
 * enumeration elsewhere in this module (per-origin, per-replacement) already excludes inherited
 * properties by construction (a JS built-in guarantee) and needs no equivalent wrapper.
 */
function ownField(obj: Record<string, unknown>, key: string): unknown {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined
}

// ============================================================================
// Decode — fail-closed, no mutation of the input
// ============================================================================

/** Raised on a malformed persisted-shaped input value (raw SHAPE problems only). */
export class OutputAuthorityMigrationDecodeError extends Error {
    constructor(
        message: string,
        readonly context?: Readonly<Record<string, unknown>>,
    ) {
        super(context ? `${message} ${JSON.stringify(context)}` : message)
        this.name = "OutputAuthorityMigrationDecodeError"
    }
}

/**
 * Raised when a well-FORMED decoded input nonetheless carries a build-time structural problem
 * that is not a raw input SHAPE issue (`OutputAuthorityMigrationDecodeError`'s domain) or a
 * constructed-candidate shape issue (`OutputAuthorityCandidateError`'s domain, Lane 2). Currently
 * raised for exactly one condition: `buildRawToolLocationIndex` finding more than one raw tool
 * part sharing the same callID, per the self-audit correction's fail-closed-on-duplicate-raw-
 * CallID requirement (see `buildOutputAuthorityMigrationCandidate`'s doc comment).
 */
export class OutputAuthorityMigrationBuildError extends Error {
    constructor(
        message: string,
        readonly context?: Readonly<Record<string, unknown>>,
    ) {
        super(context ? `${message} ${JSON.stringify(context)}` : message)
        this.name = "OutputAuthorityMigrationBuildError"
    }
}

export interface DecodedLegacyOutputAuthorityInput {
    readonly toolIds: ReadonlySet<string>
    readonly origins: ReadonlyMap<string, ManageOrigin>
    readonly extractDistillReplacements: ReadonlyMap<string, string>
    readonly revisions: ToolRevisionJournal
    /**
     * Decoded but, per the 2026-09-04 correction, NEVER used to gate stream/barrier
     * construction — Addendum §3.11 requires latent disposition to be computed regardless of
     * current withholding, and the separate `materializeActiveOutput` layer already enforces
     * bodylessness ahead of any journal read (see this module's file header). Retained only
     * because it is useful for one count-only diagnostic
     * (`OutputAuthorityMigrationSummary.overflowWithheldWithLatentBarrierCount`) that proves
     * that property operationally.
     */
    readonly overflowWithheldCallIds: ReadonlySet<string>
}

function decodeManageOrigins(value: unknown): Map<string, ManageOrigin> {
    if (!isPlainRecord(value)) {
        throw new OutputAuthorityMigrationDecodeError("manage.origins is not an object")
    }
    const origins = new Map<string, ManageOrigin>()
    for (const [callId, entry] of Object.entries(value)) {
        if (!isPlainRecord(entry)) {
            throw new OutputAuthorityMigrationDecodeError(`manage.origins[${callId}] is not an object`, { callId })
        }
        const source = entry.source
        if (typeof source !== "string" || !KNOWN_MANAGE_ORIGIN_SOURCES.has(source as ManageOriginSource)) {
            throw new OutputAuthorityMigrationDecodeError(
                `manage.origins[${callId}] has an unknown source ${JSON.stringify(source)}`,
                { callId },
            )
        }
        if (!isNonEmptyString(entry.originMessageId)) {
            throw new OutputAuthorityMigrationDecodeError(`manage.origins[${callId}] has no originMessageId`, {
                callId,
            })
        }
        origins.set(callId, { source: source as ManageOriginSource, originMessageId: entry.originMessageId })
    }
    return origins
}

function decodeExtractDistillReplacements(value: unknown): Map<string, string> {
    if (!isPlainRecord(value)) {
        throw new OutputAuthorityMigrationDecodeError("extractDistillReplacements is not an object")
    }
    const replacements = new Map<string, string>()
    for (const [callId, text] of Object.entries(value)) {
        if (typeof text !== "string") {
            throw new OutputAuthorityMigrationDecodeError(`extractDistillReplacements[${callId}] is not a string`, {
                callId,
            })
        }
        replacements.set(callId, text)
    }
    return replacements
}

/**
 * Decodes the current v6 output-authority inputs fail-closed from an `unknown`, persisted-shaped
 * value — matching `PersistedManage`/`PersistedSessionState`'s on-disk shape (`persistence.ts`),
 * the SAME shape `tests/output-authority-fixtures.ts#makePreCutoverOutputSidecar` constructs.
 * Never mutates `value`; every returned collection is freshly constructed.
 *
 * OWN-PROPERTY FAIL-CLOSED (task instruction 3): every field this function reads from `value`
 * (and from `value.manage`) goes through `ownField`, so a prototype-inherited `manage`,
 * `toolIds`, `origins`, `revisions`, `extractDistillReplacements`, or `overflowWithheldCallIds`
 * is treated as absent — never accepted as if it were a genuine persisted field. This does not
 * reject unrelated legacy fields a real sidecar legitimately carries alongside these (e.g.
 * `compressJournal`, `stats`); it only refuses to let inheritance masquerade as the SPECIFIC
 * fields this decoder reads.
 *
 * SECOND-PASS MARKER DETECTION (pure decoder signal only): an input that already carries
 * `outputRepresentationAuthority` as an OWN property is refused outright rather than
 * reinterpreted as legacy input — remigrating an already-migrated value would double-apply
 * barrier construction. This is a decode-time check only; it does not read or write any live
 * session's actual marker.
 *
 * REUSE, NOT DUPLICATION: `manage.revisions`' per-call `ToolRevision[]` shape is decoded via the
 * EXISTING, exported `validateRevisionJournalShape` (`./migration`) — the same fail-closed
 * validator the live v6 restore path already runs — rather than a second hand-written parser
 * that could silently diverge from it.
 */
export function decodeLegacyOutputAuthorityInput(value: unknown): DecodedLegacyOutputAuthorityInput {
    if (!isPlainRecord(value)) {
        throw new OutputAuthorityMigrationDecodeError("legacy output-authority input is not an object")
    }
    if (Object.prototype.hasOwnProperty.call(value, "outputRepresentationAuthority")) {
        throw new OutputAuthorityMigrationDecodeError(
            `input already carries outputRepresentationAuthority ${JSON.stringify(
                value.outputRepresentationAuthority,
            )}; refusing to treat already-migrated state as legacy migration input`,
        )
    }

    const manage = ownField(value, "manage")
    if (manage !== undefined && !isPlainRecord(manage)) {
        throw new OutputAuthorityMigrationDecodeError("manage is not an object")
    }
    const manageRecord = (manage ?? {}) as Record<string, unknown>

    const rawToolIds = ownField(manageRecord, "toolIds") ?? []
    if (!isStringArray(rawToolIds)) {
        throw new OutputAuthorityMigrationDecodeError("manage.toolIds is not a string array")
    }

    const origins = decodeManageOrigins(ownField(manageRecord, "origins") ?? {})
    const extractDistillReplacements = decodeExtractDistillReplacements(
        ownField(value, "extractDistillReplacements") ?? {},
    )

    let revisions: ToolRevisionJournal
    try {
        revisions = validateRevisionJournalShape(ownField(manageRecord, "revisions") ?? {})
    } catch (error) {
        throw new OutputAuthorityMigrationDecodeError(
            `manage.revisions is malformed: ${error instanceof Error ? error.message : String(error)}`,
        )
    }

    const rawOverflowWithheldCallIds = ownField(value, "overflowWithheldCallIds") ?? []
    if (!isStringArray(rawOverflowWithheldCallIds)) {
        throw new OutputAuthorityMigrationDecodeError("overflowWithheldCallIds is not a string array")
    }

    return {
        toolIds: new Set(rawToolIds),
        origins,
        extractDistillReplacements,
        revisions,
        overflowWithheldCallIds: new Set(rawOverflowWithheldCallIds),
    }
}

// ============================================================================
// Build — the pure migration algorithm (Addendum §3.11, this lane's portion of it)
// ============================================================================

interface RawToolLocation {
    readonly tool: string | undefined
    readonly status: unknown
}

interface RawToolLocationIndexResult {
    readonly index: Map<string, RawToolLocation>
    /** CallIDs naming more than one raw tool part — see `buildOutputAuthorityMigrationCandidate`'s
     *  fail-closed-on-duplicate handling. Empty in the ordinary case. */
    readonly duplicateCallIds: ReadonlySet<string>
}

/**
 * Reuse the raw identity index, including tool/status and ambiguity evidence. Unconditional on compaction,
 * withholding, or compression state — this migration classifies whatever raw bytes are
 * locatable, per the "latent form before visibility" correction.
 *
 * CP-ctx-054 Addendum 1 Rev3, Lane 4A self-audit correction (2026-09-04): a callID naming MORE
 * THAN ONE raw tool part is no longer silently resolved "first occurrence wins" — every OpenCode
 * consumer's own invariant is that a callID names exactly one tool part, so more than one is a
 * genuine data-integrity problem this migration cannot safely paper over: continuing with an
 * arbitrarily chosen occurrence risks silently misattributing a management decision (which
 * output was pruned/replaced/marked) to the WRONG raw location. The first-seen location is still
 * recorded in `index` (so a caller inspecting `index` alone sees a plausible value), but every
 * repeat callID is ALSO recorded in `duplicateCallIds`; the caller fails closed on any non-empty
 * result before using `index` for classification.
 */
function buildRawToolLocationIndex(messages: readonly WithParts[]): RawToolLocationIndexResult {
    const raw = buildRawMessageIndex(messages)
    if (raw.duplicateMessageIds.size) {
        throw new OutputAuthorityMigrationBuildError("raw transcript contains ambiguous duplicate message IDs")
    }
    return { index: new Map(raw.toolsByCallId), duplicateCallIds: raw.duplicateToolCallIds }
}

export interface OutputAuthorityMigrationSummary {
    readonly unionCallCount: number
    readonly migratedStreamCount: number
    readonly rawBaselineBarrierCount: number
    readonly representationBarrierCount: number
    readonly legacyMessageCommitCount: number
    readonly legacyUnanchoredCommitCount: number
    readonly skippedUntouchedNonterminalCount: number
    readonly skippedPureRawCount: number
    /** Diagnostic proof that latent computation proceeds despite current withholding (task
     *  instruction: "keep overflow-withheld decode only if it helps a parity/diagnostic proof").
     *  Count of calls that are CURRENTLY in `overflowWithheldCallIds` AND still received a real
     *  migrated stream — this field is populated, but `overflowWithheldCallIds` is never
     *  consulted to suppress that stream's construction. */
    readonly overflowWithheldWithLatentBarrierCount: number
    /** Count only — never addresses (task instruction). Full per-call detail legitimately lives
     *  in the returned candidate's own `unresolvedLegacyOutputBaselines`, whose type carries it. */
    readonly quarantinedCount: number
    /** Count-only conservation diagnostic; quarantined rows are never active managed outputs. */
    readonly quarantinedRevisionRowCount: number
}

export interface OutputAuthorityMigrationResult {
    readonly candidate: OutputRepresentationState
    readonly summary: OutputAuthorityMigrationSummary
}

/**
 * Builds and validates a candidate `OutputRepresentationState` from decoded legacy input plus
 * the raw transcript, per Addendum §3.11. Pure: never mutates `input` or `messages`; always
 * returns a fresh, already-validated candidate, or throws before constructing one.
 *
 * LATENT FORM IS COMPUTED BEFORE VISIBILITY (Addendum §3.11, lines 2577-2586). "For every call
 * ID in the union ... — including outputs in currently compressed raw parents — it computes the
 * old latent flat body disposition over raw, then applies compression/bodyless visibility
 * separately." This function therefore classifies EVERY resolvable call (any call whose raw
 * tool part is locatable in `messages`) using the SAME logic, regardless of whether that call is
 * currently natively-compacted, overflow-withheld, or hidden behind an ICM compress omission.
 * None of those three visibility concerns is consulted anywhere below — `overflowWithheldCallIds`
 * is decoded and consulted ONLY for a count-only diagnostic
 * (`overflowWithheldWithLatentBarrierCount`), never to skip construction, and native compaction /
 * compress omission are not represented in this function's parameters AT ALL. A migration barrier
 * therefore never "grants body reach": the SEPARATE, EXISTING materializer
 * (`../messages/active-representation.ts#materializeActiveOutput`) checks compression,
 * withholding, and native compaction BEFORE it ever reads the journal this migration writes into
 * — its own AM-5 precedence doc comment: "absent → compressed-parent → other external bodyless →
 * nonterminal → legacy opaque → ... → raw terminal" — the journal is consulted only after every
 * bodyless reason has already been ruled out (its code returns early at each check, lines
 * 327-341, never reaching the journal-reading `selectSurvivingRevision` call at line 347). This
 * module's own test suite invokes that real function directly to prove the claim against ground
 * truth, not by assertion alone.
 *
 * THE FIVE-MUTATOR MAPPING, GROUNDED IN EXECUTABLE SOURCE (`apply-management.ts`, read in full
 * for this lane) rather than restated from `migrateOutputRevisions`'s own doc-comment alone:
 *
 *   1. `removeManagedFullTools` — `marked && (tool==="edit"||tool==="write")` → whole part
 *      removed, AT ANY STATUS (no status check in that mutator at all). Reproduced below as the
 *      unconditional `markedEditWriteRemoval` pre-check, evaluated BEFORE the status branch —
 *      the one place this migration's mapping diverges from `classifyLegacyRepresentation`'s own
 *      terminal-status-only signature, because mutator 1 alone has no such restriction.
 *   2. `applyExtractDistillReplacements` — `replacement!==undefined && completed` → output text.
 *   3. `removeManagedToolOutputs` — `marked && completed && no replacement && not
 *      question/edit/write` → stub.
 *   4. `removeManagedToolInputs` — `marked && completed && question` → input.questions scrubbed.
 *   5. `removeManagedToolErrors` — `marked && error` → every string input scrubbed (any tool).
 *
 * Mutators 2-5 all require `completed`/`error` status; `classifyLegacyRepresentation` (imported
 * from `./migration`, reused byte-for-byte) already encodes exactly their combined precedence for
 * that narrowed status domain — see its own doc comment. A NONTERMINAL call not caught by
 * mutator 1 is therefore provably untouched by any of the five mutators this step: its flat
 * classification is `null` (raw).
 *
 * A CALL IS GENUINELY UNRESOLVABLE when no raw tool part names it at all (absent from `messages`
 * entirely — a state distinct from, and stronger than, current visibility, all of which still
 * locate a real part). Addendum step 5: quarantine it, carrying its old mark/replacement/origin
 * bytes and complete validated `manage.revisions` history, inactive. A later raw occurrence
 * never activates this quarantine; only explicit lifecycle retirement/filtering may dispose it.
 *
 * TWO SELF-AUDIT CORRECTIONS (2026-09-04):
 *
 *  - FAIL CLOSED ON DUPLICATE RAW CallIDs. If `buildRawToolLocationIndex` finds any callID
 *    naming more than one raw tool part, this function throws `OutputAuthorityMigrationBuildError`
 *    before processing a single union call — continuing with "first occurrence wins" (the prior
 *    behavior) could silently misattribute a management decision to the wrong raw location. This
 *    is orthogonal to, and checked strictly before, the unresolved-call quarantine rule above: a
 *    callID naming ZERO raw parts is quarantined; a callID naming MORE THAN ONE fails the whole
 *    build.
 *  - DETERMINISTIC CONSTRUCTION. The union of call IDs is processed in sorted (lexicographic)
 *    order, not raw `Set`/`Map` insertion order — insertion order reflects only the legacy
 *    input's own incidental property order, which carries no semantic meaning here, so two
 *    semantically identical legacy states with reversed property order must (and, by this sort,
 *    do) serialize to byte-identical candidate and summary output.
 */
export function buildOutputAuthorityMigrationCandidate(
    input: DecodedLegacyOutputAuthorityInput,
    messages: readonly WithParts[],
): OutputAuthorityMigrationResult {
    const { index: rawIndex, duplicateCallIds } = buildRawToolLocationIndex(messages)
    if (duplicateCallIds.size > 0) {
        const sortedDuplicates = [...duplicateCallIds].sort()
        throw new OutputAuthorityMigrationBuildError(
            `raw transcript contains ${sortedDuplicates.length} callID(s) with more than one ` +
                "tool part, so their raw location is ambiguous and this migration cannot safely " +
                "proceed rather than silently choosing an occurrence",
            { duplicateCallIds: sortedDuplicates },
        )
    }

    const unionCallIds = [
        ...new Set<string>([
            ...Object.keys(input.revisions),
            ...input.toolIds,
            ...input.extractDistillReplacements.keys(),
            ...input.origins.keys(),
        ]),
    ].sort()

    const revisions: ToolRevisionStreamJournal = {}
    const unresolved: UnresolvedLegacyOutputBaseline[] = []

    let rawBaselineBarrierCount = 0
    let representationBarrierCount = 0
    let legacyMessageCommitCount = 0
    let legacyUnanchoredCommitCount = 0
    let skippedUntouchedNonterminalCount = 0
    let skippedPureRawCount = 0
    let overflowWithheldWithLatentBarrierCount = 0
    let quarantinedRevisionRowCount = 0

    for (const callId of unionCallIds) {
        const located = rawIndex.get(callId)
        const oldHistory = input.revisions[callId] ?? []

        if (!located) {
            // Keep complete validated old history outside the active stream domain.
            quarantinedRevisionRowCount += oldHistory.length
            unresolved.push({
                callId,
                marked: input.toolIds.has(callId),
                ...(input.extractDistillReplacements.has(callId) ? { replacement: input.extractDistillReplacements.get(callId)! } : {}),
                ...(input.origins.has(callId) ? { origin: structuredClone(input.origins.get(callId)!) } : {}),
                revisions: structuredClone(oldHistory),
            })
            continue
        }

        // Latent classification proceeds regardless of current visibility — no compaction,
        // withholding, or compression check here. See this function's own doc comment.
        const marked = input.toolIds.has(callId)
        const markedEditWriteRemoval = marked && (located.tool === "edit" || located.tool === "write")
        const status = located.status

        let representation: ToolRepresentation | null
        let untouchedNonterminal = false
        if (markedEditWriteRemoval) {
            representation = { kind: "prune" }
        } else if (status === "completed" || status === "error") {
            representation = classifyLegacyRepresentation({
                tool: located.tool,
                status,
                marked,
                replacement: input.extractDistillReplacements.get(callId),
            })
        } else {
            representation = null
            untouchedNonterminal = true
        }

        if (representation === null && oldHistory.length === 0) {
            if (untouchedNonterminal) skippedUntouchedNonterminalCount++
            else skippedPureRawCount++
            continue
        }

        const origin = input.origins.get(callId)
        const provenOrigin = hasUniqueMatchingLegacyOrigin(located, marked, representation, origin, oldHistory)
        const commit: MigrationBarrierRevision["commit"] = provenOrigin && origin
            ? { kind: "legacy-message", messageId: origin.originMessageId }
            : { kind: "legacy-unanchored" }
        if (provenOrigin) legacyMessageCommitCount++
        else legacyUnanchoredCommitCount++

        const barrierRepresentation: MigrationBarrierRepresentation = representation ?? { kind: "raw-baseline" }
        if (representation === null) rawBaselineBarrierCount++
        else representationBarrierCount++

        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: barrierRepresentation,
            commit,
        }
        const stream: ToolRevisionStream = {
            revisions: [...oldHistory, barrier],
            renderFrom: oldHistory.length,
        }
        revisions[callId] = stream

        if (input.overflowWithheldCallIds.has(callId)) {
            overflowWithheldWithLatentBarrierCount++
        }
    }

    unresolved.sort((a, b) => (a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0))

    const candidate: OutputRepresentationState = {
        outputRepresentationAuthority: "journal",
        revisions,
        unresolvedLegacyOutputBaselines: unresolved,
    }

    validateOutputRepresentationCandidate(candidate)

    return {
        candidate,
        summary: {
            unionCallCount: unionCallIds.length,
            migratedStreamCount: Object.keys(revisions).length,
            rawBaselineBarrierCount,
            representationBarrierCount,
            legacyMessageCommitCount,
            legacyUnanchoredCommitCount,
            skippedUntouchedNonterminalCount,
            skippedPureRawCount,
            overflowWithheldWithLatentBarrierCount,
            quarantinedCount: unresolved.length,
            quarantinedRevisionRowCount,
        },
    }
}

// ============================================================================
// Validate — whole-candidate shape, reusing Lane 2's per-stream validator
// ============================================================================

/**
 * Own-property-REQUIRED field read for candidate validation (task instruction 3), distinct in
 * intent from the decoder's lenient `ownField`: a genuine `OutputRepresentationState` (as this
 * module's own `build` always constructs it, via an object literal) always has
 * `outputRepresentationAuthority`/`revisions`/`unresolvedLegacyOutputBaselines` as real own
 * properties. If one is reachable only via the prototype chain, the candidate is malformed and
 * MUST be rejected outright — not defaulted, the way the decoder treats an absent legacy input
 * field.
 */
function requireOwnProperty(obj: object, key: string, context?: Readonly<Record<string, unknown>>): unknown {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new OutputAuthorityCandidateError(
            `${key} must be an own property, not inherited or absent`,
            context ?? { key },
        )
    }
    return (obj as Record<string, unknown>)[key]
}

/**
 * For an OPTIONAL field (task instruction 2: "if `replacement`/`origin` is present through the
 * prototype, reject"): returns the value when it is a genuine own property (defined or not), or
 * `undefined` when the field is genuinely absent (no own property, AND ordinary property access
 * also finds nothing up the chain). THROWS when the field is reachable only via the prototype
 * chain yet resolves to something other than `undefined` — an inherited value masquerading as a
 * legitimately-absent optional field. This is deliberately STRICTER than the decoder's `ownField`
 * (which treats "inherited" and "absent" identically, appropriate for LENIENT legacy-input
 * decoding): here, on the CANDIDATE side, an inherited optional field is itself evidence of a
 * malformed/adversarial value and must fail closed rather than be silently ignored.
 */
function ownOptionalField(obj: Record<string, unknown>, key: string, context: Readonly<Record<string, unknown>>): unknown {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
        return obj[key]
    }
    if (obj[key] !== undefined) {
        throw new OutputAuthorityCandidateError(`${key} is only prototype-inherited, not own`, context)
    }
    return undefined
}

/**
 * Strict whole-state candidate validator (task instruction 4), built AROUND Lane 2's own
 * `validateToolRevisionStreamShape` (which validates exactly one stream's barrier/floor
 * invariant) rather than re-deriving it: this function adds the MAP-level and CANDIDATE-level
 * checks that function does not attempt — the `outputRepresentationAuthority` marker (required
 * as an OWN property, task instruction 3), the `revisions` map's own shape and key
 * well-formedness, `unresolvedLegacyOutputBaselines`' sorted-unique-by-callId shape and per-entry
 * field validity, and the invariant that no callId appears in both. Throws
 * `OutputAuthorityCandidateError` (Lane 2's own error class) on any violation, so a caller
 * distinguishing "malformed candidate shape" from this module's decode error class needs only
 * one more `instanceof` check alongside Lane 2's existing ones. Called unconditionally at the end
 * of `buildOutputAuthorityMigrationCandidate`, so a caller constructing a candidate any other way
 * (e.g. a future Lane 4B graded-revision producer) can also call it directly.
 */
export function validateOutputRepresentationCandidate(candidate: OutputRepresentationState): void {
    if (!isPlainRecord(candidate)) {
        throw new OutputAuthorityCandidateError("OutputRepresentationState is not an object")
    }
    const marker = requireOwnProperty(candidate, "outputRepresentationAuthority")
    if (marker !== "journal") {
        throw new OutputAuthorityCandidateError(
            `outputRepresentationAuthority is not exactly "journal", got ${JSON.stringify(marker)}`,
        )
    }

    const revisions = requireOwnProperty(candidate, "revisions")
    if (!isPlainRecord(revisions)) {
        throw new OutputAuthorityCandidateError("revisions is not an object")
    }
    const streamCallIds = new Set<string>()
    for (const [callId, stream] of Object.entries(revisions)) {
        if (callId.length === 0) {
            throw new OutputAuthorityCandidateError("revisions contains an empty-string callId key")
        }
        streamCallIds.add(callId)
        if (!isPlainRecord(stream)) {
            throw new OutputAuthorityCandidateError(`revisions[${callId}] is not an object`, { callId })
        }
        // `stream` narrows from `unknown` (via `requireOwnProperty`'s return, not an
        // already-typed `candidate.revisions` access), so TS's direct-cast overlap check
        // requires the `unknown` intermediary — runtime shape is proven by `isPlainRecord`
        // above and `validateToolRevisionStreamShape` immediately below.
        validateToolRevisionStreamShape(stream as unknown as ToolRevisionStream, { callId })
    }

    const unresolved = requireOwnProperty(candidate, "unresolvedLegacyOutputBaselines")
    if (!Array.isArray(unresolved)) {
        throw new OutputAuthorityCandidateError("unresolvedLegacyOutputBaselines is not an array")
    }
    let lastCallId: string | null = null
    for (const entry of unresolved) {
        if (!isPlainRecord(entry)) {
            throw new OutputAuthorityCandidateError("an unresolvedLegacyOutputBaselines entry is not an object")
        }

        // Task instruction 2: reject inherited required fields WITHIN each quarantine entry —
        // `Object.entries()` of the containing array's own elements says nothing about whether
        // an individual element's OWN fields are genuine, so `callId`/`marked` are required via
        // `requireOwnProperty` rather than plain access.
        const callId = requireOwnProperty(entry, "callId", { field: "callId" })
        if (typeof callId !== "string" || callId.length === 0) {
            throw new OutputAuthorityCandidateError("an unresolvedLegacyOutputBaselines entry has no valid callId")
        }
        // Strict ascending order in one pass proves BOTH sortedness and uniqueness — a repeat
        // or an out-of-order entry both fail the same `<=` check, so no separate duplicate-set
        // check is needed (and none is added, to avoid an untestable/unreachable branch).
        if (lastCallId !== null && callId <= lastCallId) {
            throw new OutputAuthorityCandidateError(
                `unresolvedLegacyOutputBaselines is not in strict sorted-unique order at callId ${callId}`,
            )
        }
        lastCallId = callId

        const marked = requireOwnProperty(entry, "marked", { callId })
        if (typeof marked !== "boolean") {
            throw new OutputAuthorityCandidateError(
                `unresolvedLegacyOutputBaselines[${callId}].marked is not a boolean`,
                { callId },
            )
        }

        // Optional fields: `ownOptionalField` rejects a value reachable only via inheritance
        // outright (task instruction 2), rather than the decoder's leniency of treating
        // inherited and absent identically.
        const replacement = ownOptionalField(entry, "replacement", { callId })
        if (replacement !== undefined && typeof replacement !== "string") {
            throw new OutputAuthorityCandidateError(
                `unresolvedLegacyOutputBaselines[${callId}].replacement is not a string`,
                { callId },
            )
        }

        const origin = ownOptionalField(entry, "origin", { callId })
        if (origin !== undefined) {
            if (!isPlainRecord(origin)) {
                throw new OutputAuthorityCandidateError(
                    `unresolvedLegacyOutputBaselines[${callId}].origin is not an object`,
                    { callId },
                )
            }
            // "A present origin requires own valid source/originMessageId" — required fields
            // within the origin record, so `requireOwnProperty` again, not plain access.
            const source = requireOwnProperty(origin, "source", { callId })
            if (typeof source !== "string" || !KNOWN_MANAGE_ORIGIN_SOURCES.has(source as ManageOriginSource)) {
                throw new OutputAuthorityCandidateError(
                    `unresolvedLegacyOutputBaselines[${callId}].origin.source is unknown`,
                    { callId },
                )
            }
            const originMessageId = requireOwnProperty(origin, "originMessageId", { callId })
            if (typeof originMessageId !== "string" || originMessageId.length === 0) {
                throw new OutputAuthorityCandidateError(
                    `unresolvedLegacyOutputBaselines[${callId}].origin.originMessageId is invalid`,
                    { callId },
                )
            }
        }

        if (streamCallIds.has(callId)) {
            throw new OutputAuthorityCandidateError(
                `callId ${callId} appears in both revisions and unresolvedLegacyOutputBaselines`,
                { callId },
            )
        }
        const history = requireOwnProperty(entry, "revisions", { callId })
        if (!Array.isArray(history)) {
            throw new OutputAuthorityCandidateError("quarantine revisions must be an array", { callId })
        }
        // Empty means no old history. Nonempty histories use exactly the incumbent v6
        // decoder, not the stricter current-stream validator or a weaker quarantine copy.
        if (history.length) {
            try {
                validateRevisionJournalShape({ [callId]: history })
            } catch (error) {
                throw new OutputAuthorityCandidateError(`invalid quarantine revisions: ${String(error)}`, { callId })
            }
        }
    }
}

/** Only preserve an evidenced coarse cleanup boundary, never reconstruct exact causality.
 * The old origin cleanup requires a mark. Special forms and raw barriers cannot prove that
 * the entire latent disposition belongs to that origin. Multiple historical rows, or one
 * disagreeing row, are competing evidence rather than permission to pick a convenient origin.
 * syncToolOrigins retracts only the mark, never the replacement map. Even a source-matching
 * replacement origin therefore cannot prove a retractable replacement baseline. Fresh staged
 * CB-3 evidence is a different producer and does not pass through this rule.
 */
function hasUniqueMatchingLegacyOrigin(
    located: RawToolLocation,
    marked: boolean,
    representation: ToolRepresentation | null,
    origin: ManageOrigin | undefined,
    history: readonly ToolRevision[],
): boolean {
    if (!marked || !origin || !representation || located.status !== "completed") return false
    if (located.tool === "edit" || located.tool === "write" || located.tool === "question") return false
    const matches = representation.kind === "prune" && (origin.source === "prune" || origin.source === "sweep")
    if (!matches || history.length > 1) return false
    return history.every((row) => {
        if (row.source !== origin.source || row.representation.kind !== representation.kind) return false
        return row.commit.kind === "legacy-message" && row.commit.messageId === origin.originMessageId
    })
}

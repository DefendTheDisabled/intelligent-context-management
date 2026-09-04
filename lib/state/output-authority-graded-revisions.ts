/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B (2026-09-04; integration-review hardening pass 2026-09-04)
 * — pure graded non-exact revision producers.
 *
 * INERT: nothing here is called by any live producer, consumer, loader, saver, or restore path.
 * These functions exist so a later, separately authorized lane (§9.3 Lane 6, the indivisible
 * authority cutover) has correct, already-tested candidate-revision construction ready to wire
 * into CB-3 (`staged-queue.ts#buildDegradedRecords`/`buildDegradedCommitCandidate`), `/icm
 * sweep` (`commands/sweep.ts`), and the per-call append site — never called from those modules
 * today, and this file imports nothing from them.
 *
 * SCOPE (Addendum §3.10 C3): grade every non-exact producer's output as an explicit
 * `ToolRevision` — never a flat mark, never a fabricated exact boundary, never a claim
 * narrower than what the paired degraded record/floor already promises. §3.10's table is this
 * module's contract, row for row:
 *
 *   | Producer                                | Representation | source            | commit |
 *   |------------------------------------------|-----------------|-------------------|--------|
 *   | CB-3 direct prune/extract-distill         | requested       | "prune" \| "extract-distill" | `legacy-message` only when the existing `ManageOrigin` proves it; else `legacy-unanchored` |
 *   | CB-3 compress-induced surviving-parent    | `{kind:"prune"}`| "compress-induced"| always `legacy-unanchored`, coupled to the degraded `legacy-compress` record/floor |
 *   | Immediate sweep                           | `{kind:"prune"}`| "sweep"           | the exact, already-resolved `after-part` boundary; refuses (no candidate) when absent/invalid |
 *
 * "Legacy" is a boundary GRADE, not permission to invent a second renderer or a narrower claim
 * than the degraded record it rides beside (§3.10: "Do not attach a narrower output boundary
 * that could retract the body effect while the degraded summary/omission remains").
 *
 * WHY THESE NEVER CONSTRUCT A MIGRATION BARRIER, enforced at the type level rather than by
 * runtime discipline alone: every function below returns `ToolRevision`, whose `representation`
 * is `ToolRepresentation` — a type that has NO `{kind:"raw-baseline"}` arm (only
 * `MigrationBarrierRepresentation`, declared in `./types` for the migration-only domain, admits
 * it) — and whose `source` is `"prune" | "extract-distill" | "compress-induced" | "sweep"`, a
 * union that excludes `"migration-barrier"`. A `MigrationBarrierRevision` literal therefore
 * cannot satisfy `ToolRevision`'s shape; the compiler, not a comment, is what keeps "normal
 * graded revisions never author raw-baseline" (Addendum §9.3 Lane 4 item 4) true here.
 *
 * INTEGRATION-REVIEW HARDENING (2026-09-04). Every runtime-facing input a decoder-like caller
 * could hand these functions is now validated BEFORE use: nonempty-string call IDs, record-shape
 * checks on `representation`/`origin`/`outputEffects` entries before any property read, a closed
 * check on `origin.source`/tool literals, and string-typed sweep boundary fields — all via
 * `isRecordLike`/`isNonEmptyString` (small, deliberately duplicated local guards; see the note
 * below on why) so a malformed value fails as `OutputAuthorityCandidateError`, never as an
 * uncaught `TypeError` (e.g. `.length` on a non-string) and never as a silent `legacy-unanchored`
 * fallback for something that was never a well-formed origin in the first place. A LEGITIMATE
 * origin whose `source` simply does not match the requesting tool remains the honest,
 * non-malformed case §3.10 row 1 describes and still yields `legacy-unanchored` — hardening
 * narrows what counts as "well-formed enough to reach that decision", it does not change the
 * decision itself. Every constructed revision is additionally passed through
 * `validateAsNonMigratedRevision` (wrapping it in a minimal `{revisions:[revision],renderFrom:0}`
 * stream and running the Lane-2 `validateToolRevisionStreamShape` gate) before this module ever
 * returns it, so a construction defect in THIS module surfaces here, at the same standard every
 * other candidate-domain revision is held to, rather than at some later consumer.
 *
 * `isRecordLike`/`isNonEmptyString` DUPLICATE — DELIBERATELY — the same-named private helpers in
 * `output-authority-candidate-validators.ts` (Lane 2) and `output-authority-migration-candidate.ts`
 * (Lane 4A). Both are two-line, fully generic type guards with no business logic to drift; neither
 * module exports them, and importing a broader validators-module surface merely to reach a
 * trivial guard would be the wrong trade — the SAME judgment this module already made for
 * `mapMessageId` versus `fork.ts#mapCoupledIds` in the sibling fork-candidate module.
 *
 * A LEAF MODULE: imports only types and the Lane-2 validators from `./types` and
 * `./output-authority-candidate-validators`. No import from `staged-queue.ts`, `bind.ts`,
 * `commands/sweep.ts`, or `compress-journal.ts` — every fact this module needs (a resolved
 * `ManageOrigin`, a resolved `after-part` boundary, an already-classified `CompressOutputEffect`
 * array) is supplied by the caller, exactly as `output-authority-migration-candidate.ts` and
 * `exact-candidate-topology.ts` take their inputs pre-resolved rather than re-deriving them.
 */
import type { CommitBoundary, CompressOutputEffect, ManageOrigin, ToolRepresentation, ToolRevision, ToolRevisionStream } from "./types"
import { OutputAuthorityCandidateError, validateToolRevisionStreamShape } from "./output-authority-candidate-validators"

/** See this file's own header note on why these are deliberately duplicated, not imported. */
function isRecordLike(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}
function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0
}

const KNOWN_MANAGE_ORIGIN_SOURCES = new Set<string>(["prune", "extract-distill", "sweep"])

/**
 * Every constructed revision passes through this gate before this module returns it — wrapping
 * it in a minimal non-migrated stream and running the SAME Lane-2 `validateToolRevisionStreamShape`
 * every other candidate-domain revision is held to, rather than trusting this module's own
 * construction to be correct by inspection alone.
 */
function validateAsNonMigratedRevision(revision: ToolRevision): void {
    validateToolRevisionStreamShape({ revisions: [revision], renderFrom: 0 })
}

// ============================================================================
// CB-3 direct prune / extract-distill
// ============================================================================

/** One direct (non-compress) CB-3 target: what the agent requested, plus whatever `ManageOrigin`
 *  evidence already exists for this call — the SAME evidence `staged-queue.ts#computeQueueApplication`
 *  already reads via `op.origins.get(callID)` (captured at stage time, keyed by callID) and the
 *  SAME evidence `commands/sweep.ts` writes for its own targets (`{source:"sweep",
 *  originMessageId}`). This function does not look it up; the caller supplies it as-is. */
export interface DirectCB3RevisionRequest {
    readonly callId: string
    readonly tool: "prune" | "extract-distill"
    /** Must match `tool` — `{kind:"prune"}` for a prune target, `{kind:"extract-distill",text}`
     *  for an extract-distill target. Checked, not assumed (a mismatched pair is a caller
     *  defect this function must not silently launder into a wrong-shaped revision). */
    readonly representation: ToolRepresentation
    readonly origin: ManageOrigin | undefined
}

/**
 * Addendum §3.10 row 1 — "preserve the requested representation, `source` exact, and use
 * `legacy-message` only when the existing `ManageOrigin` uniquely/correctly proves that same
 * source's coarse origin message; otherwise `legacy-unanchored`."
 *
 * "UNIQUELY/CORRECTLY PROVES THAT SAME SOURCE'S coarse origin message" is the operative test:
 * `origin.source` must equal THIS request's `tool`, not merely be present. `ManageOrigin` is one
 * flat `Map<string,ManageOrigin>` entry per callID (`state.manage.origins`/
 * `StagedOperationBase.origins`), so an origin recorded for a DIFFERENT tool (e.g. a prior sweep
 * of the same call, or a stale record from an unrelated earlier operation) proves that OTHER
 * operation's coarse boundary, not this one's — trusting it here would misattribute this
 * revision's `legacy-message` anchor to a message that has nothing to do with the operation the
 * revision actually represents. A WELL-FORMED but source-mismatched (or absent) origin therefore
 * falls through to the honest, unproven grade: `legacy-unanchored`. A MALFORMED origin (wrong
 * types, an unrecognized `source` literal) is a different case entirely and is rejected outright
 * — see this file's header note on the integration-review hardening pass.
 */
export function buildDirectCB3RevisionCandidate(request: DirectCB3RevisionRequest): ToolRevision {
    if (!isRecordLike(request)) {
        throw new OutputAuthorityCandidateError("direct CB-3 revision request is not an object")
    }
    const callId: unknown = request.callId
    if (!isNonEmptyString(callId)) {
        throw new OutputAuthorityCandidateError("direct CB-3 revision request has an invalid callId", { callId })
    }
    const rawTool: unknown = request.tool
    if (rawTool !== "prune" && rawTool !== "extract-distill") {
        throw new OutputAuthorityCandidateError(
            `direct CB-3 revision request for ${callId} has an unrecognized tool ${JSON.stringify(rawTool)}`,
            { callId },
        )
    }
    const tool = rawTool
    const representation: unknown = request.representation
    if (!isRecordLike(representation)) {
        throw new OutputAuthorityCandidateError(`direct CB-3 revision request for ${callId} has a non-object representation`, { callId })
    }
    if (representation.kind !== tool) {
        throw new OutputAuthorityCandidateError(
            `direct CB-3 revision for ${callId} requested tool "${tool}" but representation.kind is ` +
                `${JSON.stringify(representation.kind)}; the requested representation must match the requesting tool`,
            { callId, tool },
        )
    }

    let commit: CommitBoundary = { kind: "legacy-unanchored" }
    const origin: unknown = request.origin
    if (origin !== undefined) {
        if (!isRecordLike(origin)) {
            throw new OutputAuthorityCandidateError(`direct CB-3 revision request for ${callId} has a non-object origin`, { callId })
        }
        const originSource: unknown = origin.source
        if (typeof originSource !== "string" || !KNOWN_MANAGE_ORIGIN_SOURCES.has(originSource)) {
            throw new OutputAuthorityCandidateError(
                `direct CB-3 revision request for ${callId} has an origin with an unrecognized source ${JSON.stringify(originSource)}`,
                { callId },
            )
        }
        const originMessageId: unknown = origin.originMessageId
        if (typeof originMessageId !== "string") {
            throw new OutputAuthorityCandidateError(
                `direct CB-3 revision request for ${callId} has an origin with a non-string originMessageId`,
                { callId },
            )
        }
        // Well-formed origin, evaluated for the LEGITIMATE mismatch/absence case — never thrown
        // for a source mismatch or an empty (but genuinely string) originMessageId.
        if (originSource === tool && originMessageId.length > 0) {
            commit = { kind: "legacy-message", messageId: originMessageId }
        }
    }

    const revision: ToolRevision = { representation: representation as ToolRepresentation, commit, source: tool }
    validateAsNonMigratedRevision(revision)
    return revision
}

// ============================================================================
// CB-3 compress-induced surviving-parent effects
// ============================================================================

/**
 * Addendum §3.10 row 2 — "one `prune` revision per `surviving-revision` `outputEffect`, always
 * `source:'compress-induced'`, `commit:{kind:'legacy-unanchored'}`, and zero revision for
 * `subsumed-by-parent-removal`."
 *
 * ALWAYS `{kind:"prune"}`, never `extract-distill`: a degraded compress has no replacement text
 * to offer an unpreserved sibling output — it removes bodies, exactly as an ordinary prune does
 * — so the only honest representation is the stub, matching what a live exact commit's
 * `compress-induced` revision would also carry (Addendum §3.1 item 4 / §3.8: "gain one
 * journal-backed `compress-induced` revision", never described as carrying replacement text).
 *
 * ALWAYS `legacy-unanchored`, never a narrower boundary — even when this specific call's own
 * `ManageOrigin` might otherwise support a `legacy-message` anchor. This is the one place this
 * module deliberately does NOT reach for the strongest available grade: §3.10's own words are
 * "Both remain non-exact and always-surviving. Do not attach a narrower output boundary that
 * could retract the body effect while the degraded summary/omission remains" — the effect must
 * stay grade-coupled to its degraded `legacy-compress` record/floor (also always
 * `legacy-unanchored`, always-surviving, `compress-journal.ts`'s `LegacyCompressRecord.commit`),
 * so the two cannot independently retract while the other survives.
 *
 * DUPLICATE/MALFORMED REJECTION IS WHOLE, NOT PARTIAL: this function throws before returning
 * anything on the first non-object entry, invalid `callId`, duplicate `callId`, or unrecognized
 * `disposition` it finds, so a caller can never observe a `Map` containing only the entries
 * built before the malformed one — there is no partial-success return path to accidentally rely
 * on.
 */
export function buildCompressInducedRevisionCandidates(
    outputEffects: readonly CompressOutputEffect[],
): ReadonlyMap<string, ToolRevision> {
    if (!Array.isArray(outputEffects)) {
        throw new OutputAuthorityCandidateError("compress-induced revision candidate: outputEffects is not an array")
    }
    const seen = new Set<string>()
    const result = new Map<string, ToolRevision>()
    for (const effect of outputEffects) {
        if (!isRecordLike(effect)) {
            throw new OutputAuthorityCandidateError("compress-induced revision candidate: an outputEffects entry is not an object")
        }
        const callId: unknown = effect.callId
        if (!isNonEmptyString(callId)) {
            throw new OutputAuthorityCandidateError(
                "compress-induced revision candidate: an outputEffects entry has an invalid callId",
                { callId },
            )
        }
        if (typeof effect.parentMessageId !== "string") {
            throw new OutputAuthorityCandidateError(
                `compress-induced revision candidate: output ${callId} has a non-string parentMessageId`,
                { callId },
            )
        }
        if (seen.has(callId)) {
            throw new OutputAuthorityCandidateError(`compress-induced revision candidate: duplicate call ownership for ${callId}`, { callId })
        }
        seen.add(callId)

        // Read through an explicitly `unknown`-typed local before comparing — same rationale as
        // the Lane-2 validators' `rawDisposition`: a closed two-literal union would otherwise let
        // TypeScript prove a third-value mismatch branch unreachable and collapse this runtime
        // guard away, exactly the malformed-input case it exists to catch.
        const disposition: unknown = effect.disposition
        if (disposition === "subsumed-by-parent-removal") continue
        if (disposition !== "surviving-revision") {
            throw new OutputAuthorityCandidateError(
                `compress-induced revision candidate: output ${callId} has an unrecognized ` +
                    `disposition ${JSON.stringify(disposition)}`,
                { callId },
            )
        }
        const revision: ToolRevision = {
            representation: { kind: "prune" },
            commit: { kind: "legacy-unanchored" },
            source: "compress-induced",
        }
        validateAsNonMigratedRevision(revision)
        result.set(callId, revision)
    }
    return result
}

// ============================================================================
// Immediate sweep
// ============================================================================

/** The already-resolved `after-part` boundary a future sweep integration would compute for its
 *  own batch — this module does not derive it. See this file's `SweepRevisionBoundary`-adjacent
 *  Lane-6 readiness note carried in this project's implementation report: current `sweep.ts`
 *  (`lib/commands/sweep.ts`) has NO `{kind:"after-part"}` constructor and no part-identity
 *  tracking at all — its command context carries only raw messages/args and derives its OWN
 *  `ManageOrigin` from the last user MESSAGE (`getLastUserMessage(messages)?.info.id`), a
 *  message-scale fact, never a part-scale boundary. This is a genuine Lane-6 readiness gap, not
 *  a detail this function can paper over: sweep must acquire a truthful anchor PART (or refuse)
 *  before it can honestly call this producer; inventing one here would fabricate evidence. */
export interface SweepRevisionBoundary {
    readonly messageId: string
    readonly partId: string
}

/**
 * Addendum §3.10 row 3 — "`source:'sweep'`, `representation:{kind:'prune'}`, exact existing
 * `after-part` boundary; unavailable/invalid boundary refuses with no candidate mutation. No
 * flat fallback."
 *
 * ONE BOUNDARY FOR THE WHOLE BATCH, validated ONCE before any candidate is built — a sweep
 * command sweeps a set of call IDs in one invocation, and CP-038's existing sweep-undo scope is
 * per-COMMAND, not per-call, so every call in the batch shares the same anchor. Validating first
 * (rather than per-call) also satisfies "no candidate mutation" precisely: if the boundary is
 * bad, this function returns nothing at all — not a map missing some entries. Hardened to check
 * `messageId`/`partId` are STRING-typed (not merely "truthy"), so a decoder-like boundary with
 * numeric or null fields is rejected here rather than silently embedded into a malformed commit.
 *
 * "NO FLAT FALLBACK" is enforced by absence, not by a branch: there is no code path here that
 * writes anything resembling `manage.toolIds`/`manage.origins` — the function's only possible
 * outputs are a fully-populated revision map or a thrown refusal.
 */
export function buildSweepRevisionCandidates(
    callIds: readonly string[],
    boundary: SweepRevisionBoundary | null | undefined,
): ReadonlyMap<string, ToolRevision> {
    if (!isRecordLike(boundary)) {
        throw new OutputAuthorityCandidateError(
            "sweep revision candidate: after-part boundary is unavailable or invalid; refusing " +
                "with no candidate mutation rather than falling back to a flat mark",
            { boundary: boundary ?? null },
        )
    }
    const messageId: unknown = boundary.messageId
    const partId: unknown = boundary.partId
    if (typeof messageId !== "string" || messageId.length === 0 || typeof partId !== "string" || partId.length === 0) {
        throw new OutputAuthorityCandidateError(
            "sweep revision candidate: after-part boundary is unavailable or invalid; refusing " +
                "with no candidate mutation rather than falling back to a flat mark",
            { boundary },
        )
    }
    if (!Array.isArray(callIds)) {
        throw new OutputAuthorityCandidateError("sweep revision candidate: callIds is not an array")
    }
    const commit: CommitBoundary = { kind: "after-part", messageId, partId }
    const seen = new Set<string>()
    const result = new Map<string, ToolRevision>()
    for (const callId of callIds) {
        if (!isNonEmptyString(callId)) {
            throw new OutputAuthorityCandidateError("sweep revision candidate: an entry in callIds is not a nonempty string", { callId })
        }
        if (seen.has(callId)) {
            throw new OutputAuthorityCandidateError(`sweep revision candidate: duplicate call ownership for ${callId}`, { callId })
        }
        seen.add(callId)
        const revision: ToolRevision = { representation: { kind: "prune" }, commit, source: "sweep" }
        validateAsNonMigratedRevision(revision)
        result.set(callId, revision)
    }
    return result
}

// ============================================================================
// Pure immutable stream append
// ============================================================================

/**
 * Addendum §3.10/§3.11 (§9.3 Lane 4 item 1's fourth bullet) — "Pure immutable stream append that
 * preserves a migrated `renderFrom` floor/barrier, appends after it, validates source and
 * result, and creates a non-migrated `{renderFrom:0}` stream for a new call. No input mutation."
 *
 * THE FLOOR NEVER MOVES HERE — this is what distinguishes an ordinary append from what the
 * migration engine does (`output-authority-migration-candidate.ts`'s `buildOutputAuthorityMigrationCandidate`,
 * which SETS `renderFrom` to the barrier's own new index because the barrier IS the new floor).
 * An ordinary graded revision (from any producer above) is appended strictly AFTER whatever
 * `renderFrom` already points at, and `renderFrom` itself is carried through unchanged: a later
 * coarse-boundary death of the newly-appended revision must still be able to fall back to
 * whatever the existing floor already permits (the barrier, or an earlier ordinary revision),
 * never to a dormant pre-cutover row the floor was specifically set to hide (§3.11: "so a later
 * coarse-boundary death selects raw/newer state, never pre-cutover revisions").
 *
 * NO INPUT MUTATION: `existing.revisions` is never pushed into; a fresh array is always
 * constructed via spread, so the caller's own reference (and anything else holding it) is
 * unaffected by this call.
 *
 * VALIDATES SOURCE AND RESULT — both are Lane-2 `validateToolRevisionStreamShape` calls, not a
 * hand-rolled shape check: `existing` (when supplied) is confirmed well-formed BEFORE this
 * function trusts its `revisions`/`renderFrom` for construction, and the freshly-built stream is
 * confirmed well-formed before it is returned — this already satisfies the "pass every returned
 * normal revision through the non-migrated stream validator" hardening rule for the NEW
 * revision too, since validating the whole appended stream validates every entry within it,
 * including the one just appended. No separate `validateAsNonMigratedRevision` call is needed
 * here.
 */
export function appendToolRevisionCandidate(
    existing: ToolRevisionStream | undefined,
    revision: ToolRevision,
): ToolRevisionStream {
    if (existing) {
        validateToolRevisionStreamShape(existing)
        const appended: ToolRevisionStream = {
            revisions: [...existing.revisions, revision],
            renderFrom: existing.renderFrom,
        }
        validateToolRevisionStreamShape(appended)
        return appended
    }
    const fresh: ToolRevisionStream = { revisions: [revision], renderFrom: 0 }
    validateToolRevisionStreamShape(fresh)
    return fresh
}

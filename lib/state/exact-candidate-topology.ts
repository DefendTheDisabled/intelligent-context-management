/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (§3.2 A2, §3.8 C1, §3.13 C6; integration review correction
 * items A-C) — pure candidate topology derivation for an exact compress, used by compile-time
 * candidate capture and direct candidate tests, plus pure/differential construction of an inert
 * `ExactCompressCommitRecordCandidate` from it.
 *
 * INERT BY CONSTRUCTION. Nothing here alters the live v6 `compressDraftFor`/
 * `ExactCompressCommitRecord`/`bind.ts` install/persist/render route (§9.3 Lane 3). What
 * Its real-operation input comes only through compile-time candidate derivation
 * (`deriveExactCandidateTopologyFromStagedOperation`, called from `compileQueue`). Its own
 * computation touches nothing authoritative: it reads staged fields and a raw index, and
 * produces a value nothing installs.
 *
 * A LEAF MODULE (types + the Lane-2 candidate validators + the sibling resolver only) — no
 * import from `compress.ts`, `staged-queue.ts`, or `bind.ts`.
 */
import type {
    CommitBoundary,
    CompressOutputAuthorityCandidate,
    CompressOutputEffect,
    CompressionRecordIntegrity,
    ConsumedBlockEvidence,
    ExactCandidateTopology,
    ExactCandidateTopologyResult,
    ExactCompressCommitRecordCandidate,
    PlanError,
    RawMessageIndex,
    StagedCompressOperation,
    SurvivingParentBasis,
} from "./types"
import { resolvePreserveParents } from "./preserve-parent-resolver"
import {
    CANONICAL_SURVIVING_PARENT_BASIS_ORDER,
    validateExactCompressCommitRecordCandidateTopology,
} from "./output-authority-candidate-validators"

/**
 * Every input an exact compress's producer decision actually distinguishes. `evidence` is the
 * shared, canonical `StagedCompressOutputAuthorityEvidence` shape (correction item A/B) — the
 * REAL producer (`compress.ts`) builds it from its own classification facts via
 * `buildOutputAuthorityEvidence`; a test may still construct one directly, but the SAME shape
 * a real stage would have produced, not an independently-invented input surface.
 */
export interface ExactCandidateTopologyInput {
    raw: RawMessageIndex
    /** The v6 `manageableMessageIds` equivalent: direct-removal message candidates. */
    removableMessageIds: readonly string[]
    /** The v6 `manageableToolIds` equivalent: tool outputs not themselves held/preserved. */
    removableToolIds: readonly string[]
    /** Compound-ref `preserve` targets (occurrence-scale). */
    compoundPreserveCallIds: readonly string[]
    evidence: import("./types").StagedCompressOutputAuthorityEvidence
}

// `ExactCandidateTopology` and `ExactCandidateTopologyResult` are declared in `./types` (see
// that file for why — a type-only import back from there would otherwise close a cycle now that
// `BoundaryFreeCompressDraft.outputAuthorityCandidate` also needs them) and re-exported here so
// every existing importer of this module (tests, this file's own signatures) is unaffected by
// the move.
export type { ExactCandidateTopology, ExactCandidateTopologyResult }

function uniqueInRawOrder(raw: RawMessageIndex, ids: Iterable<string>): string[] {
    const set = new Set(ids)
    return raw.orderedMessageIds.filter((id) => set.has(id))
}

/**
 * Addendum §3.2 item 3 + §3.8 + §3.13 (integration review correction items B/C) — derives the
 * complete exact-compress topology from the shared evidence shape. Totality (item C): every
 * `removableToolIds` entry not excluded by DD-U1 Option A gets EXACTLY one disposition, no
 * silent `continue`; every removal message ID and output call ID is required to resolve
 * against `raw` or the whole derivation is invalid (never silently dropped); arrays are
 * deduplicated and raw-ordered throughout.
 *
 * DD-U1 OPTION A is enforced as an unconditional pre-filter: any tool call whose parent is in
 * `evidence.messagePreserveIds` is excluded from `outputEffects` entirely, before disposition
 * classification. A message-ref-only parent (never independently selected by a compound ref)
 * also never enters `selectedSourceMessageIds`.
 */
export function deriveExactCandidateTopology(input: ExactCandidateTopologyInput): ExactCandidateTopologyResult {
    const { raw, evidence } = input
    if (raw.duplicateToolCallIds.size || raw.duplicateMessageIds.size) {
        return {
            valid: false,
            reason: "ambiguous-raw-identities",
            duplicateCallIds: [...raw.duplicateToolCallIds],
            duplicateMessageIds: [...raw.duplicateMessageIds],
        }
    }
    const messagePreserveSet = new Set(evidence.messagePreserveIds)

    const compoundResolution = resolvePreserveParents(raw, input.compoundPreserveCallIds)
    if (!compoundResolution.resolved) {
        return { valid: false, reason: "unresolved-preserve-targets", unresolvedCallIds: compoundResolution.unresolvedCallIds }
    }

    // Totality — a removal message ID absent from raw invalidates rather than silently
    // vanishing from the selected/removable projection (correction item C).
    const rawMessageIdSet = new Set(raw.orderedMessageIds)
    const unresolvedRemovalIds = [...new Set(input.removableMessageIds)].filter((id) => !rawMessageIdSet.has(id))
    if (unresolvedRemovalIds.length > 0) {
        return { valid: false, reason: "unresolved-removal-targets", unresolvedMessageIds: unresolvedRemovalIds }
    }

    // Totality — an output target absent from raw invalidates rather than being silently
    // skipped (correction item C; this is the OLD behavior's exact defect).
    const unresolvedOutputIds = [...new Set(input.removableToolIds)].filter(
        (id) => raw.toolsByCallId.get(id) === undefined,
    )
    if (unresolvedOutputIds.length > 0) {
        return { valid: false, reason: "unresolved-output-targets", unresolvedCallIds: unresolvedOutputIds }
    }

    const retainedSet = new Set(compoundResolution.pairs.map((pair) => pair.parentMessageId))
    const selectedSet = new Set<string>([...input.removableMessageIds, ...retainedSet])
    const selectedSourceMessageIds = uniqueInRawOrder(raw, selectedSet)

    // §3.2 item 3 — "defensively excluding any retained parent": under compress.ts's current
    // real classification a retained parent never reaches `manageableMessageIds` in the first
    // place, so this filter is a safety net for an adversarial/test-constructed input.
    const removableMessageIds = uniqueInRawOrder(
        raw,
        input.removableMessageIds.filter((id) => !retainedSet.has(id)),
    )
    const omittedMessageIds = [...removableMessageIds]
    const removableSet = new Set(removableMessageIds)

    const externalBasisSetsByParent = new Map<string, Set<SurvivingParentBasis>>()
    for (const entry of evidence.externalBases) {
        let bases = externalBasisSetsByParent.get(entry.parentMessageId)
        if (!bases) {
            bases = new Set()
            externalBasisSetsByParent.set(entry.parentMessageId, bases)
        }
        for (const basis of entry.parentBases) bases.add(basis)
    }
    const externalBasisByParent = new Map<string, readonly SurvivingParentBasis[]>()
    for (const [parentMessageId, bases] of externalBasisSetsByParent) {
        externalBasisByParent.set(
            parentMessageId,
            CANONICAL_SURVIVING_PARENT_BASIS_ORDER.filter((basis) => bases.has(basis)),
        )
    }

    const outputEffects: CompressOutputEffect[] = []
    const removableToolIdSet = new Set(input.removableToolIds)
    const compoundPreserveSet = new Set(input.compoundPreserveCallIds)
    for (const callId of raw.orderedToolCallIds) {
        if (!removableToolIdSet.has(callId)) continue
        if (compoundPreserveSet.has(callId)) continue

        // Resolution already proven above; `!` is a totality guarantee, not an assumption.
        const parentMessageId = raw.toolsByCallId.get(callId)!.parentMessageId
        if (messagePreserveSet.has(parentMessageId)) continue // DD-U1 Option A: total exclusion

        if (removableSet.has(parentMessageId)) {
            outputEffects.push({ callId, parentMessageId, disposition: "subsumed-by-parent-removal" })
            continue
        }

        const parentBases: SurvivingParentBasis[] = []
        if (retainedSet.has(parentMessageId)) parentBases.push("authored-retained")
        for (const basis of externalBasisByParent.get(parentMessageId) ?? []) {
            if (!parentBases.includes(basis)) parentBases.push(basis)
        }

        if (parentBases.length === 0) {
            // Totality (item C): a real producer's own invariant is that every non-removed,
            // non-message-preserved parent in range is held for SOME reason — reaching here
            // with zero bases means the input is inconsistent with the raw snapshot it claims
            // to describe. Invalidate rather than silently drop the output.
            return { valid: false, reason: "impossible-surviving-parent", callId, parentMessageId }
        }
        outputEffects.push({ callId, parentMessageId, disposition: "surviving-revision", parentBases })
    }

    const preservePairByCallId = new Map(compoundResolution.pairs.map((pair) => [pair.callId, pair]))
    const preserveEvidence = raw.orderedToolCallIds
        .filter((callId) => preservePairByCallId.has(callId))
        .map((callId) => {
            const pair = preservePairByCallId.get(callId)!
            return {
                callId: pair.callId,
                parentMessageId: pair.parentMessageId,
                reason: "authored-preserve" as const,
            }
        })

    return {
        valid: true,
        topology: {
            selectedSourceMessageIds,
            removableMessageIds,
            retainedMessageIds: uniqueInRawOrder(raw, retainedSet),
            omittedMessageIds,
            outputEffects,
            preserveEvidence,
        },
    }
}

/**
 * Compile-time candidate capture adapts a real
 * `StagedCompressOperation`'s required fields into `deriveExactCandidateTopology`'s input.
 */
export function deriveExactCandidateTopologyFromStagedOperation(
    raw: RawMessageIndex,
    op: StagedCompressOperation,
): ExactCandidateTopologyResult {
    return deriveExactCandidateTopology({
        raw,
        removableMessageIds: op.manageableMessageIds,
        removableToolIds: op.manageableToolIds,
        compoundPreserveCallIds: op.preserveCallIds,
        evidence: op.outputAuthorityEvidence,
    })
}

/**
 * §9.3 Lane 3 item 1 — the one conversion `compileQueue` calls for every counted real compress,
 * wrapping the shared derivation above so `compileQueue` itself never re-derives the
 * per-reason switch. Converts each typed invalid reason into a `PlanError` — the
 * SAME `{seq, code, message}` shape `compileQueue` already uses for `missing-authored-key` and
 * `compile-threw` — with `code` set to the reason string verbatim, so a test can discriminate on
 * `code` without a second error vocabulary.
 *
 * The returned `PlanError` is carried on `CompressOutputAuthorityCandidate.error` — it is NEVER
 * pushed into `compileQueue`'s own `errors` array, and a caller must not do so either: see
 * `CompressOutputAuthorityCandidate`'s doc comment in `./types` for why a candidate failure must
 * not gate today's v6 compile. Every existing `tests/compile-queue.test.ts` fixture stages
 * against `rawMessages: []`, so this function returning `{valid:false, ...}` for essentially
 * every one of those pre-existing tests' compress operations is the EXPECTED, harmless steady
 * state this non-gating design exists to make safe.
 */
/**
 * Integration verification item 4 — the ONE reason-to-prose mapping for an invalid
 * `ExactCandidateTopologyResult`, shared by every caller that needs to explain such a failure:
 * `deriveOutputAuthorityCandidate` below prefixes the staged sequence. Returns the
 * "has ..." clause only — never a full sentence — so each caller supplies
 * its own subject and punctuation without this function guessing which is appropriate.
 */
export function describeCandidateTopologyFailureReason(
    result: Extract<ExactCandidateTopologyResult, { valid: false }>,
): string {
    switch (result.reason) {
        case "ambiguous-raw-identities":
            return "has ambiguous raw call or message identities"
        case "unresolved-preserve-targets":
            return (
                "has a preserve target that no longer resolves against current context: " +
                result.unresolvedCallIds.join(", ")
            )
        case "unresolved-output-targets":
            return (
                "has an output target that no longer resolves against current context: " +
                result.unresolvedCallIds.join(", ")
            )
        case "unresolved-removal-targets":
            return (
                "has a removal target message that no longer resolves against current context: " +
                result.unresolvedMessageIds.join(", ")
            )
        case "impossible-surviving-parent":
            return (
                `has output ${result.callId} whose parent ${result.parentMessageId} has no basis ` +
                "to survive removal — the input is inconsistent with the raw snapshot it claims " +
                "to describe"
            )
    }
}

export function deriveOutputAuthorityCandidate(
    raw: RawMessageIndex,
    op: StagedCompressOperation,
): CompressOutputAuthorityCandidate {
    const result = deriveExactCandidateTopologyFromStagedOperation(raw, op)
    if (result.valid) {
        return { valid: true, topology: result.topology }
    }
    const error: PlanError = {
        seq: op.seq,
        code: result.reason,
        message: `Staged compress (seq ${op.seq}) ${describeCandidateTopologyFailureReason(result)}.`,
    }
    return { valid: false, error }
}

/**
 * Integration verification item 4 — derives the NEW operation's own candidate topology and
 * FAILS CLOSED before staging if it cannot be derived, rather than letting the caller degrade
 * to a coarser comparison. Every input to `deriveExactCandidateTopology` here comes from the
 * SAME raw snapshot and classification pass the caller (`compress.ts`) just walked to build
 * `manageableMessageIds`/`manageableToolIds`/`preserveCallIds`/`outputAuthorityEvidence` — so an
 * invalid result is not an ordinary, expected validation outcome (unlike a QUEUED operation,
 * which can genuinely go stale between its own stage time and now). It means either a real
 * target became unresolvable in the moment between building those fields and calling this
 * function, or an internal inconsistency in that same classification pass — both are conditions
 * the agent must be told about explicitly, never silently absorbed into a less precise
 * message-only overlap comparison that would proceed as if this operation had no topology at
 * all.
 *
 * Throws rather than returning a result: this is a precondition check for staging, exactly like
 * `assertNoStaleQueuedCompressPreserve`'s role for queued operations, not a total function whose
 * caller is expected to branch on success/failure.
 */
export function candidateTopologiesOverlap(
    left: ExactCandidateTopology,
    right: ExactCandidateTopology,
): boolean {
    const leftSelected = new Set(left.selectedSourceMessageIds)
    if (right.selectedSourceMessageIds.some((messageId) => leftSelected.has(messageId))) return true

    const leftOutputIds = new Set(left.outputEffects.map((effect) => effect.callId))
    if (right.outputEffects.some((effect) => leftOutputIds.has(effect.callId))) return true

    const leftRemovable = new Set(left.removableMessageIds)
    const rightSurvivingParents = new Set(
        right.outputEffects
            .filter((effect) => effect.disposition === "surviving-revision")
            .map((effect) => effect.parentMessageId),
    )
    if ([...leftRemovable].some((messageId) => rightSurvivingParents.has(messageId))) return true

    const rightRemovable = new Set(right.removableMessageIds)
    const leftSurvivingParents = new Set(
        left.outputEffects
            .filter((effect) => effect.disposition === "surviving-revision")
            .map((effect) => effect.parentMessageId),
    )
    return [...rightRemovable].some((messageId) => leftSurvivingParents.has(messageId))
}

/** The additional record-shell fields a real bind allocates — supplied directly by a test
 *  fixture here, since this construction path is differential/pure, not wired to bind.ts. */
export interface ExactCandidateRecordShell {
    authoredKey: ExactCompressCommitRecordCandidate["authoredKey"]
    createdBlockId: number
    anchorMessageId: string
    storedSummary: string
    consumedBlocks: ConsumedBlockEvidence[]
    commit: CommitBoundary
    integrity: CompressionRecordIntegrity
    marginallyNewlyOmittedMessageIds?: readonly string[]
}

/**
 * Addendum §9.3 Lane 3 — "construct and validate an inert `ExactCompressCommitRecordCandidate`
 * ... through a pure/differential export used by tests." Merges a derived topology with a
 * test-supplied record shell into a full candidate, then runs it through the Lane-2 validator
 * before returning it. Never installed, persisted, or fingerprinted against the live
 * `fingerprints.ts` algorithm (deferred — see this module's file header and the Lane-3 report).
 */
export function buildValidatedExactCandidateRecord(
    topology: ExactCandidateTopology,
    shell: ExactCandidateRecordShell,
    raw?: RawMessageIndex,
): ExactCompressCommitRecordCandidate {
    const candidate: ExactCompressCommitRecordCandidate = {
        kind: "exact-compress",
        authoredKey: shell.authoredKey,
        selectedSourceMessageIds: topology.selectedSourceMessageIds,
        removableMessageIds: topology.removableMessageIds,
        omittedMessageIds: topology.omittedMessageIds,
        retainedMessageIds: topology.retainedMessageIds,
        marginallyNewlyOmittedMessageIds: [...(shell.marginallyNewlyOmittedMessageIds ?? topology.omittedMessageIds)],
        outputEffects: topology.outputEffects,
        createdBlockId: shell.createdBlockId,
        anchorMessageId: shell.anchorMessageId,
        storedSummary: shell.storedSummary,
        consumedBlocks: shell.consumedBlocks,
        preserveEvidence: topology.preserveEvidence,
        commit: shell.commit,
        ...shell.integrity,
    }
    validateExactCompressCommitRecordCandidateTopology(candidate, raw)
    return candidate
}

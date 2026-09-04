import type { PluginConfig } from "../config"
import type { RawMessageIndex, SessionState, StagedOperation, ToolParameterEntry } from "../state"
import type { AppliedStagedOperationSummary, SupersededTarget } from "../state/staged-queue"
import {
    isBlockPrune,
    isRegionExtractDistill,
    isRegionPrune,
    stagedTotals,
} from "../state/staged-queue"
import { formatTokenCount } from "../messages/inject"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { formatManagedItemsList, formatTokenCount as formatTokenCountUi } from "../ui/utils"
import { parseCompoundRef } from "../messages/utils"
// CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.3 A3 — `lib/tools/*` importing from `lib/state/*` is
// the established direction (matching `compress.ts`'s own imports); no cycle risk.
import { resolvePreserveParents } from "../state/preserve-parent-resolver"
// §3.3 A3 (integration review correction) — same established direction; `exact-candidate-
// topology.ts`'s own file header states it imports from neither `lib/tools/*` nor `bind.ts`.
import { deriveOutputAuthorityCandidate } from "../state/exact-candidate-topology"
import type { ExactCandidateTopology } from "../state/exact-candidate-topology"

export interface QueueResultTarget {
    ref: string
    callID: string
}

/**
 * CP-040 §3.5.2 — the sibling of `QueueResultTarget` for the subsumption note.
 *
 * It carries `parentMessageId` rather than a call ID because that is what the question is
 * actually about: a region is subsumed when the compress folds its CONTAINING MESSAGE, so
 * membership is decided in the message domain (`manageableMessageIds`), never the callID one.
 */
export interface QueueResultRegionTarget {
    ref: string
    /** Durable raw `msg_…` of the callback message the region lives in. */
    parentMessageId: string
}

export type PrimaryQueueTool = "prune" | "extract-distill"

const STAGED_COMPRESS_OVERLAP_GUIDANCE =
    "Overlaps a queued compress range. Execute the queue first and compress the combined region referencing (bN), or re-queue one compress covering the union; to correct a staged compress, run `icm-cmd queue-clear compress` then re-queue."

/**
 * A target a management operation succeeded on, for the inline result line.
 *
 * DISCRIMINATED because the collection is no longer callID-only (CP-033 §4.5). A block has no
 * callID and no `toolMetadata` entry, so a `string[]` could not carry one at all: passing
 * `pruneToolIds` for a block prune rendered `Queued prune for 0 target(s): []` — a true count
 * of the wrong collection. Widening the NOUN without widening the collection behind it was the
 * half-fix this type exists to prevent.
 *
 * Built to be COMPOSED ONTO: CP-040 cites this span, and what it needs is a THIRD VARIANT.
 *
 * An earlier revision of this note said the opposite — that CP-040's region refs
 * (`msg0042-task_result`) "resolve through the same path" and so belong on the `tool-output`
 * side "as further members rather than as a third kind". That would have committed this type's
 * own defect inside its own docblock: the `tool-output` variant is `{ callID: string }`, and an
 * async callback region has no callID, so joining it there means synthesizing one. Widening the
 * NOUN without widening the collection behind it is exactly what the paragraph above forbids.
 *
 * Rev 16 settles the shape instead: a region is a SIBLING occurrence domain, so it arrives as
 * its own member carrying its own identity — parent message, part, region tag — and every
 * consumer asks which kind it is holding. That is what the discrimination is for.
 */
export type ManagedTarget =
    | { kind: "tool-output"; callID: string }
    | { kind: "block"; blockId: number }
    /**
     * CP-040 §3.5.2 — the third variant this type's note above reserved, arriving on the terms
     * that note set: its OWN identity, not a synthesized callID.
     *
     * It carries `ref` because that is what the agent typed and what it must read back. A tool
     * output cannot do this — its `callID` is not agent-facing, which is why the tool-output arm
     * resolves through `formatManagedItemsList` to render a tool name and parameter instead. A
     * region needs no such resolution: the compound ref IS its rendered form (§4.2), and
     * `msg0042-task_result` already names the callback and the region in the agent's own
     * vocabulary. Carrying `regionKey` beside it keeps display and identity separable, so no
     * consumer is tempted to key on the label.
     */
    | { kind: "async-region"; regionKey: string; ref: string }

/** Convenience for the common all-tool-output case, so callers do not hand-map at each site. */
export function toolOutputTargets(callIDs: readonly string[]): ManagedTarget[] {
    return callIDs.map((callID) => ({ kind: "tool-output", callID }))
}

/** The sibling convenience, from staged region targets. */
export function asyncRegionTargets(
    regions: readonly { regionKey: string; ref: string }[],
): ManagedTarget[] {
    return regions.map(({ regionKey, ref }) => ({ kind: "async-region", regionKey, ref }))
}

export function formatInlineManagedTargets(
    targets: readonly ManagedTarget[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
): string {
    // The tool-output side goes through `formatManagedItemsList` as ONE batch, deliberately:
    // that function is NOT per-item — it folds every metadata-less target into a single
    // trailing "(N tools with unknown metadata)" line — so calling it per target would turn one
    // aggregate line into N.
    const callIDs: string[] = []
    const blockRefs: string[] = []
    // CP-040 §3.5.2 — a region renders as its own compound ref, the one form the agent reads and
    // types, exactly as a block renders as `bN`. It does NOT join `callIDs`: that list is fed to
    // `formatManagedItemsList`, which resolves each entry through `toolMetadata` and folds every
    // miss into a trailing "(N tools with unknown metadata)" line — so a region routed there
    // would be counted as a metadata-less TOOL and disappear into that aggregate.
    const regionRefs: string[] = []
    for (const target of targets) {
        if (target.kind === "block") blockRefs.push(`b${target.blockId}`)
        else if (target.kind === "async-region") regionRefs.push(target.ref)
        else callIDs.push(target.callID)
    }

    const items =
        callIDs.length === 0
            ? []
            : formatManagedItemsList(callIDs, toolMetadata, workingDirectory).map((line) =>
                  line.replace(/^->\s*/, "").replace(/^→\s*/, ""),
              )

    // Rendered by GROUP rather than in authored order. A block and a region each render as the
    // canonical form the agent reads and types — `bN`, `msgNNNN-task_result`.
    //
    // CP-040 §3.5.2 CORRECTS THE CLAIM THAT USED TO JUSTIFY THIS. The prior note said group
    // rendering was unobservable because "§4.5's domain-homogeneity rule makes one call all tool
    // refs or all block refs, so exactly one of these two lists is ever non-empty per call".
    // That premise no longer holds: domain homogeneity separates BLOCKS from everything else,
    // and a region ref is deliberately handled inside the body-tool loop precisely so one call
    // MAY carry ordinary compound refs and region refs together. So `items` and `regionRefs` can
    // both be non-empty, and group rendering becomes observable — a mixed call lists its tool
    // outputs first, then its regions, rather than in the order the agent typed them.
    //
    // Retained as group rendering anyway, now as a choice rather than a vacuous truth: the two
    // groups are rendered by different machinery (`formatManagedItemsList` folds tool outputs
    // into one aggregate line and cannot interleave), and authored order is preserved WITHIN
    // each group. Reordering across groups costs nothing an agent reads — the refs it typed all
    // appear, each in its own vocabulary.
    const all = [...items, ...regionRefs, ...blockRefs]
    return all.length > 0 ? all.join(", ") : "none"
}

export function formatSupersessionNotes(
    superseded: SupersededTarget[],
    refsByCallID: Map<string, string>,
): string[] {
    return superseded.map((target) => {
        const ref = refsByCallID.get(target.callID) ?? target.callID
        return `Replaced the previously queued ${target.tool} operation for ${ref}.`
    })
}

/**
 * CP-040 §3.5.2 — regions arrive as their OWN collection, for the reason `ManagedTarget`'s
 * docblock gives: a region has no call ID, so joining `targets` would mean synthesizing one, and
 * `isInsideStagedCompressRange` would then look it up in a list of call IDs that can never hold
 * it. The result was silence — a staged region extract-distill inside a compress range that will
 * fold it warned the agent about nothing.
 *
 * THE REGION NOTE IS NOT THE TOOL-OUTPUT NOTE WITH A DIFFERENT REF, and reusing that text would
 * have been worse than the silence it replaced. The tool-output note ends *"add it to the
 * compress's preserve"* — advice compress REJECTS for a region: `preserve` resolves a non-message
 * ref through `manageableIdMap`, which is callID-valued, so `msg0042-task_result` throws
 * `preserve ref … not found in range` (`compress.ts` preserve loop). What retains a promoted
 * callback is its MESSAGE ref, which the same loop routes to `preserveMessageIds` and step 3 of
 * §4.6's anchor order honours. So the note names `msgNNNN` — the argument that works.
 */
export function formatQueuedCompressSubsumptionNotes(
    state: SessionState,
    targets: QueueResultTarget[],
    tool: PrimaryQueueTool,
    regionTargets: readonly QueueResultRegionTarget[] = [],
): string[] {
    const notes: string[] = []
    for (const target of targets) {
        if (!isInsideStagedCompressRange(state.stagedOps, target.callID)) {
            continue
        }
        if (tool === "prune") {
            notes.push(
                `Note: ${target.ref} falls inside a queued compress range — the range removes it anyway; this prune is redundant within the range.`,
            )
        } else {
            notes.push(
                `Note: ${target.ref} falls inside a queued compress range — the range removal will subsume it; add it to the compress's preserve to keep the distilled output.`,
            )
        }
    }
    for (const target of regionTargets) {
        if (!isFoldedByStagedCompress(state.stagedOps, target.parentMessageId)) {
            continue
        }
        // The preserve argument is SPLIT FROM THE REGION REF ITSELF, not looked up in
        // `messageRefs.byRawId`. Both would usually agree — `assignMessageRefs` writes the two
        // directions together — but this derivation is guaranteed rather than usually right: a
        // region ref IS `msgNNNN-<tag>` (§3.2), and the agent typed it moments ago, so its left
        // half is exactly the message ref that resolves in preserve. A second map is a second
        // thing that can be stale, absent, or disagree with the ref this very note is reporting;
        // splitting cannot. The fallback below is for an unparseable ref only, which
        // `StagedRegionTarget.ref` excludes by construction.
        const messageRef = parseCompoundRef(target.ref)?.messageRef
        if (tool === "prune") {
            notes.push(
                `Note: ${target.ref} sits in a callback message a queued compress range folds — the range removes the whole message anyway; this prune is redundant within the range.`,
            )
        } else {
            notes.push(
                `Note: ${target.ref} sits in a callback message a queued compress range folds — the range removal will subsume it; add ${messageRef ?? target.parentMessageId} to the compress's preserve to keep the distilled output.`,
            )
        }
    }
    return notes
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.3 A3 (integration review correction pass 3) — extends
 * the message-only overlap check to the shared candidate-topology comparison: a shared SELECTED
 * message (`selectedSourceMessageIds` — removal ∪ compound-preserve-retained parent, on BOTH
 * sides) or a shared output-effect CALL ID (`outputEffects.map(e => e.callId)`).
 *
 * `raw` and `newTopology` are OPTIONAL and default to absent so the message-only call shape
 * keeps compiling and keeps its ORIGINAL, byte-identical behavior when neither is supplied —
 * proven by the "byte-identical for the message-only case" test below. The real production call
 * in `compress.ts` always supplies both.
 *
 * `newTopology` is the CALLER's OWN derived topology (`deriveExactCandidateTopology`), never raw
 * `manageableToolIds`/`preserveCallIds` — the caller has already run the SAME derivation this
 * function runs internally for every QUEUED op, so both sides of every comparison are
 * topology-derived, never a mix of raw and derived fields.
 *
 * WHY `outputEffects.callId`, NOT raw `manageableToolIds ∪ preserveCallIds` (correction from an
 * earlier Lane-3 pass). `outputEffects` has two properties raw `manageableToolIds` lacks: (1) it
 * NEVER contains a compound-preserved call — `deriveExactCandidateTopology` builds it
 * exclusively from `removableToolIds`, so "do not include compound-preserved calls as output
 * effects; selected-parent overlap covers them" is already the derivation's own invariant, not
 * something this function must separately enforce; and (2) it EXCLUDES every call whose parent
 * is message-ref-preserved (DD-U1 Option A total suppression). Raw `manageableToolIds` has
 * neither property: `compress.ts`'s existing, UNCHANGED range-walk loop that builds it never
 * consults `preserveMessageIds` at all, so a tool call sitting inside a message-ref-preserved
 * parent — genuinely inert under Option A, since that parent is neither removed nor retained by
 * this operation — still lands in `manageableToolIds`. Comparing raw `manageableToolIds` sets
 * would treat that inert call as a live claim and could reject a disjoint, legitimate stage over
 * a call this operation does not actually touch — the false conflict this Addendum's item 2
 * names. Comparing `outputEffects.callId` cannot: the derivation excludes that call before
 * either side of the comparison ever sees it.
 *
 * WHY "SELECTED" ALONE CATCHES THE REMOVAL-VS-RETAINED CASE (A-T8(a) / U-T10 / F-A8's
 * stage-time mirror), without a third, separately-coded check: `removable ⊆ selected` and
 * `retained ⊆ selected` hold for BOTH the new operation and every queued one, so if operation
 * A's removal set intersects operation B's retained set, A's `selectedSourceMessageIds` and B's
 * already intersect at that same message — a `selected`-vs-`selected` comparison subsumes it.
 *
 * WHY THIS NEVER PRODUCES A PARENT-ONLY FALSE CONFLICT: an EXTERNALLY-held parent (configured/
 * file/step/user/callback) that is not independently removed or compound-retained by either
 * operation never enters either operation's `selectedSourceMessageIds` at all — only removable
 * and compound-retained messages do — so this check has no way to treat a merely-shared external
 * hold as a conflict. Two operations whose only common object is such a parent, with disjoint
 * `outputEffects` call IDs, pass both checks below — exactly the case the Addendum requires to
 * remain legal.
 *
 * QUEUED-CANDIDATE FAILURE (§9.3 item 2's last sentence; POST-AUDIT CORRECTION to this
 * function's own prior behavior). A queued compress is RE-DERIVED here against CURRENT raw,
 * never read from its own (possibly stale) staged fields. Its typed failure has FOUR reasons,
 * and Rev3 §3.7.2 authorizes an UNCONDITIONAL new-stage block for exactly ONE of them —
 * `unresolved-preserve-targets` — never the other three. This function therefore calls the
 * SAME shared `assertNoStaleQueuedCompressPreserve` `compress.ts` already calls immediately
 * before it in production, but does so ITSELF, at the very top, before even the no-op early
 * return: reusing that one helper keeps exactly ONE canonical §3.7.2 string (rather than a
 * second, differently-worded refusal this function used to derive from
 * `describeCandidateTopologyFailureReason`'s own `unresolved-preserve-targets` arm), makes the
 * unconditional-block property independent of the new operation's shape, and — since this
 * suite's own tests call this function directly, not only through `compress.ts`'s ordering —
 * makes the function correct even when reached out of that production sequence.
 *
 * A queued op's OTHER three typed failures (`unresolved-removal-targets`,
 * `unresolved-output-targets`, `impossible-surviving-parent`) no longer fail the new stage
 * globally. Rather than treat an unresolvable queued candidate as blanket "no conflict" (the
 * defect this correction closes) or blanket "conflict" (this function's own prior, overbroad
 * behavior), each such op falls back to the INCUMBENT message-only overlap projection for
 * itself alone — `op.manageableMessageIds` as both its selected and removable set, no output/
 * surviving-parent sets — preserving any message-level conflict that projection can still
 * prove, exactly as the no-`raw`-supplied branch below already computes for the legacy
 * message-only call shape. A disjoint new compress is therefore no longer blocked merely
 * because some UNRELATED queued op's candidate happens to be stale for a reason that does not
 * bear on message-level overlap.
 *
 * An unresolved preserve target on the NEW operation's own side is not this function's concern:
 * `newTopology` is undefined only when no raw/topology was supplied at all (the legacy
 * message-only call shape); the real `compress.ts` call site fails closed BEFORE calling this
 * function if ITS OWN derivation is invalid (`deriveOrRejectNewCandidateTopology`, integration
 * verification item 4), so a partial/degraded topology is never passed here.
 *
 * INTEGRATION VERIFICATION ITEM 3 — selected-vs-selected is NOT sufficient by itself. It catches
 * removal-vs-authored-retained (A-T8(a): one operation retains a compound-preserved parent,
 * the other removes it — both operations' `selectedSourceMessageIds` include that parent) but
 * cannot catch removal-vs-EXTERNALLY-held-surviving-effect: an external-only parent (configured/
 * file/step/user/callback hold, no compound preserve) is INTENTIONALLY absent from
 * `selectedSourceMessageIds` — that is what "external-only parents never enter selection" means
 * — so if operation A removes message M outright while operation B has M as an external-only
 * parent hosting a `surviving-revision` effect, NEITHER operation's `selectedSourceMessageIds`
 * contains M, and the selected-vs-selected check above sees no overlap at all even though A's
 * removal would erase the very message B's surviving effect depends on existing. The two
 * additional checks below close this in BOTH directions: this operation's removable messages
 * against the OTHER's surviving-effect parents, and vice versa. A parent that is external-only
 * for BOTH sides with DISJOINT effects remains legal either way, since neither side's
 * `removableMessageIds` names it — exactly the case A-T8(c) requires to stay legal.
 */
export function validateNoStagedCompressOverlap(
    state: SessionState,
    manageableMessageIds: string[],
    raw?: RawMessageIndex,
    newTopology?: ExactCandidateTopology,
): void {
    // POST-AUDIT CORRECTION — checked FIRST, before even the no-op early return just below, so
    // an unresolved queued PRESERVE target blocks a new stage UNCONDITIONALLY (§3.7.2), never
    // merely a disjoint one. See this function's own "QUEUED-CANDIDATE FAILURE" doc comment
    // above for why this reuses the shared assertion rather than re-deriving a second message.
    if (raw) {
        assertNoStaleQueuedCompressPreserve(state, raw)
    }

    const currentSelected = newTopology
        ? new Set(newTopology.selectedSourceMessageIds)
        : new Set(manageableMessageIds)
    const currentOutputCallIds = newTopology
        ? new Set(newTopology.outputEffects.map((effect) => effect.callId))
        : new Set<string>()
    // Item 3 — this operation's own removable messages, and the parents of its own surviving
    // (never subsumed) output effects. `removableMessageIds` falls back to the plain message
    // list in the no-topology case, matching `currentSelected`'s own fallback; there is no
    // surviving-effect information at all without a derived topology.
    const currentRemovable = newTopology ? new Set(newTopology.removableMessageIds) : new Set(manageableMessageIds)
    const currentSurvivingParents = newTopology
        ? new Set(
              newTopology.outputEffects
                  .filter((effect) => effect.disposition === "surviving-revision")
                  .map((effect) => effect.parentMessageId),
          )
        : new Set<string>()

    if (
        currentSelected.size === 0 &&
        currentOutputCallIds.size === 0 &&
        currentRemovable.size === 0 &&
        currentSurvivingParents.size === 0
    ) {
        return
    }

    for (const op of state.stagedOps) {
        if (op.tool !== "compress") {
            continue
        }

        let opSelected: Set<string>
        let opOutputCallIds: Set<string>
        let opRemovable: Set<string>
        let opSurvivingParents: Set<string>
        if (raw) {
            const opCandidate = deriveOutputAuthorityCandidate(raw, op)
            if (!opCandidate.valid) {
                if (opCandidate.error.code === "unresolved-preserve-targets") {
                    // Structurally unreachable: the shared assertion at the top of this
                    // function already scans every staged compress op against this SAME raw
                    // and throws first on the identical `resolvePreserveParents` check this
                    // candidate's own derivation just failed. Guarded anyway rather than
                    // assumed away, matching this codebase's own defense-in-depth convention
                    // (`output-authority-fork-candidate.ts#remapMigrationBarrierRevision`) — a
                    // defect in the assertion above, or a future reordering of these two calls,
                    // must fail loudly here too, never silently degrade a stale preserve target
                    // into the message-only fallback below, which could report no conflict.
                    assertNoStaleQueuedCompressPreserve(state, raw)
                    throw new Error(opCandidate.error.message)
                }
                // POST-AUDIT CORRECTION — the other three candidate failures
                // (unresolved-removal-targets, unresolved-output-targets,
                // impossible-surviving-parent) do NOT globally block a disjoint new compress.
                // Fall back to the incumbent message-only overlap projection for THIS op alone
                // — set the same four fields the "no raw supplied" branch below sets, then fall
                // through to the SAME shared conflict checks every other branch uses (never a
                // second, duplicated copy of them), preserving any message conflict this
                // fallback can still prove. See this function's own "QUEUED-CANDIDATE FAILURE"
                // doc comment for the full rationale.
                opSelected = new Set(op.manageableMessageIds)
                opOutputCallIds = new Set()
                opRemovable = new Set(op.manageableMessageIds)
                opSurvivingParents = new Set()
            } else {
                opSelected = new Set(opCandidate.topology.selectedSourceMessageIds)
                opOutputCallIds = new Set(opCandidate.topology.outputEffects.map((effect) => effect.callId))
                opRemovable = new Set(opCandidate.topology.removableMessageIds)
                opSurvivingParents = new Set(
                    opCandidate.topology.outputEffects
                        .filter((effect) => effect.disposition === "surviving-revision")
                        .map((effect) => effect.parentMessageId),
                )
            }
        } else {
            // No raw index supplied — the legacy message-only comparison, unchanged.
            opSelected = new Set(op.manageableMessageIds)
            opOutputCallIds = new Set()
            opRemovable = new Set(op.manageableMessageIds)
            opSurvivingParents = new Set()
        }

        if ([...currentSelected].some((id) => opSelected.has(id))) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
        }
        if ([...currentOutputCallIds].some((id) => opOutputCallIds.has(id))) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
        }
        // Item 3 — both directions of removal-vs-external-surviving-effect, explicit because
        // neither side's parent enters `selectedSourceMessageIds` when survival is solely
        // external, so the selected-vs-selected check above cannot see this conflict.
        if ([...currentRemovable].some((id) => opSurvivingParents.has(id))) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
        }
        if ([...opRemovable].some((id) => currentSurvivingParents.has(id))) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
        }
    }
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.7.2 — refuses to stage a NEW compress when an ALREADY
 * QUEUED compress has a preserve target that no longer resolves against current raw. Named
 * "assert" rather than "validate" to distinguish its unconditional-failure-mode role (there is
 * no legal path where a genuinely stale queued target should let staging proceed) from
 * `validateNoStagedCompressOverlap`'s conflict-detection role.
 */
export function assertNoStaleQueuedCompressPreserve(state: SessionState, raw: RawMessageIndex): void {
    for (const op of state.stagedOps) {
        if (op.tool !== "compress") continue
        const resolution = resolvePreserveParents(raw, op.preserveCallIds)
        if (!resolution.resolved) {
            const refOrCallId = refForCallID(state, resolution.unresolvedCallIds[0])
            throw new Error(
                `Queued compress operation #${op.seq} has stale preserve target ${refOrCallId}. ` +
                    "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                    "queued compress operation; run it, then re-stage from current refs.",
            )
        }
    }
}

export function formatCompressCompositionNotes(
    state: SessionState,
    manageableToolIds: string[],
    preserveCallIds: Set<string>,
): string[] {
    const notes: string[] = []
    const candidateIds = new Set([...manageableToolIds, ...preserveCallIds])
    for (const callID of candidateIds) {
        if (!state.stagedPrimaryTargets.has(callID)) {
            continue
        }
        const ref = refForCallID(state, callID)
        const tool = stagedPrimaryToolFor(state, callID)
        if (tool === null) {
            continue
        }

        if (tool === "extract-distill" && preserveCallIds.has(callID)) {
            notes.push(`preserved: queued extract-distill output for ${ref} rides alongside the summary.`)
            continue
        }
        if (tool === "prune" && preserveCallIds.has(callID)) {
            notes.push(`preserved ref ${ref} is queued for prune — it will render as a removal stub.`)
            continue
        }
        if (tool === "extract-distill") {
            notes.push(
                `Note: ${ref} is queued for extract-distill and falls inside this range — the range removal will subsume it; add it to preserve to keep the distilled output.`,
            )
        } else {
            notes.push(
                `Note: ${ref} is queued for prune and falls inside this range — the range removes it anyway; the prune is redundant within the range.`,
            )
        }
    }
    return notes
}

export function buildQueuedProjectionLines(
    state: SessionState,
    config: PluginConfig,
): string[] {
    const totals = stagedTotals(state)
    const lines = [
        `Queue: ${totals.opCount} operations, ~${formatTokenCount(totals.plannedTotal)} planned.`,
    ]

    const lastTokens = state.contextAwareness.lastTokenCount
    const displayCeiling = getDisplayCeiling(state)
    if (lastTokens === null || displayCeiling <= 0) {
        return lines
    }

    const projectedTokens = Math.max(0, lastTokens - totals.plannedTotal)
    const projectedPct = Math.round((projectedTokens / displayCeiling) * 100)
    const currentPct = Math.round((lastTokens / displayCeiling) * 100)
    const boundary = getEffectiveInputBoundary(state, config) ?? state.modelContextLimit ?? displayCeiling
    const remaining = Math.max(0, boundary - projectedTokens)
    lines.push(
        `Projected after execution: ~${projectedPct}% (~${formatTokenCount(remaining)} before model input limit) — currently ~${currentPct}%.`,
    )

    const floorTokens = getOverManagementFloorTokens(state, config)
    if (floorTokens !== null && projectedTokens < floorTokens) {
        const floorPct = Math.round((floorTokens / displayCeiling) * 100)
        lines.push(
            `Note: executing this queue would take context to ~${projectedPct}%, below this cycle's over-management floor (~${floorPct}%) — the phase would close as over-managed. Trim or proceed by your judgment.`,
        )
    }

    return lines
}

export function formatGroupedExecutionLines(summaries: AppliedStagedOperationSummary[]): string[] {
    return ["prune", "extract-distill", "compress"].flatMap((toolName) => {
        const group = summaries.filter((summary) => summary.tool === toolName)
        if (group.length === 0) return []
        const before = group.reduce((sum, summary) => sum + (summary.beforeTokens ?? 0), 0)
        const after = group.reduce((sum, summary) => sum + summary.afterTokens, 0)
        const blockIds = group
            .map((summary) => summary.blockId)
            .filter((blockId): blockId is number => blockId !== undefined)
        const blockSuffix =
            blockIds.length === 0
                ? ""
                : blockIds.length === 1
                  ? ` (block b${blockIds[0]})`
                  : ` (blocks ${blockIds.map((blockId) => `b${blockId}`).join(", ")})`
        return [
            `- ${toolName} ×${group.length}: ~${formatTokenCountUi(before, false)} → ~${formatTokenCountUi(after, false)}${blockSuffix}`,
        ]
    })
}

function isInsideStagedCompressRange(ops: StagedOperation[], callID: string): boolean {
    return ops.some((op) => op.tool === "compress" && op.manageableToolIds.includes(callID))
}

/**
 * CP-040 §3.5.2 — the region's membership test, and it is deliberately keyed on
 * `manageableMessageIds` rather than on range span.
 *
 * That list holds the messages the compress will REMOVE, after §4.6's anchor order has already
 * run. A callback that anchors — unpromoted and Task-protected, explicitly `preserve`d, held by a
 * protected co-part, held by a file-pattern or step hold, or in the `retryable` window — never
 * reaches it. So this fires exactly when the region will actually be subsumed, and stays silent
 * when the range merely spans a callback that survives it. Testing span instead would warn on
 * every compress crossing any callback.
 */
function isFoldedByStagedCompress(ops: StagedOperation[], messageId: string): boolean {
    return ops.some((op) => op.tool === "compress" && op.manageableMessageIds.includes(messageId))
}

function stagedPrimaryToolFor(
    state: SessionState,
    callID: string,
): PrimaryQueueTool | null {
    for (const op of state.stagedOps) {
        // CP-033 §4.5 / CP-040 §3.5.2 — this answers "which primary tool has queued THIS CALL
        // ID". Neither a block nor a region queues one, so both payload-bearing variants are
        // subtracted before the field is read. The region's own answer is
        // `stagedRegionToolFor(state, regionKey)`, keyed over its own domain.
        if (
            !isBlockPrune(op) &&
            !isRegionPrune(op) &&
            op.tool === "prune" &&
            op.callIDs.includes(callID)
        ) {
            return "prune"
        }
        if (!isRegionExtractDistill(op) && op.tool === "extract-distill" && op.callID === callID) {
            return "extract-distill"
        }
    }
    return null
}

function refForCallID(state: SessionState, callID: string): string {
    for (const [ref, mappedCallID] of state.manageableIdMap) {
        if (mappedCallID === callID) {
            return ref
        }
    }
    return callID
}

function getOverManagementFloorTokens(
    state: SessionState,
    config: PluginConfig,
): number | null {
    if (!config.contextAwareness?.hardFloor?.enabled || state.resetActive) {
        return null
    }
    if (state.managementEntryTokenCount <= 0) {
        return null
    }
    return state.managementEntryTokenCount * config.contextAwareness.hardFloor.retentionPct
}

import { candidateTopologiesOverlap, deriveOutputAuthorityCandidate, deriveExactCandidateTopologyFromStagedOperation, type CompressTopologyInput } from "../state/exact-candidate-topology"
import { createCertifiedSiblingValuer, CertifiedClosurePresentationError } from "../messages/certified-closure-valuation"
import type { StagedCompressOperation } from "../state/types"
import type { PluginConfig } from "../config"
import type { RawMessageIndex, SessionState, StagedOperation, ToolParameterEntry, WithParts } from "../state"
import type { AppliedStagedOperationSummary, SupersededTarget } from "../state/staged-queue"
import {
    isRegionExtractDistill,
    isRegionPrune,
    regionTargetsOf,
    stagedPrimaryToolFor,
    stagedTotals,
    countedContributions,
} from "../state/staged-queue"
import { formatSignedTopologyTokens, formatTopologyTokens } from "../messages/topology-surface"
import { getDisplayCeiling, getEffectiveInputBoundary, isKeptMessageCurrent, isMessageOutsideModelView } from "../shared-utils"
import { getCapacityFigure } from "../state/context-count"
import { formatManagedItemsList, formatTokenCount as formatTokenCountUi } from "../ui/utils"
import { parseCompoundRef } from "../messages/utils"
import { resolvePreserveParents } from "../state/preserve-parent-resolver"
import { omittedPlanReasoning, resolveRemovalRoute } from "../messages/reasoning-credit"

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
    // CP-ctx-063: `referencing` → `carrying`. Under C1 a *reference* is exactly what does NOT
    // carry — a prose mention leaves the block undisposed and earns arm e — so this model-visible
    // guidance was telling the agent to do the one thing that fails. `carrying` is the verb
    // `compress.md:53`/`:55` already own. It states no POSITION, so the single-home invariant is
    // untouched and the rule's token stays at exactly three surfaces.
    "Overlaps a queued compress range. Execute the queue first and compress the combined region carrying (bN), or re-queue one compress covering the union; to correct a staged compress, run `icm-cmd queue-clear compress` then re-queue."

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
 * THE REGION NOTE IS NOT THE TOOL-OUTPUT NOTE WITH A DIFFERENT REF. The two differ in WHAT IS
 * REMOVED, and CP-ctx-057 C2.4 keeps that distinction while dropping the advice both used to
 * carry: an ordinary output inside a queued range is removed whether its message goes or its
 * message is retained by a preserved sibling (CP-ctx-054 Rev3 §3.1 item 4), so its note says
 * "removes ${ref}"; a region is removed WITH the callback message that carries it, so its note
 * says "the message containing ${ref}".
 *
 * NEITHER NOTE NAMES A REMEDY (C2.3's standard, user-approved 2026-09-09). A composition note
 * supplies a fact the agent may not have noticed and nothing else; `system.md:61` and `:69`
 * single-home `preserve` and the staging protocol, and a directive that restates them competes
 * with the standing text. The prune-side notes are gone entirely rather than rewritten, because
 * a prune inside a range that removes it anyway has no consequence the agent could act on.
 *
 * The compress-second region note in `formatCompressCompositionNotes` reports the argument the
 * agent actually passed. A callback region remains below compress's message selection scale, so
 * its `msgNNNN-task_result` ref is rejected while its containing `msgNNNN` message ref is the
 * valid whole-message selector. Synchronous tool-output compound refs resolve separately from
 * body-tool admission; this note recommends no remedy.
 */
export function formatQueuedCompressSubsumptionNotes(
    state: SessionState,
    targets: QueueResultTarget[],
    tool: PrimaryQueueTool,
    regionTargets: readonly QueueResultRegionTarget[] = [],
): string[] {
    const notes: string[] = []

    // C2.4 — THE PRUNE SIDE OF BOTH LOOPS IS DELETED, NOT REWRITTEN. A queued prune inside a
    // range that removes the same content reports an outcome with no consequence the agent
    // could act on: both remove it. Returning early is the whole prune behaviour now, and the
    // T-3 matrix pins that silence directly rather than inferring it from an absent substring.
    if (tool !== "extract-distill") {
        return notes
    }

    for (const target of targets) {
        if (!isInsideStagedCompressRange(state.stagedOps, target.callID)) {
            continue
        }
        // "removes ${target.ref}", NOT "the message containing" it: `isInsideStagedCompressRange`
        // tests the removable OUTPUTS, and an ordinary output inside a queued range is removed
        // whether its message goes or its message is retained by a preserved sibling.
        notes.push(
            `Note: a queued compression removes ${target.ref}, including its queued extract-distill result.`,
        )
    }
    for (const target of regionTargets) {
        if (!isFoldedByStagedCompress(state.stagedOps, target.parentMessageId)) {
            continue
        }
        // "the message containing" it, because `isFoldedByStagedCompress` tests the removable
        // MESSAGES and a region is removed with the callback message that carries it.
        notes.push(
            `Note: a queued compression removes the message containing ${target.ref}, including its queued extract-distill result.`,
        )
    }
    return notes
}

/** Incumbent v6 overlap authority: directly removable message sets only. */
export function hasStagedUnitOverlap(
    state: SessionState,
    manageableMessageIds: readonly string[],
): boolean {
    const current = new Set(manageableMessageIds)
    if (current.size === 0) {
        return false
    }
    return state.stagedOps.some(
        (op) =>
            op.tool === "compress" &&
            op.manageableMessageIds.some((messageId) => current.has(messageId)),
    )
}

export function validateNoStagedCompressOverlap(
    state: SessionState,
    raw: RawMessageIndex,
    // Accepts a pre-stage draft: the caller runs this guard BEFORE `stageOperation` stamps
    // `seq`/`counterEpoch`, and topology comparison needs neither.
    proposed: CompressTopologyInput,
): void {
    const current = deriveOutputAuthorityCandidate(raw, proposed)
    if (!current.valid) throw new Error(current.error.message)
    for (const op of state.stagedOps) {
        if (op.tool !== "compress") continue
        const queued = deriveOutputAuthorityCandidate(raw, op)
        if (!queued.valid) throw new Error(queued.error.message)
        if (op.anchorMessageId === proposed.anchorMessageId ||
            op.consumedBlockIds.some((id) => proposed.consumedBlockIds.includes(id)) ||
            candidateTopologiesOverlap(current.topology, queued.topology)) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
        }
    }
}

/**
 * Rev3 §3.7.2's narrow live exception: an authored preserve target that went stale blocks every
 * later compress stage until the queued compress work is cleared and re-authored.
 *
 * CP-ctx-061 §3.3 — the staleness question is CURRENT-VIEW scale, and it covers BOTH preserve
 * populations. A parent can still be present in raw history while an intervening compression or a
 * native compaction has taken it out of the model's view; honoring a retention commitment against
 * a message the model can no longer see is exactly the raw-membership hole the stage-time gate
 * closes, and a queued operation must not sneak it in through the back door. Message-ref preserves
 * are checked on the same footing as compound ones — a whole-message retention that has gone stale
 * is no more honorable than a stale output.
 */
export function assertNoStaleQueuedCompressPreserve(
    state: SessionState,
    raw: RawMessageIndex,
    messages: readonly WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
): void {
    const stale = (op: StagedCompressOperation, label: string): Error =>
        new Error(
            `Queued compress operation #${op.seq} has stale preserve target ${label}. ` +
                "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                "queued compress operation; run it, then re-stage from current refs.",
        )
    const parentIsCurrent = (messageId: string): boolean => {
        // Resolve through the index into the SAME array the index was built from, exactly as
        // `compress.ts`'s `indexedMessage` does — `messagesById` holds a deep-readonly view, and
        // the shared current-view predicate takes the live message.
        const index = raw.messageIndexById.get(messageId)
        const message = index === undefined ? undefined : messages[index]
        if (!message) return false
        return !isMessageOutsideModelView(state, message, compressionOmittedMessageIds)
    }
    const keptMessageIsCurrent = (messageId: string): boolean => {
        const index = raw.messageIndexById.get(messageId)
        const message = index === undefined ? undefined : messages[index]
        return message !== undefined && isKeptMessageCurrent(state, message, compressionOmittedMessageIds)
    }
    for (const op of state.stagedOps) {
        if (op.tool !== "compress") continue
        const resolution = resolvePreserveParents(raw, op.preserveCallIds)
        if (!resolution.resolved) {
            throw stale(op, refForCallID(state, resolution.unresolvedCallIds[0], op))
        }
        for (const pair of resolution.pairs) {
            if (!parentIsCurrent(pair.parentMessageId)) {
                throw stale(op, refForCallID(state, pair.callId, op))
            }
        }
        for (const messageId of op.outputAuthorityEvidence.messagePreserveIds) {
            // CP-ctx-101 (fifth review B1): a whole-message keep is judged by the predicate admission and execution
            // use, so a current keep of a refused row (unomitted, not natively compacted) is not stale.
            if (!keptMessageIsCurrent(messageId)) {
                // §3.4 — the message domain keeps the stable reverse map; no second label field.
                throw stale(op, state.messageRefs.byRawId.get(messageId) ?? messageId)
            }
        }
    }
}

/**
 * CP-ctx-057 C2.1 — the two identity domains arrive NAMED and SEPARATE.
 *
 * The formatter needed message-domain inputs, not a new accounting algorithm. Regions are
 * deliberately absent from `stagedPrimaryTargets`, `manageableToolIds`, `preserveCallIds` and
 * `primaryTargetsFor`, and this type does not change that: a region contributes no call ID, so
 * mixing an `AsyncRegionKey` into a call-ID `Set<string>` is the collision shape the wave-end
 * audit already found in `regionGrantKey`. The region loop below answers its question over its
 * own domain instead.
 */
export interface CompressCompositionTargets {
    manageableToolIds: readonly string[]
    preserveCallIds: ReadonlySet<string>
    manageableMessageIds: readonly string[]
    preserveMessageIds: ReadonlySet<string>
}

export function formatCompressCompositionNotes(
    state: SessionState,
    targets: CompressCompositionTargets,
): string[] {
    const notes: string[] = []
    const candidateIds = new Set([...targets.manageableToolIds, ...targets.preserveCallIds])
    for (const callID of candidateIds) {
        if (!state.stagedPrimaryTargets.has(callID)) {
            continue
        }
        const ref = refForCallID(state, callID)
        const tool = stagedPrimaryToolFor(state, callID)
        if (tool === null) {
            continue
        }

        if (tool === "extract-distill" && targets.preserveCallIds.has(callID)) {
            // C2.4 — DELETED. A distilled output riding alongside the summary is exactly the
            // outcome the agent asked for by preserving it; confirming it carries no fact.
            continue
        }
        if (tool === "prune" && targets.preserveCallIds.has(callID)) {
            notes.push(`Note: ${ref} is in \`preserve\` and queued for prune; it remains as a removal stub.`)
            continue
        }
        if (tool === "extract-distill") {
            notes.push(`Note: the range removes ${ref}, including its queued extract-distill result.`)
        }
        // C2.4 — DELETED. A queued prune inside a range that removes it anyway has no
        // consequence to act on.
    }

    // -----------------------------------------------------------------------------------
    // C2.2 — the sibling region loop, decided in the MESSAGE domain.
    //
    // THE THIRD BRANCH (silence) IS THE DEFAULT, NOT AN EDGE CASE, and that is why membership
    // is tested against `manageableMessageIds` rather than the range span. That list holds the
    // messages the compress will actually REMOVE, after §4.6's anchor order has run. A callback
    // excluded by any of seven guards — file/step hold, ambiguous delivery step, Task protection
    // without a grant, the `retryable` window, explicit preserve, protected user message, or a
    // protected co-part — is inside the span and absent from the list. Whenever
    // `compress.protectedTools` holds `task` (the default before CP-ctx-067 Part A emptied it),
    // the Task-protection exclusion alone fires for EVERY unpromoted callback, so testing span
    // would warn on nearly every compress that crosses one. Span is not subsumption.
    //
    // Branch order is unambiguous because the two sets are disjoint: `manageableMessageIds` is
    // built by a loop that `continue`s on an explicit preserve before it pushes.
    // -----------------------------------------------------------------------------------
    const removedMessageIds = new Set(targets.manageableMessageIds)
    for (const op of state.stagedOps) {
        const regionPrune = isRegionPrune(op)
        const regionDistill = isRegionExtractDistill(op)
        if (!regionPrune && !regionDistill) {
            continue
        }
        // Queue order, then each operation's own authored target order — last-write-wins
        // staging already leaves a single current owner for any given region.
        for (const target of regionTargetsOf(op)) {
            if (removedMessageIds.has(target.parentMessageId)) {
                if (regionDistill) {
                    notes.push(
                        `Note: the range removes the message containing ${target.ref}, including its queued extract-distill result.`,
                    )
                }
                // A queued prune here is silent: both remove it.
                continue
            }
            if (targets.preserveMessageIds.has(target.parentMessageId)) {
                if (regionPrune) {
                    // Split from the region ref itself rather than looked up in a second map:
                    // a region ref IS `msgNNNN-<tag>`, so its left half is exactly the message
                    // ref the agent passed to `preserve`. A map is a second thing that can be
                    // stale or disagree with the ref this very note reports; splitting cannot.
                    const messageRef = parseCompoundRef(target.ref)?.messageRef ?? target.parentMessageId
                    notes.push(
                        `Note: ${messageRef} is in \`preserve\`, and ${target.ref} is queued for prune; the region remains as a removal stub.`,
                    )
                }
                // A queued extract-distill here is silent: preserving the parent produces
                // exactly the outcome the agent asked for.
                continue
            }
            // Third branch — the range spans a callback that survives on its own anchor,
            // protection or retryability. Nothing is subsumed, so nothing is reported.
        }
    }
    return notes
}

/** CP-ctx-067 B4: a stage failure is not an application failure — nothing was queued. */
export class CompressStagingValuationError extends Error {
    constructor(readonly cause: unknown) {
        const ref = cause instanceof CertifiedClosurePresentationError ? cause.outputRef : null
        const opening = ref
            ? `ICM could not value one tool output this compress would prune (${ref}); `
            : "ICM could not value the tool outputs this compress would prune; "
        const move = ref && cause instanceof CertifiedClosurePresentationError && cause.reach === "out-of-view"
            ? "Use a range that excludes that output's message."
            : ref
              ? "Put that output in `preserve`, or use a range that excludes its message."
              : "Use a different range, or preserve the outputs you want to keep."
        super(opening + "this compress was not queued. " + move)
        this.name = "CompressStagingValuationError"
    }
}

export function valueCompressStagingSiblings(
    state: SessionState,
    messages: WithParts[],
    operation: Omit<StagedCompressOperation, "seq" | "counterEpoch">,
    raw: RawMessageIndex,
): number {
    try {
        const provisionalSeq = state.stagedOps.reduce((max, op) => Math.max(max, op.seq), 0) + 1
        const candidate = deriveExactCandidateTopologyFromStagedOperation(
            raw, { ...operation, seq: provisionalSeq },
        )
        if (!candidate.valid) throw new Error(`Compress staging topology: ${candidate.reason}`)
        // No kept parent / induced sibling: do not resolve or count a sibling snapshot.
        if (!candidate.topology.outputEffects.some((effect) => effect.disposition === "surviving-revision")) return 0
        return createCertifiedSiblingValuer(state, messages)(candidate.topology.outputEffects)
    } catch (error) {
        throw new CompressStagingValuationError(error)
    }
}

/** Counted, rather than raw staging totals: body operations subsumed by a compress count once. */
export function countedQueueTotal(state: SessionState, messages: readonly WithParts[]): number {
    const contributions = countedContributions(state.stagedOps, messages)
    return state.stagedOps.reduce((sum, op) => sum + (contributions.get(op.seq)?.ordinary ?? 0) +
        (op.tool === "compress" ? op.siblingEstimate ?? 0 : 0), 0)
}

export function buildQueuedProjectionLines(
    state: SessionState,
    config: PluginConfig,
    messages: readonly WithParts[] = [],
): string[] {
    const totals = stagedTotals(state)
    // CP-ctx-084 C-8: the composed (counted) total, less the compress reasoning ICM will not credit where the
    // removal-credit policy holds. Both rendered lines below use it; log totals elsewhere stay raw.
    const plannedTotal =
        countedQueueTotal(state, messages) -
        omittedPlanReasoning(state.stagedOps, resolveRemovalRoute(state, messages))
    const lines = [
        `Queue: ${totals.opCount} operation${totals.opCount === 1 ? "" : "s"}, ~${formatSignedTopologyTokens(plannedTotal)} planned.`,
    ]

    const figure = getCapacityFigure(state)
    const lastTokens = figure?.count ?? null
    const displayCeiling = getDisplayCeiling(state)
    if (lastTokens === null || displayCeiling <= 0) {
        return lines
    }

    const projectedTokens = Math.max(0, lastTokens - plannedTotal)
    const projectedPct = Math.round((projectedTokens / displayCeiling) * 100)
    const currentPct = Math.round((lastTokens / displayCeiling) * 100)
    const boundary = getEffectiveInputBoundary(state, config) ?? state.modelContextLimit ?? displayCeiling
    if (figure?.currency.kind === "projection" && figure.requiresPValuation) {
        lines.push(`Currently: ~${currentPct}% (~${formatTopologyTokens(Math.max(0, boundary - lastTokens))} before model input limit).`)
        return lines
    }
    const remaining = Math.max(0, boundary - projectedTokens)
    lines.push(
        `Projected after execution: ~${projectedPct}% (~${formatTopologyTokens(remaining)} before model input limit) — currently ~${currentPct}%.`,
    )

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

// `stagedPrimaryToolFor` MOVED to `state/staged-queue.ts` (CP-ctx-047 §4.3), beside the region
// sibling whose docblock already called this "the callID form". It was private here and needed by
// `enumerate`'s `queued: <op>` field; relocating beats exporting because the pair then shares one
// home, and beats writing a second because two implementations would be free to disagree about
// which payload-bearing variants get subtracted — the one thing this function is.

/**
 * CP-ctx-061 §3.4 — name a stale preserve target the way the AGENT addressed it.
 *
 * The staged label comes first because it is the only source that survives the map's phase
 * lifetime AND covers an output the body map never admitted — the whole population this CP makes
 * preservable. The body-map reverse scan stays as the second source for operations staged before
 * labels existed (or by a fixture that omits them), and the raw CallID is the truthful floor.
 */
function refForCallID(
    state: SessionState,
    callID: string,
    /** The operation whose own label should win, when the caller has one in hand. */
    preferOp?: StagedCompressOperation,
): string {
    const labelIn = (op: StagedOperation): { ref: string; callID: string } | undefined =>
        op.tool === "compress"
            ? op.preserveRefLabels?.find((entry) => entry.callID === callID)
            : undefined
    let labelled = preferOp ? labelIn(preferOp) : undefined
    if (!labelled) {
        for (const op of state.stagedOps) {
            labelled = labelIn(op)
            if (labelled) break
        }
    }
    if (labelled) {
        return labelled.ref
    }
    for (const [ref, mappedCallID] of state.manageableIdMap) {
        if (mappedCallID === callID) {
            return ref
        }
    }
    return callID
}

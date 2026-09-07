import { candidateTopologiesOverlap, deriveOutputAuthorityCandidate, type CompressTopologyInput } from "../state/exact-candidate-topology"
import type { StagedCompressOperation } from "../state/types"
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
import { resolvePreserveParents } from "../state/preserve-parent-resolver"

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
 * Rev3 §3.7.2's narrow live exception: an authored compound-preserve target that went stale
 * blocks every later compress stage until the queued compress work is cleared and re-authored.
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

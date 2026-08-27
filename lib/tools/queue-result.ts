import type { PluginConfig } from "../config"
import type { SessionState, StagedOperation, ToolParameterEntry } from "../state"
import type { AppliedStagedOperationSummary, SupersededTarget } from "../state/staged-queue"
import { isBlockPrune, stagedTotals } from "../state/staged-queue"
import { formatTokenCount } from "../messages/inject"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { formatManagedItemsList, formatTokenCount as formatTokenCountUi } from "../ui/utils"

export interface QueueResultTarget {
    ref: string
    callID: string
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

/** Convenience for the common all-tool-output case, so callers do not hand-map at each site. */
export function toolOutputTargets(callIDs: readonly string[]): ManagedTarget[] {
    return callIDs.map((callID) => ({ kind: "tool-output", callID }))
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
    for (const target of targets) {
        if (target.kind === "block") blockRefs.push(`b${target.blockId}`)
        else callIDs.push(target.callID)
    }

    const items =
        callIDs.length === 0
            ? []
            : formatManagedItemsList(callIDs, toolMetadata, workingDirectory).map((line) =>
                  line.replace(/^->\s*/, "").replace(/^→\s*/, ""),
              )

    // Rendered by GROUP rather than in authored order. Unobservable today and stated rather
    // than engineered around: §4.5's domain-homogeneity rule makes one call all tool refs or
    // all block refs, so exactly one of these two lists is ever non-empty per call. A block
    // renders as its canonical `bN` — the one form the agent reads and types.
    const all = [...items, ...blockRefs]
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

export function formatQueuedCompressSubsumptionNotes(
    state: SessionState,
    targets: QueueResultTarget[],
    tool: PrimaryQueueTool,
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
    return notes
}

export function validateNoStagedCompressOverlap(
    state: SessionState,
    manageableMessageIds: string[],
): void {
    const current = new Set(manageableMessageIds)
    if (current.size === 0) {
        return
    }
    for (const op of state.stagedOps) {
        if (op.tool !== "compress") {
            continue
        }
        if (op.manageableMessageIds.some((messageId) => current.has(messageId))) {
            throw new Error(STAGED_COMPRESS_OVERLAP_GUIDANCE)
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

function stagedPrimaryToolFor(
    state: SessionState,
    callID: string,
): PrimaryQueueTool | null {
    for (const op of state.stagedOps) {
        // CP-033 §4.5 — this answers "which primary tool has queued THIS call ID", and a block
        // prune queues none. `!isBlockPrune` first, so the block variant is skipped rather than
        // asked for a `callIDs` it does not carry.
        if (!isBlockPrune(op) && op.tool === "prune" && op.callIDs.includes(callID)) {
            return "prune"
        }
        if (op.tool === "extract-distill" && op.callID === callID) {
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

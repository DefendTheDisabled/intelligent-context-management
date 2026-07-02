import type { PluginConfig } from "../config"
import type { SessionState, StagedOperation, ToolParameterEntry } from "../state"
import type { SupersededTarget } from "../state/staged-queue"
import { stagedTotals } from "../state/staged-queue"
import { formatTokenCount } from "../messages/inject"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { formatManagedItemsList } from "../ui/utils"

export interface QueueResultTarget {
    ref: string
    callID: string
}

export type PrimaryQueueTool = "prune" | "extract-distill"

export function formatInlineManagedTargets(
    callIDs: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
): string {
    const items = formatManagedItemsList(callIDs, toolMetadata, workingDirectory).map((line) =>
        line.replace(/^->\s*/, "").replace(/^→\s*/, ""),
    )
    return items.length > 0 ? items.join(", ") : "none"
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

function isInsideStagedCompressRange(ops: StagedOperation[], callID: string): boolean {
    return ops.some((op) => op.tool === "compress" && op.manageableToolIds.includes(callID))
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

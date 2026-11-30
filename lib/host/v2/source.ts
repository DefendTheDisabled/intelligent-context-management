export interface ModelRef {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
}

import type { WithParts } from "../../state/types"
export interface V2Source {
    row: {
        id: string
        type: string
        description?: string
        metadata?: Record<string, unknown>
        nativeWindow?: boolean
        reasoningDropped?: boolean
        /** CP-ctx-101 C1: Core sends nothing from this row (a refused response); present only when true. */
        replayExcluded?: true
        textPartID?: string
    }
    request?: { agent: string; model: ModelRef }
}
export const v2Turn = (message: WithParts): boolean =>
    ["user", "synthetic", "skill", "location-switched"].includes(message.host!.row.type)
/** The addressable As body, not the keep-only physical checkpoint wrapper. */
export const isSummaryCompaction = (message: WithParts): boolean =>
    message.host?.row.type === "compaction" &&
    !message.host.row.nativeWindow &&
    message.info.role === "assistant" &&
    message.info.summary === true

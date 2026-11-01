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
        reasoningAsText?: boolean
        reasoningDropped?: boolean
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
export function operationalUser(message: WithParts): WithParts | null {
    if (!message.host) return message
    const request = message.host.request
    if (message.info.role !== "user" || !request) return null
    return {
        ...message,
        info: {
            ...message.info,
            agent: request.agent,
            model: { providerID: request.model.providerID, modelID: request.model.id },
        } as WithParts["info"],
    }
}

import type { SessionState, WithParts } from "./types"
import { effectiveDelivery } from "../request-context"
import { readNoticeMarker } from "../messages/notice"

/** Process-only cadence and first-sight evidence. No notice text or failed outcome is persisted. */
export interface NoticeLifetime {
    key: string | null
    firstResponseID: string | null
    /** The immediately preceding preparation that actually contained the notice. */
    lastResponseID: string | null
    requestOnly: boolean
    epoch?: number
}

export interface NoticeDeliveryState {
    firstPreparation: boolean
    restartPhaseDue: boolean
    phaseLine: string | null
    thresholdBand: string | null
    checkpointAnnouncedEpoch: number | null
    resetAvailabilityDue: boolean
    footer: string | null | undefined
    footerStored: boolean
    checkpoint: NoticeLifetime | null
    management: NoticeLifetime | null
    checkpointEvidence: boolean
    managementEvidence: boolean
}

export const createNoticeDeliveryState = (): NoticeDeliveryState => ({
    firstPreparation: true,
    restartPhaseDue: false,
    phaseLine: null,
    thresholdBand: null,
    checkpointAnnouncedEpoch: null,
    resetAvailabilityDue: false,
    footer: undefined,
    footerStored: false,
    checkpoint: null,
    management: null,
    checkpointEvidence: false,
    managementEvidence: false,
})

/** Completeness is the stored marker plus its part, not text imitating the host wrapper. */
export function containsIcmNotice(messages: readonly WithParts[], key?: string): boolean {
    return messages.some((message) => {
        const marker = readNoticeMarker(message.info)
        return (
            marker?.producer === "icm" &&
            (key === undefined || marker.key === key) &&
            Array.isArray(message.parts) &&
            message.parts.length > 0
        )
    })
}

function responseEvidence(
    lifetime: NoticeLifetime | null,
    messages: readonly WithParts[],
    responseID?: string,
): boolean {
    if (lifetime?.requestOnly) return true
    return (
        !!lifetime?.lastResponseID &&
        lifetime.lastResponseID !== responseID &&
        messages.some(
            (message) =>
                message.info.role === "assistant" && message.info.id === lifetime.lastResponseID,
        )
    )
}

/** Sample BEFORE accounting. The response preceding first presentation is never eligible. */
export function beginNoticePreparation(state: SessionState, messages: readonly WithParts[]): void {
    const notice = state.noticeDelivery
    notice.restartPhaseDue = notice.firstPreparation && containsIcmNotice(messages)
    if (!state.assessmentCheckpointActive || notice.checkpoint?.epoch !== state.checkpointEpoch) {
        notice.checkpoint = null
    }
    if (!state.contextAwareness.managementPhaseActive || !state.managementPhaseActiveLastStep) {
        notice.management = null
    }
    const allowed = effectiveDelivery(state.requestContext) === "allow"
    notice.checkpointEvidence =
        (!notice.checkpoint && allowed) ||
        responseEvidence(notice.checkpoint, messages, state.requestContext.responseID)
    notice.managementEvidence =
        (!notice.management && allowed) ||
        responseEvidence(notice.management, messages, state.requestContext.responseID)
}

/** Sample the FINAL derived view, after management and withholding, before adding ICM tags. */
export function observeNoticePresentation(
    state: SessionState,
    messages: readonly WithParts[],
): void {
    const responseID = state.requestContext.responseID
    if (!responseID) return
    for (const lifetime of [state.noticeDelivery.checkpoint, state.noticeDelivery.management]) {
        if (lifetime && !lifetime.requestOnly) {
            const included = !!lifetime.key && containsIcmNotice(messages, lifetime.key)
            lifetime.lastResponseID = included ? responseID : null
            if (included && !lifetime.firstResponseID) lifetime.firstResponseID = responseID
        }
    }
}

/** The unchanged request-only carrier presents a lifetime immediately, without an H2 writer. */
export function recordRequestOnlyPresentation(state: SessionState): void {
    const notice = state.noticeDelivery
    // A policy switch cannot replace an unseen stored lifetime with an already-seen carrier.
    if (state.assessmentCheckpointActive && notice.checkpoint?.requestOnly !== false) {
        notice.checkpoint = {
            key: null,
            firstResponseID: null,
            lastResponseID: null,
            requestOnly: true,
            epoch: state.checkpointEpoch,
        }
    }
    if (state.contextAwareness.managementPhaseActive && notice.management?.requestOnly !== false) {
        notice.management = {
            key: null,
            firstResponseID: null,
            lastResponseID: null,
            requestOnly: true,
        }
    }
}

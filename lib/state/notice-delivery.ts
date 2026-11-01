import type { SessionState, WithParts } from "./types"
import { readNoticeMarker } from "../messages/notice"
import { findLatestCompletedCompaction } from "./compaction-timestamp"

/** Process-only cadence and first-sight evidence. No notice text or failed outcome is persisted. */
export interface NoticeLifetime {
    key: string | null
    firstResponseID: string | null
    requestOnly: boolean
    epoch?: number
}

export type NoticeCacheSlot = "phase" | "footer" | "reset" | "checkpoint" | "management"

interface SuccessfulNoticeKey {
    key: string
    responseID: string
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
    /** Five bounded cache dependencies, recorded ONLY by successful-store callbacks. */
    successfulKeys: Partial<Record<NoticeCacheSlot, SuccessfulNoticeKey>>
    checkpointRestatement: boolean
    managementRestatement: boolean
    footerRestatement: boolean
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
    successfulKeys: {},
    checkpointRestatement: false,
    managementRestatement: false,
    footerRestatement: false,
})

/** H2 adds nothing to the storing request; responseID also identifies that preparation. */
export function rememberNoticeKey(
    state: SessionState,
    slot: NoticeCacheSlot,
    key: string,
    responseID: string,
): void {
    state.noticeDelivery.successfulKeys[slot] = { key, responseID }
}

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

function responseEvidence(lifetime: NoticeLifetime | null, responseID?: string): boolean {
    if (lifetime?.requestOnly) return true
    // H4 identifies the preparation. After first sight the ordinary response clock resumes;
    // neither the notice nor its first response must remain in the current history. The raw-key
    // removal check below separately returns an undone opener to pending and discards evidence.
    return !!lifetime?.firstResponseID && lifetime.firstResponseID !== responseID
}

/** Cadence repair after deletion evidence or authorized conservative repair. v1 uses complete
 * raw history; v2 uses native stored seq plus the typed revert boundary, or unknown-receipt repair. */
export function rearmStoredNoticeKeys(state: SessionState, keys: ReadonlySet<string>): boolean {
    const notice = state.noticeDelivery
    let changed = false
    for (const [slot, remembered] of Object.entries(notice.successfulKeys) as [NoticeCacheSlot, SuccessfulNoticeKey][]) {
        if (!keys.has(remembered.key)) continue
        delete notice.successfulKeys[slot]
        switch (slot) {
            case "phase": notice.phaseLine = null; break
            case "footer":
                if (state.contextAwareness.managementPhaseActive) {
                    notice.footer = undefined
                    notice.footerStored = false
                    notice.footerRestatement = true
                }
                break
            case "reset":
                state.resetNoticeShown = false
                notice.resetAvailabilityDue = false
                changed = true
                break
            case "checkpoint":
                if (state.assessmentCheckpointActive) {
                    notice.checkpoint = null
                    notice.checkpointRestatement = true
                    notice.checkpointAnnouncedEpoch = null
                    state.assessmentStepCounter = 1
                    notice.phaseLine = null
                }
                break
            case "management":
                if (state.contextAwareness.managementPhaseActive) {
                    notice.management = null
                    notice.managementRestatement = true
                    state.stepsSinceManagement = 0
                    state.turnBoundaryExit = false
                    state.turnBoundaryGeneration = null
                    state.turnBoundaryVoluntary = false
                    notice.phaseLine = null
                }
                break
        }
    }
    return changed
}

/** Sample BEFORE accounting. The response preceding first presentation is never eligible. */
export function beginNoticePreparation(
    state: SessionState,
    messages: readonly WithParts[],
    rawHistoryComplete = true,
    icmNoticeInHistory = containsIcmNotice(messages),
): boolean {
    const notice = state.noticeDelivery
    // A delta caller supplies its cold-read ICM bit. A SAMS/foreign notice is
    // not evidence that ICM itself had published a phase indicator before restart.
    notice.restartPhaseDue = notice.firstPreparation && icmNoticeInHistory
    if (!state.assessmentCheckpointActive || notice.checkpoint?.epoch !== state.checkpointEpoch) {
        notice.checkpoint = null
        delete notice.successfulKeys.checkpoint
    }
    if (!state.contextAwareness.managementPhaseActive || !state.managementPhaseActiveLastStep) {
        notice.management = null
        delete notice.successfulKeys.management
    }
    // Raw stored history, never the managed view. Use exactly P19's completed-native-compaction
    // rule; a compaction preparation's old head is not evidence of deletion either.
    let persistedPresentationChanged = false
    const slots = Object.entries(notice.successfulKeys) as [NoticeCacheSlot, SuccessfulNoticeKey][]
    if (
        // v2's ordinary observation is a delta, not raw history. Only a lifecycle
        // repair with fresh by-ID evidence may interpret its absence as deletion.
        rawHistoryComplete &&
        slots.length > 0 &&
        state.requestContext.purpose !== "compaction" &&
        findLatestCompletedCompaction(messages) === null
    ) {
        const present = new Set<string>()
        for (const message of messages) {
            const marker = readNoticeMarker(message.info)
            if (marker?.producer === "icm") present.add(marker.key)
        }
        const removed = new Set<string>()
        for (const [, remembered] of slots) {
            // A repeated preparation still uses the array loaded before its successful store.
            // Every writer remembers prep:<responseID>; equal keys therefore share this guard.
            if (
                remembered.responseID === state.requestContext.responseID ||
                present.has(remembered.key)
            )
                continue
            removed.add(remembered.key)
        }
        persistedPresentationChanged = rearmStoredNoticeKeys(state, removed)
    }
    // No successful store means no notice-bound lifetime (A2). The one writing preparation and
    // a just-entered phase are guarded in reconciliation; subsequent clocks remain ordinary.
    notice.checkpointEvidence =
        (!notice.checkpoint && !notice.checkpointRestatement) ||
        responseEvidence(notice.checkpoint, state.requestContext.responseID)
    notice.managementEvidence =
        (!notice.management && !notice.managementRestatement) ||
        responseEvidence(notice.management, state.requestContext.responseID)
    return persistedPresentationChanged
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
            if (
                !lifetime.firstResponseID &&
                lifetime.key &&
                containsIcmNotice(messages, lifetime.key)
            ) {
                lifetime.firstResponseID = responseID
            }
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
            requestOnly: true,
            epoch: state.checkpointEpoch,
        }
    }
    if (state.contextAwareness.managementPhaseActive && notice.management?.requestOnly !== false) {
        notice.management = {
            key: null,
            firstResponseID: null,
            requestOnly: true,
        }
    }
}

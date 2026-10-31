import type { Model } from "@opencode/schema/model"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionState } from "../../state/types"
import { createIcmV2State, type IcmV2State } from "./state"

/** CP-ctx-074 §2.6: the population supplied by Core, never an ICM selector. */
export interface IcmV2Population {
    readonly boundary: number
    readonly kept?: { readonly from: number; readonly to: number }
    readonly skipped: readonly number[]
}

export type IcmV2Boundary = "latest" | "local" | Model.Ref

/** C-28: the load the agent last saw; not the next policy read's population. */
export interface IcmV2PreparedPopulation {
    readonly assistantMessageID: SessionMessage.ID
    readonly boundary: IcmV2Boundary
    readonly population: IcmV2Population
    readonly intervals: readonly { readonly lo: number; readonly hi: number }[]
}

/** C-6/C-12: M1b supplies the concrete policy-view type; lifecycle only drops it. */
export interface IcmV2QueueBasis {
    readonly revision: number
}

/** C-6/C-12, §2.9: offsets in a recognized !-shell result's stored text. */
export interface IcmV2ShellResultSpan {
    readonly bodyStart: number
    readonly bodyEnd: number
}

/**
 * Shared data only. C-5's owner holds one per session; the owning changes below
 * supply all reads, writes and lifecycle reactions. Nothing here persists state,
 * derives a population, caches eligibility or dispatches a hook.
 */
export interface IcmV2SessionState<
    QueueBasis extends IcmV2QueueBasis = IcmV2QueueBasis,
    ShellSpan extends IcmV2ShellResultSpan = IcmV2ShellResultSpan,
> {
    /** C-5 (M1c): the retained policy kernel, initialized by owner/restore. */
    policy: SessionState | null
    /** C-9: decoded K-8; compiler (M1b) and lifecycle (M1c) share its write path. */
    meta: IcmV2State
    /** C-6 (M1b): revision returned by the latest fresh view. */
    latestViewRevision: number | null
    /** C-6 (M1b): serving-model boundary for policy reads (§2.6). */
    boundary: IcmV2Boundary | null
    /** C-28 (M1b): current policy read's population. */
    population: IcmV2Population | null
    /** C-28 (M1b): kept prepared population and intervals for the step chronology. */
    preparedPopulation: IcmV2PreparedPopulation | null
    /** C-6/C-12 (M1b/M2): basis of the staged queue, not an eligibility cache. */
    queueBasis: QueueBasis | null
    /** C-6/C-12 (M1b/M2): recognized result spans; lifecycle drops them (§2.9). */
    shellResultSpans: Map<SessionMessage.ID, ShellSpan>
    /** C-10 (M1c): a released session must stay out until Core re-enrolls it. */
    released: boolean
    /** C-10 (M1c): Core's parent/child row pairs for the K-8 reference remap. */
    forkRemap: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]> | null
    /** C-10 (M1c): durable-state repair is owed after a missed lifecycle reaction. */
    reconcilePending: boolean
}

/** Defaults only; no owner registration, restore, remap or reconciliation. */
export function createIcmV2SessionState<
    QueueBasis extends IcmV2QueueBasis = IcmV2QueueBasis,
    ShellSpan extends IcmV2ShellResultSpan = IcmV2ShellResultSpan,
>(): IcmV2SessionState<QueueBasis, ShellSpan> {
    return {
        policy: null,
        meta: createIcmV2State(),
        latestViewRevision: null,
        boundary: null,
        population: null,
        preparedPopulation: null,
        queueBasis: null,
        shellResultSpans: new Map(),
        released: false,
        forkRemap: null,
        reconcilePending: false,
    }
}

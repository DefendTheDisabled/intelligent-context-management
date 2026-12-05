import type { Model } from "@opencode/schema/model"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionState } from "../../state/types"
import { createIcmV2State, type IcmV2State } from "./state"
import type { AccountingFacts } from "./accounting-facts"
import type { FloorState } from "./floor"
import type { ForkRegionLaunch } from "./fork-regions"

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
 * derives a population, caches eligibility or dispatches a hook. C-5's owner map
 * must bind QueueBasis and ShellSpan to M1b's concrete types by type-only import;
 * the defaults are not the type of the integrated owner map.
 */
export interface IcmV2SessionState<
    QueueBasis extends IcmV2QueueBasis = IcmV2QueueBasis,
    ShellSpan extends IcmV2ShellResultSpan = IcmV2ShellResultSpan,
> {
    /** C-5 (M1c): the retained policy kernel, initialized by owner/restore. */
    policy: SessionState | null
    /** C-11: ICM's own revision-gated commit/carrier authority, never history bodies. */
    accounting: AccountingFacts | null
    /** CP-ctx-103 R9: the state-only commit this entry's restoration made (`base` to `revision`), which changed no
     * presentation; the entry's first accounting read at `revision` counts a request rendered at `base` as current. */
    ownStateOnly?: { readonly base: number; readonly revision: number } | null
    floor: FloorState | null
    /** R-83 source coordinates for old region records; never raw or rendered bodies. */
    forkRegionLaunches: Map<string, ForkRegionLaunch>
    /** C-9: decoded K-8; compiler (M1b) and lifecycle (M1c) share its write path. */
    ownerState: IcmV2State
    /** Core enrolls with labels before K-8 exists; our first label write records its fact. */
    labelEnrollmentPending: boolean
    /** C-6 (M1b), M1-0 brief: last observed revision, never a cached view or a fresh commit base. */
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
    /** C-10 (M1c): row pairs for the current fork reaction, not a deferred-work queue. */
    forkRemap: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]> | null
    /** C-10 (M1c): ICM-local repair bookkeeping, not Core's missed-callback delivery flag. */
    reconcilePending: boolean
    /** CB-4 admission operand: last completed fresh management read, milliseconds. */
    lastPolicyReadMs: number | null
    /** CP-ctx-103 R6: Core's `enrolledSeq` in the view this entry was created from. An entry belongs to one enrollment;
     * a Core view showing a newer one (a same-owner return, a takeover, ICM's own retake elsewhere) or another owner
     * ends it where the view arrives (`observeHandoverContext`). Undefined when that view carried none. */
    enrollment?: number
}

/** Defaults only; no owner registration, restore, remap or reconciliation. */
export function createIcmV2SessionState<
    QueueBasis extends IcmV2QueueBasis = IcmV2QueueBasis,
    ShellSpan extends IcmV2ShellResultSpan = IcmV2ShellResultSpan,
>(): IcmV2SessionState<QueueBasis, ShellSpan> {
    return {
        policy: null,
        accounting: null,
        floor: null,
        forkRegionLaunches: new Map(),
        ownerState: createIcmV2State(),
        labelEnrollmentPending: false,
        latestViewRevision: null,
        boundary: null,
        population: null,
        preparedPopulation: null,
        queueBasis: null,
        shellResultSpans: new Map(),
        forkRemap: null,
        reconcilePending: false,
        lastPolicyReadMs: null,
    }
}

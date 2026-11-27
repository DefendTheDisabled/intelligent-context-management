import type { LLMRequest } from "@opencode/ai/effect"
import type { WithParts, ActiveRepresentationTable, OverflowCountDegradation, OverflowProjectionTransaction } from "../../state/types"
import type { ActiveOutputResolver } from "../../state/output-authority-candidate-render"
import type { OverflowProjection } from "../../messages/overflow-protection"
import type { OverflowTokenCounter } from "../../token-utils"
import type { AsyncCallbackClassificationMap } from "../../messages/async-task-return"
import type { Reading } from "./owner-contract"
import type { CountingView, Sources } from "./canonical-counting"
import type { RecordApplicationValuation, RecordApplicationValued } from "./records/tool-bridge"
import type { AccountingDelta } from "./accounting-facts"
import type { RemovalAdjustment } from "../../accounting/removal-guard"

/** A floor valuation that cannot place its after-figure on the before figure's basis (anchorfix review 2). The floor
 * keeps tier zero, the staged queue, intact and offers withholding alone; this is a deferral, not a failed
 * management attempt. */
export class FloorValuationDeferred extends Error {}

/** In-flight preparation facts, retained by reference only for this step's floor
 * (including provider rejection). Never used as an ordinary history cache. */
export interface AccountingRequestData {
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    readonly request: LLMRequest
    readonly sources: Sources
    readonly reading?: Reading
    /** Absent means that this stage did not finish, NEVER an empty context. */
    readonly counter?: OverflowTokenCounter
    readonly view?: CountingView
    readonly figure?: number
    readonly projection?: OverflowProjection | null
    /** CP-ctx-058 §5.4: the degradation (status, original P, affected terms) of the transaction this figure was counted
     * in, when a term of it failed and took byte length: a whole count's own (F-3 review 1), or on the reading path the
     * valuation's copy of the step's bound transaction, label growth and restoration charges included. `null` when
     * nothing failed. */
    readonly degradation?: OverflowCountDegradation | null
    readonly canWithhold: (partID: string) => boolean
    /** Cost fix D3 B4: whether this frame's own preparation was established with its reading selected, so
     * a staged queue applied on it (tier zero) installs against this request's accounting basis. Accounting
     * always sets it; only fixtures that predate B4 leave it absent. */
    readonly queueQualified?: boolean
}
export interface AccountingRequest extends AccountingRequestData {
    readonly counter: OverflowTokenCounter
    readonly view: CountingView
    readonly projection: OverflowProjection | null
    readonly figure: number
    /** Targeted raw task/callback correlation, only when the floor needs it. */
    readonly classify: () => Promise<AsyncCallbackClassificationMap>
    readonly resolveActive: () => ActiveRepresentationTable
    /** Cost fix D3 (F1): `resolveActive`'s view read by call ID, materialized only for the calls asked. */
    readonly activeOutputs: () => ActiveOutputResolver
    readonly canWithhold: (partID: string) => boolean
    /** The SAME clamped, same-counter pricer used by application valuation. A failed non-strict count records its
     * term on `transaction` when given (CP-ctx-058 5.4; the reading kernel passes its valuation's copy). */
    readonly restoration: (messages: WithParts[], transaction?: OverflowProjectionTransaction | null) => number
}
export interface AccountingTokenQuote {
    readonly counter: OverflowTokenCounter
    readonly basis: "profile" | "generic-token-estimate"
    readonly view: CountingView
    readonly restoration: AccountingRequest["restoration"]
    // Native {input,limit} recovery spends this counter's current-view relief: the raw total off the policy, and
    // the guarded relief (reasoning omitted) where CP-ctx-084's policy holds - the observation's `relief`.
    // Reading-relative pre/post are separately retained for Core; neither basis claims provider calibration.
    /** Adds this counter to the SAME valuation; primary E/stats and governing P stay unchanged. */
    readonly valueApplication: ValueIcmApplication
}
/** Numeric live-install facts, never a retained counting view or request body. */
export interface AccountingInstallation {
    readonly anchor: WithParts["info"]
    readonly adjustment: RemovalAdjustment
    readonly counter: string
    readonly reading?: Reading
    readonly restoration: number
    /** R-123: degraded terms of the delta and credit this HOLD was built from (`AccountingDelta.degraded`). */
    readonly degraded?: readonly string[]
}
/** Observable from the SAME valuation, not a second render or a prediction of
 * co-tenants' next hook invocation. Core's second project is authoritative. */
export interface ApplicationCountingObservation {
    /** Same bound P kernel on this after-view, before any later E/HOLD rebind. */
    readonly figure?: number
    readonly view: CountingView
    readonly restoration: AccountingRequest["restoration"]
    readonly delta: AccountingDelta & { readonly counter: string }
    /** CP-ctx-084 C-5, in memory only: the relief a counts-only floor spends for this counter's first pricing cut.
     * Where the removal-credit policy holds it is the guard's own credited relief (`preDelta + postDelta`);
     * elsewhere the raw total. A zero or negative value keeps its sign. */
    readonly relief?: number
    /** CP-ctx-094 C-4, in memory only: the removal guard's own credited relief for the same cut on every route
     *  (`preDelta + postDelta`, no positive pre-reading debit against an unbound reading). It is what the overflow
     *  directive reports a counts-only floor's queue recovered; a zero or negative value keeps its sign. */
    readonly credited?: number
}
export type ValueIcmApplication = (
    input: RecordApplicationValuation,
    observe?: (after: ApplicationCountingObservation) => void,
    current?: () => boolean,
) => Promise<RecordApplicationValued>
// A successful valuation emits one observation per priced counter, after ALL
// prices succeed. The tuple's primary counter is input.counter (ordinary E);
// select by delta.counter, never add a primary-E delta to projection-P withholding.

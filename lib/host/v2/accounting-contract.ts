import type { LLMRequest } from "@opencode/ai/effect"
import type { WithParts, ActiveRepresentationTable, OverflowCountDegradation } from "../../state/types"
import type { ActiveOutputResolver } from "../../state/output-authority-candidate-render"
import type { OverflowProjection } from "../../messages/overflow-protection"
import type { OverflowTokenCounter } from "../../token-utils"
import type { AsyncCallbackClassificationMap } from "../../messages/async-task-return"
import type { Reading } from "./owner-contract"
import type { CountingView, Sources } from "./canonical-counting"
import type { RecordApplicationValuation, RecordApplicationValued } from "./records/tool-bridge"
import type { AccountingDelta } from "./accounting-facts"
import type { RemovalAdjustment } from "../../accounting/removal-guard"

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
    /** CP-ctx-058 §5.4: a whole count's degradation (status, original P, affected terms), when a term of it failed and
     * took byte length; `null` for a successful whole count, absent on the reading path (F-3 review 1). */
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
    /** The SAME clamped, same-counter pricer used by application valuation. */
    readonly restoration: (messages: WithParts[]) => number
}
export interface AccountingTokenQuote {
    readonly counter: OverflowTokenCounter
    readonly basis: "profile" | "generic-token-estimate"
    readonly view: CountingView
    readonly restoration: AccountingRequest["restoration"]
    // Native {input,limit} recovery spends RAW current-view relief in this counter.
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
}
/** Observable from the SAME valuation, not a second render or a prediction of
 * co-tenants' next hook invocation. Core's second project is authoritative. */
export interface ApplicationCountingObservation {
    /** Same bound P kernel on this after-view, before any later E/HOLD rebind. */
    readonly figure?: number
    readonly view: CountingView
    readonly restoration: AccountingRequest["restoration"]
    readonly delta: AccountingDelta & { readonly counter: string }
}
export type ValueIcmApplication = (
    input: RecordApplicationValuation,
    observe?: (after: ApplicationCountingObservation) => void,
    current?: () => boolean,
) => Promise<RecordApplicationValued>
// A successful valuation emits one observation per priced counter, after ALL
// prices succeed. The tuple's primary counter is input.counter (ordinary E);
// select by delta.counter, never add a primary-E delta to projection-P withholding.

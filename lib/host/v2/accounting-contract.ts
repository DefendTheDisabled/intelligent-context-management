import type { LLMRequest } from "@opencode/ai/effect"
import type { WithParts, ActiveRepresentationTable } from "../../state/types"
import type { OverflowProjection } from "../../messages/overflow-protection"
import type { OverflowTokenCounter } from "../../token-utils"
import type { AsyncCallbackClassificationMap } from "../../messages/async-task-return"
import type { Reading } from "./owner-contract"
import type { CountingView, Sources } from "./canonical-counting"
import type { RecordApplicationValuation, RecordApplicationValued } from "./records/tool-bridge"
import type { AccountingDelta } from "./accounting-facts"

/** In-flight preparation facts, retained by reference only for this step's floor
 * (including provider rejection). Never used as an ordinary history cache. */
export interface AccountingRequest {
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    readonly request: LLMRequest
    readonly sources: Sources
    readonly reading?: Reading
    readonly counter: OverflowTokenCounter
    readonly view: CountingView
    readonly projection: OverflowProjection | null
    readonly figure: number
    readonly classifications: AsyncCallbackClassificationMap
    readonly resolveActive: () => ActiveRepresentationTable
    readonly canWithhold: (partID: string) => boolean
    /** The SAME clamped, same-counter pricer used by application valuation. */
    readonly restoration: (messages: WithParts[]) => number
}
/** Observable from the SAME valuation, not a second render or a prediction of
 * co-tenants' next hook invocation. Core's second project is authoritative. */
export interface ApplicationCountingObservation {
    readonly view: CountingView
    readonly restoration: AccountingRequest["restoration"]
    readonly delta: AccountingDelta
}
export type ValueIcmApplication = (
    input: RecordApplicationValuation,
    observe?: (after: ApplicationCountingObservation) => void,
) => Promise<RecordApplicationValued>

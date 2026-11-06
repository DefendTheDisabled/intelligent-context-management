import type { Session } from "@opencode/schema/session"
import type { OverflowTokenCounter } from "../../token-utils"
import type { PreRenderFacts } from "./owner-contract"
import type { SessionState } from "../../state/types"
import type { PolicyBasis } from "./policy-view"

export interface AppliedCallSelection {
    readonly counter: OverflowTokenCounter
    readonly suppressed: ReadonlySet<number>
}
/** The activation supplies the SAME selector to reconciliation and application.
 * It reads the serving request's policy, without memoizing or inventing a fallback. */
export type AppliedCallSelectionContext =
    | { readonly kind: "preparation"; readonly facts: PreRenderFacts }
    | {
          readonly kind: "application"
          readonly projected: SessionState
          readonly basis: PolicyBasis
      }
/** The blocks the latest authoritative render of this state suppressed, as v1 passes the current
 * render's `suppressedBlockIds`: a call keeps its full input while its block is suppressed and is
 * placeholdered again once the block renders (the reconciler raises on a changed set). */
export const suppressedBlocks = (state: SessionState): ReadonlySet<number> =>
    new Set(state.renderSuppressedBlockIds)
export type SelectAppliedCalls = (
    sessionID: Session.ID,
    context: AppliedCallSelectionContext,
) => AppliedCallSelection

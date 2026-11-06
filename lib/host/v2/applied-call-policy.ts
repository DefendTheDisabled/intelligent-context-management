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
/** Every block a non-speculative render of this state has suppressed in this process: the
 * operator-warned set, which the F-17 drain leaves alone (it empties only the pending report).
 * v1 passes the current render's `suppressedBlockIds`; once that render's read has run, this
 * set contains it, so a call whose block was ever suppressed keeps its full input. */
export const suppressedBlocks = (state: SessionState): ReadonlySet<number> =>
    new Set(state.unrenderableBlocksWarned)
export type SelectAppliedCalls = (
    sessionID: Session.ID,
    context: AppliedCallSelectionContext,
) => AppliedCallSelection

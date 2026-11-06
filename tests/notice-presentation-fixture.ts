/**
 * Test fixture: v1's host-side notice presentation sample.
 *
 * `observeNoticePresentation` sampled the FINAL derived view, after management and withholding
 * and before ICM tags, and stamped each stored notice lifetime's `firstResponseID` when the
 * view carried its notice. It was v1 transform glue and left `lib` with the other orphans of the
 * v1 host (CP-ctx-074 necessity recheck N4); the v2 request driver records first sight itself
 * (`host/v2/request-driver.ts`, the `firstResponseID` writes). The live consumers these suites
 * test - `beginNoticePreparation`'s evidence, reconciliation and the notice producers - still
 * need a first-sight writer, so this keeps v1's, unchanged, as test scaffolding.
 */
import { containsIcmNotice } from "../lib/state/notice-delivery"
import type { SessionState, WithParts } from "../lib/state/types"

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

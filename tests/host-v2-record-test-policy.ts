import type { SelectAppliedCalls } from "../lib/host/v2/applied-call-policy"
import type {
    RecordApplicationValuation,
    RecordApplicationValued,
} from "../lib/host/v2/records/tool-bridge"
import type { OverflowTokenCounter } from "../lib/token-utils"

/**
 * FIXTURE-ONLY BILLING. This is NOT M2a accounting acceptance.
 *
 * The M1 record, reader and bridge-contract tests drive `recordsToolBridge` for its callbacks and
 * commit shape. They do not test accounting, and the bridge requires both its selector and a
 * whole-view valuation, so they pass this pair instead of the operational composition's:
 *
 *  - `select`: a character counter and no suppressed blocks. It reads no serving request.
 *  - `valueApplication`: prices nothing. It answers with the finished graph's own delta and state
 *    and the prepared effects, so the bridge commits exactly what it assembled.
 *
 * A test of accounting must supply its own `select` and `valueApplication`; never spread this
 * into one.
 */
const fixtureCharacters: OverflowTokenCounter = {
    kind: "fixture-characters",
    count: (text) => text.length,
    countBatch: (texts) => texts.join(" ").length,
}

export const recordTestPolicy: {
    select: SelectAppliedCalls
    valueApplication: (input: RecordApplicationValuation) => Promise<RecordApplicationValued>
} = {
    select: () => ({ counter: fixtureCharacters, suppressed: new Set<number>() }),
    valueApplication: async ({ finished, effects }) => ({
        delta: finished.delta,
        state: finished.state,
        effects,
    }),
}

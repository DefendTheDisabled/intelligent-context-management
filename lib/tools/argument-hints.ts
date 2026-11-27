/**
 * CP-ctx-090 C6 — ICM's refusal hints for a missing compress argument.
 *
 * Core's schema decode refuses a call before ICM's handler runs and prints each zod issue as
 * `- <path>: <issue.message>` (Core `tool/runtime.ts::formatInputIssues`). ICM sets that message only
 * when the value is absent; a present value of the wrong type keeps zod's own text. Error maps are
 * not part of the JSON schema Core offers the model, which stays byte-equal
 * (`tests/fixtures/cp090-offered-schemas.json`).
 *
 * Each hint keeps zod's default sentence and says what the field holds. Where applied-call display is
 * on (`tools.settings.appliedCallPlaceholders`, read when the tool is registered), it adds the one fact
 * an agent modelling an applied call's `{}` display lacks: that display is ICM's, and a new call
 * supplies its own arguments. Extract-distill keeps its arguments on display in this cut, so it has no hint.
 */
const DISPLAY_FACT = "ICM can prune an applied call's arguments from its display; a new call carries its own."
const CONTENT = "Invalid input: expected object, received undefined. `content` holds the range (startId, endId) and its synthesis (summary)."
const SUMMARY = "Invalid input: expected string, received undefined. `summary` holds this range's synthesis."

/** The hint for a missing `content`; `display` adds the display fact. */
export const missingContentHint = (display: boolean) => (display ? `${CONTENT} ${DISPLAY_FACT}` : CONTENT)
/** The hint for a missing `content.summary`; `display` adds the display fact. */
export const missingSummaryHint = (display: boolean) => (display ? `${SUMMARY} ${DISPLAY_FACT}` : SUMMARY)
export const MISSING_CONTENT_HINT = missingContentHint(true)
export const MISSING_SUMMARY_HINT = missingSummaryHint(true)

/** A zod `error` option: the hint for an absent value, zod's default for everything else. */
export const whenMissing = (hint: string) => (issue: { input?: unknown }) =>
    issue.input === undefined ? hint : undefined

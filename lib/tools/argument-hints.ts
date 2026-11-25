/**
 * CP-ctx-090 C6 — ICM's refusal hints for a missing compress argument.
 *
 * Core's schema decode refuses a call before ICM's handler runs and prints each zod issue as
 * `- <path>: <issue.message>` (Core `tool/runtime.ts::formatInputIssues`). ICM sets that message only
 * when the value is absent; a present value of the wrong type keeps zod's own text. Error maps are
 * not part of the JSON schema Core offers the model, which stays byte-equal
 * (`tests/fixtures/cp090-offered-schemas.json`).
 *
 * Each hint keeps zod's default sentence, says what the field holds, then gives the one fact an agent
 * modelling an applied call's `{}` display lacks: ICM, not the agent, omitted that call's arguments.
 * Extract-distill keeps its arguments on display in this cut, so it has no hint.
 */
const DISPLAY_FACT = "ICM omits an applied call's arguments from its display; a new call carries its own."

export const MISSING_CONTENT_HINT =
    `Invalid input: expected object, received undefined. \`content\` holds the range (startId, endId) and its synthesis (summary). ${DISPLAY_FACT}`
export const MISSING_SUMMARY_HINT =
    `Invalid input: expected string, received undefined. \`summary\` holds this range's synthesis. ${DISPLAY_FACT}`

/** A zod `error` option: the hint for an absent value, zod's default for everything else. */
export const whenMissing = (hint: string) => (issue: { input?: unknown }) =>
    issue.input === undefined ? hint : undefined

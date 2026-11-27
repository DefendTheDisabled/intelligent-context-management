/**
 * CP-ctx-094 C-2: its exact edits to lib/messages/inject.ts (the staged-queue label on a stored status figure). They
 * land after CP-ctx-091 and CP-ctx-090 Revision 8, so this is the newest inject.ts layer: a test that pins that file
 * to an older base applies this inverse first. Generated once from the branch and checked, in both directions, to
 * map 60997b63's inject.ts to this branch's exactly; it touches no prompt source.
 */
export const CP094_INJECT_PAIRS: readonly { current: string; proposed: string }[] = [
    {
        "current": "// Build context status string. Uses displayPct",
        "proposed": "/**\n * CP-ctx-094 C-2 — A STORED FIGURE COMPOSED WHILE A QUEUE IS STAGED SAYS SO (SAMS context-management:3117).\n *\n * Under stored delivery a preparation's status is first read at the NEXT model call (context-management:1964). When\n * a queue is staged at that preparation and the response it prepares runs execute-management, the agent first reads\n * that figure after its application, as though it described the context the application left; it describes the\n * request before it (3.0.2's field check: 36 of 260 comparable applications, median 169.9K high). The label states\n * the estimate's age, the fact the agent lacks: it was taken before the staged queue applies. That is true whether or\n * not the queue is ever applied, so no later event can falsify a row already stored, and it does not read as the\n * application having failed; the current figure stays one `icm-cmd context-status` or the next status line away.\n * Only the label changes: the figure, its formatter, cadence and carrier are unchanged. The test is the queue still\n * standing when this composition stores its notice, after its own phase close (which can discard the queue); each\n * composition decides for itself (a floor's `:floor` suffix is composed after the floor's queue-first application,\n * and a queue the floor retained still stands). A request-only tail is composed for each request and keeps the\n * plain label; a draft composed for it that a retry stores is labelled where the request driver captures it\n * (`labelStagedQueueStatusLines`).\n */\nexport const CONTEXT_STATUS_LABEL = \"ICM · [context: \"\nexport const STAGED_QUEUE_STATUS_LABEL = \"ICM · [context before staged queue applies: \"\nexport const labelStagedQueueStatus = (status: string): string =>\n    status.startsWith(CONTEXT_STATUS_LABEL)\n        ? STAGED_QUEUE_STATUS_LABEL + status.slice(CONTEXT_STATUS_LABEL.length)\n        : status\n/** The same label on every status line of a composed notice text (one line per notice part). */\nexport const labelStagedQueueStatusLines = (text: string): string =>\n    text.split(\"\\n\").map(labelStagedQueueStatus).join(\"\\n\")\n\n// Build context status string. Uses displayPct"
    },
    {
        "current": "    let carrierFigure: string | null = null\n    if (statusInjectThisStep) {\n",
        "proposed": "    let carrierFigure: string | null = null\n    // CP-ctx-094 C-2: the status this preparation built, labelled below if a queue still stands when it is stored.\n    let statusText: string | null = null\n    if (statusInjectThisStep) {\n"
    },
    {
        "current": "            managementThresholdHeld,\n        )\n        if (storedDelivery) {\n            for (const key of",
        "proposed": "            managementThresholdHeld,\n        )\n        statusText = contextStatus || null\n        if (storedDelivery) {\n            for (const key of"
    },
    {
        "current": "    if (storedDelivery) {\n        return composeStoredNotice(state, u1Parts, u2Parts, shown)\n",
        "proposed": "    if (storedDelivery) {\n        // CP-ctx-094 C-2: a figure stored while a staged queue still stands (after this composition's own phase\n        // close, which can discard it) says it does not include that queue (`labelStagedQueueStatus`). A draft\n        // composed for request-only delivery that a retry then stores is labelled where it is captured\n        // (`host/v2/request-driver.ts`).\n        if (statusText && state.stagedOps.length > 0) {\n            const labelled = labelStagedQueueStatus(statusText)\n            for (const parts of [u1Parts, u2Parts]) {\n                const at = parts.indexOf(statusText)\n                if (at >= 0) parts[at] = labelled\n            }\n        }\n        return composeStoredNotice(state, u1Parts, u2Parts, shown)\n"
    }
]

/** Exact inverse on an LF source; anything else is left as it is. */
export function beforeCp094(input: string): string {
    let text = input
    for (const pair of CP094_INJECT_PAIRS) text = text.replace(pair.proposed, () => pair.current)
    return text
}

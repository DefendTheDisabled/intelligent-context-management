/**
 * CP-ctx-094 C-2: its exact edits to lib/messages/inject.ts (no bare status figure while a staged queue stands; a threshold status labelled). They
 * land after CP-ctx-091 and CP-ctx-090 Revision 8, so this is the newest inject.ts layer: a test that pins that file
 * to an older base applies this inverse first. Generated once from the branch and checked, in both directions, to
 * map 60997b63's inject.ts to this branch's exactly; it touches no prompt source.
 */
export const CP094_INJECT_PAIRS: readonly { current: string; proposed: string }[] = [
    {
        "current": "// Build context status string. Uses displayPct",
        "proposed": "/**\n * CP-ctx-094 C-2 — WHILE A STAGED QUEUE STANDS, A STORED STATUS CARRIES NO BARE FIGURE (SAMS context-management:3117).\n *\n * Under stored delivery a preparation's status is first read at the NEXT model call (context-management:1964), after\n * the response it prepared. When a queue is staged at that preparation and that response runs execute-management, the\n * figure arrives after the execute result and reads as what the application left, though it describes the request\n * before it (3.0.2's field check: 36 of 260 comparable applications, median 169.9K high). While a queue stands, the\n * agent's staging results carry its current figure and the queue's planned total (`buildQueuedProjectionLines`), and\n * the execute result its measured change; the next stored status after an application is current. So a composition\n * stored while a staged queue stands omits a bare figure. A status carrying a threshold sentence keeps it, labelled\n * with the estimate's age (`context before staged queue applies`): the band crossing is recorded once, at\n * composition, and said nowhere else. Cadence, formatter and carrier are unchanged. The test is the queue still\n * standing when this composition stores its notice, after its own phase close (which can discard the queue); each\n * composition decides for itself (a floor's `:floor` suffix is composed after the floor's queue-first application,\n * and a queue the floor retained still stands). A request-only tail is composed for each request and is unchanged; a\n * draft composed for it that a retry stores takes the same stored form where the request driver captures it\n * (`stagedQueueStoredForm`).\n */\nexport const CONTEXT_STATUS_LABEL = \"ICM · [context: \"\nexport const STAGED_QUEUE_STATUS_LABEL = \"ICM · [context before staged queue applies: \"\nexport const labelStagedQueueStatus = (status: string): string =>\n    status.startsWith(CONTEXT_STATUS_LABEL)\n        ? STAGED_QUEUE_STATUS_LABEL + status.slice(CONTEXT_STATUS_LABEL.length)\n        : status\n/** A composed notice text's stored form while a staged queue stands (one line per notice part): the bare figure\n *  `bare` (`formatContextFigure`'s output) is dropped, a status line carrying a threshold sentence is labelled, and\n *  every other line is unchanged. */\nexport const stagedQueueStoredForm = (text: string, bare: string): string =>\n    text.split(\"\\n\").filter((line) => !bare || line !== bare).map(labelStagedQueueStatus).join(\"\\n\")\n\n// Build context status string. Uses displayPct"
    },
    {
        "current": "    let carrierFigure: string | null = null\n    if (statusInjectThisStep) {\n",
        "proposed": "    let carrierFigure: string | null = null\n    // CP-ctx-094 C-2: the status this preparation built, and whether it is the bare figure (no threshold sentence);\n    // if a queue still stands when it is stored, a bare figure is omitted and any other status is labelled below.\n    let statusText: string | null = null\n    let statusBare = false\n    if (statusInjectThisStep) {\n"
    },
    {
        "current": "            managementThresholdHeld,\n        )\n        if (storedDelivery) {\n            for (const key of",
        "proposed": "            managementThresholdHeld,\n        )\n        statusText = contextStatus || null\n        statusBare = !!contextStatus && contextStatus === formatContextFigure(statusState, config)\n        if (storedDelivery) {\n            for (const key of"
    },
    {
        "current": "    if (storedDelivery) {\n        return composeStoredNotice(state, u1Parts, u2Parts, shown)\n",
        "proposed": "    if (storedDelivery) {\n        // CP-ctx-094 C-2: while a staged queue still stands (after this composition's own phase close, which can\n        // discard it), a bare figure is omitted and a status carrying a threshold sentence is labelled with its age\n        // (`labelStagedQueueStatus`). A draft composed for request-only delivery that a retry then stores takes the\n        // same form where it is captured (`host/v2/request-driver.ts`, `stagedQueueStoredForm`).\n        if (statusText && state.stagedOps.length > 0) {\n            const replacement = statusBare ? null : labelStagedQueueStatus(statusText)\n            for (const parts of [u1Parts, u2Parts]) {\n                const at = parts.indexOf(statusText)\n                if (at < 0) continue\n                if (replacement === null) parts.splice(at, 1)\n                else parts[at] = replacement\n            }\n            if (replacement === null) {\n                logger.debug(\"Context status omitted while a staged queue stands\", { status: statusText, staged: state.stagedOps.length })\n                if (u1Parts.length === 0 && u2Parts.length === 0) return\n            }\n        }\n        return composeStoredNotice(state, u1Parts, u2Parts, shown)\n"
    }
]

/** Exact inverse on an LF source; anything else is left as it is. */
export function beforeCp094(input: string): string {
    let text = input
    for (const pair of CP094_INJECT_PAIRS) text = text.replace(pair.proposed, () => pair.current)
    return text
}

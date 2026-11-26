import type { PluginConfig } from "../config"
import type { SessionState } from "../state"
import type { NextRequestEstimate } from "../state/types"
import { getCapacityFigure } from "../state/context-count"
import { formatContextFigure } from "./inject"

/** The status figure's own label, as `formatContextFigure` writes it (CP-ctx-062 R04). */
export const CONTEXT_FIGURE_LABEL = "ICM · [context: "
export const APPLIED_FIGURE_LABEL = "ICM · [context after execute-management: "

/**
 * CP-ctx-094 C-2 — the figure an explicit application leaves, for the notice `execute-management` stores at once.
 *
 * Under stored delivery a preparation's figure is first read at the next model call. When the response to that
 * preparation applies a queue, its figure still describes the request before the application, yet it is presented
 * after the execute result, where it reads as the state the application left (SAMS context-management:3117: 36 of
 * 260 comparable 3.0.2 applications, median 169.9K above the first post-application projection). The figure made
 * here is stored during the call, so Core delivers it after that earlier notice at the same next model call
 * (inbox order), and the label says which state it describes.
 *
 * WHAT IT COUNTS. The request just sent, after this application, in the status line's terms. Installing the
 * application leaves ICM's ordinary count (the HOLD: the reading less this application's admitted removal, plus
 * the content added since that reading). The status line's figure for a request is a projection, which adds to
 * such a count the terms the ordinary count leaves out: the reasoning carried from the reading (`reasoningCarry`)
 * and media added after it. Both are added here, the reasoning from the live carry the next projection also
 * reads, the media from the invoking preparation's own estimate (`before`). Not added: the projection's per-tool
 * framing allowance (65 tokens per tool result after the reading), so this can sit below that projection by a few
 * hundred tokens. It does not forecast the next request, which also carries this response.
 *
 * Empty when the application installed no fresh count (`installed` false: the caller's `armCumulativeBaseline`
 * returned nothing), when no ordinary count or model limit is established, or when the shared formatter makes no
 * figure (context awareness off). The shared formatter renders it, relabelled, so the figure's form and its
 * `~`/`ICM-derived estimate`/headroom clauses are the status line's.
 */
export function formatAppliedContextFigure(
    state: SessionState,
    config: PluginConfig,
    before: { estimate: NextRequestEstimate | null; installed: boolean },
): string {
    if (!before.installed) return ""
    const ordinary = getCapacityFigure(state)
    if (!ordinary || ordinary.currency.kind !== "ordinary") return ""
    const media = before.estimate?.imageMediaTokens ?? 0
    const count = ordinary.count + Math.max(0, state.contextAwareness.overflowReasoningCarry ?? 0) + Math.max(0, media)
    const view: SessionState = { ...state, nextRequestEstimate: { count, currency: before.estimate?.currency ?? "post-application",
        requiresPValuation: false, imageMediaTokens: media } }
    const figure = formatContextFigure(view, config)
    return figure.startsWith(CONTEXT_FIGURE_LABEL) ? APPLIED_FIGURE_LABEL + figure.slice(CONTEXT_FIGURE_LABEL.length) : ""
}

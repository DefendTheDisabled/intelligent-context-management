import type { PluginConfig } from "../config"
import type { SessionState } from "../state"
import { formatContextFigure } from "./inject"

/** The status figure's own label, as `formatContextFigure` writes it (CP-ctx-062 R04). */
const CONTEXT_FIGURE_LABEL = "ICM · [context: "
const APPLIED_FIGURE_LABEL = "ICM · [context after execute-management: "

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
 * Every status line's own pure formatter, relabelled: no threshold text and no latch. Empty when that formatter
 * makes no figure (no figure or model limit established, context awareness off), or if its label ever changes.
 */
export function formatAppliedContextFigure(state: SessionState, config: PluginConfig): string {
    const figure = formatContextFigure(state, config)
    return figure.startsWith(CONTEXT_FIGURE_LABEL) ? APPLIED_FIGURE_LABEL + figure.slice(CONTEXT_FIGURE_LABEL.length) : ""
}

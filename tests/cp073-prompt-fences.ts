/** CP-ctx-073 Revision 3 C4a/C4b: exact later edits, not rewritten historical baselines. */
import { beforeCp077 } from "./cp077-prompt-fences"
export const CP073_STANDARD_CLOSE = {
    current:
        "**Management-phase close.** While utilization is at or above the capacity-threshold, the phase stays in effect. Below the capacity-threshold, it closes at the first of these: you execute your management queue; a turn ends in which you used a management tool; six consecutive steps pass with neither management-tool use nor promotion; or your context falls below half of what it held when the phase began. A queue still staged when the phase closes is discarded. On close, the indicator returns to `WORK PHASE`.",
    proposed:
        "**Management-phase close.** While utilization is at or above the capacity-threshold, the phase stays in effect. Below the capacity-threshold, it closes after you successfully execute your management queue with no operations left staged. It can also close when your turn ends or after six consecutive steps with neither management-tool use nor promotion. A queue still staged when the phase closes is discarded. On close, the indicator returns to `WORK PHASE`.",
}

export const CP073_RESET_ELIGIBILITY = {
    current:
        "For this phase, tool-name and step protection are lifted — outputs those rules\nprotected are eligible — and any per-cycle retention floor is suspended. Everything else\nabout how you manage is ordinary and exactly as configured — the same tools, the same\nstaged queue, the same conservation hierarchy, the same file-path protections and\nexclusions — and already-removed bodies do not return.",
    proposed:
        "For this phase, tool-name and step protection are lifted — outputs those rules\nprotected are eligible. Everything else\nabout how you manage is ordinary and exactly as configured — the same tools, the same\nstaged queue, the same conservation hierarchy, the same file-path protections and\nexclusions — and already-removed bodies do not return.",
}

export const CP073_PROVENANCE =
    /^<!-- Edited by: (?:Partner-GPT|Principal-GPT) \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} — CP-ctx-073 C4[ab]: [^\n]* -->$/

/** Invert newer CP077 first, then only exact CP073 spans. Each has current-source gates. */
export function beforeCp073(text: string): string {
    return beforeCp077(text)
        .replace(CP073_STANDARD_CLOSE.proposed, () => CP073_STANDARD_CLOSE.current)
        .replace(CP073_RESET_ELIGIBILITY.proposed, () => CP073_RESET_ELIGIBILITY.current)
}

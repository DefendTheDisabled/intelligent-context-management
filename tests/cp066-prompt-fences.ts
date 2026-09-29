/**
 * CP-ctx-066 §3.1-§3.9 — the approved P1-P4 prompt fences (UD-1, approved 2026-09-28).
 *
 * Extracted programmatically, section by section, from the CURRENT: and PROPOSED: fences of
 * `Artifacts_Agents/proposals/pending/CP-ctx-066-capacity-management-depth.md` at outer commit
 * 1e6d3cd (Revision 5); never retyped. The same extraction applied the edits. `current` is the
 * text a change replaces in `file`; `proposed` is its approved replacement.
 */

export interface Cp066Fence {
    /** The CP section, e.g. "3.1". */
    section: string
    part: string
    /** The prompt source the fence lives in, repository-relative. */
    file: string
    current: string
    proposed: string
}

export const CP066_FENCES: readonly Cp066Fence[] = [
    {
        section: "3.1",
        part: "P1",
        file: "lib/prompts/system.md",
        current:
            "**Sequence by reprocessing cost.** Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — marks rebuild depth: the queue's deepest target determines where its single application rebuilds the conversation forward. Early content anchors a stable foundation; recent changes cost less. Let signal value decide what deserves refinement; prefer recent targets only among **equally adequate** choices. Under binding capacity, a cheaper operation that leaves the limit binding is not equivalent to one that resolves it. Apply this judgment to extract-distill, compress, and prune alike.",
        proposed:
            "**Applications set the reprocessing cost.** Applying your queue — by `execute-management` or by overflow protection — can make the next request reprocess your whole conversation, wherever the changes sit. Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — tells you where content sits. If several warranted operations belong to one plan, stage them for one application rather than splitting that plan across closely spaced applications. Let signal value decide what deserves refinement.",
    },
    {
        section: "3.2",
        part: "P2",
        file: "lib/prompts/system.md",
        current:
            "**Choose by reach.** Locate the signal to refine, or the recoverable capacity. Select an instrument whose defined reach covers it.",
        proposed:
            "**Choose by reach.** Locate the signal to refine, or the recoverable capacity, across your whole context. Select an instrument whose defined reach covers it.",
    },
    {
        section: "3.3",
        part: "P3",
        file: "lib/prompts/system.md",
        current:
            "When capacity pressure is why management is active, include viability in that purpose: preserve what the work needs, and recover enough capacity for it to proceed.",
        proposed:
            "When capacity pressure is why management is active, include viability in that purpose: preserve what the work ahead needs, and recover enough capacity to work effectively on it. The two inform each other: if what you would keep leaves too little room to work effectively, look again at what you would keep.",
    },
    {
        section: "3.4",
        part: "P3",
        file: "lib/prompts/system.md",
        current:
            "When capacity pressure blocks current work, that calculus can invert: holding context can become costlier than transforming it, because if retention prevents the work from proceeding you lose the ability to act on the signal you already have.",
        proposed:
            "When capacity pressure constrains current or future work, that calculus can invert: holding context can become costlier than transforming it, because if retention prevents the work from proceeding you lose the ability to act on the signal you already have.",
    },
    {
        section: "3.5",
        part: "P3",
        file: "lib/prompts/mode-optimize.md",
        current:
            "Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery for the work to proceed. In any entry path, context curation is the work for that moment and serves the task itself.",
        proposed:
            "Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.",
    },
    {
        section: "3.6",
        part: "P3",
        file: "lib/prompts/system.md",
        current:
            "The convergence test: could you do your best work on the next task with exactly this context — nothing added, nothing removed?",
        proposed:
            "The convergence test: could you do your best on the work ahead with exactly this context — nothing added, nothing removed?",
    },
    {
        section: "3.7",
        part: "P3",
        file: "lib/prompts/execute-management.md",
        current:
            "Apply your queued management operations as a single transformation. Before executing, review the plan your queue holds: does it match your assessment, does it preserve what current and future work need, and — when capacity pressure is active — would it recover enough capacity for the work to proceed? On execution the management phase closes, unless context still stands above the capacity-threshold — then it stays open for further management.",
        proposed:
            "Apply your queued management operations as a single transformation. Before executing, review the plan your queue holds: does it match your assessment, does it preserve what current and future work need, and — when capacity pressure is active — would it recover enough capacity to keep working effectively? On execution the management phase closes, unless context still stands above the capacity-threshold — then it stays open for further management.",
    },
    {
        section: "3.8",
        part: "P3",
        file: "lib/prompts/system.md",
        current:
            "**Capacity-threshold** — a configurable level at which ICM enters a capacity management phase as you approach the model input limit. An internal ICM parameter, not a figure in your context status reports.",
        proposed:
            "**Capacity-threshold** — a configurable level at which ICM enters a capacity management phase as you approach the model input limit. An internal ICM parameter, not a figure in your context status reports. The headroom those reports show runs to the model input limit; a capacity phase opens before that headroom is used up.",
    },
    {
        section: "3.9",
        part: "P4",
        file: "lib/prompts/system.md",
        current:
            "Apply **Self-Verification** before releasing context: inspect each target against what the work ahead needs, and verify your own deliverable before releasing its construction context. If another review gate remains—the user's or a later check—weigh whether revision may still need that context.",
        proposed:
            "Apply **Self-Verification** before releasing context: inspect each target against what the work ahead needs, and verify your own deliverable before releasing its construction context. If another review gate remains—the user's or a later check—weigh whether revision may still need that context beyond what the saved deliverable and its records already hold.",
    },
]

/** The fence of one CP section, e.g. "3.1". */
export function cp066Fence(section: string): Cp066Fence {
    const found = CP066_FENCES.find((fence) => fence.section === section)
    if (!found) throw new Error(`no CP-ctx-066 fence for §${section}`)
    return found
}

/**
 * CP-ctx-070 §3.1-§3.3 — the approved C1-C3 prompt fences (user approval 2026-10-13: DD-1 (a),
 * DD-2 (b), DD-3 omit; Revision 3).
 *
 * Extracted programmatically, section by section, from the CURRENT: and PROPOSED: fences of
 * `Artifacts_Agents/proposals/pending/CP-ctx-070-optimize-whole-model-management.md` at outer
 * commit 828966b (Revision 3); never retyped. `current` is the text a change replaces in `file`;
 * `proposed` is its approved replacement.
 */

import { beforeCp073 } from "./cp073-prompt-fences"

export interface Cp070Fence {
    /** The CP section, e.g. "3.1". */
    section: string
    part: string
    /** The prompt source the fence lives in, repository-relative. */
    file: string
    current: string
    proposed: string
}

export const CP070_FENCES: readonly Cp070Fence[] = [
    {
        section: "3.1",
        part: "C1",
        file: "lib/prompts/mode-optimize.md",
        current:
            "Checkpoints keep the working-model current while refinement is still tractable, so management never works an unmodeled heap. A warranted small pass can preserve coherence before completed process accumulates and tangles; let timing inform the decision without making management the expected answer. Do not defer warranted refinement into heavier context. Start from recent material unless deeper signal matters more. When warranted now or at the planned stage, enter the **assess → plan → manage** arc with `icm-cmd init-management`, once per accumulation interval.",
        proposed:
            "Checkpoints keep the working-model current while refinement is still tractable, so management never works an unmodeled heap. A warranted small pass can preserve coherence before completed process accumulates and tangles; let timing inform the decision without making management the expected answer. Do not defer warranted refinement into heavier context. When warranted now or at the planned stage, enter the **assess → plan → manage** arc with `icm-cmd init-management`, once per accumulation interval.",
    },
    {
        section: "3.2",
        part: "C2",
        file: "lib/prompts/mode-optimize.md",
        current:
            "Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.",
        proposed:
            "Whenever you manage, prepare your whole working model: the edits remain selective, and your plan is ready to execute when the context it would leave passes the convergence test. Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.",
    },
    {
        section: "3.3",
        part: "C3",
        file: "lib/prompts/system.md",
        current:
            "**Applications set the reprocessing cost.** Applying your queue — by `execute-management` or by overflow protection — can make the next request reprocess your whole conversation, wherever the changes sit. Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — tells you where content sits. If several warranted operations belong to one plan, stage them for one application rather than splitting that plan across closely spaced applications. Let signal value decide what deserves refinement.",
        proposed:
            "**Applications set the reprocessing cost.** Applying your queue — by `execute-management` or by overflow protection — can make the next request reprocess your whole conversation, wherever the changes sit. Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — tells you where content sits. <mode-compact>If several warranted operations belong to one plan, stage them for one application rather than splitting that plan across closely spaced applications.</mode-compact><mode-standard>The cache-efficient pattern is one plan that applies all the refinement your assessment warrants now: splitting it across closely spaced applications can pay the reprocessing cost again, and warranted refinement left undone can bring the next management phase sooner.</mode-standard> Let signal value decide what deserves refinement.",
    },
]

/** The fence of one CP section, e.g. "3.1". */
export function cp070Fence(section: string): Cp070Fence {
    const found = CP070_FENCES.find((fence) => fence.section === section)
    if (!found) throw new Error(`no CP-ctx-070 fence for §${section}`)
    return found
}

const between = (text: string, open: string, close: string): string => {
    const start = text.indexOf(open)
    const end = text.indexOf(close, start)
    if (start < 0 || end < 0) throw new Error(`CP-ctx-070 §3.3 PROPOSED lacks ${open}...${close}`)
    return text.slice(start + open.length, end)
}

/** C3 as RENDERED: compact keeps the old sentence; optimize and cyclic receive the new one. */
export const CP070_C3_COMPACT_SENTENCE = between(cp070Fence("3.3").proposed, "<mode-compact>", "</mode-compact>")
export const CP070_C3_STANDARD_SENTENCE = between(cp070Fence("3.3").proposed, "<mode-standard>", "</mode-standard>")

/** C2's added sentence: its PROPOSED is this sentence, a space, then its CURRENT. */
export const CP070_C2_ADDED_SENTENCE = cp070Fence("3.2").proposed.slice(
    0,
    cp070Fence("3.2").proposed.length - cp070Fence("3.2").current.length - 1,
)

/** C1's deleted sentence. */
export const CP070_C1_DELETED_SENTENCE = "Start from recent material unless deeper signal matters more."

/**
 * Invert ONLY CP-ctx-070's approved layer, for historical CP-062/065/066/067 fidelity gates. Works
 * on a source payload (C3 in its marker form) and on a render (C3 resolved to one sentence). Each
 * replacement is exact and applies only where its approved text is present;
 * `cp070-prompt-contract.test.ts` independently pins that it is present where it must be.
 */
export function beforeCp070(text: string): string {
    let out = beforeCp073(text)
    for (const fence of [...CP070_FENCES].reverse()) {
        out = out.replace(fence.proposed, () => fence.current)
    }
    // A render resolves C3's markers: optimize and cyclic carry the standard sentence alone.
    return out.replace(CP070_C3_STANDARD_SENTENCE, () => CP070_C3_COMPACT_SENTENCE)
}

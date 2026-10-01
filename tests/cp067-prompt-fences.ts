/**
 * CP-ctx-067 Part A §A3.5.1-§A3.5.4 - the approved prompt and refusal fences (UD-1, approved
 * 2026-09-30).
 *
 * Extracted programmatically, section by section, from the CURRENT and PROPOSED fences of
 * `Artifacts_Agents/proposals/pending/CP-ctx-067-protection-by-configuration-and-uncounted-context.md`
 * at outer commit ed844d5 (Revision 2); never retyped. `current` is the text a change
 * replaces in `file`; `proposed` is its approved replacement. §A3.5.4's texts are TypeScript
 * source (a template literal in `compress.ts`), matched as source text.
 */

export interface Cp067Fence {
    /** The CP section, e.g. "A3.5.1". */
    section: string
    /** The source the fence lives in, repository-relative. */
    file: string
    current: string
    proposed: string
}

/** Revision 7 e347acc §B2: only this always-rendered legend clause changes in Part B. */
export const CP067_B2_LEGEND = {
    current: "`text` is prose and reasoning",
    proposed: "`user` and `assistant` are message text by role; `reasoning` is your earlier reasoning",
} as const

export const CP067_FENCES: readonly Cp067Fence[] = [
    {
        section: "A3.5.1",
        file: "lib/prompts/system.md",
        current:
            "`<context-topology>` estimates tokens by band — message-position fifths, oldest to newest: `text` is prose and reasoning; `tools` includes call inputs and results; `regions` are asynchronous Task callbacks; `blocks` are compressed summaries. `managed` is the subset already produced by management<body-tools>; `body-protected` is the subset protected from <extract-distill>`extract-distill`</extract-distill><prune><extract-distill> or </extract-distill>`prune`</prune></body-tools>.",
        proposed:
            "`<context-topology>` estimates tokens by band — message-position fifths, oldest to newest: `text` is prose and reasoning; `tools` includes call inputs and results; `regions` are asynchronous Task callbacks; `blocks` are compressed summaries. `managed` is the subset already produced by management<body-tools><body-protection>; `body-protected` is the subset protected from <extract-distill>`extract-distill`</extract-distill><prune><extract-distill> or </extract-distill>`prune`</prune></body-protection></body-tools>.",
    },
    {
        section: "A3.5.2",
        file: "lib/prompts/system.md",
        current:
            "<promotion-enabled>If your assessment identifies protected content that would genuinely benefit from optimization, `icm-cmd promote <ref> [<ref> ...]` makes it eligible for the current management phase. Promote managed content when it warrants further refinement. Batch promotions in one call. A message ref (e.g., `icm-cmd promote msg0012`) promotes all protected content within that message, or the message itself if it is protected; a block ref (`b3`) promotes that block; an async Task callback's message ref promotes its returned content. Promotion is an intentional decision requiring the same deliberation as any irreversible operation — promoted items return to protected status when management concludes.</promotion-enabled>",
        proposed:
            "<promotion-enabled>If your assessment identifies protected content that would genuinely benefit from optimization, `icm-cmd promote <ref> [<ref> ...]` makes it eligible for the current management phase.<managed-protected> Promote managed content when it warrants further refinement.</managed-protected> Batch promotions in one call. A message ref (e.g., `icm-cmd promote msg0012`) promotes all protected content within that message, or the message itself if it is protected<blocks-protected>; a block ref (`b3`) promotes that block</blocks-protected><task-protected>; an async Task callback's message ref promotes its returned content</task-protected>. Promotion is an intentional decision requiring the same deliberation as any irreversible operation — promoted items return to protected status when management concludes.</promotion-enabled>",
    },
    {
        section: "A3.5.3",
        file: "lib/prompts/system.md",
        current:
            "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected outputs eligible during management</promotion-enabled>",
        proposed:
            "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected content eligible during management</promotion-enabled>",
    },
    {
        section: "A3.5.4",
        file: "lib/tools/compress.ts",
        current:
            "`Compress failed: this would only re-wrap b${only} under a new block ID — its text is carried verbatim, nothing else in the range is removed, and your summary adds nothing beyond the (b${only}) marker. No changes applied. Widen the range to consolidate conversation alongside it, or make b${only} eligible and name it in replace to supersede its text.`,",
        proposed:
            "`Compress failed: this would only re-wrap b${only} under a new block ID — its text is carried verbatim, nothing else in the range is removed, and your summary adds nothing beyond the (b${only}) marker. No changes applied. Widen the range to consolidate conversation alongside it, or ${blocksProtected ? `make b${only} eligible and name it in replace` : `name b${only} in replace`} to supersede its text.`,",
    },
]

export function cp067Fence(section: string): Cp067Fence {
    const found = CP067_FENCES.find((fence) => fence.section === section)
    if (!found) throw new Error(`no CP-ctx-067 fence ${section}`)
    return found
}

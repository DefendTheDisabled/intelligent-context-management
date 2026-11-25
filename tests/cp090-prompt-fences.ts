import { beforeCp091 } from "./cp091-prompt-fences.js"

/** CP-ctx-090 C3: invert only this exact system.md edit for historical prompt contracts. */
export const CP090_CLAUSE = {
    current:
        "<applied-call-placeholders> Once applied, a <compress>summary</compress><compress><extract-distill> or </extract-distill></compress><extract-distill>distillation</extract-distill> you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; `continuity` stays as written.</applied-call-placeholders>",
    proposed:
        "<applied-call-placeholders> Once applied, a <compress>summary</compress><compress><extract-distill> or </extract-distill></compress><extract-distill>distillation</extract-distill> you staged becomes its product, so later management of the product decides what remains of it. ICM can then show <compress>an applied compress call with its arguments omitted and a result recording its block</compress><compress><extract-distill>, and </extract-distill></compress><extract-distill>an applied extract-distill call with a short placeholder in place of its distillation</extract-distill>. A new call carries the arguments for its own work. `continuity` stays as written.</applied-call-placeholders>",
}
/** The clause as each tool set renders it (CP-ctx-090 §2 C3), before and after. */
export const CP090_RENDERS = [
    {
        current: " Once applied, a summary or distillation you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; `continuity` stays as written.",
        proposed: " Once applied, a summary or distillation you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments omitted and a result recording its block, and an applied extract-distill call with a short placeholder in place of its distillation. A new call carries the arguments for its own work. `continuity` stays as written.",
    },
    {
        current: " Once applied, a summary you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; `continuity` stays as written.",
        proposed: " Once applied, a summary you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments omitted and a result recording its block. A new call carries the arguments for its own work. `continuity` stays as written.",
    },
    {
        current: " Once applied, a distillation you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; `continuity` stays as written.",
        proposed: " Once applied, a distillation you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied extract-distill call with a short placeholder in place of its distillation. A new call carries the arguments for its own work. `continuity` stays as written.",
    },
] as const
/** system.md's latest provenance line, which replaced CP-ctx-080's. */
export const CP090_PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} [-—] CP-ctx-090: [^\n]* -->$/

/** Exact inverse on a source (LF) or a render; anything else is left as it is. Provenance lines are the callers'. CP-ctx-091's layer is inverted first. */
export function beforeCp090(input: string): string {
    let text = beforeCp091(input).replace(CP090_CLAUSE.proposed, () => CP090_CLAUSE.current)
    for (const render of CP090_RENDERS) text = text.replace(render.proposed, () => render.current)
    return text
}

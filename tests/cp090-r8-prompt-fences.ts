/**
 * CP-ctx-090 Revision 8: Sean's wording review changes the compress half of the applied-call clause from
 * "arguments omitted" to "arguments pruned", to match the result note. It landed after CP-ctx-091, so it
 * is the newest prompt layer: every older inverse (beforeCp091, and through it beforeCp090, beforeCp080 …)
 * applies this one first. It touches system.md only.
 */
export const CP090_R8_CLAUSE = {
    current:
        "<applied-call-placeholders> Once applied, a <compress>summary</compress><compress><extract-distill> or </extract-distill></compress><extract-distill>distillation</extract-distill> you staged becomes its product, so later management of the product decides what remains of it. ICM can then show <compress>an applied compress call with its arguments omitted and a result recording its block</compress><compress><extract-distill>, and </extract-distill></compress><extract-distill>an applied extract-distill call with a short placeholder in place of its distillation</extract-distill>. A new call carries the arguments for its own work. `continuity` stays as written.</applied-call-placeholders>",
    proposed:
        "<applied-call-placeholders> Once applied, a <compress>summary</compress><compress><extract-distill> or </extract-distill></compress><extract-distill>distillation</extract-distill> you staged becomes its product, so later management of the product decides what remains of it. ICM can then show <compress>an applied compress call with its arguments pruned and a result recording its block</compress><compress><extract-distill>, and </extract-distill></compress><extract-distill>an applied extract-distill call with a short placeholder in place of its distillation</extract-distill>. A new call carries the arguments for its own work. `continuity` stays as written.</applied-call-placeholders>",
}
/** The clause as each tool set that includes compress renders it; the extract-distill-only render is unchanged. */
export const CP090_R8_RENDERS = [
    {
        current: " Once applied, a summary or distillation you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments omitted and a result recording its block, and an applied extract-distill call with a short placeholder in place of its distillation. A new call carries the arguments for its own work. `continuity` stays as written.",
        proposed: " Once applied, a summary or distillation you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments pruned and a result recording its block, and an applied extract-distill call with a short placeholder in place of its distillation. A new call carries the arguments for its own work. `continuity` stays as written.",
    },
    {
        current: " Once applied, a summary you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments omitted and a result recording its block. A new call carries the arguments for its own work. `continuity` stays as written.",
        proposed: " Once applied, a summary you staged becomes its product, so later management of the product decides what remains of it. ICM can then show an applied compress call with its arguments pruned and a result recording its block. A new call carries the arguments for its own work. `continuity` stays as written.",
    },
] as const
/** system.md's latest provenance line, which replaced CP-ctx-091's. */
export const CP090_R8_PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} [-—] CP-ctx-090 Revision 8: [^\n]* -->$/

/** Exact inverse on a source (LF) or a render; anything else is left as it is. Provenance lines are the callers'. */
export function beforeCp090r8(input: string): string {
    let text = input.replace(CP090_R8_CLAUSE.proposed, () => CP090_R8_CLAUSE.current)
    for (const render of CP090_R8_RENDERS) text = text.replace(render.proposed, () => render.current)
    return text
}

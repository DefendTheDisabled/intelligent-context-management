/** CP-ctx-077 §6.2: invert only this exact approved addition for historical prompt contracts. */
import { beforeCp080 } from "./cp080-prompt-fences"
export const CP077_INSERTION = "<applied-call-placeholders> Once applied, a <compress>summary</compress><compress><extract-distill> or </extract-distill></compress><extract-distill>distillation</extract-distill> you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; `continuity` stays as written.</applied-call-placeholders>"
export const CP077_PROVENANCE =
    /^<!-- Edited by: Partner-GPT \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} — CP-ctx-077: [^\n]* -->$/

/** Invert newer CP-ctx-080 first, then only this exact CP-077 addition. */
export function beforeCp077(input: string): string {
    let text = beforeCp080(input).replace(CP077_INSERTION, "")
    for (const name of ["summary or distillation", "summary", "distillation"]) {
        text = text.replace(` Once applied, a ${name} you staged becomes its product, and its call shows a short placeholder in place of that text, so later management of the product decides what remains of it; \`continuity\` stays as written.`, "")
    }
    return text
}

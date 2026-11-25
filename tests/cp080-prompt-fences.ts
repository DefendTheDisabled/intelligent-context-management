/** CP-ctx-080 I-4b and CP-ctx-074 R-20 (M3b): invert only these exact system.md edits for historical prompt contracts. */
import { beforeCp090 } from "./cp090-prompt-fences"
export const CP080_SENTENCE =
    "When your retained context, staged operations and `continuity` already carry forward what your earlier reasoning built, consider `refreshInstructions` on `execute-management`: it changes your next request from its start, so that reasoning may not carry through it, wherever your queue's changes sit."
/** The source paragraph, gated by mode and host capability; it renders as CP080_SENTENCE or not at all. */
export const CP080_PARAGRAPH = `<mode-compact><instruction-refresh>${CP080_SENTENCE}</instruction-refresh></mode-compact>`
/** R-20: v2's shell tool is `shell`, so the CLI paragraph names no Bash tool. */
export const R20_SHELL = {
    current: "ICM provides CLI commands you *run directly in Bash*, like any terminal command:",
    proposed: "ICM provides CLI commands you *run directly in your shell*, like any terminal command:",
}
export const CP080_PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} — CP-ctx-080: [^\n]* -->$/

/** Exact inverse on a source (LF) or a render; anything else is left as it is. The later CP-ctx-090 layer is
 * inverted first, so every historical contract built on this one sees system.md as it stood. */
export function beforeCp080(input: string): string {
    return beforeCp090(input)
        .replace(`\n\n${CP080_PARAGRAPH}`, () => "")
        .replace(`\n\n${CP080_SENTENCE}`, () => "")
        .replace(R20_SHELL.proposed, () => R20_SHELL.current)
}

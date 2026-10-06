import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "../lib/prompts/_codegen/assessment-checkpoint-protocol.generated"

/** Invert ONLY CP065's approved layer for historical CP062/066 fidelity gates.
 * Raw-source/rendered-byte gates in cp065-modes.test.ts independently pin this layer.
 */
export function beforeCp065(text: string, file: string): string {
    if (file.endsWith("mode-optimize.md"))
        return text.replace(
            "{{assessment-checkpoint-protocol}}",
            ASSESSMENT_CHECKPOINT_PROTOCOL.trim(),
        )
    if (file.endsWith("execute-management.md"))
        return text.replace("at or above the capacity-threshold", "above the capacity-threshold")
    if (!file.endsWith("system.md")) return text
    return text
        .replace(/<mode-compact>[\s\S]*?<\/mode-compact>/g, "")
        .replace(/<\/?mode-standard>/g, "")
        .replace(/<notice-history>[\s\S]*?<\/notice-history>/g, "")
        .replace(/<\/?notice-request-only>/g, "")
        .replace(/<stored-notices>[\s\S]*?<\/stored-notices>/g, "")
        .replace("current phase, context figure", "current context figure")
        .replace(", with `· reset` while reset is active, and optionally", ", optionally")
        .replace(", or delivers a protocol when you start the capability it governs", "")
}

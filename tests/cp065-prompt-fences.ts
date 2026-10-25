import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "../lib/prompts/_codegen/assessment-checkpoint-protocol.generated"
import { beforeCp070 } from "./cp070-prompt-fences"

/** Invert CP065's approved layer for historical CP062/066 fidelity gates.
 * Raw-source/rendered-byte gates in cp065-modes.test.ts independently pin this layer.
 * CP-ctx-070 is later than CP065, so its layer is inverted FIRST: every pre-CP065 view is also a
 * pre-CP070 view. That helper first inverts CP073; each later layer has independent current-text gates.
 */
export function beforeCp065(input: string, file: string): string {
    const text = beforeCp070(input)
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

// Generated prompts (from .md files via scripts/generate-prompts.ts)
import { SYSTEM as SYSTEM_PROMPT } from "./_codegen/system.generated"
import { MODE_CYCLIC } from "./_codegen/mode-cyclic.generated"
import { MODE_OPTIMIZE } from "./_codegen/mode-optimize.generated"
import { RESET } from "./_codegen/reset.generated"
import { PRUNE as PRUNE_TOOL_SPEC } from "./_codegen/prune.generated"
import { EXTRACT_DISTILL as EXTRACT_DISTILL_TOOL_SPEC } from "./_codegen/extract-distill.generated"
import { COMPRESS as COMPRESS_TOOL_SPEC } from "./_codegen/compress.generated"
import { EXECUTE_MANAGEMENT as EXECUTE_MANAGEMENT_TOOL_SPEC } from "./_codegen/execute-management.generated"

export interface ToolFlags {
    distill: boolean
    compress: boolean
    prune: boolean
    executeManagement?: boolean
    contextAwareness?: boolean
    modeOptimize?: boolean
    modeCyclic?: boolean
    /**
     * CP-037 C-6.1 — the first NON-tool-availability conditional. Every other flag here answers
     * "does this tool exist for this agent?"; this one carries a configuration value
     * (`protectedUserMessages`) because the passage it gates is a categorical class
     * declaration that is not merely over-strong under `false` but pure noise.
     */
    protectedUserMessages?: boolean
    promotionEnabled?: boolean
    taskCompressAnchored?: boolean
}

function processConditionals(template: string, flags: ToolFlags): string {
    const conditionalTags = [
        "extract-distill",
        "compress",
        "prune",
        "execute-management",
        "context-awareness",
        "protected-user-messages",
        "promotion-enabled",
        "task-compress-anchored",
    ] as const
    const flagMap: Record<string, boolean> = {
        "extract-distill": flags.distill,
        compress: flags.compress,
        prune: flags.prune,
        "execute-management":
            flags.executeManagement ?? (flags.distill || flags.compress || flags.prune),
        "context-awareness": flags.contextAwareness ?? true,
        // `?? true` because for a PROTECTIVE passage, rendering is the fail-closed direction.
        // Work the two failure modes for an omitted flag: rendering while config says `false`
        // leaves the agent over-cautious about promoting a user message — non-destructive;
        // omitting while config says `true` denies it the scrutiny standard entirely, so it
        // promotes without one — destructive. Fail-closed therefore means RENDER.
        //
        // Not "mirror the config default": that reasoning returns the right answer here only
        // because `protectedUserMessages` happens to default `true`, and would silently invert
        // to fail-open if that default ever flipped. The protective ground does not.
        // The one production supply site passes the resolved value explicitly, so this default
        // is reachable only from tests today.
        "protected-user-messages": flags.protectedUserMessages ?? true,
        // Omission fails in opposite directions for these two relations. A missing promotion
        // flag retains the reconciliation affordance; a missing Task-anchor flag must not claim
        // an anchor the caller did not establish.
        "promotion-enabled": flags.promotionEnabled ?? true,
        "task-compress-anchored": flags.taskCompressAnchored ?? false,
    }
    let result = template
    // Strip comments: // ... //
    result = result.replace(/\/\/.*?\/\//g, "")
    // Process conditional tags
    for (const tag of conditionalTags) {
        const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g")
        result = result.replace(regex, (_, content) => (flagMap[tag] ? content : ""))
    }
    // Collapse multiple blank/whitespace-only lines to single blank line
    return result.replace(/\n([ \t]*\n)+/g, "\n\n").trim()
}

export function renderSystemPrompt(flags: ToolFlags): string {
    // Mode isolation: only the active mode's prompt is appended.
    // Agent never sees the other mode's instructions — no mode boundaries to navigate.
    const modePrompt = flags.modeOptimize ? MODE_OPTIMIZE : MODE_CYCLIC
    const systemBase = processConditionals(SYSTEM_PROMPT, flags)
    return systemBase + "\n\n" + modePrompt.trim()
}

const PROMPTS: Record<string, string> = {
    "prune-tool-spec": PRUNE_TOOL_SPEC,
    "extract-distill-tool-spec": EXTRACT_DISTILL_TOOL_SPEC,
    "compress-tool-spec": COMPRESS_TOOL_SPEC,
    "execute-management-tool-spec": EXECUTE_MANAGEMENT_TOOL_SPEC,
}

export function renderResetPrompt(): string {
    return RESET
}

export function loadPrompt(name: string, vars?: Record<string, string>): string {
    let content = PROMPTS[name]
    if (!content) {
        throw new Error(`Prompt not found: ${name}`)
    }
    if (vars) {
        for (const [key, value] of Object.entries(vars)) {
            content = content.replace(new RegExp(`\\{\\{${key}\\}\\}`, "g"), value)
        }
    }
    return content
}

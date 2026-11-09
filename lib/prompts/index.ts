// Generated prompts (from .md files via scripts/generate-prompts.ts)
import { SYSTEM as SYSTEM_PROMPT } from "./_codegen/system.generated"
import { MODE_CYCLIC } from "./_codegen/mode-cyclic.generated"
import { MODE_OPTIMIZE } from "./_codegen/mode-optimize.generated"
import { MODE_COMPACT } from "./_codegen/mode-compact.generated"
import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "./_codegen/assessment-checkpoint-protocol.generated"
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
    appliedCallPlaceholders?: boolean
    contextAwareness?: boolean
    modeOptimize?: boolean
    modeCyclic?: boolean
    modeCompact?: boolean
    /** Effective delivery for this request, not a mode-derived preference. */
    noticeHistory?: boolean
    /** Effective refusal OR stored notice history (including after a model switch). */
    storedNotices?: boolean
    /**
     * CP-037 C-6.1 — the first NON-tool-availability conditional. Every other flag here answers
     * "does this tool exist for this agent?"; this one carries a configuration value
     * (`protectedUserMessages`) because the passage it gates is a categorical class
     * declaration that is not merely over-strong under `false` but pure noise.
     */
    protectedUserMessages?: boolean
    promotionEnabled?: boolean
    taskCompressAnchored?: boolean
    /**
     * CP-ctx-067 Part A — which KINDS of content are configured as protected, so the promote
     * paragraph and the `body-protected` legend describe only what can be protected. Supplied at
     * the one config-aware render site (`hooks.ts`); omitted, each renders its passage.
     *
     *   taskProtected      a Task return can be protected: `task` is in either tool list, or
     *                      `protectedDistilledOutputs` is on (a distilled return is then promoted
     *                      through its message ref)
     *   managedProtected   `protectedCompressedBlocks` or `protectedDistilledOutputs` is on
     *   blocksProtected    `protectedCompressedBlocks` is on
     *   bodyProtection     the `body-protected` column renders (`bodyProtectedColumnApplies`)
     */
    taskProtected?: boolean
    managedProtected?: boolean
    blocksProtected?: boolean
    bodyProtection?: boolean
    /**
     * CP-ctx-080 I-4 — the host carries Core's instruction-refresh seam. A HOST capability, supplied at the render
     * site from activation's detection; `?? false`, because an omitted flag must not advertise an absent capability.
     */
    instructionRefresh?: boolean
}

/**
 * Resolve `<tag>…</tag>` conditionals in a prompt template against a capability view.
 *
 * Exported for the conditional-rendering contract tests. This is not a seam invented for test
 * convenience: the function is already parameterized over `template`, is pure, and is the unit
 * whose behaviour CP-ctx-047 Block 1 depends on. Proving it against a PLACEHOLDER body is what
 * lets Block 1's approved bytes land later into a slot already shown to gate, rather than
 * landing text and its gating machinery in one unverifiable step.
 */
export function processConditionals(template: string, flags: ToolFlags): string {
    const conditionalTags = [
        "extract-distill",
        "compress",
        "prune",
        "execute-management",
        "body-tools",
        "compound-refs",
        "block-refs",
        "context-awareness",
        "protected-user-messages",
        "promotion-enabled",
        "task-compress-anchored",
        "task-protected",
        "managed-protected",
        "blocks-protected",
        "body-protection",
        "mode-compact",
        "mode-standard",
        "notice-history",
        "notice-request-only",
        "stored-notices",
        "applied-call-placeholders",
        "instruction-refresh",
    ] as const
    const flagMap: Record<string, boolean> = {
        "extract-distill": flags.distill,
        compress: flags.compress,
        prune: flags.prune,
        "execute-management":
            flags.executeManagement ?? (flags.distill || flags.compress || flags.prune),
        // CP-ctx-047 §11.0 — derived union flags. No new config and no new authority: each is
        // computed from the tool-availability flags already present, so a passage can be gated
        // on the CLASS of ref it teaches rather than on a single tool. `compound-refs` includes
        // compress because `preserve` takes compound refs; `block-refs` includes both prune and
        // compress because prune takes block IDs and compress `replace` takes `bN`.
        //
        // ORDER IS NOT LOAD-BEARING, and that is MEASURED rather than assumed: reordering these
        // ahead of the per-tool tags kills nothing across the whole suite. Under the non-greedy
        // regex below a union whose nested tags are DIFFERENTLY named renders identically either
        // way — outer-first drops the entire span including its nested tags, inner-first resolves
        // them and the union then keeps or drops what remains. They sit after the per-tool tags
        // because that is the order the rendered variants were proven in, not because the result
        // depends on it.
        //
        // What IS load-bearing is the non-greedy match itself: making it greedy kills 7 tests in
        // `tests/cp047-prompt-union-flags.test.ts` and 5 already in the incumbent suite. Same-
        // NAMED nesting is unsupported (the inner close ends the outer pair) and no prompt uses
        // it. That file pins the greedy and same-named facts; the ordering claim above is a
        // survived-mutation result, so do not add a test for it — there is no property there.
        //
        // `compound-refs` IS INERT IN PRODUCTION — recorded here rather than removed. It is
        // exactly `anyStageTool` (`reset-eligibility.ts:86`), and `hooks.ts:1680-1684` returns
        // WITHOUT calling `renderSystemPrompt` when that term is false. Its false branch is
        // therefore unreachable by any rendered prompt, and it carries the same value as
        // `execute-management` above in every variant that renders. It is retained because
        // §11.0 specifies it and Block 1's approved text uses it; the gate costs nothing and
        // becomes live if prompt suppression is ever narrowed. Do not "simplify" it away
        // without reopening that approved text.
        "body-tools": flags.distill || flags.prune,
        "compound-refs": flags.distill || flags.prune || flags.compress,
        "block-refs": flags.prune || flags.compress,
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
        // CP-ctx-067 Part A — `?? true`, as `promotion-enabled` does: an omitted flag renders the
        // passage, so a caller that supplies none renders exactly the pre-Part-A prompt. A stray
        // render is recoverable either way — promote answers `already eligible`, or a refusal
        // names the promote — and the one production site supplies all four.
        "task-protected": flags.taskProtected ?? true,
        "managed-protected": flags.managedProtected ?? true,
        "blocks-protected": flags.blocksProtected ?? true,
        "body-protection": flags.bodyProtection ?? true,
        "mode-compact": flags.modeCompact ?? false,
        "mode-standard": !flags.modeCompact,
        "notice-history": flags.noticeHistory ?? false,
        "notice-request-only": !flags.noticeHistory,
        "stored-notices": flags.storedNotices ?? false,
        "applied-call-placeholders": flags.appliedCallPlaceholders === true && (flags.compress || flags.distill),
        "instruction-refresh": flags.instructionRefresh ?? false,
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

/** The prompt is a pure function of these booleans and the generated constants, so it is rendered
 * once per distinct flag set (CP-ctx-074 §2.4) and reused; a process sees a handful of sets. */
const renderedSystemPrompts = new Map<string, string>()

export function renderSystemPrompt(flags: ToolFlags): string {
    const key = JSON.stringify(
        Object.keys(flags)
            .sort()
            .map((name) => [name, flags[name as keyof ToolFlags]]),
    )
    const cached = renderedSystemPrompts.get(key)
    if (cached !== undefined) return cached
    // Mode isolation: only the active mode's prompt is appended.
    // Agent never sees the other mode's instructions - no mode boundaries to navigate.
    const modePrompt = (
        flags.modeCompact ? MODE_COMPACT : flags.modeOptimize ? MODE_OPTIMIZE : MODE_CYCLIC
    ).replace("{{assessment-checkpoint-protocol}}", ASSESSMENT_CHECKPOINT_PROTOCOL.trim())
    const systemBase = processConditionals(SYSTEM_PROMPT, flags)
    const rendered = systemBase + "\n\n" + modePrompt.trim()
    renderedSystemPrompts.set(key, rendered)
    return rendered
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

import { beforeCp090r8 } from "./cp090-r8-prompt-fences.js"

/**
 * CP-ctx-091: the exact CURRENT/PROPOSED pairs of the CP's §3 fences, generated from the CP itself
 * (scratch make-fences.mjs), and their inverse for the historical prompt contracts.
 */
export const CP091_SOURCE_PAIRS = [
    {
        section: "3.1",
        file: "lib/prompts/system.md",
        current:
            "**Plan.** When assessment or capacity pressure shows that management would serve, orient to purpose before you touch anything: what current and future work must remain supported, what follows, what are the session goals, the project goals, and the project's evolution? If you cannot state the work ahead, defer management — purpose tells you which material must stay supported and which has served its turn. When capacity pressure is why management is active, include viability in that purpose: preserve what the work ahead needs, and recover enough capacity to work effectively on it. The two inform each other: if what you would keep leaves too little room to work effectively, look again at what you would keep. When management opens, weigh `<context-topology>` *thoughtfully*, with care and circumspection, against what you judged worth refining<promotion-enabled>, and where something worth refining is protected, *carefully determine* whether to promote it</promotion-enabled>. Distilling and compressing transform signal and need this clarity; pruning genuine noise does not.",
        proposed:
            "**Plan.** When assessment or capacity pressure shows that management would serve, orient to purpose before you touch anything: what current and future work must remain supported, what follows, what are the session goals, the project goals, and the project's evolution? If you cannot state the work ahead, defer management — purpose tells you which material must stay supported and which has served its turn. When capacity pressure is why management is active, include viability in that purpose: preserve what the work ahead needs, and recover enough capacity to work effectively on it. The two inform each other: if what you would keep leaves too little room to work effectively, look again at what you would keep. Whatever prompted management — a finished stretch of work, a checkpoint or capacity pressure — plan from your whole context: model what it holds now, from your earlier summaries and older finished material to your latest work, and judge each part by its current fitness for that purpose. Keeping what still serves is a sound result. When management opens, weigh `<context-topology>` *thoughtfully*, with care and circumspection, against what you judged worth refining<promotion-enabled>, and where something worth refining is protected, *carefully determine* whether to promote it</promotion-enabled>. Distilling and compressing transform signal and need this clarity; pruning genuine noise does not.",
    },
    {
        section: "3.2",
        file: "lib/prompts/system.md",
        current:
            "**Applications set the reprocessing cost.** Applying your queue — by `execute-management` or by overflow protection — can make the next request reprocess your whole conversation, wherever the changes sit. Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — tells you where content sits. <mode-compact>If several warranted operations belong to one plan, stage them for one application rather than splitting that plan across closely spaced applications.</mode-compact><mode-standard>The cache-efficient pattern is one plan that applies all the refinement your assessment warrants now: splitting it across closely spaced applications can pay the reprocessing cost again, and warranted refinement left undone can bring the next management phase sooner.</mode-standard> Let signal value decide what deserves refinement.",
        proposed:
            "**Applications set the reprocessing cost.** Applying your queue — by `execute-management` or by overflow protection — can make the next request reprocess your whole conversation, wherever the changes sit and however small they are. Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — tells you where content sits. The cache-efficient pattern is one plan that applies all the refinement your assessment warrants now: splitting it across closely spaced applications can pay the reprocessing cost again, and warranted refinement left undone can bring the next management phase sooner. Let signal value decide what deserves refinement.",
    },
    {
        section: "3.3",
        file: "lib/prompts/system.md",
        current:
            "<mode-compact>Use `icm-cmd init-management` to enter management when your assessment concludes that preparation would serve the work ahead. It is available whenever this mode is in work phase.</mode-compact>",
        proposed:
            "<mode-compact>When an assessment of your whole context concludes that preparation would serve the work ahead, enter management with `icm-cmd init-management`. It is available whenever this mode is in work phase.</mode-compact>",
    },
    {
        section: "3.4",
        file: "lib/prompts/mode-compact.md",
        current:
            "Whenever you manage, prepare your whole working model through **Structured Context Renewal**. Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.",
        proposed:
            "Whenever you manage, prepare your whole context through **Structured Context Renewal**. Capacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery to keep working effectively. In any entry path, context curation is the work for that moment and serves the task itself.",
    },
    {
        section: "3.4",
        file: "lib/prompts/mode-compact.md",
        current:
            "You are preparing the context you will think with next. Preparation covers your whole working model; the edits remain selective. Apply **Context Optimization** and its conservation hierarchy to decide what that context needs.",
        proposed:
            "You are preparing the context you will think with next. Preparation covers your whole context; the edits remain selective. Apply **Context Optimization** and its conservation hierarchy to decide what that context needs.",
    },
    {
        section: "3.4",
        file: "lib/prompts/mode-compact.md",
        current:
            "Plan the renewed context, stage its operations, and review the combined result before applying the queue with `execute-management`. If capacity still binds afterwards, assess the resulting context for the next batch.",
        proposed:
            "Plan the renewed context and stage its operations. Before applying the queue with `execute-management`, review the combined result: the plan is ready when the context it would leave passes the convergence test. If capacity still binds afterwards, assess the resulting context for the next batch.",
    },
    {
        section: "3.5",
        file: "lib/prompts/mode-optimize.md",
        current:
            "Checkpoints keep the working-model current while refinement is still tractable, so management never works an unmodeled heap. A warranted small pass can preserve coherence before completed process accumulates and tangles; let timing inform the decision without making management the expected answer. Do not defer warranted refinement into heavier context. When warranted now or at the planned stage, enter the **assess → plan → manage** arc with `icm-cmd init-management`, once per accumulation interval.",
        proposed:
            "Checkpoints keep the working-model current while refinement is still tractable, so management never works an unmodeled heap. A warranted pass can preserve coherence before completed process accumulates and tangles; let timing inform the decision without making management the expected answer. Do not defer warranted refinement into heavier context. When warranted now or at the planned stage, enter the **assess → plan → manage** arc with `icm-cmd init-management`, once per accumulation interval.",
    },
    {
        section: "3.5",
        file: "lib/prompts/mode-optimize.md",
        current:
            "Whenever you manage, prepare your whole working model: the edits remain selective, and your plan is ready to execute when the context it would leave passes the convergence test.",
        proposed:
            "Whenever you manage, prepare your whole context: the edits remain selective, and your plan is ready to execute when the context it would leave passes the convergence test.",
    },
    {
        section: "3.6",
        file: "lib/prompts/mode-cyclic.md",
        current:
            "In sessions that have been through prior management cycles, context is already substantially refined. Expect fewer easy calls. If remaining items are predominantly active work and refined signal, management is complete — even at higher utilization.",
        proposed:
            "In sessions that have been through prior management cycles, much of your context may already be refined, and fewer calls may be easy. When what remains still serves the work ahead, management is complete — even at higher utilization.",
    },
    {
        section: "3.7",
        file: "lib/messages/inject.ts",
        current:
            'You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your context against that trajectory and the project\'s evolution, then reconcile what should be refined against what is eligible${promoteClause}; choose by reach and manage in conservation order, refining what you hold${state.resolvedMode === "compact" ? " through **Structured Context Renewal**" : ""} to strengthen your capacity for the work ahead.',
        proposed:
            'You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your whole context, from your earlier summaries and older finished material to your latest work, against that trajectory and the project\'s evolution, then reconcile what should be refined against what is eligible${promoteClause}; choose by reach and manage in conservation order, refining what you hold${state.resolvedMode === "compact" ? " through **Structured Context Renewal**" : ""} to strengthen your capacity for the work ahead.',
    },
    {
        section: "3.7",
        file: "lib/messages/inject.ts",
        current:
            "ASSESSMENT CHECKPOINT. Metacognitive check-in. You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your context against that trajectory and the project's evolution — would refining what you hold strengthen your capacity for the work ahead? Continue working, manage now, or manage later.",
        proposed:
            "ASSESSMENT CHECKPOINT. Metacognitive check-in. You are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your whole context against that trajectory and the project's evolution — would refining what you hold strengthen your capacity for the work ahead? Continue working, manage now, or manage later.",
    },
] as const

/** The added Plan sentences (C1), as source and every render carry them. */
export const CP091_PLAN_INSERT =
    " Whatever prompted management — a finished stretch of work, a checkpoint or capacity pressure — plan from your whole context: model what it holds now, from your earlier summaries and older finished material to your latest work, and judge each part by its current fitness for that purpose. Keeping what still serves is a sound result."
/** C2: the one-plan sentence every mode now renders, and the sentence compact rendered before. */
export const CP091_ONE_PLAN =
    "The cache-efficient pattern is one plan that applies all the refinement your assessment warrants now: splitting it across closely spaced applications can pay the reprocessing cost again, and warranted refinement left undone can bring the next management phase sooner."
export const CP091_COMPACT_BEFORE =
    "If several warranted operations belong to one plan, stage them for one application rather than splitting that plan across closely spaced applications."
/** C2: the cost-beat clause. */
export const CP091_COST_CLAUSE = {
    current: "wherever the changes sit.",
    proposed: "wherever the changes sit and however small they are.",
} as const
/** C3: compact's entry sentence span, tags stripped. */
export const CP091_INIT = {
    current:
        "Use `icm-cmd init-management` to enter management when your assessment concludes that preparation would serve the work ahead.",
    proposed:
        "When an assessment of your whole context concludes that preparation would serve the work ahead, enter management with `icm-cmd init-management`.",
} as const
/** C7: the scope spans in the two runtime directives (inject.ts). */
export const CP091_ENTRY_SCOPE = {
    current: "Assess your context against that trajectory",
    proposed:
        "Assess your whole context, from your earlier summaries and older finished material to your latest work, against that trajectory",
} as const
export const CP091_CHECKPOINT_SCOPE = {
    current: "Assess your context against that trajectory",
    proposed: "Assess your whole context against that trajectory",
} as const
/**
 * The forward of C7 on a rendered runtime directive, for suites that compare 3.x's notices with pinned v1's producer
 * (v1 never carries CP-ctx-091): each directive's own scope span, keyed by the words that follow it, so the checkpoint
 * and the management-entry directive each get their own proposed span and no other text changes. Its exact inverse is
 * beforeCp091. `checkpoint` and `entry` count the spans mapped, so a caller can prove each directive was exercised.
 */
export function afterCp091Notice(text: string): { text: string; checkpoint: number; entry: number } {
    const tail = { checkpoint: " and the project's evolution \u2014 would refining", entry: " and the project's evolution, then reconcile" }
    let checkpoint = 0, entry = 0
    const out = text
        .replaceAll(CP091_CHECKPOINT_SCOPE.current + tail.checkpoint, () => { checkpoint++; return CP091_CHECKPOINT_SCOPE.proposed + tail.checkpoint })
        .replaceAll(CP091_ENTRY_SCOPE.current + tail.entry, () => { entry++; return CP091_ENTRY_SCOPE.proposed + tail.entry })
    return { text: out, checkpoint, entry }
}
/** Only compact renders carry this sentence (system.md <mode-compact> entry line). */
const COMPACT_RENDER_MARK = "It is available whenever this mode is in work phase."

/** The CP-ctx-091 provenance line: system.md, mode-optimize.md and mode-cyclic.md line 1; mode-compact.md line 2. */
export const CP091_PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} [-—] CP-ctx-091: [^\n]* -->$/

/**
 * Exact inverse on a source (LF), a system or mode render, or a rendered directive; anything else is
 * left as it is. A compact render gets back compact's own cost-beat sentence; optimize and cyclic
 * renders already carried the one-plan sentence. Provenance lines are the callers'. CP-ctx-090 Revision 8's
 * later layer is inverted first.
 */
export function beforeCp091(input: string): string {
    let text = beforeCp090r8(input)
    // system.md's pairs restore conditional tags, so they apply only to a source; a render has no mode tags.
    const source = /<mode-(compact|standard)>/.test(input)
    for (const pair of CP091_SOURCE_PAIRS)
        if (source || pair.file !== "lib/prompts/system.md")
            text = text.replace(pair.proposed, () => pair.current)
    text = text.replace(CP091_PLAN_INSERT, () => "")
    text = text.replace(CP091_COST_CLAUSE.proposed, () => CP091_COST_CLAUSE.current)
    if (!text.includes("<mode-") && text.includes(COMPACT_RENDER_MARK)) {
        text = text.replace(
            `content sits. ${CP091_ONE_PLAN} Let signal`,
            () => `content sits. ${CP091_COMPACT_BEFORE} Let signal`,
        )
    }
    text = text.replace(CP091_INIT.proposed, () => CP091_INIT.current)
    text = text.replace(CP091_ENTRY_SCOPE.proposed, () => CP091_ENTRY_SCOPE.current)
    text = text.replace(CP091_CHECKPOINT_SCOPE.proposed, () => CP091_CHECKPOINT_SCOPE.current)
    return text
}

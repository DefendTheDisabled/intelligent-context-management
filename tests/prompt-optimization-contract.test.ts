/**
 * CP-ctx-062 - ICM Prompt Optimization: the engineering contract (§7 T-TEXT, T-FLAGS and the
 * generator half of T-BUILD; T-DISPLAY joins with the display bundles).
 *
 * THE CONSTANTS ARE THE CP'S FENCES. The CP's fenced PROPOSED text is its implementation
 * authority, so every string in `CP` was inserted programmatically from those fences, by CP line
 * and heading, when the CP was implemented - never retyped. A failure here means shipped text and
 * approved text have parted. Change a shipped string through a CP that changes its fence, then
 * copy the new fence here byte for byte: a paraphrase that "means the same" is what this catches.
 * CP-ctx-066 LAYERS its fences over these rather than rewriting them (`layer066`): its pairs apply
 * after CP-ctx-062's, so both CPs' approved texts stay on record and each is checked as it ships.
 * CP-ctx-067 Parts A/B layer after CP-ctx-066 the same way (`layer067`).
 *
 * WHAT IS PROVEN, AND WHAT IS NOT. Source, loaded and generated strings equal the fences; every
 * home a tool or schema description calls renders beside it in all 56 capability configurations;
 * and G01's provenance strip is payload-neutral through the real generator. Host lowering and
 * delivered behaviour are NOT proven here: both need a restarted process (CP §7 T-BUILD; DD-1).
 */

import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// ICM's own helper and zod (the packet bundles this zod); the v1 SDK carries its own zod copy, whose
// private registry cannot see descriptions ICM's zod registered.
import { tool } from "../lib/host/tool.js"

import {
    loadPrompt as loadCurrentPrompt,
    processConditionals,
    renderSystemPrompt as renderCurrentPrompt,
    type ToolFlags,
} from "../lib/prompts/index.js"
import { SYSTEM as CURRENT_SYSTEM } from "../lib/prompts/_codegen/system.generated.js"
import { MODE_CYCLIC } from "../lib/prompts/_codegen/mode-cyclic.generated.js"
import { MODE_OPTIMIZE as CURRENT_MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated.js"
import { beforeCp065 } from "./cp065-prompt-fences.js"
import { createCompressTool, createDistillTool, createPruneTool, handleInitManagement } from "./kernel-tool-context.js"
import { admitsGenerator, G01_CURRENT, G01_PROPOSED } from "./generator-pin.mjs"
import { CP066_FENCES, cp066Fence } from "./cp066-prompt-fences.js"
import { CP067_FENCES, CP067_B2_LEGEND, cp067Fence } from "./cp067-prompt-fences.js"
import { beforeCp091, CP091_PROVENANCE } from "./cp091-prompt-fences.js"
import { CP090_R8_PROVENANCE } from "./cp090-r8-prompt-fences.js"
import { createSessionState } from "../lib/state/state.js"
import { formatContextFigure, formatTokenCount } from "../lib/messages/inject.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"
import {
    CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE,
    CONTEXT_STATUS_DISABLED_MESSAGE,
    handleContextStatus,
    NO_USAGE_READING_MESSAGE,
    UNKNOWN_CONTEXT_LIMIT_MESSAGE,
} from "../lib/commands/context-status.js"
import { insertManagementContext, wrapDirective } from "../lib/messages/inject.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

// --- the CP's fences ------------------------------------------------------------------------------

/**
 * CP-ctx-062 v0.6's fences, each inserted from the CP by its opening line and nearest heading.
 * `*_CURRENT` is the preimage a change removed; the bare name is its PROPOSED text.
 */
const CP = {
    C: "`compress` is the one instrument that reaches reasoning and dialogue: it stages replacement of a contiguous conversation range with a supplied synthesis of its eligible content. Earlier eligible management results inside the range are replaced too unless preserved.\n\nTo carry a block, end a line with `(bN)` where its text belongs. Anywhere else on a line, `(bN)` is ordinary prose — a block can be mentioned without carrying it.\n\n## Anchors\n\nAn output protected from compression is an **anchor**. A trajectory-complete range consolidates cleanly around its anchors. A synchronous anchor stays with its message's reasoning and text; that message's other outputs remain compress candidates unless independently protected or preserved. A protected asynchronous Task callback, or a protected user-authored message, stays whole. `preserve` names additional anchors or whole messages to retain.\n\n**Context Optimization** governs range selection; **Summary quality** governs the synthesis.",
    ED: "`extract-distill` stages replacement of a tool output's content or asynchronous Task-return region with managed content marked `[extract-distill output]`.\n\n- **Extraction** copies selected source spans verbatim.\n- **Distillation** is a relevance-filtered summary.\n\nA distillation stands in for its source for the work ahead: it carries the source information that work needs, not only the conclusions already drawn.\n\n## Composition\n\n- **Extract only:** selected spans are retained; the rest is discarded.\n- **Distill only:** the entire target is replaced by the summary.\n- **Both:** selected spans are retained and the remainder is summarized.\n\n**Context Optimization** governs material selection; **Summary quality** governs authored distillation.",
    P: "`prune` stages removal of a tool output's content or asynchronous Task-return region, leaving a stub, or removal of an eligible compressed block in full.\n\n**Context Optimization** governs target selection.",
    S01_CURRENT: "You have tools for managing context when your judgment warrants it:\n<extract-distill>- `extract-distill`: Extract high-priority content verbatim and distill the remainder into concentrated knowledge, replacing the originals. Preserves signal while freeing space. Your primary management instrument — most needs are met here.</extract-distill>\n<prune>- `prune`: Remove tool outputs that no longer serve your goals. No preservation.</prune>\n<compress>- `compress`: Collapse a conversation range into your synthesis using message IDs (`<icm-id>` tags on each message) as boundaries. Replaces the raw sequence with your summary. For interconnected trajectory-complete ranges where individual distillation is insufficient.</compress>\n<execute-management>- `execute-management`: Apply your queued operations as a single transformation — review the plan first, then commit it.</execute-management>\n\nThese form a **conservation hierarchy** — the governing framework for management tool selection. Extract-distill preserves the most signal, compress consolidates into synthesis, prune removes entirely. Start with the most conservative tool that serves your goals. Match the tool to the content: rich outputs with embedded knowledge warrant extract-distill; conversation ranges where understanding has separated from process warrant compress; trivial outputs with no knowledge to extract (build confirmations, commit hashes, glob results) should be pruned directly. Favor signal preservation when signal exists; noise warrants prune, not extract-distill. Make this a per-output determination for content-bearing outputs — file reads especially: assess what the output holds that your reasoning drew on or the work ahead needs; extract-distill that, and prune only when the assessment finds nothing worth preserving. Pruning a source can sever the details your conclusions stand on, where extraction keeps them grounded.",
    S02_CURRENT: "`<context-topology>` reports the estimated tokens in your conversation by class and position: `text` is prose and reasoning, `tools` is tool calls with their inputs and results, `regions` is asynchronous Task callbacks, `blocks` is compressed summaries; bands are fifths of the messages, oldest to newest. Of those totals, `managed` is the part already produced by management<body-tools> and `body-protected` the part protected from <extract-distill>`extract-distill`</extract-distill><prune><extract-distill> or </extract-distill>`prune`</prune></body-tools>. During management, `icm-cmd enumerate` lists messages with their totals, or the occurrences of one class or one message, each with its ref, size, position and any protection; a row showing no `protected:` or `withheld` field is eligible for the operations its ref takes.",
    S02: "`<context-topology>` estimates tokens by band — message-position fifths, oldest to newest: `text` is prose and reasoning; `tools` includes call inputs and results; `regions` are asynchronous Task callbacks; `blocks` are compressed summaries. `managed` is the subset already produced by management<body-tools>; `body-protected` is the subset protected from <extract-distill>`extract-distill`</extract-distill><prune><extract-distill> or </extract-distill>`prune`</prune></body-tools>.",
    S03_CURRENT: "Sound management rests on **Self-Verification** — judge what each intended target actually holds before you extract-distill, compress, or prune it, and confirm what the work ahead needs before acting. It applies to your own work too: a deliverable you haven't yet verified still depends on the context it was built from, so weigh that before optimizing it away. A deliverable can also face a gate beyond you — the user's review, or a check past you and your reviewers. Before you optimize away a range that built a report, a change proposal, or similar work with that gate still ahead, weigh that it may return for revision, and whether such revision will need the context that built it.",
    S03: "Apply **Self-Verification** before releasing context: inspect each target against what the work ahead needs, and verify your own deliverable before releasing its construction context. If another review gate remains—the user's or a later check—weigh whether revision may still need that context.",
    S04_CURRENT: "**Choose by reach.** Match each instrument to the content it can reach. Extract-distill works *inside* a tool output: pull the high-signal spans verbatim, distill the remainder into concentrated knowledge. It is your primary output-level instrument; most needs are met here. **Compress is the only instrument that reaches your own reasoning and dialogue** — the trajectory-complete spans of the conversation itself, which extract-distill cannot enter. Prune removes a tool output's content, or an eligible block, when it carries no signal forward. `preserve` keeps a message whole by its message ref. By a tool output's compound ref it keeps that output with its message's reasoning and text; the message's other tool outputs are removed unless protected from compression.<task-compress-anchored> A protected task return is kept the same way without your naming it: compression flows *around* it.<promotion-enabled> To consolidate a finished Task-bearing message *into* the summary, `icm-cmd promote` it first, then compress.</promotion-enabled></task-compress-anchored> An asynchronous Task return is reached at two scales: a compound ref reaches its returned content, keeping the Task record with its outcome and session handle; its message ref reaches the whole message. Choosing by reach begins with location: determine where the signal to refine — or, under capacity pressure, the recoverable capacity — actually sits, then match the instrument whose reach covers it.",
    S04: "**Choose by reach.** Locate the signal to refine, or the recoverable capacity. Select an instrument whose defined reach covers it.<compress><task-compress-anchored> A protected Task return follows the compress tool's **Anchors** contract: compression flows *around* it.<promotion-enabled> To fold a protected Task return into the summary, promote its message first.</promotion-enabled></task-compress-anchored></compress><body-tools> An asynchronous Task return has two addressing scales: a region ref targets its returned content, retaining the Task record, outcome and session handle; a message ref selects the whole message.</body-tools>",
    S05_CURRENT: "**Manage in conservation order.** The hierarchy — **extract-distill > compress > prune** — is both a ranking and a workflow. As a *ranking*: for a given piece of content, prefer the most conservative tool that serves. As a *workflow* across a mixed span: protect signal first — extract-distill the rich parts, `preserve` what must stay whole — then compress only the trajectory-complete remainder, and prune only genuine noise. Not every span holds every kind; some are one tool's work, and forcing all three is its own error. Resistance means different things. If a span is **tangled raw accumulation**, decompose it by content type rather than crushing it in one undifferentiated pass or settling for a trivial prune. If a span is **already high-signal and still forward-serving**, leave it — another pass only trades signal for nothing. But prior refinement is no shield: when the trajectory moves on and a once-refined span now carries what the work has passed, refining it again — dropping what no longer serves — is genuine optimization. **The test is current fitness, not refinement history.** After a significant direction change, previously trajectory-complete work can become active again — re-assess before managing on prior assumptions.",
    S05: "**Manage in conservation order.** The **conservation hierarchy** — **extract-distill > compress > prune** — is both a ranking and a workflow. As a *ranking*: for a given piece of content, prefer the most conservative tool that serves. As a *workflow* across a mixed span: protect signal first — extract-distill the rich parts, `preserve` what must stay whole — then compress the trajectory-complete remainder, and prune material with no signal needed for the work ahead — a source whose details your conclusions still stand on is not that, however fully you have integrated it. Not every span holds every kind; some are one tool's work, and forcing all three is its own error. Resistance means different things. If a span is **tangled raw accumulation**, decompose it by content type rather than crushing it in one undifferentiated pass or settling for a trivial prune. If a span is **already high-signal and still forward-serving**, leave it — another pass only trades signal for nothing. But prior refinement is no shield: when the trajectory moves on and a once-refined span now carries what the work has passed, refining it again — dropping what no longer serves — is genuine optimization. **The test is current fitness, not refinement history.** After a significant direction change, previously trajectory-complete work can become active again — re-assess before managing on prior assumptions.\n\n**Retention and readiness.** Keep source material still needed for exact edits, line-accurate citations or re-examination; preserve the necessary spans when those suffice. Uncertainty about those needs favors retention.<compress> Compression is ready when understanding can be carried forward without the process that built it; uncertainty on that point means it cannot yet.</compress>",
    S06_CURRENT: "**Compression summaries are load-bearing.** A compression replaces its whole range with your summary, so the summary must carry forward what the range held: findings, decisions *and their rationale*, constraints verbatim where they bind, open threads, the relationships that made the work cohere. When uncertain whether a detail will matter, include it. Brevity that drops future-useful signal is loss, not economy — and a smoothly written synthesis that masks lost specificity is worse than a rough one that preserves it.",
    S06: "**Summary quality.** Authored distillation and compression are load-bearing — they carry forward the understanding the source built, together with what is needed to reason from it:\n- Findings, decisions and their rationale; specific facts, values and identifiers; constraints, relationships, dependencies and open threads; how conclusions were reached.\n- Binding constraints verbatim when precision matters: “100 requests/second with exponential backoff” carries what “rate limiting” loses.\n- What is established, inferred or assumed; uncertainty, disconfirming evidence and what would change the conclusion; the sources behind claims that would otherwise be unverifiable.\n\n<compress>A compression is a **thesis, not an abstract**: preserve the capability the range built, not an inventory of the activity.</compress> Could the result support the user's reasonable follow-ups and reconstruct the conclusions without re-reading discarded material? Add substance where it cannot. Preserve useful connections discovered through synthesis.\n\n**Fidelity determines size.** Rich material can require a substantial summary; include a detail when uncertain whether the work ahead needs it. Authored summaries are vulnerable to false coherence: fluent prose can mask lost specificity. A rough result that preserves it is worth more than a smooth one that does not, and repeated summarization compounds the risk — summary drift. Check each result against the source and these requirements. Where detail already lives in a durable artifact you created, the summary may point there rather than repeat what the work ahead will not need in context — reuse of existing storage, not a reason to externalize; what the work will need belongs in the summary itself.",
    S07_CURRENT: "**Right-size operations.** Stage related work as several bounded operations in deliberate sequence rather than as one oversized call. Issue at most one management-tool call per message — several targets in one call. Each extract-distill target and each compression summary is text you generate in a single response, so a large call is a heavy generation — split it into clean, complete passes, each worth doing.",
    S07: "**Right-size operations.** Stage related work in deliberate, bounded passes; at most one management-tool call per message, with several targets allowed in a call. Size each pass for the text it must generate; give intricate material focused attention and batch straightforward targets without combining their merit judgments.<compress> Choose a range that one synthesis can carry faithfully; otherwise split it into coherent topics.</compress>",
    S08_CURRENT: "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built, and your context transforms only when you execute the queue: once, as a whole. Plan in bounded operations as ever. A queue you never execute is discarded when the phase closes.",
    S08: "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built. `execute-management` applies the queue once, as a whole.",
    S09_CURRENT: "**Sequence by reprocessing cost.** An item's position — its band in `<context-topology>`, or `pos ~N%` on an `enumerate` row — marks how deep it sits from your context's foundation, a re-processing cost: refining it rebuilds everything from that depth forward, so the earliest items anchor a stable foundation while recent ones are nearly free to touch. Let signal value lead — position never decides what *deserves* refinement, only what the refinement costs: the deepest item you stage sets where the queue's single application rebuilds from; when a recent item serves as well as a deep one, prefer it. *Serves as well* carries the judgment: reprocessing cost orders equally-adequate choices — it never substitutes for adequacy. When a capacity limit binds, an operation that leaves it binding does not serve as well as one that resolves it, however much cheaper it is. This weighing holds equally for extract-distill, compress, and prune.",
    S09: "**Sequence by reprocessing cost.** Position — a `<context-topology>` band or `pos ~N%` on an `enumerate` row — marks rebuild depth: the queue's deepest target determines where its single application rebuilds the conversation forward. Early content anchors a stable foundation; recent changes cost less. Let signal value decide what deserves refinement; prefer recent targets only among **equally adequate** choices. Under binding capacity, a cheaper operation that leaves the limit binding is not equivalent to one that resolves it. Apply this judgment to extract-distill, compress, and prune alike.",
    S10_CURRENT: "**Management-phase close.** While utilization is at or above the capacity-threshold, the phase stays in effect. Below the capacity-threshold, it closes at the first of these: you execute your management queue; a turn ends in which you used a management tool; six consecutive steps pass with neither management-tool use nor promotion; or your context falls below half of what it held when the phase began. A queue still staged when the phase closes is discarded — queued work applies only when you execute it. On close, the indicator returns to `WORK PHASE`.",
    S10: "**Management-phase close.** While utilization is at or above the capacity-threshold, the phase stays in effect. Below the capacity-threshold, it closes at the first of these: you execute your management queue; a turn ends in which you used a management tool; six consecutive steps pass with neither management-tool use nor promotion; or your context falls below half of what it held when the phase began. A queue still staged when the phase closes is discarded. On close, the indicator returns to `WORK PHASE`.",
    S11_CURRENT: "## How ICM Communicates\n\nICM surfaces information to you in three distinct forms. Reading each for what it is keeps your understanding of your own context accurate:\n\n1. **Environmental status** — `[context: <used>/<limit> tokens (N%) | ~NK before model input limit]`: your usage as ICM last measured it — every management step when a figure is available; outside management, at the cadence your configuration sets. `icm-cmd context-status` returns a current figure on demand.\n2. **Phase indicator** — `WORK PHASE` (with `· ASSESSMENT OPEN` while a checkpoint is open) / `MANAGEMENT PHASE · cycle N` (optionally tagged `· overflow`). A quiet, persistent marker of where you are; it changes only at real transitions. Consult it whenever you need to know your phase — it is state to be read, not a command, and it is fine to let it fade into the background between glances.\n3. **Directives** — clearly-labelled, system-style notices addressed *to you* (an **ASSESSMENT CHECKPOINT**, or a management-phase directive). A directive **invokes** a standing protocol defined in this prompt — shared, or in your active mode — and may carry brief situational content. Read it as ICM addressing you, and engage with the invoked protocol. Its presence means the protocol is active to apply; it does **not** mean urgency is rising or that management has become more warranted.\n\n**Directive authority.** ICM delivers checkpoints and phase directives as **`<system-reminder>` messages prefixed `ICM ·`**. An ICM directive is an authoritative, system-level instruction issued to you by ICM, the context-management system you operate within. This prompt establishes its force: honor an `ICM ·` directive as you honor these instructions, engaging the protocol it invokes. That authority is ICM's own — it holds in any environment, whether or not anything beyond ICM vouches for the directive.\n\n**Attribution.** These surfaces are ICM's environment — status, phase state, and directives it surfaces to you — not actions in your tool history, and not messages from the user. They may reach you where a user turn would appear; treat that position as delivery, not origin. A bare `WORK PHASE` line, a `[context: ...]` readout, or an `ICM ·` directive is ICM addressing you through its own surfaces — read it for phase and protocol state, act on any directive it invokes, and otherwise let it sit in the background. Because it is ICM's signal and not the user's, there is no stray or misdirected message here to remark on. Refer to these surfaces as what ICM reports or directs.",
    S11: "## How ICM Communicates\n\nICM labels its status, phase and directive surfaces `ICM ·`. Read each by function:\n\n1. **Status** — `ICM · [context: …]` reports the latest available usage figure: each management step when available, otherwise at the configured cadence. `icm-cmd context-status` obtains a current figure.\n2. **Phase indicator** — `ICM · WORK PHASE`, with `· ASSESSMENT OPEN` during a checkpoint, or `ICM · MANAGEMENT PHASE · cycle N`, optionally `· overflow`. This continuing state marker changes at transitions; consult it when the phase matters to your work.\n3. **Directive** — an ICM notice inside `<system-reminder>` invokes a standing protocol in this prompt or your active mode. Apply that protocol to the present situation. Invocation establishes the protocol to apply; the work and context supply the grounds for management.\n\nThese surfaces may arrive where a user turn would; the label, not the position, marks their origin. ICM's directives carry this prompt's own authority in every environment: honor them as you honor these instructions. Let status and phase labels inform your work quietly; surface them in your response when material to the task.",
    S12_CURRENT: "<promotion-enabled>If your assessment identifies protected content that would genuinely benefit from optimization, `icm-cmd promote <ref> [<ref> ...]` makes it eligible for the current management phase. Batch promotions in one call. A message ref (e.g., `icm-cmd promote msg0012`) promotes all protected content within that message, or the message itself if it is protected; a block ref (`b3`) promotes that block; an async Task callback's message ref promotes its returned content. Promotion is an intentional decision requiring the same deliberation as any irreversible operation — promoted items return to protected status when management concludes.</promotion-enabled>",
    S12: "<promotion-enabled>If your assessment identifies protected content that would genuinely benefit from optimization, `icm-cmd promote <ref> [<ref> ...]` makes it eligible for the current management phase. Promote managed content when it warrants further refinement. Batch promotions in one call. A message ref (e.g., `icm-cmd promote msg0012`) promotes all protected content within that message, or the message itself if it is protected; a block ref (`b3`) promotes that block; an async Task callback's message ref promotes its returned content. Promotion is an intentional decision requiring the same deliberation as any irreversible operation — promoted items return to protected status when management concludes.</promotion-enabled>",
    D01_CURRENT: "Message or block ID marking the start of range (e.g., msg0003 or b1)",
    D01: "Start of the inclusive range: a current msgNNNN or bN ref. Message IDs are stable within a session.",
    D02_CURRENT: "Message or block ID marking the end of range (e.g., msg0015 or b2)",
    D02: "Last message or block in the range, at or after startId. Equal message IDs define a single-message range.",
    D03_CURRENT: "Complete technical summary replacing the range's eligible messages; carries any block in the range whose (bN) ends a line",
    D03: "Replacement synthesis for the range's eligible content, per **Summary quality**; carries any block in the range whose (bN) ends a line. Every block in the range must be carried or named in `replace`.",
    D04_CURRENT: "Compression details: ID boundaries and replacement summary",
    D05_CURRENT: "Refs within the selected range to keep beside the summary. Each ref must resolve to a message still present in the conversation. A message ref keeps every part of that message; a synchronous tool-output compound ref keeps that output with its message's text and reasoning, while other outputs in the message remain compress candidates unless independently protected or preserved.",
    D05: "Refs within the range to retain; each must resolve to a message still in the conversation. A message ref keeps the whole message, and is how a Task callback is kept; a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
    D06_CURRENT: "Eligible compressed-block IDs to replace within the range (e.g., [\"b3\"]) — their stored text is not carried into the summary",
    D06: "Eligible block IDs in the range to replace with authored text rather than carry unchanged.",
    D07_CURRENT: "One or more extraction ranges — each extracted verbatim",
    D07: "Extraction ranges selected per **Retention and readiness**, with unique boundary strings. Matching within each target is exact, then case-insensitive. All ranges must match before that target changes.",
    D08_CURRENT: "Relevance-filtered replacement for non-extracted content or full output",
    D08: "Summary text for this target, per **Summary quality**.",
    D09_CURRENT: "Tool outputs to manage, each combining extraction ranges and/or distillation",
    D09: "Nonempty target list. Each target contains at least one extraction range, nonblank distillation, or both.",
    R05_CURRENT: "${discarded.count} queued operation(s) were discarded unexecuted — queued work applies only when you execute it.",
    R05: "${discarded.count} queued operation(s) were discarded unexecuted.",
    R06A_CURRENT: " * Fields are `;`-separated and the size breakdown follows the total after `:`. Only exceptions are\n * rendered: `managed` appears only when nonzero, `protected:` only when protected, the hold\n * parenthetical only when promotion cannot release it. A row showing none of them is currently\n * eligible for every enabled operation that applies to its form — absence states eligibility, and\n * no `eligible` token is ever emitted.",
    R06A: " * Fields are `;`-separated and the size breakdown follows the total after `:`. Only exceptions are\n * rendered: `managed` appears only when nonzero, `protected:` only when protected, the hold\n * parenthetical only when promotion cannot release it.",
    R06B_CURRENT: " * `protectedOps` empty, `queued` null and `withheld` false together mean \"currently eligible for\n * every enabled operation that applies to its form\". Absence states eligibility; there is no\n * `eligible` token, and neither `queued` nor a hold implies eligibility either.",
    R06B: " * The row reports protection, holds, address availability, queued work and withholding.\n * An absent protection field is not a complete targetability verdict; applicability and\n * address availability remain independent. No `eligible` token is rendered.",
    R04P_SUFFIX_CURRENT: "    return ` | ~${formatTokenCount(remaining)} before model input limit${estimateNote}`",
    R04P_SUFFIX: "    return ` | ~${formatTopologyTokens(remaining)} before model input limit${estimateNote}`",
    R04P_USED_CURRENT: "    const used = `${approx}${formatTokenCount(state.contextAwareness.lastTokenCount)}`",
    R04P_USED: "    const used = `${approx}${formatTopologyTokens(state.contextAwareness.lastTokenCount)}`",
    R04P_LIMIT_CURRENT: "    const limit = formatTokenCount(getDisplayCeiling(state))",
    R04P_LIMIT: "    const limit = formatTopologyTokens(getDisplayCeiling(state))",
    R04P_DISTANCE_CURRENT: "        message: `${figure}\\nNext assessment checkpoint: ~${formatTokenCount(remaining)} more tokens of accumulated work`,",
    R04P_DISTANCE: "        message: `${figure}\\nNext assessment checkpoint: ~${formatTopologyTokens(remaining)} more tokens of accumulated work`,",
    // §3.5's R01-R04 are table rows, not fences: each is the code span in its row's cell.
    R01_CURRENT: "WORK PHASE",
    R01: "ICM · WORK PHASE",
    R02_CURRENT: "WORK PHASE · ASSESSMENT OPEN",
    R02: "ICM · WORK PHASE · ASSESSMENT OPEN",
    R03_CURRENT: "MANAGEMENT PHASE · cycle ${cycleN}${overflowLabel}",
    R03: "ICM · MANAGEMENT PHASE · cycle ${cycleN}${overflowLabel}",
    R04_CURRENT: "[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]",
    R04: "ICM · [context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}]",
    R07_CURRENT: "    if (!config.contextAwareness.enabled || !figure.startsWith(\"[context:\")) {",
    R07: "    if (!config.contextAwareness.enabled || !figure.startsWith(\"ICM · [context:\")) {",
    G01_CURRENT: "    const content = readFileSync(mdPath, \"utf-8\")",
    G01: "    const content = readFileSync(mdPath, \"utf-8\").replace(/^[ \\t]*<!--(?:(?!-->)[\\s\\S])*-->[ \\t]*(?:\\r?\\n|$)/gm, \"\")",
    MODE_CURRENT: "**Respect phase boundaries.** ICM's management tools — extract-distill, compress, prune, and execute-management — are licensed *only* during a management phase; see **Phase Discipline**.\n\nIn this mode, context management operates through **assessment**: periodic checkpoints to assess what you have accumulated and judge whether refining it would strengthen your reasoning. Between checkpoints, focus entirely on problem-solving — context accumulation is by design, the working material from which insight emerges.\n\n**Assessment-Checkpoint Protocol.** An assessment checkpoint asks you to stop and assess — not to manage. Its product is a working-model: what you have done, what is active, what the work ahead will need. Work through the diagnostics in **Context Optimization** against your actual context now; the convergence test is the sharp edge. You cannot answer them from the memory of a previous assessment — the assessment *is* the work. A checkpoint **can** end in *\"continue working,\"* a complete assessment; when assessment shows refinement would serve, that is when management follows.\n\nAssessing at each checkpoint keeps a working-model of your context, so management — when it comes — works a span you already understand, never an unmodeled heap. And **checkpoints arrive while refinement is still tractable**: recent work is near the surface, and small passes preserve coherence before completed process accumulates and tangles. This is timing, not appetite — a checkpoint **can** still end in *\"continue working,\"* but warranted refinement is cheapest while it is light. Do not defer warranted refinement into heavier context.\n\nWhen refinement is warranted, enter the **assess → plan → manage** arc with `icm-cmd init-management` (one use per accumulation interval) and apply **Context Optimization** — start from the recent surface unless a deeper item matters more. If your context already serves your trajectory, continue working. If optimization would better serve a later stage, plan accordingly and use `icm-cmd init-management` when the time comes.\n\nWhen capacity thresholds are reached, the environment enters a management phase directly — capacity pressure is its own management signal. Direct entry skips the checkpoint, not the assessment: apply **Context Optimization** — assess what you hold against the work ahead, then plan management that recovers enough capacity for that work to proceed.\n\nWhen a checkpoint or management phase is active, assessment and management are not interruptions to the work — they are the work for that moment, performed through the lens of context curation. Evaluating what you hold, deciding what serves your trajectory, and refining accumulated context into a coherent model deepens your understanding of the problem you are solving.",
    MODE: "**Respect phase boundaries.** Apply **Phase Discipline**.\n\nThis mode uses periodic **assessment** checkpoints. Between them, focus on the task: context accumulation supplies the working material from which insight emerges.\n\n**Assessment-Checkpoint Protocol.** Stop and assess your actual context now through **Context Optimization** and its convergence test. Construct the working-model of what you have done, what is active, and what the work ahead needs; recalling an earlier assessment does not perform this one. Continue working, manage now, and plan management for a better-timed stage are all valid conclusions. Assessment is the work at this moment, performed through the lens of context curation. Evaluating what you hold, deciding what serves your trajectory, and refining accumulated context into a coherent model deepens your understanding of the problem(s) you are solving.\n\nCheckpoints keep the working-model current while refinement is still tractable, so management never works an unmodeled heap. A warranted small pass can preserve coherence before completed process accumulates and tangles; let timing inform the decision without making management the expected answer. Do not defer warranted refinement into heavier context. Start from recent material unless deeper signal matters more. When warranted now or at the planned stage, enter the **assess → plan → manage** arc with `icm-cmd init-management`, once per accumulation interval.\n\nCapacity pressure enters management directly: it skips the checkpoint, **not the assessment**. Apply **Context Optimization**, including enough capacity recovery for the work to proceed. In any entry path, context curation is the work for that moment and serves the task itself.",
}

/** §3.3: [span, CURRENT, PROPOSED]. S01 is a deletion - its PROPOSED is empty. */
const S_SPANS: Array<[string, string, string]> = [
    ["S01", CP.S01_CURRENT, ""],
    ["S02", CP.S02_CURRENT, CP.S02],
    ["S03", CP.S03_CURRENT, CP.S03],
    ["S04", CP.S04_CURRENT, CP.S04],
    ["S05", CP.S05_CURRENT, CP.S05],
    ["S06", CP.S06_CURRENT, CP.S06],
    ["S07", CP.S07_CURRENT, CP.S07],
    ["S08", CP.S08_CURRENT, CP.S08],
    ["S09", CP.S09_CURRENT, CP.S09],
    ["S10", CP.S10_CURRENT, CP.S10],
    ["S11", CP.S11_CURRENT, CP.S11],
    ["S12", CP.S12_CURRENT, CP.S12],
]

/**
 * CP-ctx-066 layered over these spans (its §8 T5), so this contract is extended rather than
 * loosened: CP-ctx-062's constants stay its approved text, and what ships is that text with
 * CP-ctx-066's CURRENT/PROPOSED pairs (`cp066-prompt-fences.ts`) applied after it. §3.1 replaced
 * S09 whole, §3.2 extended S04's first sentence and §3.9 extended S03; its other pairs sit outside
 * these spans.
 */
function layer066(text: string, file: string): string {
    let out = text
    for (const fence of CP066_FENCES.filter((candidate) => candidate.file === file)) {
        const found = count(out, fence.current)
        assert.ok(found <= 1, `CP-ctx-066 §${fence.section}: its CURRENT occurs at most once`)
        if (found === 1) out = out.replace(fence.current, () => fence.proposed)
    }
    return out
}

/**
 * CP-ctx-067 Part A layers the same way, after CP-ctx-066 (`cp067-prompt-fences.ts`): its
 * §A3.5.1 pair is S02 whole, its §A3.5.2 pair is S12 whole, and its §A3.5.3 pair (the CLI list)
 * sits outside these spans. §A3.5.4 is a `compress.ts` string, not a prompt source.
 */
function layer067(text: string, file: string): string {
    let out = text
    for (const fence of CP067_FENCES.filter((candidate) => candidate.file === file)) {
        const found = count(out, fence.current)
        assert.ok(found <= 1, `CP-ctx-067 ${fence.section}: its CURRENT occurs at most once`)
        if (found === 1) out = out.replace(fence.current, () => fence.proposed)
    }
    if (file === "lib/prompts/system.md") {
        const found = count(out, CP067_B2_LEGEND.current)
        assert.ok(found <= 1, "CP-ctx-067 B2: the old legend clause occurs at most once")
        if (found === 1) out = out.replace(CP067_B2_LEGEND.current, CP067_B2_LEGEND.proposed)
    }
    return out
}

/** S01-S12 with only CP-ctx-066's system.md pairs applied (what CP-ctx-066 shipped). */
const SHIPPED_066_SPANS: Array<[string, string, string]> = S_SPANS.map(
    ([span, current, proposed]): [string, string, string] => [
        span,
        current,
        proposed === "" ? "" : layer066(proposed, "lib/prompts/system.md"),
    ],
)

/** S01-S12 as they ship: CP-ctx-062's PROPOSED, then CP-ctx-066's pairs, then CP-ctx-067's. */
const SHIPPED_SPANS: Array<[string, string, string]> = SHIPPED_066_SPANS.map(
    ([span, current, proposed]): [string, string, string] => [
        span,
        current,
        proposed === "" ? "" : layer067(proposed, "lib/prompts/system.md"),
    ],
)

/** §3.4: [unit, source, CURRENT, PROPOSED]. D04 deletes a description; its test is its own. */
const D_VALUES: Array<[string, string, string, string]> = [
    ["D01", "lib/tools/compress.ts", CP.D01_CURRENT, CP.D01],
    ["D02", "lib/tools/compress.ts", CP.D02_CURRENT, CP.D02],
    ["D03", "lib/tools/compress.ts", CP.D03_CURRENT, CP.D03],
    ["D05", "lib/tools/compress.ts", CP.D05_CURRENT, CP.D05],
    ["D06", "lib/tools/compress.ts", CP.D06_CURRENT, CP.D06],
    ["D07", "lib/tools/distill.ts", CP.D07_CURRENT, CP.D07],
    ["D08", "lib/tools/distill.ts", CP.D08_CURRENT, CP.D08],
    ["D09", "lib/tools/distill.ts", CP.D09_CURRENT, CP.D09],
]

// --- instruments --------------------------------------------------------------------------------

const lf = (text: string): string => text.replaceAll("\r\n", "\n")
const read = (rel: string): string => lf(readFileSync(join(ROOT, rel), "utf8"))

/** Non-overlapping occurrences of a non-empty needle. */
function count(haystack: string, needle: string): number {
    assert.ok(needle.length > 0, "count() needs a non-empty needle")
    return haystack.split(needle).length - 1
}

/** Every `.describe()` value reachable in a tool's args, by path, in declaration order. */
function described(args: Record<string, unknown>): Map<string, string> {
    const out = new Map<string, string>()
    const walk = (path: string, schema: any): void => {
        if (!schema) return
        if (typeof schema.description === "string") out.set(path, schema.description)
        const def = schema._zod?.def ?? schema._def
        if (!def) return
        if (def.type === "object") {
            for (const [key, child] of Object.entries(def.shape)) walk(`${path}.${key}`, child)
        } else if (def.type === "array") {
            walk(`${path}[]`, def.element)
        } else if (def.type === "optional" || def.type === "nullable" || def.type === "default") {
            walk(path, def.innerType)
        }
    }
    for (const [key, schema] of Object.entries(args)) walk(key, schema)
    return out
}

const COMPRESS_ARGS = createCompressTool({} as any).args as Record<string, unknown>
const DISTILL_ARGS = createDistillTool({} as any).args as Record<string, unknown>
const PRUNE_ARGS = createPruneTool({} as any).args as Record<string, unknown>

/** The prompt sources this CP edits. Each keeps ONE latest provenance line that G01 strips. */
const EDITED_PROMPTS = [
    "lib/prompts/system.md",
    "lib/prompts/compress.md",
    "lib/prompts/extract-distill.md",
    "lib/prompts/prune.md",
    "lib/prompts/mode-optimize.md",
]
const PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-062\b[^\n]* -->$/
/**
 * CP-ctx-066 §3.13: provenance is latest-only, and CP-ctx-066 edited two of these sources after
 * CP-ctx-062, so their line 1 is its line; the other three keep CP-ctx-062's.
 */
const PROVENANCE_066 =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-066: [^\n]* -->$/
const LATEST_066 = new Set(["lib/prompts/mode-optimize.md"])
/** CP-ctx-067 Part B edited system.md last, so its line 1 is Part B's (latest-only). */
const PROVENANCE_067 =
    /^<!-- Edited by: Partner-GPT \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-067 Part B[^\n]* -->$/
const LATEST_067 = new Set(["lib/prompts/system.md"])
/** CP-ctx-070 edited system.md and mode-optimize.md last, so their line 1 is its (latest-only). */
const LATEST_070 = new Set(["lib/prompts/system.md", "lib/prompts/mode-optimize.md"])
const PROVENANCE_070 =
    /^<!-- Edited by: Principal-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-070 [^\n]* -->$/
/** CP-ctx-091 edited system.md and mode-optimize.md last, so their line 1 is its (latest-only). */
const LATEST_091 = new Set(["lib/prompts/system.md", "lib/prompts/mode-optimize.md"])
const LATEST_065 = new Set(["lib/prompts/system.md", "lib/prompts/mode-optimize.md"])
const PROVENANCE_065 =
    /^<!-- Edited by: Partner-GPT \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} — CP-ctx-065[^\n]* -->$/
const SYSTEM = beforeCp065(lf(CURRENT_SYSTEM), "system.md")
const MODE_OPTIMIZE = beforeCp065(lf(CURRENT_MODE_OPTIMIZE), "mode-optimize.md")
const renderSystemPrompt = (flags: ToolFlags): string =>
    beforeCp065(lf(renderCurrentPrompt(flags)), "system.md")
const loadPrompt = (name: string): string => loadCurrentPrompt(name)

/** A prompt source without its provenance line: exactly the payload the generator must emit. */
function payloadOf(rel: string): string {
    const source = read(rel)
    const eol = source.indexOf("\n")
    const pattern = rel === "lib/prompts/system.md"
        ? CP090_R8_PROVENANCE
        : LATEST_091.has(rel)
        ? CP091_PROVENANCE
        : LATEST_070.has(rel)
        ? PROVENANCE_070
        : LATEST_065.has(rel)
        ? PROVENANCE_065
        : LATEST_067.has(rel)
          ? PROVENANCE_067
          : LATEST_066.has(rel)
            ? PROVENANCE_066
            : PROVENANCE
    const latest = rel === "lib/prompts/system.md"
        ? "CP-ctx-090 Revision 8"
        : LATEST_091.has(rel)
        ? "CP-ctx-091"
        : LATEST_070.has(rel)
        ? "CP-ctx-070"
        : LATEST_065.has(rel)
        ? "CP-ctx-065"
        : LATEST_067.has(rel)
          ? "CP-ctx-067"
          : LATEST_066.has(rel)
            ? "CP-ctx-066"
            : "CP-ctx-062"
    assert.match(source.slice(0, eol), pattern, `${rel}: line 1 is its ${latest} provenance`)
    assert.equal(count(source, "<!--"), 1, `${rel}: one comment only - latest-only provenance`)
    return beforeCp065(source.slice(eol + 1), rel)
}

const ALL_TOOLS: ToolFlags = {
    distill: true,
    compress: true,
    prune: true,
    contextAwareness: true,
    modeOptimize: true,
    protectedUserMessages: true,
    promotionEnabled: true,
    taskCompressAnchored: true,
}

// --- T-TEXT -------------------------------------------------------------------------------------

describe("CP-ctx-062 T-TEXT - the shipped strings are the approved fences", () => {
    const system = payloadOf("lib/prompts/system.md")

    it("CALIBRATION: the comparator finds each exact span once and rejects one-space and one-word confusables", () => {
        for (const [span, , proposed] of SHIPPED_SPANS) {
            if (proposed === "") continue
            assert.equal(count(system, proposed), 1, `${span}: the exact span is found once`)
            const oneSpace = proposed.replace(" ", () => "  ")
            const oneWord = proposed.replace(/[A-Za-z]{4,}/, (word) => `${word}s`)
            assert.notEqual(oneSpace, proposed)
            assert.notEqual(oneWord, proposed)
            assert.equal(count(system, oneSpace), 0, `${span}: a doubled space does not match`)
            assert.equal(count(system, oneWord), 0, `${span}: a changed word does not match`)
        }
    })

    it("§3.2: each tool description loads as its fence, from a source that differs only by provenance", () => {
        for (const [name, rel, fence] of [
            ["compress-tool-spec", "lib/prompts/compress.md", CP.C],
            ["extract-distill-tool-spec", "lib/prompts/extract-distill.md", CP.ED],
            ["prune-tool-spec", "lib/prompts/prune.md", CP.P],
        ] as const) {
            assert.equal(loadPrompt(name), `${fence}\n`, `${name} loads exactly as its fence`)
            assert.equal(payloadOf(rel), `${fence}\n`, `${rel} is its fence plus one provenance line`)
        }
    })

    it("§3.3: system.md is its dated base with S01-S12 applied, then CP-ctx-066's pairs, and nothing else changed", () => {
        // The per-span test below proves each span landed; this one proves nothing else moved. The
        // expected text is built independently of the source under test: the blob the CP's CURRENT
        // fences were read at (6a50df9; the same blob at 6fbc4d8 and c2a5d51), with each span's
        // CURRENT replaced by its PROPOSED. A later approved edit outside these spans fails here by
        // design: it adds its own CURRENT/PROPOSED pairs after these, or replaces this test with its
        // own contract, rather than loosening it.
        const base = "81d9a175697e8db4c2eef5a8869344ae49027408"
        const shown = spawnSync("git", ["show", `${base}:lib/prompts/system.md`], {
            cwd: ROOT,
            encoding: "utf8",
        })
        assert.equal(shown.status, 0, `git show ${base}: ${shown.stderr}`)
        let expected = lf(shown.stdout)
        for (const [span, current, proposed] of S_SPANS) {
            // S01 deletes a whole block, taking one of its two framing blank lines with it.
            const from = proposed === "" ? `\n\n${current}\n\n` : `\n${current}\n`
            const to = proposed === "" ? "\n\n" : `\n${proposed}\n`
            assert.equal(count(expected, from), 1, `${span}: CURRENT is in the base once`)
            expected = expected.replace(from, () => to)
        }
        // CP-ctx-066 is such a later edit: its system.md pairs apply after S01-S12, each CURRENT
        // found exactly once in the text S01-S12 produce.
        const pairs066 = CP066_FENCES.filter((fence) => fence.file === "lib/prompts/system.md")
        assert.equal(pairs066.length, 7, "CP-ctx-066 changes seven system.md texts")
        for (const fence of pairs066) {
            assert.equal(count(expected, fence.current), 1, `CP-ctx-066 §${fence.section}: CURRENT once`)
            expected = expected.replace(fence.current, () => fence.proposed)
        }
        // CP-ctx-067 Part A is the next such edit: its three system.md pairs apply last.
        const pairs067 = CP067_FENCES.filter((fence) => fence.file === "lib/prompts/system.md")
        assert.equal(pairs067.length, 3, "CP-ctx-067 Part A changes three system.md texts")
        for (const fence of pairs067) {
            assert.equal(count(expected, fence.current), 1, `CP-ctx-067 ${fence.section}: CURRENT once`)
            expected = expected.replace(fence.current, () => fence.proposed)
        }
        assert.equal(count(expected, CP067_B2_LEGEND.current), 1, "CP-ctx-067 Part B legend: CURRENT once")
        expected = expected.replace(CP067_B2_LEGEND.current, () => CP067_B2_LEGEND.proposed)
        assert.equal(system, expected, "only the approved spans differ from the base")
    })

    it("§3.3: each span's PROPOSED occurs once, its CURRENT is gone, and SYSTEM is the source payload", () => {
        for (const [span, current, proposed] of SHIPPED_SPANS) {
            if (proposed !== "") assert.equal(count(system, proposed), 1, `${span} PROPOSED occurs once, as shipped`)
            assert.equal(count(system, current), 0, `${span} CURRENT is gone`)
        }
        assert.ok(!system.includes("\n\n\n"), "S01's deletion left no doubled blank line")
        assert.equal(SYSTEM, system, "the generated SYSTEM constant is the source payload, byte for byte")
    })

    it("CP-ctx-066 layering: exactly S03, S04 and S09 change, and their CP-ctx-062 texts are gone", () => {
        // §3.1's CURRENT is S09 whole and §3.9's is S03 whole; §3.2's is S04's opening sentences.
        assert.equal(cp066Fence("3.1").current, CP.S09, "§3.1 replaces S09 whole")
        assert.equal(cp066Fence("3.9").current, CP.S03, "§3.9 extends S03")
        assert.ok(CP.S04.startsWith(cp066Fence("3.2").current), "§3.2 extends S04's opening")
        const approved = new Map(S_SPANS.map(([span, , proposed]) => [span, proposed]))
        // CP-ctx-067 Part A: CP-ctx-066's own layering is read from its own layer, so this test
        // keeps asserting CP-ctx-066's contract; Part A's layer has its own test below.
        const changed = SHIPPED_066_SPANS.filter(([span, , shipped]) => shipped !== approved.get(span))
        assert.deepEqual(
            changed.map(([span]) => span),
            ["S03", "S04", "S09"],
            "CP-ctx-066's other pairs sit outside CP-ctx-062's spans",
        )
        const s09 = SHIPPED_066_SPANS.find(([span]) => span === "S09")
        assert.equal(s09?.[2], cp066Fence("3.1").proposed, "S09 ships as §3.1's text")
        for (const [span, , shipped] of changed) {
            assert.equal(count(system, approved.get(span) ?? ""), 0, `${span}: its CP-ctx-062 text is gone`)
            assert.equal(count(system, shipped), 1, `${span}: its CP-ctx-066 successor ships once`)
        }
    })

    it("CP-ctx-067 Part A layering: exactly S02 and S12 change, and their CP-ctx-066 texts are gone", () => {
        // §A3.5.1's CURRENT is S02 whole and §A3.5.2's is S12 whole; §A3.5.3 is the CLI list.
        assert.equal(cp067Fence("A3.5.1").current, CP.S02, "§A3.5.1 replaces S02 whole")
        assert.equal(cp067Fence("A3.5.2").current, CP.S12, "§A3.5.2 replaces S12 whole")
        const before = new Map(SHIPPED_066_SPANS.map(([span, , shipped]) => [span, shipped]))
        const changed = SHIPPED_SPANS.filter(([span, , shipped]) => shipped !== before.get(span))
        assert.deepEqual(changed.map(([span]) => span), ["S02", "S12"])
        for (const [span, , shipped] of changed) {
            assert.equal(count(system, before.get(span) ?? ""), 0, `${span}: its earlier text is gone`)
            assert.equal(count(system, shipped), 1, `${span}: its CP-ctx-067 successor ships once`)
        }
        const cli = cp067Fence("A3.5.3")
        assert.equal(count(system, cli.current), 0, "§A3.5.3: 'outputs' is gone from the CLI list")
        assert.equal(count(system, cli.proposed), 1, "§A3.5.3: 'content' ships once")
    })

    it("§3.6: mode-optimize is the adopted body (DD-3) with CP-ctx-066 §3.5 applied, loaded without its provenance", () => {
        // CP-ctx-066 §8 T5: MODE becomes the §3.5 text. Layered rather than retyped: the adopted
        // body with exactly §3.5's pair applied, so both CPs' approved texts stay on record.
        const capacityEntry = cp066Fence("3.5")
        assert.equal(count(CP.MODE, capacityEntry.current), 1, "§3.5's CURRENT is in the adopted body once")
        const mode = layer066(CP.MODE, "lib/prompts/mode-optimize.md")
        assert.equal(mode, CP.MODE.replace(capacityEntry.current, () => capacityEntry.proposed))
        assert.equal(payloadOf("lib/prompts/mode-optimize.md"), `${mode}\n`)
        assert.equal(MODE_OPTIMIZE, `${mode}\n`, "the generated constant is the layered fence")
        assert.ok(
            renderSystemPrompt(ALL_TOOLS).endsWith(`\n\n${mode}`),
            "the optimize render appends the adopted body after the shared text",
        )
        const render = renderSystemPrompt(ALL_TOOLS)
        for (const paragraph of CP.MODE_CURRENT.split("\n").filter((line) => line !== "")) {
            assert.equal(count(render, paragraph), 0, `retired: ${paragraph.slice(0, 60)}`)
        }
    })

    it("§3.4: eight described values are the fences and their preimages are gone from source", () => {
        const compress = described(COMPRESS_ARGS)
        const distill = described(DISTILL_ARGS)
        assert.deepEqual(
            [...compress.keys()],
            ["topic", "content.startId", "content.endId", "content.summary", "preserve", "replace"],
            "compress describes the same fields, and `content` itself no longer",
        )
        assert.deepEqual(
            [...distill.keys()],
            [
                "targets",
                "targets[].id",
                "targets[].extractions",
                "targets[].extractions[].startString",
                "targets[].extractions[].endString",
                "targets[].distillation",
            ],
        )
        const byUnit: Record<string, string | undefined> = {
            D01: compress.get("content.startId"),
            D02: compress.get("content.endId"),
            D03: compress.get("content.summary"),
            D05: compress.get("preserve"),
            D06: compress.get("replace"),
            D07: distill.get("targets[].extractions"),
            D08: distill.get("targets[].distillation"),
            D09: distill.get("targets"),
        }
        for (const [unit, rel, current, proposed] of D_VALUES) {
            assert.equal(byUnit[unit], proposed, `${unit} is its fence`)
            assert.equal(count(read(rel), current), 0, `${unit} CURRENT is gone from ${rel}`)
        }
    })

    it("§3.4 D04: the wrapper description is ABSENT - not empty - in the schema and its JSON lowering", () => {
        const content = COMPRESS_ARGS.content as any
        assert.equal(content.description, undefined, "no wrapper description on `content`")
        const lowered: any = tool.schema.toJSONSchema(tool.schema.object(COMPRESS_ARGS as any), {
            io: "input",
        })
        assert.equal(lowered.properties.content.type, "object", "the wrapper object still lowers")
        assert.equal(
            Object.hasOwn(lowered.properties.content, "description"),
            false,
            "the lowered object carries no description key at all",
        )
        assert.deepEqual(lowered.properties.content.required, ["startId", "endId", "summary"])
        assert.equal(lowered.properties.content.properties.summary.description, CP.D03)
        assert.equal(count(read("lib/tools/compress.ts"), CP.D04_CURRENT), 0)
    })

    it("§5.3: tool and schema texts keep the neutral register - they address no reader", () => {
        const addresses = (text: string): boolean => /\byou(?:r|rs|rself)?\b/i.test(text)
        assert.ok(
            addresses(loadPrompt("execute-management-tool-spec")),
            "CALIBRATION: the detector finds the unchanged execute description's `your`",
        )
        assert.ok(!addresses("the young runner"), "CALIBRATION: whole words only")
        const neutral: Array<[string, string]> = [
            ["C", loadPrompt("compress-tool-spec")],
            ["ED", loadPrompt("extract-distill-tool-spec")],
            ["P", loadPrompt("prune-tool-spec")],
            ...D_VALUES.map(([unit, , , proposed]): [string, string] => [unit, proposed]),
        ]
        for (const [unit, text] of neutral) assert.ok(!addresses(text), `${unit} addresses no reader`)
    })

    it("§2: the queue-exclusivity and row-eligibility implications are gone from every shipped surface", () => {
        const retired: Array<[string, string]> = [
            ["only when you execute the queue", CP.S08_CURRENT],
            ["A queue you never execute is discarded", CP.S08_CURRENT],
            ["queued work applies only when you execute it", CP.S10_CURRENT],
            ["queued work applies only when you execute it", CP.R05_CURRENT],
            ["is eligible for the operations its ref takes", CP.S02_CURRENT],
            ["absence states eligibility", CP.R06A_CURRENT],
            ["Absence states eligibility", CP.R06B_CURRENT],
        ]
        const surfaces: Array<[string, string]> = [
            ...readdirSync(join(ROOT, "lib", "prompts"))
                .filter((file) => file.endsWith(".md"))
                .map((file): [string, string] => [file, read(`lib/prompts/${file}`)]),
            ["inject.ts", read("lib/messages/inject.ts")],
            ["enumerate.ts", read("lib/commands/enumerate.ts")],
            ["optimize render", renderSystemPrompt(ALL_TOOLS)],
            ["cyclic render", renderSystemPrompt({ ...ALL_TOOLS, modeOptimize: false })],
        ]
        for (const [phrase, anchor] of retired) {
            assert.ok(anchor.includes(phrase), `"${phrase}" is quoted from its CURRENT fence`)
            for (const [surface, text] of surfaces) {
                assert.ok(
                    !text.toLowerCase().includes(phrase.toLowerCase()),
                    `${surface} no longer says "${phrase}"`,
                )
            }
        }
    })

    it("R05 and R06: the discard notice and enumerate's two comments carry the corrected text", () => {
        const inject = read("lib/messages/inject.ts")
        assert.equal(count(inject, CP.R05), 1, "R05 PROPOSED occurs once")
        assert.equal(count(inject, CP.R05_CURRENT), 0, "R05 CURRENT is gone")
        const enumerate = read("lib/commands/enumerate.ts")
        const comments: Array<[string, string, string]> = [
            ["R06a", CP.R06A_CURRENT, CP.R06A],
            ["R06b", CP.R06B_CURRENT, CP.R06B],
        ]
        for (const [unit, current, proposed] of comments) {
            assert.equal(count(enumerate, proposed), 1, `${unit} PROPOSED occurs once`)
            assert.equal(count(enumerate, current), 0, `${unit} CURRENT is gone`)
        }
    })

    it("G01: the generator line is the fence, and generator-pin.mjs holds the same bytes", () => {
        assert.equal(G01_CURRENT, CP.G01_CURRENT)
        assert.equal(G01_PROPOSED, CP.G01)
        const lines = read("scripts/generate-prompts.ts").split("\n")
        assert.equal(lines.filter((line) => line === CP.G01).length, 1, "G01 PROPOSED is one line")
        assert.equal(lines.filter((line) => line === CP.G01_CURRENT).length, 0, "no bare read remains")
    })

    it("G01: provenance stays in source; nothing that loads carries it", () => {
        for (const rel of EDITED_PROMPTS) payloadOf(rel)
        const loaded: Array<[string, string]> = [
            ["SYSTEM", SYSTEM],
            ["MODE_OPTIMIZE", MODE_OPTIMIZE],
            ["MODE_CYCLIC", MODE_CYCLIC],
            ["compress-tool-spec", loadPrompt("compress-tool-spec")],
            ["extract-distill-tool-spec", loadPrompt("extract-distill-tool-spec")],
            ["prune-tool-spec", loadPrompt("prune-tool-spec")],
            ["execute-management-tool-spec", loadPrompt("execute-management-tool-spec")],
            ["optimize render", renderSystemPrompt(ALL_TOOLS)],
        ]
        for (const [name, text] of loaded) {
            assert.ok(!text.includes("Edited by"), `${name} carries no provenance`)
            assert.ok(!text.includes("<!--"), `${name} carries no comment`)
        }
    })

    it("§6.3 keystone: every handle a runtime directive invokes still has its home", () => {
        const optimize = renderSystemPrompt(ALL_TOOLS)
        for (const home of [
            "**respect phase boundaries**",
            "**Assessment-Checkpoint Protocol.**",
            "\n## Context Optimization\n",
            "**Choose by reach.**",
            "**Manage in conservation order.**",
        ]) {
            assert.equal(count(optimize, home), 1, `${JSON.stringify(home)} is defined once`)
        }
        const inject = read("lib/messages/inject.ts").toLowerCase()
        for (const call of ["respect phase boundaries", "choose by reach", "conservation order"]) {
            assert.ok(inject.includes(call), `inject.ts still invokes "${call}"`)
        }
    })
})

// --- T-FLAGS ------------------------------------------------------------------------------------

/** The renderer's registered tags (`lib/prompts/index.ts` processConditionals). */
const TAGS = [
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
] as const

interface Config {
    distill: boolean
    compress: boolean
    prune: boolean
    promotionEnabled: boolean
    taskCompressAnchored: boolean
    protectedUserMessages: boolean
}

/** 7 nonempty staging-tool subsets x promotion x Task anchoring x user protection = 56. */
const CONFIGS: Config[] = []
for (const distill of [false, true])
    for (const compress of [false, true])
        for (const prune of [false, true]) {
            if (!distill && !compress && !prune) continue
            for (const promotionEnabled of [false, true])
                for (const taskCompressAnchored of [false, true])
                    for (const protectedUserMessages of [false, true])
                        CONFIGS.push({
                            distill,
                            compress,
                            prune,
                            promotionEnabled,
                            taskCompressAnchored,
                            protectedUserMessages,
                        })
        }

const flagsOf = (config: Config): ToolFlags => ({
    ...config,
    contextAwareness: true,
    modeOptimize: true,
})
const label = (c: Config): string =>
    `d${+c.distill} c${+c.compress} p${+c.prune} promotion=${+c.promotionEnabled} ` +
    `anchor=${+c.taskCompressAnchored} users=${+c.protectedUserMessages}`

/** The tool and schema texts an agent with this staging-tool view is offered. */
function offered(view: { distill: boolean; compress: boolean; prune: boolean }): Array<[string, string]> {
    const out: Array<[string, string]> = [
        ["execute-management description", loadPrompt("execute-management-tool-spec")],
    ]
    if (view.compress) {
        out.push(["compress description", loadPrompt("compress-tool-spec")])
        for (const [path, text] of described(COMPRESS_ARGS)) out.push([`compress ${path}`, text])
    }
    if (view.distill) {
        out.push(["extract-distill description", loadPrompt("extract-distill-tool-spec")])
        for (const [path, text] of described(DISTILL_ARGS)) out.push([`extract-distill ${path}`, text])
    }
    if (view.prune) {
        out.push(["prune description", loadPrompt("prune-tool-spec")])
        for (const [path, text] of described(PRUNE_ARGS)) out.push([`prune ${path}`, text])
    }
    return out
}

type Handle =
    | "Context Optimization"
    | "Summary quality"
    | "Retention and readiness"
    | "Anchors"
    | "Phase Discipline"

/** Each handle's home: the one place it is defined, in the text an agent holds. */
const HOMES: Record<Handle, (render: string, surfaces: Array<[string, string]>) => boolean> = {
    "Context Optimization": (render) => count(render, "\n## Context Optimization\n") === 1,
    "Summary quality": (render) => count(render, "\n**Summary quality.** ") === 1,
    "Retention and readiness": (render) => count(render, "\n**Retention and readiness.** ") === 1,
    "Phase Discipline": (render) => count(render, "\n## Phase Discipline\n") === 1,
    Anchors: (_render, surfaces) =>
        surfaces.some(([name, text]) => name === "compress description" && count(text, "\n## Anchors\n") === 1),
}

/** Every `**Handle**` call, in the prompt or an offered surface, whose home is not held beside it. */
function unresolvedCalls(render: string, surfaces: Array<[string, string]>): string[] {
    const missing: string[] = []
    for (const [name, text] of [["system prompt", render] as [string, string], ...surfaces]) {
        for (const handle of Object.keys(HOMES) as Handle[]) {
            if (text.includes(`**${handle}**`) && !HOMES[handle](render, surfaces)) {
                missing.push(`${name} -> ${handle}`)
            }
        }
    }
    return missing
}

describe("CP-ctx-062 T-FLAGS - every called home renders in all 56 configurations", () => {
    it("the matrix is the CP's 56 configurations", () => {
        assert.equal(CONFIGS.length, 56)
        assert.equal(new Set(CONFIGS.map(label)).size, 56)
    })

    it("the calls are real: each description and schema value calls the homes the CP names", () => {
        const surfaces = new Map(offered({ distill: true, compress: true, prune: true }))
        const expected: Array<[string, Handle[]]> = [
            ["compress description", ["Context Optimization", "Summary quality"]],
            ["compress content.summary", ["Summary quality"]],
            ["compress preserve", ["Anchors"]],
            ["extract-distill description", ["Context Optimization", "Summary quality"]],
            ["extract-distill targets[].extractions", ["Retention and readiness"]],
            ["extract-distill targets[].distillation", ["Summary quality"]],
            ["prune description", ["Context Optimization"]],
        ]
        for (const [surface, handles] of expected) {
            for (const handle of handles) {
                assert.ok(surfaces.get(surface)?.includes(`**${handle}**`), `${surface} calls ${handle}`)
            }
        }
        assert.ok(renderSystemPrompt(ALL_TOOLS).includes("**Anchors** contract"), "S04 calls Anchors")
    })

    it("CALIBRATION: a renamed home is reported as an unresolved call", () => {
        const surfaces = offered({ distill: true, compress: true, prune: true })
        assert.deepEqual(unresolvedCalls(renderSystemPrompt(ALL_TOOLS), surfaces), [])
        const renamed = SYSTEM.replace("**Summary quality.**", () => "**Summary standards.**")
        assert.notEqual(renamed, SYSTEM)
        const broken = unresolvedCalls(processConditionals(renamed, ALL_TOOLS), surfaces)
        assert.ok(broken.includes("compress description -> Summary quality"), broken.join("; "))
        assert.ok(broken.includes("extract-distill targets[].distillation -> Summary quality"))
    })

    it("every configuration: each called home is held beside its caller, and no tag survives", () => {
        for (const config of CONFIGS) {
            const render = renderSystemPrompt(flagsOf(config))
            assert.deepEqual(unresolvedCalls(render, offered(config)), [], label(config))
            for (const tag of TAGS) {
                assert.ok(!render.includes(`<${tag}>`) && !render.includes(`</${tag}>`), `${label(config)}: <${tag}>`)
            }
        }
    })

    it("every configuration: each gated clause renders exactly when its gate is open", () => {
        const managed = "`managed` is the subset already produced by management"
        const bodyProtected = (d: boolean, p: boolean): string =>
            d && p
                ? "; `body-protected` is the subset protected from `extract-distill` or `prune`."
                : d
                  ? "; `body-protected` is the subset protected from `extract-distill`."
                  : p
                    ? "; `body-protected` is the subset protected from `prune`."
                    : "."
        for (const c of CONFIGS) {
            const render = renderSystemPrompt(flagsOf(c))
            const has = (text: string): boolean => render.includes(text)
            const at = label(c)
            const bodyTools = c.distill || c.prune
            assert.equal(has("**Anchors** contract"), c.compress && c.taskCompressAnchored, `${at}: S04 Anchors call`)
            assert.equal(
                has("To fold a protected Task return into the summary, promote its message first."),
                c.compress && c.taskCompressAnchored && c.promotionEnabled,
                `${at}: S04 promote clause`,
            )
            for (const affordance of [
                "`icm-cmd promote <ref> [<ref> ...]`",
                "Promote managed content when it warrants further refinement.",
                "*carefully determine* whether to promote it",
                "; `icm-cmd promote` operates within it",
            ]) {
                assert.equal(has(affordance), c.promotionEnabled, `${at}: ${affordance}`)
            }
            assert.equal(has("An asynchronous Task return has two addressing scales"), bodyTools, `${at}: S04 scales`)
            assert.equal(has("region ref adds the tag it returned in"), bodyTools, `${at}: region ref`)
            assert.equal(has("A compressed block is its `bN`."), c.prune || c.compress, `${at}: block ref`)
            assert.equal(has("**User-authored messages are protected.**"), c.protectedUserMessages, `${at}: users`)
            for (const sentence of [
                "Compression is ready when understanding can be carried forward without the process that built it",
                "A compression is a **thesis, not an abstract**",
                "Choose a range that one synthesis can carry faithfully",
            ]) {
                assert.equal(has(sentence), c.compress, `${at}: ${sentence}`)
            }
            assert.ok(has(`${managed}${bodyProtected(c.distill, c.prune)}\n`), `${at}: S02's body-protected clause`)
        }
    })

    it("every configuration: each §3.3 span renders whole, as its own conditionals resolve it", () => {
        for (const config of CONFIGS) {
            const render = renderSystemPrompt(flagsOf(config))
            for (const [span, , proposed] of SHIPPED_SPANS) {
                if (proposed === "") continue
                const expected = processConditionals(proposed, flagsOf(config))
                if (expected !== "") assert.ok(render.includes(expected), `${label(config)}: ${span}`)
            }
        }
    })

    // S06 (CP §3.3) puts its compress-gated thesis sentence at the head of a line, so an agent
    // without compress receives the rest of that line with one leading space. Implemented exactly
    // as the fence reads - the fence is the authority - and reported with the implementation; it is
    // cosmetic (Markdown ignores up to three leading spaces). Any OTHER stray whitespace fails here.
    it("whitespace: no doubled space, tab or trailing space; the one leading space is S06's gated line", () => {
        const gatedLine = CP.S06.split("\n").find((line) => line.startsWith("<compress>")) ?? ""
        const tail = gatedLine.slice(gatedLine.indexOf("</compress>") + "</compress>".length)
        assert.ok(tail.startsWith(" Could the result"), "the fence's gated line is where the space comes from")
        for (const config of CONFIGS) {
            const lines = renderSystemPrompt(flagsOf(config)).split("\n")
            const at = label(config)
            assert.deepEqual(lines.filter((line) => /\S {2,}\S/.test(line)), [], `${at}: doubled space`)
            assert.deepEqual(lines.filter((line) => /\t|[ ]$/.test(line)), [], `${at}: tab or trailing space`)
            assert.deepEqual(
                lines.filter((line) => /^\s/.test(line) && line.trim() !== ""),
                config.compress ? [] : [tail],
                `${at}: leading whitespace`,
            )
        }
    })

    it("awareness off: How ICM Communicates drops out and every home stays", () => {
        const render = renderSystemPrompt({ ...ALL_TOOLS, contextAwareness: false })
        assert.ok(!render.includes("## How ICM Communicates"))
        assert.ok(renderSystemPrompt(ALL_TOOLS).includes("## How ICM Communicates"), "CALIBRATION: on renders it")
        assert.deepEqual(unresolvedCalls(render, offered(ALL_TOOLS)), [])
        for (const tag of TAGS) assert.ok(!render.includes(`<${tag}>`), `<${tag}>`)
    })

    it("cyclic: mode-cyclic follows the shared text and every home stays", () => {
        const render = renderSystemPrompt({ ...ALL_TOOLS, modeOptimize: false })
        assert.ok(render.endsWith(`\n\n${beforeCp091(MODE_CYCLIC).trim()}`), "the cyclic body closes the prompt")
        assert.ok(!render.includes(MODE_OPTIMIZE.trim()), "and the optimize body is absent")
        assert.deepEqual(unresolvedCalls(render, offered(ALL_TOOLS)), [])
        for (const home of ["**Summary quality.**", "**Retention and readiness.**", "## Context Optimization"]) {
            assert.equal(count(render, home), 1, home)
        }
    })
})

/** The label R04 prefixes to the figure (DD-2, adopted); U+00B7 is the codepoint wrapDirective emits. */
const FIGURE_LABEL = "ICM \u00b7 "
// --- T-DISPLAY ----------------------------------------------------------------------------------

/** context-status.test.ts's fixture: compaction off, so the boundary is the display ceiling. */
function displayConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            modeAutoThreshold: 300_000,
            agentOverrides: {},
            agentModes: {},
            modelModes: {},
        },
    }
}

/** A measured reading with an enrolled optimize policy (interval 175,000). */
function displayState(tokens: number, limit: number, pct: number, inputLimit?: number): any {
    const state: any = createSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = limit
    if (inputLimit !== undefined) state.modelInputLimit = inputLimit
    state.contextAwareness.usableCapacity = limit
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = pct
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    state.resolvedMode = "optimize"
    return state
}

/** The 240,000 / 1,000,000 reading every distance case below shares. */
const FIGURE_240K = "[context: 240.0K/1000.0K tokens (24%) | ~760.0K before model input limit]"

describe("CP-ctx-062 T-DISPLAY - R04's four call sites render N.NK through their real callers", () => {
    it("R04 precision: the four fences are in source and their integer-K preimages are gone", () => {
        const inject = read("lib/messages/inject.ts")
        const status = read("lib/commands/context-status.ts")
        const sites: Array<[string, string, string, string]> = [
            ["inject.ts headroom", inject, CP.R04P_SUFFIX_CURRENT, CP.R04P_SUFFIX],
            // B3 substitutes the qualified figure for the stored reading; R04's precision stays.
            ["inject.ts used", inject,
                CP.R04P_USED_CURRENT.replace("state.contextAwareness.lastTokenCount", "figure.count"),
                CP.R04P_USED.replace("state.contextAwareness.lastTokenCount", "figure.count")],
            ["inject.ts limit", inject, CP.R04P_LIMIT_CURRENT, CP.R04P_LIMIT],
            ["context-status.ts distance", status, CP.R04P_DISTANCE_CURRENT, CP.R04P_DISTANCE],
        ]
        for (const [site, source, current, proposed] of sites) {
            assert.equal(count(source, proposed), 1, `${site}: PROPOSED occurs once`)
            assert.equal(count(source, current), 0, `${site}: CURRENT is gone`)
        }
        assert.equal(count(inject, `import { formatTopologyTokens } from "./topology-surface"`), 1)
        assert.equal(count(status, `import { formatTopologyTokens } from "../messages/topology-surface"`), 1)
        assert.ok(!status.includes("formatTokenCount"), "context-status no longer uses the integer-K formatter")
    })

    it("the formatters: formatTopologyTokens gives N.NK at the CP's values; formatTokenCount is unchanged", () => {
        const decimal: Array<[number, string]> = [
            [1_400, "1.4K"],
            [1_550, "1.6K"],
            [2_000, "2.0K"],
            [999, "999"],
            [0, "0"],
            [84_221, "84.2K"],
            [1_000_000, "1000.0K"],
        ]
        for (const [tokens, text] of decimal) assert.equal(formatTopologyTokens(tokens), text, `${tokens}`)
        const integer: Array<[number, string]> = [
            [1_400, "1K"],
            [1_550, "2K"],
            [2_000, "2K"],
            [999, "999"],
            [84_221, "84K"],
        ]
        for (const [tokens, text] of integer) assert.equal(formatTokenCount(tokens), text, `${tokens}`)
    })

    it("the figure: used, limit and headroom render N.NK; `~` and the estimate note are kept", () => {
        const config = displayConfig()
        const cases: Array<[string, any, string]> = [
            [
                "CP example on an input ceiling",
                displayState(84_221, 400_000, 33, 258_400),
                "[context: 84.2K/258.4K tokens (33%) | ~174.2K before model input limit]",
            ],
            ["1,400 -> 1.4K", displayState(1_400, 3_400, 41), "[context: 1.4K/3.4K tokens (41%) | ~2.0K before model input limit]"],
            ["1,550 -> 1.6K", displayState(1_550, 4_030, 38), "[context: 1.6K/4.0K tokens (38%) | ~2.5K before model input limit]"],
            ["sub-1K headroom", displayState(1_200, 2_000, 60), "[context: 1.2K/2.0K tokens (60%) | ~800 before model input limit]"],
            ["zero used", displayState(0, 200_000, 0), "[context: 0/200.0K tokens (0%) | ~200.0K before model input limit]"],
            [
                "used at the ceiling",
                displayState(258_400, 400_000, 100, 258_400),
                "[context: 258.4K/258.4K tokens (100%) | ~0 before model input limit]",
            ],
            [
                "large values",
                displayState(1_234_567, 2_000_000, 62),
                "[context: 1234.6K/2000.0K tokens (62%) | ~765.4K before model input limit]",
            ],
        ]
        for (const [name, state, figure] of cases) {
            assert.equal(formatContextFigure(state, config), FIGURE_LABEL + figure, name)
        }
        const derived = displayState(84_221, 400_000, 33, 258_400)
        derived.contextAwareness.lastTokenCountProvenance = "derived"
        assert.equal(
            formatContextFigure(derived, config),
            FIGURE_LABEL +
                "[context: ~84.2K/258.4K tokens (~33%) | ~174.2K before model input limit, ICM-derived estimate]",
        )
    })

    it("the figure's empty routes are unchanged: disabled, no reading, no percentage, no limit", () => {
        const disabled = displayConfig()
        disabled.contextAwareness.enabled = false
        assert.equal(formatContextFigure(displayState(240_000, 1_000_000, 24), disabled), "")
        const noReading = displayState(240_000, 1_000_000, 24)
        noReading.contextAwareness.lastTokenCount = null
        assert.equal(formatContextFigure(noReading, displayConfig()), "")
        const noPct = displayState(240_000, 1_000_000, 24)
        noPct.contextAwareness.lastUsagePct = null
        assert.equal(formatContextFigure(noPct, displayConfig()), "")
        for (const limit of [0, undefined]) {
            const noLimit = displayState(240_000, 1_000_000, 24)
            noLimit.modelContextLimit = limit
            assert.equal(formatContextFigure(noLimit, displayConfig()), "", `limit ${limit}`)
        }
    })

    it("context-status: a valid figure gets its N.NK checkpoint distance, a schedule note or the unavailable line", () => {
        const config = displayConfig()
        const figure = "ICM · WORK PHASE\n" + FIGURE_LABEL + FIGURE_240K
        const distances: Array<[number, string]> = [
            [173_600, "~1.4K"],
            [173_450, "~1.6K"],
            [173_000, "~2.0K"],
            [174_200, "~800"],
            [175_000, "~0"],
            [180_000, "~0"],
            [0, "~175.0K"],
        ]
        for (const [counter, distance] of distances) {
            const state = displayState(240_000, 1_000_000, 24)
            state.accumulationCounter = counter
            assert.deepEqual(
                handleContextStatus({ state, config }),
                { success: true, message: `${figure}\nNext assessment checkpoint: ${distance} more tokens of accumulated work` },
                `counter ${counter}`,
            )
        }

        const unscheduled = displayState(240_000, 1_000_000, 24)
        unscheduled.enrolledContextAwareness = Object.freeze({
            configuredMode: "cyclic",
            modeSource: "agentOverride",
            thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
            accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
        })
        unscheduled.resolvedMode = "cyclic"
        assert.equal(
            handleContextStatus({ state: unscheduled, config }).message,
            `${figure}\nNo assessment checkpoint is scheduled for this session.`,
        )

        const underived = displayState(240_000, 1_000_000, 24)
        underived.accumulationNeedsDerive = true
        assert.equal(
            handleContextStatus({ state: underived, config }).message,
            `${figure}\n${CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE}`,
        )
    })

    // Each diagnostic state below still holds an enrolled policy, so a classifier that took a
    // diagnostic for a figure would append a distance line - these fail if it does.
    it("context-status: every diagnostic returns bare, with no distance line", () => {
        const disabledConfig = displayConfig()
        disabledConfig.contextAwareness.enabled = false
        const noReading = displayState(240_000, 1_000_000, 24)
        noReading.contextAwareness.lastTokenCount = null
        const noPct = displayState(240_000, 1_000_000, 24)
        noPct.contextAwareness.lastUsagePct = null
        const unknownLimit = displayState(240_000, 1_000_000, 24)
        unknownLimit.modelContextLimit = 0
        const diagnostics: Array<[string, any, any, string]> = [
            ["disabled", displayState(240_000, 1_000_000, 24), disabledConfig, CONTEXT_STATUS_DISABLED_MESSAGE],
            ["no reading", noReading, displayConfig(), NO_USAGE_READING_MESSAGE],
            ["no percentage", noPct, displayConfig(), NO_USAGE_READING_MESSAGE],
            ["unknown limit", unknownLimit, displayConfig(), UNKNOWN_CONTEXT_LIMIT_MESSAGE],
        ]
        for (const [name, state, config, message] of diagnostics) {
            assert.deepEqual(
                handleContextStatus({ state, config }),
                {
                    success: true,
                    message: config.contextAwareness.enabled
                        ? `ICM · WORK PHASE\n${message}`
                        : message,
                },
                name,
            )
        }
    })

    it("init-management results (the already-open no-op and the refusals) append the same readout; the refusal's own distance is outside R04", async () => {
        const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
        const run = (state: any, config: any = displayConfig()) =>
            handleInitManagement({ client: {}, state, config, logger, sessionId: "ses_t_display", messages: [] })
        const figure = FIGURE_LABEL + FIGURE_240K

        const active = displayState(240_000, 1_000_000, 24)
        active.contextAwareness.managementPhaseActive = true
        // CP-ctx-087 C8: a phase already open is a no-op success with the same readout.
        assert.deepEqual(await run(active), {
            success: true,
            message: `Management phase already open.\nICM · MANAGEMENT PHASE · cycle 1\n${figure}`,
        })

        // CP §12.8, the user-directed follow-up to §12.4 item 1: `init-management.ts` renders this
        // distance through `formatTopologyTokens`, as context-status renders its checkpoint line.
        const used = displayState(240_000, 1_000_000, 24)
        used.contextAwareness.activated = true
        used.initManagementUsedThisEpoch = true
        used.accumulationCounter = 25_000
        assert.deepEqual(await run(used), {
            success: false,
            message:
                "init-management unavailable: the management opportunity for this interval has been used. " +
                `Next assessment checkpoint after ~150.0K additional tokens of accumulated work.\nICM · WORK PHASE\n${figure}`,
        })

        const disabledConfig = displayConfig()
        disabledConfig.contextAwareness.enabled = false
        const off = await run(displayState(240_000, 1_000_000, 24), disabledConfig)
        assert.equal(off.success, false)
        assert.ok(off.message.endsWith(`\n${CONTEXT_STATUS_DISABLED_MESSAGE}`), off.message)
    })
})
// --- attribution (DD-2) -------------------------------------------------------------------------

/** The label ICM's directives already carried, taken from the unchanged wrapper rather than typed. */
const DIRECTIVE_LABEL = wrapDirective("x").split("\n")[1].slice(0, -"x".length)

/** A measured 200,000 / 1,000,000 reading, activated, in optimize mode: every threshold is far off. */
function attributionState(): any {
    const state: any = createSessionState()
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.contextAwareness.lastUsagePct = 20
    state.resolvedMode = "optimize"
    return state
}

function attributionConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    return config
}

/** The text of each message the real injection path appends after a user turn and an assistant step. */
function emitted(state: any, config: any = attributionConfig()): string[] {
    const messages: any[] = [
        {
            info: {
                id: "u_attr",
                sessionID: "ses_attr",
                role: "user",
                time: { created: 1 },
                agent: "build",
                model: { providerID: "test", modelID: "test-model" },
            },
            parts: [{ type: "text", text: "user turn", id: "u_attr_p", messageID: "u_attr", sessionID: "ses_attr" }],
        },
        { info: { id: "a_attr", sessionID: "ses_attr", role: "assistant", time: { created: 2 } }, parts: [] },
    ]
    const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
    insertManagementContext(state, config, logger, messages)
    return messages.slice(2).map((message) => message.parts.map((part: any) => part.text).join(""))
}

// R07's behavioural discriminators are T-DISPLAY's two context-status tests above: with the label on
// the figure, a classifier still testing the unlabelled prefix would drop every distance line.
describe("CP-ctx-062 attribution (DD-2) - R01-R04 label what ICM emits; R07 reads the labelled figure", () => {
    const injectSource = read("lib/messages/inject.ts")
    const overflowLabel = /const overflowLabel = state\.phaseReason === "overflow" \? "([^"]+)" : ""/.exec(
        injectSource,
    )?.[1]
    const cycle = (n: number | string, overflow: boolean): string =>
        CP.R03.replace("${cycleN}", String(n)).replace("${overflowLabel}", overflow ? overflowLabel! : "")

    it("R01-R04 and R07: each labelled form is the source, and each unlabelled preimage is gone", () => {
        assert.equal(DIRECTIVE_LABEL, "ICM \u00b7 ", "the directive wrapper's label is U+00B7")
        assert.equal(FIGURE_LABEL, DIRECTIVE_LABEL)
        const units: Array<[string, string, string]> = [
            ["R01", CP.R01_CURRENT, CP.R01],
            ["R02", CP.R02_CURRENT, CP.R02],
            ["R03", CP.R03_CURRENT, CP.R03],
            ["R04", CP.R04_CURRENT, CP.R04],
        ]
        for (const [unit, current, proposed] of units) {
            assert.equal(proposed, DIRECTIVE_LABEL + current, `${unit} adds exactly the directive's label`)
            const currentForm =
                unit === "R03" ? proposed.replace("${cycleN}", "${cycleN}${resetLabel}") : proposed
            assert.equal(
                count(injectSource, "return `" + currentForm + "`"),
                1,
                `${unit} labelled form (CP065 reset suffix) is returned once`,
            )
            assert.equal(count(injectSource, "return `" + current + "`"), 0, `${unit} CURRENT is gone`)
        }
        const status = read("lib/commands/context-status.ts")
        assert.equal(
            count(status, 'figure.includes("\\nICM · [context:")'),
            1,
            "CP065: R07 classifies the labelled figure after the phase line",
        )
        assert.equal(count(status, CP.R07_CURRENT), 0, "R07 CURRENT is gone")
        assert.ok(
            CP.R07.includes(`startsWith("${DIRECTIVE_LABEL}[context:")`),
            "R07 tests the label inject emits, codepoint for codepoint",
        )
    })

    it("S11 names exactly the labelled forms R01-R04 emit", () => {
        assert.ok(overflowLabel, "inject.ts still defines the overflow sub-label")
        const named = [
            CP.R04.slice(0, CP.R04.indexOf("[context: ") + "[context: ".length),
            CP.R01,
            CP.R02.slice(CP.R01.length).trim(),
            cycle("N", false),
            overflowLabel!.trim(),
        ]
        for (const form of named) {
            assert.ok(CP.S11.includes("`" + form), `S11 names ${JSON.stringify(form)}`)
            assert.ok(renderSystemPrompt(ALL_TOOLS).includes("`" + form), `the render names ${JSON.stringify(form)}`)
        }
    })

    it("the real injection path emits the labelled indicator in every phase state, and the labelled figure", () => {
        const config = attributionConfig()
        const figure = formatContextFigure(attributionState(), config)
        assert.ok(figure.startsWith(DIRECTIVE_LABEL + "[context: "), figure)

        assert.deepEqual(emitted(attributionState()), ["\n" + CP.R01], "a silent step appends only the indicator")

        const turn = attributionState()
        turn.isNewTurnThisStep = true
        assert.deepEqual(emitted(turn), ["\n" + CP.R01, "\n" + figure], "a turn start adds the status, unwrapped")

        const checkpoint = attributionState()
        checkpoint.assessmentCheckpointActive = true
        checkpoint.assessmentStepCounter = 1
        checkpoint.checkpointEpoch = 1
        const [indicator, volatile, ...rest] = emitted(checkpoint)
        assert.equal(indicator, "\n" + CP.R02)
        assert.ok(
            volatile.startsWith(`\n${figure}\n<system-reminder>\n${DIRECTIVE_LABEL}ASSESSMENT CHECKPOINT.`),
            "the status leads, then the wrapped directive",
        )
        assert.equal(rest.length, 0)

        for (const overflow of [false, true]) {
            const managing = attributionState()
            managing.contextAwareness.managementPhaseActive = true
            managing.contextAwareness.managementCycleCount = 2
            managing.phaseReason = overflow ? "overflow" : "optimization-checkpoint"
            managing.managementPhaseActiveLastStep = true
            managing.managementListInitialized = true
            const carrier = emitted(managing)
            assert.equal(carrier.length, 1, "a quiet management step appends the carrier alone")
            const lines = carrier[0].split("\n")
            assert.equal(lines[1], cycle(3, overflow), `overflow=${overflow}: the labelled indicator`)
            assert.equal(lines[2], figure, `overflow=${overflow}: the carrier's figure is labelled`)
        }

        const disabled = attributionConfig()
        disabled.contextAwareness.enabled = false
        assert.deepEqual(emitted(attributionState(), disabled), [], "awareness off: nothing is appended")
    })
})

// --- G01 through the real generator (T-BUILD) ------------------------------------------------------

describe("CP-ctx-062 G01 - the provenance strip through the real generator (T-BUILD)", () => {
    const GENERATOR = "scripts/generate-prompts.ts"
    const working = readFileSync(join(ROOT, GENERATOR), "utf8")
    /** The control: the working generator with exactly the G01 line reverted to the bare read. */
    const preG01 = working.replace(G01_PROPOSED, () => G01_CURRENT)

    /** Hand-authored [file, annotated source, the plain source G01 must reduce it to]. */
    const STRIPPED: Array<[string, string, string]> = [
        ["g01-lf.md", "<!-- Edited by: probe -->\nLine one\n\nLine two\n", "Line one\n\nLine two\n"],
        ["g01-crlf.md", "<!-- Edited by: probe -->\r\nLine one\r\nLine two\r\n", "Line one\r\nLine two\r\n"],
        ["g01-multiline.md", "<!--\n  Edited by: probe\n  second line\n-->\nBody\n", "Body\n"],
        ["g01-multiline-crlf.md", "<!-- a\r\nb -->\r\nBody\r\n", "Body\r\n"],
        ["g01-indented.md", "  <!-- note -->  \nBody\n", "Body\n"],
        ["g01-between.md", "One\n<!-- a -->\nTwo\n<!-- b -->\nThree\n", "One\nTwo\nThree\n"],
        ["g01-eof-eol.md", "Body\n<!-- trailing -->\n", "Body\n"],
        ["g01-eof-no-eol.md", "Body\n<!-- trailing -->", "Body\n"],
    ]
    /** Confusables G01 must leave byte-identical: no comment here is a standalone line. */
    const SURVIVORS: Array<[string, string]> = [
        ["g01-inline.md", "Text <!-- keep --> more\n"],
        ["g01-trailing-text.md", "<!-- keep --> then text\n"],
        ["g01-backticked.md", "`<!-- keep -->` is a literal\n"],
        ["g01-two-inline.md", "<!-- a --> prose <!-- b -->\n"],
        ["g01-unterminated.md", "<!-- never closed\nBody\n"],
        [
            "g01-template.md",
            "Use `code`, ${x}, a \\ backslash, <system-reminder>r</system-reminder> and <compress>c</compress>\n",
        ],
    ]

    const promptDir = join(ROOT, "lib", "prompts")
    const realPrompts = readdirSync(promptDir).filter((file) => file.endsWith(".md"))
    const annotated = new Map<string, string>()
    const plain = new Map<string, string>()
    const annotatedFiles: string[] = []
    for (const file of realPrompts) {
        const text = readFileSync(join(promptDir, file), "utf8")
        annotated.set(file, text)
        if (text.startsWith("<!-- Edited by:") || text.startsWith("<!-- Author:")) {
            plain.set(file, text.slice(text.indexOf("\n") + 1))
            annotatedFiles.push(file)
        } else {
            plain.set(file, text)
        }
    }
    for (const [file, withComment, without] of STRIPPED) {
        annotated.set(file, withComment)
        plain.set(file, without)
        annotatedFiles.push(file)
    }
    for (const [file, text] of SURVIVORS) {
        annotated.set(file, text)
        plain.set(file, text)
    }

    interface Run {
        prompts: Map<string, string>
        reader: string
    }
    const roots: string[] = []
    /** Run a generator in a fresh root holding these prompts and the real archive-reader templates. */
    function generate(generator: string, prompts: Map<string, string>): Run {
        const root = mkdtempSync(join(tmpdir(), "icm-g01-"))
        roots.push(root)
        const templates = join(root, "scripts", "templates", "archive-reader")
        mkdirSync(templates, { recursive: true })
        mkdirSync(join(root, "lib", "prompts"), { recursive: true })
        writeFileSync(join(root, GENERATOR), generator)
        const source = join(ROOT, "scripts", "templates", "archive-reader")
        for (const file of readdirSync(source)) copyFileSync(join(source, file), join(templates, file))
        for (const [file, text] of prompts) writeFileSync(join(root, "lib", "prompts", file), text)
        const child = spawnSync(process.execPath, ["--import", "tsx", join(root, GENERATOR)], {
            cwd: ROOT,
            encoding: "utf8",
        })
        assert.equal(child.status, 0, child.stderr)
        const codegen = join(root, "lib", "prompts", "_codegen")
        const out = new Map<string, string>()
        for (const file of readdirSync(codegen)) out.set(file, readFileSync(join(codegen, file), "utf8"))
        const reader = readFileSync(join(root, "lib", "log-maintenance", "_codegen", "reader.generated.ts"), "utf8")
        return { prompts: out, reader }
    }
    const generated = (file: string): string => file.replace(/\.md$/, ".generated.ts")

    let baseline!: Run // the pre-G01 generator on plain sources
    let strippedRun!: Run // G01 on annotated sources
    let plainRun!: Run // G01 on plain sources
    let unstripped!: Run // NEGATIVE CONTROL: the pre-G01 generator on annotated sources
    before(() => {
        baseline = generate(preG01, plain)
        strippedRun = generate(working, annotated)
        plainRun = generate(working, plain)
        unstripped = generate(preG01, annotated)
    })
    after(() => {
        for (const root of roots) rmSync(root, { recursive: true, force: true })
    })

    it("the control generator is the working one with exactly the G01 line reverted", () => {
        assert.equal(count(working, G01_PROPOSED), 1)
        assert.notEqual(preG01, working)
        assert.ok(admitsGenerator(preG01, working), "the working generator is the control plus exactly G01")
        assert.ok(annotatedFiles.filter((file) => realPrompts.includes(file)).length >= 4)
    })

    it("every prompt module is byte-identical: pre-G01 on plain = G01 on annotated = G01 on plain", () => {
        assert.equal(baseline.prompts.size, plain.size)
        for (const file of plain.keys()) {
            const expected = baseline.prompts.get(generated(file))
            assert.ok(expected, `${file} generated`)
            assert.equal(strippedRun.prompts.get(generated(file)), expected, `${file}: annotated = plain`)
            assert.equal(plainRun.prompts.get(generated(file)), expected, `${file}: G01 leaves plain alone`)
        }
    })

    it("NEGATIVE CONTROL: without G01 each annotated comment reaches its payload; nothing else moves", () => {
        for (const file of plain.keys()) {
            const control = unstripped.prompts.get(generated(file)) ?? ""
            if (annotatedFiles.includes(file)) {
                assert.notEqual(control, baseline.prompts.get(generated(file)), `${file} differs without G01`)
                assert.ok(control.includes("<!--"), `${file}: its comment is in the unstripped payload`)
            } else {
                assert.equal(control, baseline.prompts.get(generated(file)), `${file} has nothing to strip`)
            }
        }
    })

    it("confusable comments, template syntax and conditional tags survive byte for byte", () => {
        for (const [file] of SURVIVORS) {
            assert.equal(
                strippedRun.prompts.get(generated(file)),
                baseline.prompts.get(generated(file)),
                `${file} is untouched`,
            )
        }
        const inline = strippedRun.prompts.get("g01-inline.generated.ts") ?? ""
        assert.ok(inline.includes("Text <!-- keep --> more"), "an inline literal remains")
        const open = strippedRun.prompts.get("g01-unterminated.generated.ts") ?? ""
        assert.ok(open.includes("<!-- never closed"), "an unterminated opener swallows nothing")
        const template = strippedRun.prompts.get("g01-template.generated.ts") ?? ""
        assert.ok(template.includes("<system-reminder>r</system-reminder> and <compress>c</compress>"))
    })

    it("the archive-reader module is unchanged by G01, and the harness reproduces the worktree's", () => {
        assert.equal(strippedRun.reader, baseline.reader)
        assert.equal(plainRun.reader, baseline.reader)
        assert.equal(unstripped.reader, baseline.reader)
        const worktree = readFileSync(join(ROOT, "lib", "log-maintenance", "_codegen", "reader.generated.ts"), "utf8")
        assert.equal(baseline.reader, worktree)
    })

    it("no generated prompt module in the worktree carries provenance or a comment", () => {
        const codegen = join(promptDir, "_codegen")
        for (const file of readdirSync(codegen)) {
            const text = readFileSync(join(codegen, file), "utf8")
            assert.ok(!text.includes("Edited by"), `${file}: no provenance`)
            assert.ok(!text.includes("<!--"), `${file}: no comment`)
        }
    })

    it("CALIBRATION: admitsGenerator admits the pin and the pin plus exactly G01 - nothing else", () => {
        assert.ok(admitsGenerator(preG01, preG01), "identity")
        assert.ok(admitsGenerator(preG01, working), "the pin plus G01")
        assert.ok(admitsGenerator(lf(preG01).replaceAll("\n", "\r\n"), lf(working)), "EOL-blind")
        const edited = working.replace(G01_PROPOSED, () => G01_PROPOSED.replace("/gm", () => "/g"))
        assert.ok(!admitsGenerator(preG01, edited), "G01 with one character changed")
        assert.ok(!admitsGenerator(preG01, `${working}// another edit\n`), "G01 plus another edit")
        assert.ok(!admitsGenerator(preG01, working.replace(G01_PROPOSED, () => "")), "G01 line removed")
        const twice = preG01.replace(G01_CURRENT, () => `${G01_CURRENT}\n${G01_CURRENT}`)
        assert.ok(!admitsGenerator(twice, twice.replace(G01_CURRENT, () => G01_PROPOSED)), "an ambiguous pin")
    })
})

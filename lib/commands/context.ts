/**
 * ICM Context Command
 * Shows a visual breakdown of token usage in the current session.
 *
 * TOKEN CALCULATION STRATEGY
 * ==========================
 * We minimize tokenizer estimation by leveraging API-reported values wherever possible.
 *
 * WHAT WE GET FROM THE API (exact):
 *   - tokens.input    : Input tokens for each assistant response
 *   - tokens.output   : Output tokens generated (includes text + tool calls)
 *   - tokens.reasoning: Reasoning tokens used
 *   - tokens.cache    : Cache read/write tokens
 *
 * HOW WE CALCULATE EACH CATEGORY:
 *
 *   SYSTEM = firstReading.input + cache.read + cache.write - tokenizer(firstUserMessage)
 *            - tokenizer(stored notices created before the first-reading response)
 *            The subtraction removes what ICM can see of the first request beyond the system
 *            tier: the first user message's authored text and every stored notice that request
 *            carried (CP-ctx-065 §7.4), which the Notices row counts, so each is counted once.
 *            It does NOT isolate the tier exactly: request-only content a later plugin adds
 *            without storing it (a SAMS that still injects its start state request-only) and
 *            host synthetic parts on the first user message stay inside SYSTEM — the corrected
 *            form of an earlier "system tier plus the first user message and nothing else"
 *            premise (see `messages/context-observation.ts`). All three
 *            input-side components are required: for Anthropic they are disjoint partitions of
 *            total input, and a first request whose prefix is cache-written carries most of its
 *            mass in cache.write. Omitting it dropped most of the tier (CP-ctx-047 D-8; the
 *            derivation is shared from messages/context-observation, and the selector and sum
 *            from token-utils, so this surface and the topology map cannot drift).
 *            When either endpoint is absent, or the difference is not positive, SYSTEM reports
 *            unavailable with a cause - never a clamped zero.
 *
 *   TOOLS  = tokenizer(toolInputs + toolOutputs) - managedTokens
 *            We must tokenize tools anyway for management decisions.
 *
 *   USER   = tokenizer(all user messages)
 *            User messages are typically small, so estimation is acceptable.
 *
 *   NOTICES = tokenizer(text of stored-notice messages) — CP-ctx-065 §7.4. Rendered, and split
 *             out of USER, only under `"refuse"` delivery or once the session's stored history
 *             holds a notice; otherwise there is no notice to split and the report is unchanged.
 *
 *   ASSISTANT = total - system - user - notices - tools
 *               Calculated as residual. This absorbs:
 *               - Assistant text output tokens
 *               - Reasoning tokens (if persisted by the model)
 *               - Any estimation errors
 *               Because it is the residual it MOVES WITH SYSTEM: recovering the omitted
 *               cache.write above grows SYSTEM and shrinks ASSISTANT by exactly that amount.
 *               total and the corpus are unchanged; only the split moves, toward the truth -
 *               those bytes were always system-tier, merely misattributed here. And when the
 *               tier is unavailable this residual would silently absorb the whole unknown
 *               system mass, so it is disclosed unavailable alongside it (CP-ctx-047 D-8).
 *
 *   TOTAL  = input + output + reasoning + cache.read + cache.write
 *            Provider total (incl. reasoning); OpenCode TUI excludes current-response reasoning.
 *            (This diagnostic is intentionally reasoning-INCLUSIVE; the model-facing status line
 *            and management thresholds use the reasoning-EXCLUSIVE D — CP-ICM-reasoning-token-
 *            overflow-accounting §2.9.)
 *
 * WHY ASSISTANT IS THE RESIDUAL:
 *   If reasoning tokens persist in context (model-dependent), they semantically
 *   belong with "Assistant" since reasoning IS assistant-generated content.
 */

import { buildManagementActiveView } from "../messages/target-classification"
import { deriveCurrentCompressionSnapshot } from "../state/current-compression"
import { activeManagedCallIds, projectCandidateModelView, copyCandidateMessageForWrite } from "../state/output-authority-candidate-render"
import type { Logger } from "../logger"
import { defaultConfig, type PluginConfig } from "../config"
import { applyAppliedCallPlaceholders, deriveAppliedCallIndex } from "../messages/active-representation"
import { resolveStepOverflowCounter } from "../messages/overflow-protection"
import { appliedCallCountingFor } from "../messages/overflow-currency"
import type { SessionState, WithParts } from "../state"
import { deriveEffectiveProtection, formatEffectiveProtectionList } from "../effective-protection"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import { isMessageOutsideModelView } from "../shared-utils"
import { deriveCommandCompressionView } from "./message-counts"
import { isUserAuthoredMessage, isVisibleHostUserMessage } from "../messages/utils"
import { getActiveRegionPartText, isClassifiedAsyncCallback } from "../messages/async-task-return"
import type { AsyncCallbackRegionTag } from "../messages/async-task-return"
import {
    accountingRegionEcho,
    buildAsyncRegionContext,
    materializeRegionAt,
} from "../messages/target-classification"
import type { AsyncRegionContext } from "../messages/target-classification"
import {
    getCurrentParams,
    hasTokenizedAssistantUsage,
    findFirstProviderReading,
    inputSideTotal,
    type OverflowTokenCounter,
} from "../token-utils"
import {
    COUNTER_CAUSES,
    deriveFixedTier,
    firstReadingNoticeTexts,
    firstReadingSharesBasis,
    FIXED_TIER_CAUSES,
    noticesColumnRenders,
} from "../messages/context-observation"
import { isNoticeMessage } from "../messages/notice"
import { countInformational, resolveInformationalBasis } from "../messages/informational-basis"
import type { AssistantMessage, TextPart, ToolPart } from "@opencode-ai/sdk/v2"

export interface ContextCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    /**
     * CP-ctx-065 §7.4 — the serving model's notice delivery. Absent means request-only
     * (`"allow"`), today's behaviour; the stream that wires stored delivery supplies `"refuse"`.
     */
    noticeDelivery?: "allow" | "refuse"
}

interface TokenBreakdown {
    system: number
    user: number
    /**
     * CP-ctx-065 §7.4 — stored-notice text, split out of `user`. `null` when the Notices row does
     * not render (no notice stored and request-only delivery), which leaves the report as it was.
     */
    notices: number | null
    assistant: number
    tools: number
    /**
     * CP-ctx-047 D-8. Non-null when the fixed tier could not be derived, carrying 2.6's cause.
     *
     * It disqualifies BOTH `system` and `assistant`: the first is the tier itself, the second is
     * the residual that would otherwise absorb the whole unknown tier without saying so. `total`,
     * `user` and `tools` are measured independently and stay valid.
     */
    splitUnavailable: string | null
    /**
     * CP-ctx-058 A4. Non-null when the session's informational BASIS could not be resolved, or a
     * category count failed, carrying the decision's cause.
     *
     * DISTINCT FROM `splitUnavailable`, and the two are deliberately not merged. That one names a
     * missing fixed-tier ENDPOINT and disqualifies exactly `system` and `assistant`; this one
     * names a missing COUNTER and disqualifies all four locally-counted categories, because each
     * of them is text this process tokenized. Conflating them would report a counter failure as
     * an endpoint failure — the same class of mislabelling EP-11 forbids one layer down.
     *
     * `total`, `toolCount`, the managed statistics and the omission count survive it: they come
     * from provider usage and stored counters, not from local tokenization. §6 row 14 requires
     * exactly that — "provider total/provenance preserved".
     *
     * WHY NOT ZERO. `analyzeTokens` cannot return "no answer", and a `0` category is
     * indistinguishable from a genuinely empty one — the fabricated-quantity defect D-8 removed
     * from the fixed tier, which would otherwise walk straight back in one column over.
     */
    categoriesUnavailable: string | null
    toolCount: number
    managedTokens: number
    managedToolCount: number
    /**
     * CP-040 §4.8 bullet 6 — the active managed-output-target count for async regions, kept
     * SEPARATE from `managedToolCount` because bullet 7 forbids a region key from entering
     * `manage.toolIds`, whose unique-tool subtraction assumes callIDs and would go negative.
     *
     * Counted from the region journal's keys, which mirrors how `manage.toolIds` behaves for the
     * sibling class: both are monotone records of what has been managed, not survival-filtered
     * views of what is still managed. Deriving one of them differently would make the two lines
     * of the same summary mean different things.
     */
    managedRegionCount: number
    messagesOmittedNow: number | null
    total: number
}

/**
 * The bytes a classified callback part actually contributes to the next request.
 *
 * WHY THE STORED TEXT IS THE WRONG ANSWER once a region has been managed. `/icm context` reads
 * messages straight from session storage, where the callback part still holds its ORIGINAL body —
 * ICM never rewrites host storage. After a region prune or extract-distill the model sees the
 * materialized canonical part instead, so counting `part.text` reports the pre-management size and
 * silently overstates Tools by the whole amount the agent removed. §3.5.3 requires this surface to
 * consume "the sibling materializer's complete active callback text", and §10.6's accounting
 * mutation control fails a build that "reads stored raw callback text after a revision".
 *
 * THE FALLBACK IS PARITY, NOT A GAP. A bodyless form (overflow-withheld, compressed parent,
 * natively compacted) exposes no canonical part, and there the stored text is returned unchanged —
 * exactly what the tool-output arm below does, which counts a withheld output's raw
 * `state.output` because overflow's replacement is transform-local and never reaches storage.
 * Modelling withholding here would diverge from the sibling, not correct it.
 */
function activeCallbackPartText(
    context: AsyncRegionContext,
    rawMessageId: string,
    region: AsyncCallbackRegionTag,
    storedText: string,
): string {
    const { active } = materializeRegionAt(
        context,
        rawMessageId,
        region,
        accountingRegionEcho(rawMessageId, region),
    )
    return getActiveRegionPartText(active) ?? storedText
}

/**
 * Exported for direct assertion (CP-040 §4.8, lane 4d). The DR-8 accounting claims are
 * per-category token values; asserting them through `formatContextMessage`'s rendered bars would
 * round every figure through `formatTokenCount`, so a routing error small enough to survive the
 * rounding would render identically and the test would pass on a wrong split. Pure function of
 * `(state, messages)` — exporting it changes no behavior.
 */
export function analyzeTokens(
    state: SessionState,
    messages: WithParts[],
    options: { readonly noticeDelivery?: "allow" | "refuse"; readonly appliedCallPlaceholders?: boolean;
        readonly overflowCounter?: OverflowTokenCounter } = {},
): TokenBreakdown {
    // CP-ctx-065 §7.4 — the STORED array, kept before the projection below replaces `messages`.
    // The Notices row's render condition and the first-reading notice subtraction both read it,
    // matching the topology map, which takes both from the pre-management stored array.
    const stored = messages
    const noticesRow = noticesColumnRenders(stored, options.noticeDelivery)
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const commandCompressionView = deriveCommandCompressionView(state, messages, compression)
    const active = buildManagementActiveView(state, messages,
        compression.raw.orderedToolCallIds, undefined, compression)
    // Correlation and positive membership come from host raw, BEFORE the canonical projection
    // can change a Task-start body or remove a tool part. All three views share certification.
    const regionContext = buildAsyncRegionContext(state, messages, undefined, compression)
    const managed = activeManagedCallIds(active)
    messages = projectCandidateModelView(messages, active).map(copyCandidateMessageForWrite)
    if (options.appliedCallPlaceholders !== false) {
        const appliedCalls = deriveAppliedCallIndex(
            state.outputAuthority, state.manage.regionRevisions, compression.commitSurvives,
        )
        if (appliedCalls.size > 0) applyAppliedCallPlaceholders(messages, appliedCalls,
            compression.suppressedBlockIds, appliedCallCountingFor(state,
                options.overflowCounter ?? resolveStepOverflowCounter(state, defaultConfig, stored)))
    }
    const breakdown: TokenBreakdown = {
        system: 0,
        user: 0,
        // Present (0) whenever the row renders, so a withheld report still shows the row as
        // `unavailable` beside the others rather than dropping it.
        notices: noticesRow ? 0 : null,
        assistant: 0,
        tools: 0,
        splitUnavailable: null,
        categoriesUnavailable: null,
        toolCount: 0,
        managedTokens: state.stats.totalManageTokens,
        managedToolCount: managed.size,
        managedRegionCount: Object.keys(state.manage.regionRevisions).length,
        messagesOmittedNow: commandCompressionView.messagesOmittedNow,
        total: 0,
    }

    // CP-ctx-047 D-8 - the session's FIRST provider reading, via the SHARED selector.
    //
    // This loop used to test `input > 0 || cache.read > 0`, omitting `cache.write` from the
    // SELECTION exactly as the arithmetic below omitted it from the SUM. Two sites, one defect:
    // a reading whose input side is wholly cache-write was skipped here before the arithmetic
    // could mismeasure it, and a heavily cache-written first request - the case the fixed tier
    // exists to report - was mismeasured when it was selected. Selector and arithmetic now come
    // from one place and ask one question (`token-utils`).
    const firstAssistant = findFirstProviderReading(messages)?.info as AssistantMessage | undefined

    let lastAssistant: AssistantMessage | undefined
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "assistant") {
            const assistantInfo = msg.info as AssistantMessage
            // M4: adopt the shared widened predicate (output > 0 OR reasoning > 0) so this
            // diagnostic scan stays consistent with the producers/projection (diagnostic-only).
            if (hasTokenizedAssistantUsage(assistantInfo.tokens)) {
                lastAssistant = assistantInfo
                break
            }
        }
    }

    const apiInput = lastAssistant?.tokens?.input || 0
    const apiOutput = lastAssistant?.tokens?.output || 0
    const apiReasoning = lastAssistant?.tokens?.reasoning || 0
    const apiCacheRead = lastAssistant?.tokens?.cache?.read || 0
    const apiCacheWrite = lastAssistant?.tokens?.cache?.write || 0
    breakdown.total = apiInput + apiOutput + apiReasoning + apiCacheRead + apiCacheWrite

    const userTextParts: string[] = []
    // CP-ctx-065 §7.4 — text of stored-notice messages, counted as User text is counted, so moving
    // it out of User moves the same quantity. Filled only while the Notices row renders.
    const noticeTextParts: string[] = []
    const toolInputParts: string[] = []
    const toolOutputParts: string[] = []
    let firstUserText = ""
    let foundFirstUser = false
    const foundToolIds = new Set<string>()

    // CP-040 §4.8 (lane 4b) — a classified async Task callback is the OUTPUT OF ITS TASK
    // OPERATION, so its bytes are Tools, not User. Derived once per invocation: the classifier
    // re-derives its witness from scratch on every call (§3.1.1) and holds no cached state, so
    // there is nothing here that a later step could falsify.
    //
    // SCOPE, stated because it bounds what this can claim: the classifier is given the message
    // array this command holds. §4.3's correlation fallback prefers the pre-management host
    // snapshot, and where a source Task start is absent from the supplied view the callback
    // fails closed to `not-classified` and its bytes stay under User — the same interim
    // direction lane 4a accepted, now confined to the case where correlation genuinely cannot
    // be established rather than applying to every callback.
    //
    // LANE B6 widens this from a bare classification pass to the full region context, because the
    // category question ("whose bytes are these?") and the quantity question ("how many bytes are
    // there NOW?") need different machinery and the second was missing. The context carries the
    // same `classifications` map this used before — one pass per invocation, AM-7 — plus the
    // journal, compression, withholding and compaction views the materializer needs.
    //
    // PASSING `messages` HERE IS SOUND, and it is worth stating why because the same call is a
    // defect elsewhere. `buildAsyncRegionContext` builds the §3.1.2-rule-2 addressability gate
    // from the array it is given, so the gate is only real if that array came from storage. This
    // command's did: `hooks.ts` fetches it with `client.session.messages({ path: { id } })`, a
    // database read. The factory's own docblock names the consumer that must NOT reuse it:
    // overflow's candidate scan, which works from the TRANSFORM view where request-only
    // messages (ICM's own included) would satisfy the gate vacuously. `/icm context` is not
    // one of them.
    const compressionOmittedMessageIds = commandCompressionView.omittedMessageIds

    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const isCompacted = isMessageOutsideModelView(
            state,
            msg,
            compressionOmittedMessageIds,
        )
        // CP-040 §4.1 — count the user messages the model actually PAYS for. Previously this
        // skipped every all-synthetic host message, so async Task callbacks, compaction
        // continuations and command summaries contributed bytes to the request that this
        // breakdown never counted: the reported total was understated by exactly that mass.
        const isHiddenUser = msg.info.role === "user" && !isVisibleHostUserMessage(msg)
        // A classified callback is VISIBLE host content — `isHiddenUser` is false for it — so
        // the category split needs its own flag rather than reusing that one. Compaction
        // continuations, command summaries and shell wrappers are NOT reclassified: they are
        // genuine user-role request content with no tool operation behind them, and only the
        // Task callback has an operation whose output it is.
        //
        // TWO DIFFERENT QUESTIONS, so two flags (CP-040 §4.8, corrected in lane 4d).
        // Message-level: is this message a delivered tool result rather than the opening prompt?
        // Part-level:    is THIS PART the callback whose bytes are the operation's output?
        // Lane 4b answered both with the message-level flag and routed every non-ignored text part
        // to Tools. DR-8 bullet 3 requires the opposite for co-parts — "any non-ignored,
        // model-visible co-located reminder/other host text keeps its ordinary User-category
        // bytes while present" — and the same split is fixed at three further sites: the §0.9
        // matrix row (`callback bytes → Tools; co-part bytes → User while present ... Callback
        // first part only`), §3.1.1 (`Nonmatching co-parts remain byte-preserved and
        // independently governed`), and the FMEA row whose named failure is `co-content loses
        // independent protection/accounting`. The classifier already resolves the exact part, so
        // the correction is to consume the `partId` it returns instead of discarding it.
        const callbackOutcome = regionContext.classifications.get(msg.info.id)
        const callbackPartId = isClassifiedAsyncCallback(callbackOutcome)
            ? callbackOutcome.witness.partId
            : null
        // The tag rides along from the same classification the partId came from, so the category
        // decision and the quantity decision can never disagree about which region is in play.
        const callbackRegion = isClassifiedAsyncCallback(callbackOutcome)
            ? callbackOutcome.value.regionTag
            : null
        // The MESSAGE-level question above is no longer asked here. It existed to keep a delivered
        // callback from being taken as the opening prompt, and the endpoint gate below now asks the
        // shared authored class instead — which excludes a callback by the property that makes it
        // host machinery (no part that is neither ignored nor synthetic) rather than by naming its
        // producer, and excludes the other all-synthetic host messages the old flag let through.
        // The PART-level question is still live and still separate: `callbackPartId` is consumed
        // directly at the text branch, so the two questions have not been re-merged.

        for (const part of parts) {
            if (part.type === "tool") {
                const toolPart = part as ToolPart
                if (toolPart.callID && !foundToolIds.has(toolPart.callID)) {
                    breakdown.toolCount++
                    foundToolIds.add(toolPart.callID)
                }

                if (!isCompacted) {
                    if (toolPart.state?.input) {
                        const inputStr =
                            typeof toolPart.state.input === "string"
                                ? toolPart.state.input
                                : JSON.stringify(toolPart.state.input)
                        toolInputParts.push(inputStr)
                    }

                    if (toolPart.state?.status === "completed" && toolPart.state?.output) {
                        const outputStr =
                            typeof toolPart.state.output === "string"
                                ? toolPart.state.output
                                : JSON.stringify(toolPart.state.output)
                        toolOutputParts.push(outputStr)
                    }
                }
            } else if (
                part.type === "text" &&
                msg.info.role === "user" &&
                !isCompacted &&
                !isHiddenUser &&
                // CP-040 §3.1 — container visibility does not authorize counting every part.
                // A visible host message can still carry individually-ignored parts, and those
                // reach no request. The message-level and part-level questions are separate.
                !(part as any).ignored
            ) {
                const textPart = part as TextPart
                const text = textPart.text || ""
                if (
                    callbackPartId !== null &&
                    callbackRegion !== null &&
                    (part as any).id === callbackPartId
                ) {
                    // §4.8 — Tools, not User. This DISCHARGES lane 4a's interim category; the
                    // total was already right, and the category now is too. Scoped to the ONE
                    // part the classifier admitted: a co-part riding the same Task-delivered
                    // message is not this operation's output, and DR-8 bullet 3 keeps its bytes
                    // in User while it is present.
                    //
                    // LANE B6 — and the ACTIVE part, not `text`. Everything above decides the
                    // CATEGORY; this decides the QUANTITY, and storage still holds the raw body
                    // however much of it the agent has since removed.
                    toolOutputParts.push(
                        activeCallbackPartText(regionContext, msg.info.id, callbackRegion, text),
                    )
                } else if (noticesRow && isNoticeMessage(msg)) {
                    // CP-ctx-065 §7.4 — a stored notice is neither the user's words nor the
                    // agent's. Its synthetic part never reached `firstUserText` either.
                    noticeTextParts.push(text)
                } else {
                    userTextParts.push(text)
                    // The ENDPOINT counts authored parts only, matching the admission test below
                    // and the topology map's extraction: a message qualifies on its authored parts,
                    // so it must be MEASURED on them. `userTextParts` deliberately keeps the
                    // synthetic co-part — DR-8 bullet 3 keeps its bytes in User while present, and
                    // the model pays for them. Two different questions, so two different filters.
                    if (!foundFirstUser && !(part as any).synthetic) {
                        firstUserText += text
                    }
                }
            }
        }

        // §2.6's endpoint is the earliest message a human WROTE in, and D-8 requires this consumer
        // and the topology map to derive it the SAME way. Both now ask the one named shared class.
        //
        // WHAT THIS REPLACED, and why the replacement is wider. The old test was `!isHiddenUser &&
        // !isTaskOutputMessage`: visible host content that is not a delivered Task callback. That
        // correctly excluded a callback, but it ADMITTED every other all-synthetic host message —
        // a compaction continuation, command summary or shell wrapper — as the session's opening
        // prompt. `isUserAuthoredMessage` asks the question directly ("at least one part that is
        // neither .ignored nor .synthetic"), so a callback is still excluded, by the property that
        // makes it host machinery rather than by naming its producer.
        //
        // CONSEQUENCE, accepted rather than incidental: for a session whose first user message is
        // such a host message, System moves — the subtraction now runs against the first message a
        // human actually wrote. That is a corrected figure, not a changed one; the old endpoint was
        // simply the wrong message. `isHiddenUser` still governs the User tier above, which does
        // NOT move: host-synthetic bytes stay counted there because the model pays for them.
        if (isUserAuthoredMessage(msg) && !foundFirstUser) {
            foundFirstUser = true
        }
    }

    // CP-ctx-058 A4 — ONE decision for this whole report and every component estimate in it.
    //
    // Resolved once, here, rather than per category: A4 requires that "one report and its
    // component estimates use that same decision", and these four counts plus the fixed tier's
    // endpoint ARE one report. A per-category resolution would also make the System/User/Tools
    // split internally incommensurable the moment the decision could differ between them.
    //
    // WITHHOLDING IS ALL-OR-NOTHING ACROSS THE LOCALLY-COUNTED CATEGORIES, and that is not
    // over-broad: they are summed against one another and against `total`, so a report mixing
    // three counted categories with one withheld would present a residual (`assistant`) computed
    // by subtracting an unknown — the exact fabrication D-8 removed from the fixed tier.
    const basis = resolveInformationalBasis(state)
    const firstUserTokens = countInformational(basis, firstUserText)
    const userTokens = countInformational(basis, userTextParts.join("\n"))
    const toolInputTokens = countInformational(basis, toolInputParts.join("\n"))
    const toolOutputTokens = countInformational(basis, toolOutputParts.join("\n"))
    // CP-ctx-065 §7.4 — the Notices row joins the same all-or-none guard: it is subtracted in the
    // Assistant residual, so a failed Notices count withholds every dependent total.
    const noticeTokens = noticesRow ? countInformational(basis, noticeTextParts.join("\n")) : 0
    if (
        basis.kind === "unavailable" ||
        firstUserTokens === undefined ||
        userTokens === undefined ||
        noticeTokens === undefined ||
        toolInputTokens === undefined ||
        toolOutputTokens === undefined
    ) {
        // §5.4's diagnostic row: withhold the amounts and every total depending on them, preserve
        // what was measured independently, and do NOT abort. `total`, `toolCount`, the managed
        // statistics and the omission count are already set and stay exactly as they are.
        breakdown.categoriesUnavailable =
            basis.kind === "unavailable" ? basis.cause : COUNTER_CAUSES.countFailed
        return breakdown
    }
    breakdown.user = userTokens
    breakdown.notices = noticesRow ? noticeTokens : null

    // CP-ctx-047 D-8 - the fixed tier, derived through the SHARED path. Two corrections, both
    // required by 2.6:
    //
    //  (1) The sum is the FULL input side: `input + cache.read + cache.write`. The shipped form
    //      omitted `cache.write`, so on a first request whose prefix is cache-written it dropped
    //      most of the tier and then clamped what was left toward zero.
    //  (2) `Math.max(0, ...)` is gone. A derivation that cannot be made now carries its CAUSE
    //      instead of `0` - which was a fabricated quantity presented as knowledge, and
    //      indistinguishable from a genuinely empty tier.
    //
    // CONSEQUENCE, intended rather than a regression: `assistant` is the RESIDUAL, so a `system`
    // that grows by the recovered `cache.write` shrinks `assistant` by exactly that much. The
    // corpus and `total` are untouched; only the System/Assistant split moves, and it moves toward
    // the truth - those bytes were always system-tier, merely misattributed to the residual.
    // CP-ctx-058 L4 fix 2 — OWNERSHIP OF THE FIRST READING. `firstAssistant.tokens` is the
    // PROVIDER's measurement for whatever model served that request. Subtracting locally counted
    // opening text from it is meaningful only when today's basis is that model's counter; a
    // session that began on Opus and now runs a GPT route has a valid basis, a valid reading, and
    // a meaningless difference between them. CP Rev 6 A4: "a first reading from another model is
    // not converted merely by subtracting text with today's counter."
    //
    // Independently valid current categories above are PRESERVED — only the tier that depends on
    // the subtraction is withheld, and `splitUnavailable` carries the reason.
    // CP-ctx-058 L4 fixes 2 (R2) — consume the ownership VALUE, never coerce it. This read
    // `!firstReadingSharesBasis(...)`, which became `!<non-empty string>` — always `false` — the
    // moment the return type gained a third state, hanging this gate permanently open. Legal
    // TypeScript, invisible to typecheck; found by reading the call sites.
    const ownership =
        firstAssistant === undefined
            ? "shares"
            : firstReadingSharesBasis(state, firstAssistant, basis)
    const endpointOwnershipCause =
        ownership === "mismatch"
            ? FIXED_TIER_CAUSES.endpointBasisMismatch
            : ownership === "unknown"
              ? FIXED_TIER_CAUSES.endpointIdentityUnknown
              : null
    // CP-ctx-065 §7.4 — subtract every stored notice created before the first-reading response, as
    // the topology map does, read from the STORED array so a compressed notice is still found.
    // Counted on this report's own Notices basis (joined, as User and Notices are), so the
    // subtraction removes what the Notices row adds.
    const firstReadingNotices =
        endpointOwnershipCause !== null
            ? null
            : firstReadingNoticeTexts(stored, firstAssistant?.id ?? null)
    const firstReadingNoticeTokens =
        firstReadingNotices === null || firstReadingNotices.length === 0
            ? 0
            : countInformational(basis, firstReadingNotices.join("\n"))
    const fixedTier = deriveFixedTier({
        firstReadingInputSide: firstAssistant ? inputSideTotal(firstAssistant.tokens) : null,
        // A count of `""` is 0, which is a real count of an empty opening prompt. Only the
        // absence of a first user message is a missing endpoint, so ask the flag, not the count.
        firstUserTokens: foundFirstUser ? firstUserTokens : null,
        // `endpointUncountable` is reachable here ONLY through the first-reading notices: a failed
        // count of the opening text withholds EVERY locally counted category at the guard above,
        // because they are summed against one another and against `total`, whereas the notice
        // subset is counted separately and can fail where the Notices row did not. Then the tier
        // is unavailable rather than a plausible wrong number (CP-ctx-065 §7.4).
        endpointUnusable:
            endpointOwnershipCause ??
            (firstReadingNoticeTokens === undefined ? FIXED_TIER_CAUSES.endpointUncountable : null),
        firstReadingNoticeTokens: firstReadingNoticeTokens ?? 0,
    })
    breakdown.system = fixedTier.kind === "available" ? fixedTier.tokens : 0
    breakdown.splitUnavailable = fixedTier.kind === "unavailable" ? fixedTier.cause : null

    breakdown.tools = toolInputTokens + toolOutputTokens
    // The residual is meaningful only when every term it subtracts is known. With the tier
    // unavailable it would silently ABSORB the whole unknown system mass - the same fabrication
    // the clamp used to commit, one column over - so it is disclosed with it, not beside it.
    // CP-ctx-065 §7.4 — the residual subtracts Notices as well (0 when the row does not render).
    breakdown.assistant = Math.max(
        0,
        breakdown.total -
            breakdown.system -
            breakdown.user -
            (breakdown.notices ?? 0) -
            breakdown.tools,
    )

    return breakdown
}

function createBar(value: number, maxValue: number, width: number, char: string = "█"): string {
    if (maxValue === 0) return ""
    const filled = Math.round((value / maxValue) * width)
    const bar = char.repeat(Math.max(0, filled))
    return bar
}

function formatContextMessage(breakdown: TokenBreakdown, config: PluginConfig): string {
    const lines: string[] = []
    const barWidth = 30

    // CP-040 §4.8 bullet 7 — THIS SUBTRACTION IS WHY THE SET BEHIND `managedToolCount` MUST HOLD
    // TOOL CALL IDS ONLY. `toolCount` counts distinct tool-part callIDs; `managedToolCount` is
    // `activeManagedCallIds(active).size` — CP-ctx-054's survival-filtered successor to the
    // retired flat `manage.toolIds.size` this comment used to name.
    // The two are only commensurable while every member of that set is a callID the loop above
    // could have counted. Put a `msgNNNN`, a raw MessageID or a PartID in there and the
    // subtrahend grows against a minuend that cannot — the displayed count silently goes
    // NEGATIVE. It is a real hazard for the Tier-B lanes, which add a body-level managed target
    // whose natural-looking home is this set; DR-8's remedy is to keep them out, NOT to clamp
    // here, because clamping would hide the miscount rather than prevent it.
    const toolsInContext = breakdown.toolCount - breakdown.managedToolCount
    const toolsLabel = `Tools (${toolsInContext})`

    // CP-ctx-065 §7.4 — the Notices row, after User, only when its render condition holds; without
    // it the category list, and therefore the whole report, is exactly as before.
    const categories: ReadonlyArray<{ label: string; value: number; char: string }> = [
        { label: "System", value: breakdown.system, char: "█" },
        { label: "User", value: breakdown.user, char: "▓" },
        ...(breakdown.notices !== null
            ? [{ label: "Notices", value: breakdown.notices, char: "▞" }]
            : []),
        { label: "Assistant", value: breakdown.assistant, char: "▒" },
        { label: toolsLabel, value: breakdown.tools, char: "░" },
    ]

    const maxLabelLen = Math.max(...categories.map((c) => c.label.length))

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                  ICM Context Analysis                     │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Session Context Breakdown:")
    lines.push("─".repeat(60))
    lines.push("")

    for (const cat of categories) {
        // CP-ctx-047 D-8 - the fixed tier could not be derived, so neither the System row nor the
        // Assistant residual is knowledge. Disclose the cause rather than draw a bar for a number
        // nothing measured. User, Tools and the total are measured independently and still render.
        // CP-ctx-058 A4 — the informational BASIS was unavailable, or a category count failed, so
        // NONE of the four locally-counted rows is knowledge. Checked first and covering every
        // category, because this is the wider disqualification: a missing counter invalidates the
        // measured rows too, which the fixed-tier cause below deliberately leaves standing.
        // `total` and the summary lines still render — they are provider- and counter-derived,
        // never locally tokenized. SAME TEMPLATE as D-8's row, not a second vocabulary.
        if (breakdown.categoriesUnavailable !== null) {
            const label = `${cat.label.padEnd(maxLabelLen)} ${"n/a".padStart(5)}  `
            lines.push(`${label}unavailable (${breakdown.categoriesUnavailable})`)
            continue
        }
        if (
            breakdown.splitUnavailable !== null &&
            (cat.label === "System" || cat.label === "Assistant")
        ) {
            const label = `${cat.label.padEnd(maxLabelLen)} ${"n/a".padStart(5)}  `
            lines.push(`${label}unavailable (${breakdown.splitUnavailable})`)
            continue
        }
        const bar = createBar(cat.value, breakdown.total, barWidth, cat.char)
        const percentage =
            breakdown.total > 0 ? ((cat.value / breakdown.total) * 100).toFixed(1) : "0.0"
        const labelWithPct = `${cat.label.padEnd(maxLabelLen)} ${percentage.padStart(5)}% `
        const valueStr = formatTokenCount(cat.value).padStart(13)
        lines.push(`${labelWithPct}│${bar.padEnd(barWidth)}│${valueStr}`)
    }

    lines.push("")
    lines.push("─".repeat(60))
    lines.push("")

    lines.push("Summary:")
    lines.push(
        `  Messages omitted now: ${breakdown.messagesOmittedNow === null ? "unavailable" : breakdown.messagesOmittedNow}`,
    )

    if (breakdown.managedTokens > 0) {
        const withoutManagement = breakdown.total + breakdown.managedTokens
        const managed = []
        if (breakdown.managedToolCount > 0) managed.push(`${breakdown.managedToolCount} tools`)
        // CP-040 §4.8 bullet 6 — regions are named beside tools because both are output targets,
        // and BEFORE messages, which are the message-scale class.
        //
        // THIS ALSO CLOSES A RENDER DEFECT, not merely an omission. `manageTokenCounter` is
        // credited per applied candidate without regard to occurrence class, so a region prune
        // moves `totalManageTokens` while adding nothing to the tool or message omission counts.
        // A region-only session therefore entered this branch with an EMPTY
        // `managed` array and rendered `Managed:          (~5.2K)` — a figure attributed to
        // nothing at all. Naming the class is what makes the tokens accountable.
        if (breakdown.managedRegionCount > 0)
            managed.push(`${breakdown.managedRegionCount} regions`)
        lines.push(
            `  Managed:         ${managed.join(", ")} (~${formatTokenCount(breakdown.managedTokens)})`,
        )
        lines.push(`  Current context: ~${formatTokenCount(breakdown.total)}`)
        lines.push(`  Without ICM:     ~${formatTokenCount(withoutManagement)}`)
    } else {
        lines.push(`  Current context: ~${formatTokenCount(breakdown.total)}`)
    }

    lines.push("")

    const protection = deriveEffectiveProtection(config)
    lines.push("Protection (effective):")
    lines.push(
        `  extract-distill / prune:   ${formatEffectiveProtectionList(protection.settingsProtectedTools)}   (tools.settings.protectedTools)`,
    )
    lines.push(
        `  compress anchors:          ${formatEffectiveProtectionList(protection.compressProtectedTools)}   (tools.compress.protectedTools)`,
    )
    lines.push(
        `  /icm sweep:                ${formatEffectiveProtectionList(protection.commandsProtectedTools)}   (commands.protectedTools)`,
    )
    lines.push(
        `  user-authored messages:    ${protection.protectedUserMessages ? "protected" : "not protected"}   (protectedUserMessages: ${protection.protectedUserMessages})`,
    )
    lines.push(
        `  compressed blocks:         ${protection.protectedCompressedBlocks ? "protected" : "not protected"}   (protectedCompressedBlocks: ${protection.protectedCompressedBlocks})`,
    )
    lines.push(
        `  distilled outputs:         ${protection.protectedDistilledOutputs ? "protected" : "not protected"}   (protectedDistilledOutputs: ${protection.protectedDistilledOutputs})`,
    )
    lines.push(
        `  file patterns:             ${protection.protectedFilePatterns.length} — ${formatEffectiveProtectionList(protection.protectedFilePatterns)}   (protectedFilePatterns)`,
    )
    lines.push(`  step hold:                 ${protection.stepHoldDisplay}`)
    lines.push(
        `  promotion:                 ${protection.promotionEnabled ? "enabled" : "disabled"}   (contextAwareness.promotion.enabled)`,
    )
    lines.push("")

    return lines.join("\n")
}

export async function handleContextCommand(ctx: ContextCommandContext): Promise<void> {
    const { client, state, config, logger, sessionId, messages } = ctx

    const breakdown = analyzeTokens(state, messages, { noticeDelivery: ctx.noticeDelivery,
        appliedCallPlaceholders: ctx.config.tools?.settings?.appliedCallPlaceholders,
        overflowCounter: resolveStepOverflowCounter(state, config, messages) })

    const message = formatContextMessage(breakdown, config)

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger, "ICM · Context analysis")
}

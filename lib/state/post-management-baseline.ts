import type { SessionState, WithParts, PostManagementBaseline } from "./types"
import { markPersistPending } from "./persistence"
import { getDisplayCeiling, isMessageOutsideModelView } from "../shared-utils"
import { isVisibleHostUserMessage, findMessageIndex } from "../messages/utils"
import { collectMessageContents, type OverflowTokenCounter } from "../token-utils"
import { tryCountBatch } from "../messages/overflow-currency"
import { setContextCount } from "./context-count"
// CP-ctx-058 L6b — `unwrapCounter` dropped from this import. Its use here was the second growth
// walk's twin comparison ("is the selected counter the same OBJECT as the Claude-2 twin?"), which
// retired with §5.5 row 4; the import outlived the call site and was dead.
import { activeOrdinaryCounter, countBody } from "./ordinary-accounting"
import type { OrdinaryBodyCounter } from "../accounting/ordinary-body-counter"
import { replayedReasoningTokens, selectReplayedRequestModel } from "../messages/replayed-reasoning"
import { anchorPartSide } from "./utils"
import {
    GUARDED_STRUCTURE_REVISION,
    type RemovalAdjustment,
    type RemovalGuardHold,
} from "../accounting/removal-guard"
import { anchorInputCoverage, extractOverflowPresentedToolContent } from "../messages/overflow-protection"
import type { CanonicalToolPart } from "./types"
import { buildManagementActiveView } from "../messages/target-classification"

/**
 * Sticky post-management baseline accounting (CP-ICM-sticky-baseline-accounting).
 *
 * After a management op (prune / compress / extract-distill / sweep) writes its post-op
 * token estimate, that estimate is authoritative for only one step before
 * updateContextUsage() reverts to the backward tokenized-assistant scan (`output > 0 ||
 * reasoning > 0`). If the post-op step is
 * aborted (zero-token), the scan skips it and resurfaces the PRE-management assistant
 * message's stale-high count → ICM mis-reads itself as near-full, fails to close the
 * management phase (PATH A), pollutes the accumulation counter, and over-manages.
 *
 * The fix is PROVENANCE-based, not value-based: arming records the management-step
 * assistant message as an ANCHOR (id + time.created — NEVER its tokens). A scan reading
 * sourced from the anchor message or anything older is provably stale → HOLD the estimate;
 * a reading strictly after the anchor is genuine → RELEASE and adopt it (higher OR lower —
 * R1). While holding, the reported count is `baselineCount + post-anchor growth`; at a
 * turn boundary a still-active hold is reconciled by folding that growth into the baseline
 * (R2) so the held number is always current.
 *
 * This module mirrors phase-transitions.ts: the decision core (resolvePostManagementUsage)
 * is a PURE function over scalars — no state mutation, no message/getDisplayCeiling access —
 * so updateContextUsage owns the denominator invariant (displayPct ÷ getDisplayCeiling,
 * thresholdPct ÷ usableCapacity) exactly as it does on a clean step.
 */

/** Per-counted-message structural overhead (role marker + content-block framing the
 *  Anthropic API adds around each message). Deliberately lightweight: growth is a
 *  REPORT-ONLY term, bounded by R2 turn-end reconciliation, and is dominated by message
 *  content — the envelope overhead is second-order. */
const PER_MESSAGE_OVERHEAD = 4

/**
 * Find the most recent assistant message regardless of token state. Unlike the
 * updateContextUsage backward scan (which requires output or reasoning tokens), arming MUST select
 * the management-step assistant even though its tokens are still the zero placeholder at
 * tool-execution time (finish-step has not fired). Returns null when there is no assistant
 * message (pathological — degradation rung 4).
 */
export function findLastAssistantMessage(messages: WithParts[]): WithParts | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].info.role === "assistant") {
            return messages[i]
        }
    }
    return null
}

/**
 * Max time.created among real (live) messages — excludes ICM's OWN injected messages and
 * ignored ones (whose created is ~Date.now() and would wrongly advance the anchor past real
 * content). Used by R2 reconciliation to advance anchorCreatedAt to "now" so all current
 * real content stays rejected by the discriminator after a roll-forward.
 *
 * CP-040 §4.1 — the test now matches the REASON. The rationale above is about ICM's own
 * messages: `createSyntheticUserMessage` stamps `created: Date.now()`, so counting them would
 * advance the anchor past genuine content. That argument never applied to a HOST all-synthetic
 * message — an async Task callback carries a real host-assigned timestamp reflecting when real
 * content arrived — yet the old `allSynthetic` proxy excluded it anyway, holding the anchor
 * behind content that had genuinely landed. Ownership is now asked directly.
 */
export function maxRealMessageCreatedAt(messages: WithParts[]): number {
    let max = 0
    for (const msg of messages) {
        if (msg.info.role === "user" && !isVisibleHostUserMessage(msg)) continue
        if (msg.info.time.created > max) max = msg.info.time.created
    }
    return max
}

/**
 * MED-2 consume (CP §2.6): validate a restored baseline against the live message array on the
 * first transform after a resume. restoreFromPersistence rehydrates the baseline without a
 * message array, so the anchor-presence check is deferred to here. If the anchor message is
 * absent (only OLDER survivors remain — the discriminator's normal post-anchor auto-release
 * cannot fire), the stale baseline is cleared. Always clears the one-shot validation flag.
 * Returns true iff a baseline was cleared (for the caller's debug log).
 */
export function validateRestoredBaseline(state: SessionState, messages: WithParts[]): boolean {
    const pmb = state.contextAwareness.postManagementBaseline
    let cleared = false
    if (pmb && pmb.active && findMessageIndex(messages, pmb.anchorMessageId) === -1) {
        state.contextAwareness.postManagementBaseline = null
        // CP-ICM-reasoning-token-overflow-accounting (M3): clear the paired carry so it does not
        // orphan against the nulled baseline, and mark persist-pending so the flush writes the
        // nulled baseline + zeroed carry to disk — else a subsequent resume re-rehydrates the stale
        // on-disk baseline (this anchor-absent path did not previously flush).
        state.contextAwareness.overflowReasoningCarry = 0
        markPersistPending(state, "baseline-restore-invalidated")
        cleared = true
    }
    state.postManagementBaselineNeedsValidation = false
    return cleared
}

/**
 * Arm the post-management baseline (§2.1). Called by each management op at its post-op
 * writeback site (prune / compress / extract-distill / sweep) where `messages` is in scope.
 *
 * Always writes the immediate post-op estimate to lastTokenCount/lastUsagePct — preserving
 * the 2026-02-15 turn-lag compensation (the first post-op step surfaces the corrected
 * count). Then captures the anchor from the LATEST assistant message — its id +
 * time.created ONLY, NEVER its tokens (which are the pre-reduction count / zero placeholder).
 *
 * Degradation rung 4 (§2.9): if there is no latest assistant message, the baseline is NOT
 * created, but the estimate writeback still stands so the no-anchor path keeps the one-shot
 * compensation. Explicit count provenance, not tool presence, labels that figure as derived.
 */
export function armPostManagementBaseline(
    state: SessionState,
    messages: WithParts[],
    approxNewTokens: number,
    approxNewPct: number,
    removalGuard?: RemovalAdjustment,
): void {
    const anchor = findLastAssistantMessage(messages)
    const priorGuard = state.contextAwareness.postManagementBaseline?.removalGuard
    const guard: RemovalGuardHold | null =
        priorGuard || removalGuard?.withheldCredit
            ? {
                  structureRevision: GUARDED_STRUCTURE_REVISION,
                  degraded: !!priorGuard?.degraded || !!removalGuard?.degraded,
              }
            : null
    // CP-ctx-058 L6b — THE `legacyNewTokens` PARAMETER AND ITS GUARD ARE GONE, WITH THE `source`
    // parameter that only ever labelled the twin's witness. The guard demanded "an independent
    // legacy-path count" from any caller whose selected counter was not the Claude-2 object; with
    // the twin retired there is no second count for a caller to supply, and `setContextCount`'s
    // REQUIRED basis disposition below is the sole-writer invariant that replaces it (§5.5 row 2,
    // EP-E) — a compiler-enforced demand for a resolvable basis rather than a runtime demand for a
    // legacy witness.
    //
    // Preserve the immediate post-op estimate (turn-lag compensation) regardless of anchor.
    setContextCount(state, {
        count: approxNewTokens,
        usagePct: approxNewPct,
        provenance: "derived",
        // CP-ctx-058 §5.3 step 6 — "...until an independently valid reading OR BASELINE replaces
        // the value." Arming a post-management baseline is that second clause, so the carried
        // provenance ends here: this estimate is freshly produced by management arithmetic in the
        // active epoch, and letting it inherit a previous overflow projection's origin — or a
        // degradation the new count never suffered — would keep a stale label alive indefinitely.
        //
        // Stated EXPLICITLY rather than inferred from the `baseline` disposition above, which would
        // be a proxy for the reason: the anchorless rung passes `{ kind: "clear" }` and still
        // genuinely replaces the value, so a proxy would answer "carry" on exactly the path whose
        // own comment explains it is replacing a stale prior baseline.
        basis: {
            kind: "establish",
            removalGuard: guard,
        },
    })

    if (anchor === null) {
        // Rung 4: no anchor to discriminate against — do not create a new baseline. But clear any
        // PRE-EXISTING one: its anchor/count predate this management op, so leaving it active would
        // let a stale prior baseline survive the new op. (Near-unreachable — tool ops run inside an
        // assistant message — but makes §2.9 rung-4 unambiguously correct.)
        state.contextAwareness.postManagementBaseline = null
        // S1 (CP-ICM-reasoning-token-overflow-accounting M3): every baseline-null path clears the
        // paired carry, so the invariant is universally true. Runtime impact is nil here (the carry
        // is already 0 on this near-unreachable path), but it forecloses a future orphan.
        state.contextAwareness.overflowReasoningCarry = 0
        return
    }

    const baselineCount = removalGuard?.baselineCount ?? approxNewTokens
    const ceiling = getDisplayCeiling(state)
    state.contextAwareness.postManagementBaseline = {
        active: true,
        baselineCount,
        baselineUsagePct:
            removalGuard?.baselineCount !== undefined && ceiling > 0
                ? Math.round((baselineCount / ceiling) * 100)
                : approxNewPct,
        anchorMessageId: anchor.info.id,
        anchorCreatedAt: anchor.info.time.created,
        // CP-ICM-reasoning-token-overflow-accounting (§2.3 Arm): capture R_prev — the reasoning
        // absent from this baseline's SOURCE reading — from the live carry. It travels WITH the
        // baseline so a HOLD can restore R_prev (the sticky-baseline growth math cannot). A repeat
        // management before RELEASE copies the already-accumulated carry, so reasoning can't fall out.
        overflowReasoningCarry: removalGuard?.baselineReasoningCarry ?? state.contextAwareness.overflowReasoningCarry,
        ...(guard ? { removalGuard: guard } : {}),
    }
    markPersistPending(state, "post-management-baseline")
}

/**
 * Sum the estimated content tokens of messages created STRICTLY AFTER the anchor (§2.3).
 * Post-anchor content is un-managed by construction (any management re-arms the baseline with a
 * fresh anchor), so summing it raw is correct even though updateContextUsage runs before
 * applyManagement() in the transform. Excludes ICM synthetic / ignored user messages and compacted
 * messages. Growth is RANGE-derived (strictly-post-anchor content summed directly), deliberately
 * independent of any backward tokenized-assistant scan.
 */
export function estimatePostAnchorGrowth(
    state: SessionState,
    messages: WithParts[],
    baseline: PostManagementBaseline,
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter: OrdinaryBodyCounter | OverflowTokenCounter = activeOrdinaryCounter(state),
    includeAnchorFinalTools = false,
    anchorIndex?: number,
    /** CP-ctx-094 C-1: how much of the anchor reading's visible output the caller's debited base still holds
     * (`outputInBase`); 0 declines the omission. Absent, the anchor message's own `tokens.output`, for a caller whose
     * base is that row's undebited reading. */
    anchorOutputInBase?: number,
): number {
    const contents: string[] = []
    const countTexts = (texts: string[]) =>
        "kind" in counter ? tryCountBatch(counter, texts) : { ok: true as const, value: countBody(counter, texts) }
    let uncoveredAnchorInput = 0
    let messageCount = 0
    let reasoningTokens = 0
    const requestModel = selectReplayedRequestModel(messages, state.requestContext?.servingModel)
    const unwithheldActive =
        state.overflowWithheldCallIds.size > 0
            ? buildManagementActiveView(state, messages, state.overflowWithheldCallIds, new Set())
            : undefined
    for (const [index, msg] of messages.entries()) {
        const atAnchor = msg.info.id === baseline.anchorMessageId
        // strictly after the anchor
        if (
            (atAnchor && !includeAnchorFinalTools) ||
            (!atAnchor && (anchorIndex !== undefined && anchorIndex >= 0 ? index <= anchorIndex : msg.info.time.created <= baseline.anchorCreatedAt))
        ) {
            continue
        }
        // compacted (pre-compaction boundary or already removed) — not live content
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
            continue
        }
        // ICM's own injected user messages (status / directives / compress summaries) are never
        // counted as growth — they are byte-unstable ephemeral overhead, not content.
        //
        // CP-040 §4.1 — again the test now matches the reason. "All-synthetic" was the proxy for
        // "ICM's own"; a host async callback is all-synthetic and yet is durable host content
        // that genuinely grows the request, so excluding it UNDERSTATED growth and left the
        // sticky baseline reporting less occupancy than the request actually carried.
        if (msg.info.role === "user" && !isVisibleHostUserMessage(msg)) {
            continue
        }
        if (!atAnchor) reasoningTokens += replayedReasoningTokens(msg, requestModel, "addition")
        // CP-040 §4.1 — container visibility does not authorize counting every part.
        // `collectMessageContents` deliberately applies no message- or part-level filter ("which
        // messages are in scope is the caller's question", `token-utils.ts`), so the ignore check
        // belongs here. It matters now in a way it did not before: admitting all-synthetic host
        // messages brings their individually-ignored parts into scope for the first time.
        // Filtered by shallow clone rather than inside the shared collector, whose other callers
        // ask a different question.
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        // CP-ctx-094 C-1: as in the projection's growth walk, the reading step's call input leaves only as far as the
        // reading's output holds it (`anchorInputCoverage`); the rest is charged back below.
        const coverage = atAnchor
            ? anchorInputCoverage(msg, countTexts, anchorOutputInBase ?? (msg.info as any).tokens?.output)
            : null
        uncoveredAnchorInput += coverage?.uncovered ?? 0
        // The guard's basis differs from a held baseline's: final-step tool results on the
        // provider-reading message are still unmeasured growth. Whole-message reasoning
        // removal remains on the incumbent message-granular basis, not this tool-part split.
        const visible = parts.filter(
            (part) =>
                (!("ignored" in part) || !part.ignored) &&
                (!atAnchor || (part.type === "tool" && anchorPartSide(msg, part) !== "pre")),
        )
        if (!atAnchor || visible.length > 0) messageCount++
        for (const part of visible) {
            if (part.type === "tool") {
                // Raw storage still holds a withheld body; growth must price the notice
                // actually presented, including the retained input, just as removals do.
                // CP-ctx-094 C-1: in the reading's own step only the result is new; the reading counted the
                // call's input as the output it generated. As in the projection's growth walk, only where the
                // step evidence places the part there ("post") and the reading's output holds the input.
                contents.push(
                    ...extractOverflowPresentedToolContent(
                        state,
                        part as CanonicalToolPart,
                        unwithheldActive?.get(part.callID),
                        { input: !(atAnchor && coverage?.covered && anchorPartSide(msg, part) === "post") },
                    ),
                )
            } else {
                contents.push(...collectMessageContents({ ...msg, parts: [part] } as WithParts))
            }
        }
    }
    const counted = countTexts(contents)
    if (!counted.ok) throw new Error("ICM application growth counter is unavailable")
    return counted.value + messageCount * PER_MESSAGE_OVERHEAD + reasoningTokens + uncoveredAnchorInput
}

/** Input to the pure post-management decision (§2.2–§2.4). All scalars — no message
 *  objects, no state, no getDisplayCeiling. */
export interface ResolvePostManagementInput {
    /** The active baseline (caller guarantees postManagementBaseline.active === true). */
    baseline: PostManagementBaseline
    /** id of the backward-scan-selected assistant message, or null if the scan found no
     *  assistant with output or reasoning tokens (also treated as HOLD — nothing genuine to adopt). */
    scanMsgId: string | null
    /** time.created of the scan-selected message (null iff scanMsgId is null). */
    scanMsgCreatedAt: number | null
    /** The raw count summed from the scan-selected message (null iff scanMsgId is null). */
    rawReading: number | null
    /** estimatePostAnchorGrowth result — post-anchor content tokens (report-only term). */
    growth: number
    /** Turn-end boundary signal (hooks isNewTurn) — drives R2 reconciliation. */
    isNewTurn: boolean
    /** Max time.created among real (live) messages — the advanced anchorCreatedAt on an R2
     *  roll-forward (so everything up to now stays rejected). */
    maxRealMessageCreatedAt: number
}

/** Result of the pure decision. The caller stores `newBaseline` into
 *  state.contextAwareness.postManagementBaseline and derives displayPct/thresholdPct from
 *  `effectiveCount` (honoring the clean-step denominator invariant). */
export interface ResolvePostManagementResult {
    /** The count the caller writes to lastTokenCount: rawReading on release, else
     *  baselineCount + growth. */
    effectiveCount: number
    /** true → adopt rawReading unconditionally (R1) and clear the baseline. */
    released: boolean
    /** true → R2 turn-end roll-forward happened; still holding from the reconciled baseline. */
    reconciled: boolean
    /** true → provenance HOLD (stale reading suppressed). */
    held: boolean
    /** The baseline to store: null on release, the rolled-forward baseline on reconcile, the
     *  unchanged baseline while simply holding. */
    newBaseline: PostManagementBaseline | null
}

/**
 * Is the scan-selected message at-or-before the anchor (provably stale)?
 * createdAt-primary hybrid (§2.2 / DD-1): time.created is the PRIMARY recency comparison;
 * the message id is only a same-millisecond tie-breaker (Identifier.ascending is
 * process-local and the prompt API accepts caller-supplied ids, so id order alone is not a
 * safe recency proxy). A null scan (no genuine reading) counts as stale → HOLD.
 */
export function isAtOrBeforeAnchor(
    scanMsgId: string | null,
    scanMsgCreatedAt: number | null,
    anchorMessageId: string,
    anchorCreatedAt: number,
): boolean {
    if (scanMsgId === null || scanMsgCreatedAt === null) {
        return true
    }
    if (scanMsgId === anchorMessageId) {
        return true
    }
    if (scanMsgCreatedAt < anchorCreatedAt) {
        return true
    }
    if (scanMsgCreatedAt === anchorCreatedAt && scanMsgId <= anchorMessageId) {
        return true
    }
    return false
}

/**
 * Pure post-management usage decision (§2.2 HOLD/RELEASE + §2.3 effective count + §2.4 R2).
 * No state mutation, no message/getDisplayCeiling access — the caller applies the result.
 *
 * Precondition: input.baseline.active === true (caller guards).
 *
 * Caller contract: on RELEASE, adopt effectiveCount (= rawReading) as a clean count and run
 * the accumulation-anchor block; on HOLD/RECONCILE, store newBaseline and SKIP that block
 * (effectiveCount is an estimate, not a clean API total — §2.3). On RECONCILE the caller
 * should also refresh newBaseline.baselineUsagePct from the displayPct it recomputes from
 * effectiveCount (the pure function cannot access getDisplayCeiling).
 */
export function resolvePostManagementUsage(
    input: ResolvePostManagementInput,
): ResolvePostManagementResult {
    const { baseline, scanMsgId, scanMsgCreatedAt, rawReading, growth, isNewTurn } = input

    const stale = isAtOrBeforeAnchor(
        scanMsgId,
        scanMsgCreatedAt,
        baseline.anchorMessageId,
        baseline.anchorCreatedAt,
    )

    // RELEASE (R1): a genuine strictly-post-anchor reading is adopted unconditionally —
    // higher OR lower than the baseline — so a weak / failed / under-performing op is never
    // masked behind a rosy estimate. (rawReading is non-null whenever !stale, since a
    // non-null scanMsgId is paired with its count; the extra guard is defensive.)
    if (!stale && rawReading !== null) {
        return {
            effectiveCount: rawReading,
            released: true,
            reconciled: false,
            held: false,
            newBaseline: null,
        }
    }

    // HOLD: report baselineCount + post-anchor growth; never overwrite upward with stale.
    const effectiveCount = baseline.baselineCount + growth

    if (isNewTurn) {
        // R2: still holding at a turn boundary with no fresh reading → fold the computed
        // growth into the baseline and advance the anchor so the held number stays current
        // (never raw-released to a possibly-stale scan). anchorMessageId is retained so the
        // still-resurfacing management message keeps being id-rejected.
        const newBaseline: PostManagementBaseline = {
            ...baseline,
            baselineCount: effectiveCount,
            anchorCreatedAt: input.maxRealMessageCreatedAt,
        }
        return {
            effectiveCount,
            released: false,
            reconciled: true,
            held: true,
            newBaseline,
        }
    }

    return {
        effectiveCount,
        released: false,
        reconciled: false,
        held: true,
        newBaseline: baseline,
    }
}

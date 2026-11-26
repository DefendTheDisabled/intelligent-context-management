import type { AppliedEffectsRecord, SessionState, WithParts } from "../state/types"
import type { PreparedQueueApplication } from "../state/staged-queue"
import {
    resolveAppliedCandidate,
    isBlockPrune,
    isRegionPrune,
    isRegionExtractDistill,
} from "../state/staged-queue"
import type { BoundCommit } from "../state/bind"
import { anchorPartSide } from "../state/utils"
import { findLastTokenizedAssistantIndex, outputInBase } from "../messages/overflow-protection"
import { estimatePostAnchorGrowth, isAtOrBeforeAnchor } from "../state/post-management-baseline"
import { activeOrdinaryCounter } from "../state/ordinary-accounting"
import { inputSideTotal } from "../token-utils"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import { getDisplayCeiling } from "../shared-utils"
import {
    guardRemovalApplication,
    emptyRemoval,
    addRemoval,
    type RemovalComponents,
    type RemovalScope,
    type ScopedRemovalAccounting,
} from "../accounting/removal-guard"
import { omitsReasoningCredit, resolveRemovalRoute } from "../messages/reasoning-credit"

/** Attach typed effects to the application while preserving every nominal local figure.
 * Source-message attribution replaces the old whole-intent boolean for straddling compresses.
 * Individual batches can differ at tokenizer seams: apportion each component's aggregate
 * across its contributing messages, so attribution never changes the staged total. */
export function queueRemovalAccounting(
    prepared: PreparedQueueApplication,
    effects: AppliedEffectsRecord,
    bound?: BoundCommit | null,
    basisAnchor?: { id: string; created: number; held: boolean },
): ScopedRemovalAccounting {
    let pre: RemovalScope = { removed: emptyRemoval(), added: 0 }
    let post: RemovalScope = { removed: emptyRemoval(), added: 0 }
    const messages = prepared.raw
    const ordered = messages.orderedMessageIds
    const anchorIndex = basisAnchor
        ? ordered.indexOf(basisAnchor.id)
        : findLastTokenizedAssistantIndex(
              ordered
                  .map((id) => messages.messagesById.get(id)! as unknown as WithParts)
                  .filter(Boolean),
          )
    const before = (id: string) => {
        const message = messages.messagesById.get(id)
        return basisAnchor?.held && message
            ? isAtOrBeforeAnchor(id, message.info.time.created, basisAnchor.id, basisAnchor.created)
            : anchorIndex >= 0 && ordered.indexOf(id) >= 0 && ordered.indexOf(id) <= anchorIndex
    }
    const beforeCall = (callId: string) => {
        const location = messages.toolsByCallId.get(callId)
        if (!location || !before(location.parentMessageId)) return false
        if (basisAnchor?.held) return true
        if (location.messageIndex !== anchorIndex) return true
        const message = messages.messagesById.get(location.parentMessageId)! as unknown as WithParts
        return anchorPartSide(message, message.parts[location.partIndex]!) === "pre"
    }
    const add = (isPre: boolean, removed: RemovalComponents, added: number) => {
        const previous = isPre ? pre : post
        const next = {
            removed: addRemoval(previous.removed, removed),
            added: previous.added + added,
        }
        if (isPre) pre = next
        else post = next
    }
    const opBySeq = new Map(prepared.effectiveOps.map((op) => [op.seq, op]))
    const removedParents = new Set(
        prepared.effectiveOps.flatMap((op) =>
            op.tool === "compress" ? op.manageableMessageIds : [],
        ),
    )
    const candidate =
        bound === undefined
            ? prepared.candidate
            : resolveAppliedCandidate(prepared, bound).candidate
    for (const row of candidate.perOpSummaries) {
        const op = opBySeq.get(row.seq)
        const contribution = prepared.candidate.contributionsBySeq.get(row.seq)
        if (!op || contribution?.fullySubsumed) continue
        const isPre = prepared.candidate.preAnchorBySeq.get(row.seq) ?? false
        if (op.tool !== "compress") {
            // Non-compress operations touch ordinary tool/region/block bodies, never thinking.
            if (isRegionPrune(op) || isRegionExtractDistill(op)) {
                for (const target of isRegionPrune(op) ? op.regions : [op.region]) {
                    if (!removedParents.has(target.parentMessageId))
                        add(
                            before(target.parentMessageId),
                            { ordinary: target.beforeTokens, reasoning: 0, framing: 0 },
                            target.afterTokens,
                        )
                }
                continue
            }
            if (isBlockPrune(op) && op.blocks.every((block) => block.tokens !== undefined)) {
                for (const block of op.blocks)
                    add(
                        before(block.anchorMessageId),
                        { ordinary: block.tokens!, reasoning: 0, framing: 0 },
                        0,
                    )
                continue
            }
            if (op.tool === "extract-distill" && "callID" in op) {
                add(
                    beforeCall(op.callID),
                    { ordinary: op.originalTokens, reasoning: 0, framing: 0 },
                    op.replacementTokens,
                )
                continue
            }
            if (op.tool === "prune" && "callIDs" in op && op.targetMasses) {
                for (const callId of contribution?.survivingCallIds ?? op.callIDs) {
                    const mass = op.targetMasses[callId]
                    if (mass)
                        add(
                            beforeCall(callId),
                            { ordinary: mass.ordinary, reasoning: 0, framing: mass.framing },
                            mass.added,
                        )
                }
                continue
            }
            const delta = contribution?.ordinary ?? row.plannedDelta
            const after = row.afterTokens
            const removed = Math.max(0, delta + after)
            add(
                isPre,
                { ordinary: removed, reasoning: 0, framing: 0 },
                Math.max(0, after - Math.min(0, delta + after)),
            )
            continue
        }
        if (op.liveRemoved === null) continue
        const components = bound?.ordinaryEffects.perIntent[String(op.seq)]?.removed ??
            op.removedComponents ?? { ordinary: op.liveRemoved, reasoning: 0, framing: 0 }
        const byMessage = op.removedByMessage
        if (byMessage && byMessage.size > 0) {
            const totals = [...byMessage.values()].reduce(addRemoval, emptyRemoval())
            let allocated = emptyRemoval()
            for (const [id, amount] of byMessage) {
                const part = { ordinary: 0, reasoning: 0, framing: 0 }
                for (const kind of ["ordinary", "reasoning", "framing"] as const) {
                    const target = Math.min(components[kind], totals[kind])
                    part[kind] =
                        totals[kind] === 0 ? 0 : Math.floor((target * amount[kind]) / totals[kind])
                }
                allocated = addRemoval(allocated, part)
                add(before(id), part, 0)
            }
            add(
                before(op.anchorMessageId),
                {
                    ordinary: components.ordinary - allocated.ordinary,
                    reasoning: components.reasoning - allocated.reasoning,
                    framing: components.framing - allocated.framing,
                },
                0,
            )
        } else add(isPre, components, 0)
        // Committed summary and closure use the actual application, never the staged placeholder.
        add(
            byMessage ? before(op.anchorMessageId) : isPre,
            emptyRemoval(),
            effects.perIntentSummaryAfter.get(row.seq) ?? op.newSummaryTokens,
        )
        const sibling = effects.perIntentSiblingDelta.get(row.seq) ?? 0
        add(
            isPre,
            { ordinary: Math.max(0, sibling), reasoning: 0, framing: 0 },
            Math.max(0, -sibling),
        )
    }
    return { pre, post }
}

/** Valued ONCE before either persist or install. Counter failure remains an ordinary refusal. */
export function guardQueueApplication(
    state: SessionState,
    prepared: PreparedQueueApplication,
    effects: AppliedEffectsRecord,
    messages: WithParts[],
    bound?: BoundCommit | null,
): AppliedEffectsRecord {
    // Compilation can exclude every target. That is a zero-op, not an application
    // needing a debit basis or a fresh baseline.
    if (prepared.effectiveOps.length === 0) return effects
    const held = state.contextAwareness.postManagementBaseline?.active
        ? state.contextAwareness.postManagementBaseline
        : null
    const anchorId = held?.anchorMessageId ?? state.acceptedReadingBinding?.reading.messageId
    const anchor = messages.find((message) => message.info.id === anchorId)
    if (!held && (!anchor || anchor.info.role !== "assistant")) {
        throw new Error(
            "The accepted ordinary reading is unavailable; the management queue was retained",
        )
    }
    const base =
        held?.baselineCount ??
        (anchor?.info.role === "assistant"
            ? inputSideTotal(anchor.info.tokens) + anchor.info.tokens.output
            : 0)
    const basisAnchor = {
        id: anchorId!,
        created: held?.anchorCreatedAt ?? anchor!.info.time.created,
        held: held !== null,
    }
    const accounting = queueRemovalAccounting(prepared, effects, bound, basisAnchor)
    const omitted = held
        ? deriveCurrentCompressionSnapshot(state, messages).view.omittedMessageIds
        : new Set<string>()
    // CP-ctx-094 C-1 (r3): the guard below debits this reading by the queue's pre-reading removal, so the reading
    // step's call inputs may leave the growth only as far as the output that debit can leave holds them. The largest
    // debit the guard can take (before any withholding) bounds it from the safe side.
    const preDebit = Math.max(0, accounting.pre.removed.ordinary + accounting.pre.removed.framing +
        accounting.pre.removed.reasoning - accounting.pre.added)
    const outputHeld = !held && anchor?.info.role === "assistant"
        ? outputInBase(anchor.info.tokens.output, base - preDebit)
        : undefined
    const growth = anchor
        ? estimatePostAnchorGrowth(
              state,
              messages,
              {
                  active: true,
                  baselineCount: base,
                  baselineUsagePct: 0,
                  anchorMessageId: basisAnchor.id,
                  anchorCreatedAt: basisAnchor.created,
                  overflowReasoningCarry: 0,
              },
              omitted,
              activeOrdinaryCounter(state),
              !held,
              undefined,
              outputHeld,
          )
        : 0
    // A HOLD's baselineCount is a reconstruction offset, not an independently
    // qualified pre-anchor budget. Managed callback tails can make it negative.
    // Test pre-anchor removal against the reconstructed held occupancy while
    // preserving the unclamped offset and the same tail in the count arithmetic.
    const preRemovalBasis = held ? base + growth : base
    // CP-ctx-084 C-3: no reasoning removal credit on Anthropic-family or unknown routes.
    const adjustment = guardRemovalApplication(base, growth, accounting, growth, preRemovalBasis, {
        creditReasoning: !omitsReasoningCredit(resolveRemovalRoute(state, messages)),
    })
    // The guard changes only contradictory occupancy; normal local before/after estimates
    // and their lifetime statistics retain the incumbent convention, as §7.2 requires.
    return { ...effects, removalAccounting: accounting, removalGuard: adjustment }
}

/** Prepare the same tail subtraction HOLD will add back, before persistence or live install. */
export function prepareApplicationBaseline(
    effects: AppliedEffectsRecord,
    projected: SessionState,
    messages: WithParts[],
    positionGrowth = false,
): AppliedEffectsRecord {
    const adjustment = effects.removalGuard
    const baseline = projected.contextAwareness.postManagementBaseline
    if (!adjustment || !baseline?.active) return effects
    const omitted = deriveCurrentCompressionSnapshot(projected, messages).view.omittedMessageIds
    const growth = estimatePostAnchorGrowth(
        projected,
        messages,
        baseline,
        omitted,
        activeOrdinaryCounter(projected),
        false,
        positionGrowth ? messages.findIndex((message) => message.info.id === baseline.anchorMessageId) : undefined,
    )
    const baselineCount = adjustment.count - growth
    baseline.baselineCount = baselineCount
    const ceiling = getDisplayCeiling(projected)
    baseline.baselineUsagePct = ceiling ? Math.round((baselineCount / ceiling) * 100) : 0
    return { ...effects, removalGuard: { ...adjustment, baselineCount } }
}

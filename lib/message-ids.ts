import type { RequestPresentationOperation, SessionState, WithParts } from "./state"
import { generateStableId, isVisibleHostUserMessage } from "./messages/utils"
import { applyRequestPresentation } from "./messages/request-presentation"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import {
    MESSAGE_REF_MIN_INDEX,
    formatMessageRef,
    parseCompoundRef,
    parseMessageRef,
} from "./ref-grammar"
import { findLatestCompletedCompaction } from "./state/compaction-timestamp"

const BLOCK_REF_REGEX = /^b([1-9]\d*)$/
const MESSAGE_ID_TAG_NAME = "icm-id"

/**
 * CP-040 §3.2.1 — the format primitives now live in `./ref-grammar`, a dependency-free module both
 * this file and `messages/utils.ts` import (the two could not share them before: this file imports
 * from `messages/utils.ts`, so the reverse edge would be a cycle). Re-exported here because
 * `message-ids.ts` is the established public surface for message-ref formatting.
 *
 * `MESSAGE_REF_MAX_INDEX` is GONE, not relocated. It was a hard fail-stop at 9999 — `msg0000`
 * through `msg9999` are 10,000 successful allocations and the 10,001st threw. The scheme now
 * widens on crossing instead, bounded by a safe-integer backstop rather than by a capacity ceiling.
 */
export { formatMessageRef, parseMessageRef }

export type ParsedBoundaryId =
    | {
          kind: "message"
          ref: string
          index: number
      }
    | {
          kind: "compressed-block"
          ref: string
          blockId: number
      }

export function formatBlockRef(blockId: number): string {
    if (!Number.isInteger(blockId) || blockId < 1) {
        throw new Error(`Invalid block ID: ${blockId}`)
    }
    return `b${blockId}`
}

export function parseBlockRef(ref: string): number | null {
    const normalized = ref.trim().toLowerCase()
    const match = normalized.match(BLOCK_REF_REGEX)
    if (!match) {
        return null
    }
    const id = Number.parseInt(match[1], 10)
    return Number.isInteger(id) ? id : null
}

export function parseBoundaryId(id: string): ParsedBoundaryId | null {
    const normalized = id.trim().toLowerCase()
    const messageIndex = parseMessageRef(normalized)
    if (messageIndex !== null) {
        return {
            kind: "message",
            ref: formatMessageRef(messageIndex),
            index: messageIndex,
        }
    }

    const blockId = parseBlockRef(normalized)
    if (blockId !== null) {
        return {
            kind: "compressed-block",
            ref: formatBlockRef(blockId),
            blockId,
        }
    }

    return null
}

export function formatMessageIdTag(ref: string): string {
    return `\n<${MESSAGE_ID_TAG_NAME}>${ref}</${MESSAGE_ID_TAG_NAME}>`
}

export function assignMessageRefs(state: SessionState, messages: WithParts[]): number {
    let assigned = 0

    for (const message of messages) {
        const rawMessageId = message.info.id
        if (typeof rawMessageId !== "string" || rawMessageId.length === 0) {
            continue
        }

        const existingRef = state.messageRefs.byRawId.get(rawMessageId)
        if (existingRef) {
            if (state.messageRefs.byRef.get(existingRef) !== rawMessageId) {
                state.messageRefs.byRef.set(existingRef, rawMessageId)
            }
            continue
        }

        const ref = allocateNextMessageRef(state)
        state.messageRefs.byRawId.set(rawMessageId, ref)
        state.messageRefs.byRef.set(ref, rawMessageId)
        assigned++
    }

    return assigned
}

/**
 * CP-ctx-065 §4.3 "Numbering" / P19 — the numbered messages a FULL stored history no longer holds.
 *
 * ICM numbers messages in the order it first meets them and, while it runs, never renumbers one.
 * That matches what a restarted ICM produces only while messages are only ADDED: `/undo` deletes
 * the newest messages, yet a running ICM kept their numbers and its next number, so messages
 * written after the undo were numbered higher than a restart numbers them — and the restart then
 * changed the `<icm-id>` text in front of every later response's thinking.
 *
 * The caller decides whether `history` is the full stored history; this function only compares.
 * A history narrowed by native compaction is NEVER evidence of deletion (see
 * `isFullStoredHistory`), and the empty result is the common case on every step.
 */
export function findDeletedNumberedMessages(
    state: SessionState,
    history: readonly WithParts[],
): string[] {
    if (state.messageRefs.byRawId.size === 0) return []
    // An EMPTY history is not evidence of deletion: `fetchSessionMessages` returns `[]` for an
    // unreadable response, and renumbering on that would release every number at once.
    if (history.length === 0) return []
    const present = new Set<string>()
    for (const message of history) {
        const id = message?.info?.id
        if (typeof id === "string" && id.length > 0) present.add(id)
    }
    const missing: string[] = []
    for (const rawId of state.messageRefs.byRawId.keys()) {
        if (!present.has(rawId)) missing.push(rawId)
    }
    return missing
}

/**
 * Is this array a FULL stored history in the sense P19 needs — one a restarted ICM would number
 * identically?
 *
 * A history holding a completed native compaction is narrowed by the host
 * (`message-v2.ts` `filterCompacted`), and ICM's numbering there is owned by the compaction reset
 * (CP-ctx-068 R3), which this rebuild never runs. So such a history is never read as deletion,
 * and P19's guarantee is scoped to sessions native compaction has not narrowed — the CP's own
 * standing condition ("native compaction stays off").
 *
 * The native-compaction REQUEST's own transform carries no completed compaction yet presents only
 * the older head of history, so it cannot be recognised from the array; callers recognise it from
 * the transform input's `purpose` or by corroborating against host storage (`hooks.ts`).
 */
export function isFullStoredHistory(history: readonly WithParts[]): boolean {
    return findLatestCompletedCompaction(history as WithParts[]) === null
}

export interface NumberingRebuild {
    /** Raw IDs whose numbers were released because the full stored history no longer holds them. */
    readonly deleted: readonly string[]
    /** Open-phase compound refs dropped because their message (or tool call) is gone. */
    readonly droppedRefs: number
    /** Open-phase compound refs moved to their message's new number. */
    readonly rekeyedRefs: number
}

/**
 * CP-ctx-065 P19 — when the FULL stored history no longer holds a message ICM numbered, rebuild the
 * numbering from that history BEFORE numbering anything new, exactly as a restart does.
 *
 * Returns `null` when nothing was deleted (the ordinary step). Otherwise every message keeps the
 * number a restart gives it: each message before the undo point keeps its own, a kept closure
 * record takes the next free one, and the freed numbers are reused for new messages.
 *
 * NOTHING NEW IS SAVED. Stored history is the durable evidence (the project's restart rule); the
 * numbering is still never persisted. Staged operations and protection grants hold RAW identities
 * (`state/types.ts` staged targets; `promote.ts` grant keys), so the rebuild cannot redirect them.
 * Compressed-block summaries and earlier tool inputs keep, as text, the numbers they were written
 * with — nothing rewrites history.
 *
 * During an open management phase the two compound-reference maps are keyed by message number, so
 * they are REKEYED here from each message's current number (same tool call or region, new message
 * part), and an entry whose message — or whose tool call within it — is gone is dropped.
 *
 * NEVER the native-compaction reset (`state/utils.ts` `resetOnCompaction`): that trigger is
 * CP-ctx-068 R3's, and this function touches only `messageRefs` and the two phase maps.
 */
export function rebuildNumberingIfDeleted(
    state: SessionState,
    history: readonly WithParts[],
): NumberingRebuild | null {
    const deleted = findDeletedNumberedMessages(state, history)
    if (deleted.length === 0) return null

    const previousByRef = new Map(state.messageRefs.byRef)
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    assignMessageRefs(state, history as WithParts[])

    const callIdsByMessage = new Map<string, Set<string>>()
    for (const message of history) {
        const ids = new Set<string>()
        for (const part of Array.isArray(message.parts) ? message.parts : []) {
            if ((part as any)?.type === "tool" && typeof (part as any).callID === "string") {
                ids.add((part as any).callID)
            }
        }
        callIdsByMessage.set(message.info.id, ids)
    }
    const currentRefFor = (oldRef: string): string | null => {
        const rawId = previousByRef.get(oldRef)
        return rawId === undefined ? null : (state.messageRefs.byRawId.get(rawId) ?? null)
    }

    let droppedRefs = 0
    let rekeyedRefs = 0

    const nextManageable = new Map<string, string>()
    for (const [ref, callID] of state.manageableIdMap) {
        const parsed = parseCompoundRef(ref)
        const newRef = parsed ? currentRefFor(parsed.messageRef) : null
        const rawId = parsed ? previousByRef.get(parsed.messageRef) : undefined
        // A surviving message can still have lost the call: `/undo` at a part boundary removes the
        // tail of the boundary message's parts. An entry naming a call that is gone is dropped.
        if (!parsed || !newRef || !rawId || !callIdsByMessage.get(rawId)?.has(callID)) {
            droppedRefs++
            continue
        }
        const nextKey = `${newRef}-${parsed.fragment}`
        if (nextKey !== ref) rekeyedRefs++
        nextManageable.set(nextKey, callID)
    }
    state.manageableIdMap = nextManageable

    const nextRegions: typeof state.asyncRegionListMap = new Map()
    for (const [ref, entry] of state.asyncRegionListMap) {
        const parsed = parseCompoundRef(ref)
        const newRef = parsed ? currentRefFor(parsed.messageRef) : null
        if (!parsed || !newRef) {
            droppedRefs++
            continue
        }
        const nextKey = `${newRef}-${parsed.fragment}`
        if (nextKey !== ref) rekeyedRefs++
        nextRegions.set(nextKey, { ...entry, messageRef: newRef })
    }
    state.asyncRegionListMap = nextRegions

    return { deleted, droppedRefs, rekeyedRefs }
}

export type TransformNumberingOutcome =
    | { readonly kind: "unchanged" }
    | {
          readonly kind: "skipped"
          readonly reason:
              | "compaction-request"
              | "narrowed-history"
              | "not-corroborated"
              | "corroboration-failed"
          readonly suspected: number
      }
    | { readonly kind: "rebuilt"; readonly rebuild: NumberingRebuild }

/**
 * CP-ctx-065 P19 at the TRANSFORM allocation site — run before the transform numbers anything.
 *
 * The transform's loaded history is the full stored history when no native compaction has
 * narrowed it, with one exception the array cannot reveal: OpenCode's native-compaction REQUEST
 * runs this same transform over a working copy of the older head of history
 * (`session/compaction.ts`, `structuredClone(selected.head)`), so its newest messages are absent
 * without having been deleted. Two guards keep that from reading as deletion:
 *
 *  - a host that supplies the transform input (H4) names the request's `purpose`; a
 *    `"compaction"` request is never examined, and a `"prompt"` request's history is
 *    authoritative;
 *  - on a host that supplies no purpose, a suspected deletion is CORROBORATED against host
 *    storage before anything is renumbered. If any suspected message is still stored the array was
 *    a partial view and nothing changes; if the read fails, nothing changes either — renumbering on
 *    uncorroborated evidence would itself change tags.
 *
 * The read happens only when a deletion is suspected, which ordinary steps never are.
 */
export async function reconcileTransformNumbering(
    state: SessionState,
    loaded: readonly WithParts[],
    purpose: "prompt" | "compaction" | undefined,
    readStored: () => Promise<readonly WithParts[]>,
): Promise<TransformNumberingOutcome> {
    if (purpose === "compaction") {
        const suspected = findDeletedNumberedMessages(state, loaded).length
        return suspected === 0
            ? { kind: "unchanged" }
            : { kind: "skipped", reason: "compaction-request", suspected }
    }
    const deleted = findDeletedNumberedMessages(state, loaded)
    if (deleted.length === 0) return { kind: "unchanged" }
    if (!isFullStoredHistory(loaded)) {
        return { kind: "skipped", reason: "narrowed-history", suspected: deleted.length }
    }
    if (purpose !== "prompt") {
        let stored: readonly WithParts[]
        try {
            stored = await readStored()
        } catch {
            return { kind: "skipped", reason: "corroboration-failed", suspected: deleted.length }
        }
        // An empty read is no evidence: it would "corroborate" every number at once.
        if (stored.length === 0) {
            return { kind: "skipped", reason: "corroboration-failed", suspected: deleted.length }
        }
        const storedIds = new Set(stored.map((message) => message?.info?.id))
        if (deleted.some((rawId) => storedIds.has(rawId))) {
            return { kind: "skipped", reason: "not-corroborated", suspected: deleted.length }
        }
    }
    const rebuild = rebuildNumberingIfDeleted(state, loaded)
    return rebuild ? { kind: "rebuilt", rebuild } : { kind: "unchanged" }
}

/**
 * CP-040 §3.2.1 — allocation walks without a capacity ceiling, widening the rendered ref on
 * crossing (`msg9999` → `msg10000`). PAST REFS KEEP THEIR BYTES: a ref's width is fixed at
 * allocation and nothing is renumbered while messages are only added, so a long session carries
 * mixed widths by design. That is what makes widening cache-safe where reclamation would not be —
 * a renumbered ref would change an `<icm-id>` tag already embedded in cached request text. The
 * one renumbering is CP-ctx-065 P19's (`rebuildNumberingIfDeleted`): after a deletion, matching a
 * restart is the only way the running and restarted numbering can agree.
 *
 * The remaining throw is a SAFE-INTEGER BACKSTOP, not a capacity limit: 2^53 aliases is
 * unreachable, and the guard exists so a corrupted index fails loudly instead of rendering as
 * `msg1e+21`.
 */
function allocateNextMessageRef(state: SessionState): string {
    let candidate = Number.isSafeInteger(state.messageRefs.nextRef)
        ? Math.max(MESSAGE_REF_MIN_INDEX, state.messageRefs.nextRef)
        : MESSAGE_REF_MIN_INDEX

    while (Number.isSafeInteger(candidate)) {
        const ref = formatMessageRef(candidate)
        if (!state.messageRefs.byRef.has(ref)) {
            state.messageRefs.nextRef = candidate + 1
            return ref
        }
        candidate++
    }

    throw new Error(
        `Message ID alias index exceeded the safe-integer range (${Number.MAX_SAFE_INTEGER}). This is a corruption backstop, not a session capacity limit.`,
    )
}

// Helper: find the last tool part in a message's parts array
function findLastToolPart(message: WithParts): any | null {
    for (let i = message.parts.length - 1; i >= 0; i--) {
        const part = message.parts[i]
        if (part.type === "tool") {
            return part
        }
    }
    return null
}

export const insertMessageIdContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    declare?: import("./request-context").PresentationDeclare,
): void => {
    // Always-on — not gated on activation. Only check compress permission.
    if (config.tools.compress.permission === "deny") {
        return
    }

    // CP-038 §4.16: this function SELECTS which part carries each tag; writing the bytes is
    // `request-presentation.ts`'s alone. The gates below were CP-038's, kept verbatim then so
    // the set of tagged parts was unchanged across that reroute.
    //
    // CP-040 §4.1 DELIBERATELY CHANGES THAT SET, so the "unchanged" clause no longer holds and
    // has been withdrawn rather than left standing. The user-role gate now asks
    // `isVisibleHostUserMessage`: every host message the model pays for gets a `<icm-id>` tag,
    // including the all-synthetic producers ICM previously mistook for its own — async Task
    // callbacks, compaction continuations, command summaries, shell wrappers, plan-exit
    // acceptances. Untagged still means untagged for the right reasons: ICM's own U1/U2 and
    // compress-summary carriers (by identity, `isIcmGeneratedMessage`), and empty or all-ignored
    // messages (by their own clauses).
    //
    // A tag is VISIBILITY, never authority (§4.2): being addressable is not being manageable.
    // Expect the disclosed one-time cache cost (§0.9) on first appearance — previously untagged
    // historical messages receive a tag, invalidating the prefix from the earliest one. It is
    // deterministic and non-recurring.
    const operations: RequestPresentationOperation[] = []

    for (const message of messages) {
        if (message.info.role === "user" && !isVisibleHostUserMessage(message)) {
            continue
        }

        const messageRef = state.messageRefs.byRawId.get(message.info.id)
        if (!messageRef) {
            continue
        }

        const tag = formatMessageIdTag(messageRef)
        const messageIdSeed = `${message.info.id}:message-id:${messageRef}`
        const textPartId = generateStableId("prt_icm_text", messageIdSeed)

        if (message.info.role === "user") {
            operations.push({
                kind: "append-part-text",
                messageId: message.info.id,
                partId: textPartId,
                text: tag,
                reason: "message-id",
                carrier: "text-part",
            })
            continue
        }

        if (message.info.role !== "assistant") {
            continue
        }

        // For assistant messages: try appending to existing tool output first (cache-efficient)
        const lastToolPart = findLastToolPart(message)
        if (lastToolPart) {
            // Message has tool parts — append tag to last tool output, or skip.
            // Do NOT fall through to text-part injection: adding text parts alongside
            // tool_use blocks risks Session 30-style pairing issues.
            if (
                lastToolPart.state?.status === "completed" &&
                typeof lastToolPart.state.output === "string"
            ) {
                if (typeof lastToolPart.id === "string" && lastToolPart.id.length > 0) {
                    operations.push({
                        kind: "append-part-text",
                        messageId: message.info.id,
                        partId: lastToolPart.id,
                        text: tag,
                        reason: "message-id",
                        carrier: "tool-output",
                    })
                } else {
                    // Addressing a tool part by `part.id` is what the presentation boundary
                    // costs; an unidentified part would otherwise be silently untagged.
                    logger.debug("Skipped <icm-id> tag: tool part carries no id", {
                        messageId: message.info.id,
                        messageRef,
                    })
                }
            }
            continue
        }

        // Text-only assistant message — no tool_use blocks, text part is safe.
        operations.push({
            kind: "append-part-text",
            messageId: message.info.id,
            partId: textPartId,
            text: tag,
            reason: "message-id",
            carrier: "text-part",
        })
    }

    applyRequestPresentation(messages, { operations }, logger, declare)
}

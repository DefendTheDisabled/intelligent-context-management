/**
 * CP-ctx-047 §4 — `icm-cmd enumerate`: the resolution control for the topology map.
 *
 * WHAT IT IS, AND WHAT IT IS NOT. §4.1 opens by ruling out the reading an implementer would
 * otherwise take: "not an eligible-only address list. It is the resolution control for the map: a
 * diagnostic view of what composes the context, whether or not each occurrence is currently
 * actionable." So a protected occurrence, a withheld one and a queued one all get rows; what
 * varies is the EXCEPTION the row states, never whether the row exists.
 *
 * THE THREE RESOLUTIONS, coarse to fine (U-8: "resolution before detail"):
 *
 *   messages (default)  one row per presented message — the big picture, and often enough to
 *                       choose a target, because the agent already holds these messages.
 *   class               `tools` | `regions` | `blocks` — one row per occurrence, with its ref.
 *   message set         refs and `..` ranges, mixed and repeated; with a class, that class inside
 *                       the set. What a compress range would fold, before it is staged.
 *
 * A VIEW RETURNS ITS WHOLE SCOPE (D-14). There is no page size. `--limit` asks for FEWER rows than
 * the scope holds; the 48 KiB response bound is the only thing that DIVIDES a scope. That is a
 * measured decision, not a default: a messages row is ~22 tokens and an occurrence row ~27, so a
 * band of a 400-message session is ~1.4–1.8K, while dividing one costs 1.4–2× for identical rows
 * once each further call's command, header, cursor and reasoning step are counted.
 *
 * === THE THREE PROPERTIES THIS MODULE MUST NOT BREAK ===
 *
 * 1. IT MINTS NO AUTHORITY (§4.2). "Enumeration creates no second authority map and mints no ref.
 *    It never writes into the admitted ref map merely to have something to display — that map is
 *    admission state, and populating it for display would silently widen what the body tools
 *    accept." So a tool occurrence's ref is COMPUTED here, via D-11's shared mint over the
 *    message's own CallIDs, and `admitManageableCallID` is never called. A ref shown here that a
 *    body tool later rejects is rejected by that tool's own gate with its own cause.
 *
 * 2. IT READS AUTHORITY LIVE, NEVER FROZEN (§4.4). The observer cache holds identity, order and
 *    valued mass. Protection, grants, queue membership and tool names are read from `SessionState`
 *    at PAGE time. Freezing them is what would make a row promise an eligibility that had lapsed.
 *    Position is likewise live, from §3.6's coordinate — which is why §4.3 can say a row's position
 *    "may move outside the band originally selected" while its membership holds.
 *
 * 3. IT IS NOT A PURE READ, AND SAYS SO (§4.4). It writes bounded local navigation state: the
 *    scope registry and its identity spine. It changes "no content, no authority, no queue, and
 *    nothing persisted." In particular it does NOT set `cliManagementOccurredLastStep` — that flag
 *    resets the Tier-3 sunset counter (grounding §3.6), so setting it from a read would silently
 *    extend management phases. `queue-clear`'s state writes are deliberately not copied.
 *
 * === WHY IT IS OUTSIDE `AUTHORITY_COMMANDS` ===
 *
 * The authority commands carry an invoker boundary because they change ICM authority; `enumerate`
 * does not, and "adding a new authority barrier without need would convert a diagnostic read into
 * one more thing that can fail" (§4.4). `ipc-server.ts:306-308` already dispatches a non-authority
 * command outside the mutation lane, so the set needs no change — the same register
 * `context-status`'s exclusion note occupies at `:53-58`.
 */

import type { SpineOccurrence } from "../messages/observation-spine"

// ============================================================================
// Bounds — §4.3. Engineering bounds to be cost-sampled (P-5), not empirical optima.
// ============================================================================

/**
 * §4.3's response bound, in UTF-8 bytes, remainder and cursor included.
 *
 * NOT the IPC path's `MAX_PAYLOAD_BYTES`. That 8 KiB limit is checked only INBOUND, inside
 * `readPayload` (`ipc-server.ts:91,:96`) — `jsonResponse` and the CLI's `readIpcResponse` are both
 * unbounded, so a response larger than 8 KiB returns intact. A regression pins that, because the
 * two numbers look confusable and applying the inbound limit outbound would silently truncate
 * every large view.
 */
export const ENUMERATE_RESPONSE_BYTES = 48 * 1024

/** §4.3: up to 8 live scopes per session; the ninth evicts the oldest-created. */
export const ENUMERATE_MAX_SCOPES = 8

/** §4.3: the opaque cursor is at most 256 UTF-8 bytes. */
export const ENUMERATE_MAX_CURSOR_BYTES = 256

/** §4.1: a label is one line, at most 80 code points. */
export const ENUMERATE_LABEL_MAX_CODE_POINTS = 80

/** §4.3: `--limit` guards the application against a malformed value; it does not advise the agent. */
export const ENUMERATE_LIMIT_MIN = 1
export const ENUMERATE_LIMIT_MAX = 999

// ============================================================================
// The selector — §4.3's grammar
// ============================================================================

export type EnumerateClass = "tools" | "regions" | "blocks"
export type EnumerateSort = "position" | "size"

/** One member of a message set: a single ref, or an inclusive `low..high` range. */
export interface MessageSetMember {
    readonly from: string
    readonly to: string
}

export interface EnumerateSelector {
    readonly klass: EnumerateClass | null
    readonly messageSet: readonly MessageSetMember[]
    readonly managedOnly: boolean
    readonly bands: readonly number[]
    readonly sort: EnumerateSort
    readonly limit: number | null
}

export type SelectorParse =
    | { readonly kind: "fresh"; readonly selector: EnumerateSelector }
    | { readonly kind: "continuation"; readonly cursor: string }
    | { readonly kind: "help" }
    | { readonly kind: "reject"; readonly message: string }

const CLASSES: ReadonlySet<string> = new Set(["tools", "regions", "blocks"])

/** `msgNNNN`, the canonical spelling only — the grammar `formatMessageRef` produces. */
const MESSAGE_REF = /^msg\d{4,}$/

/**
 * Parse the argument vector.
 *
 * REJECTION IS TOTAL AND EARLY, and that is §4.3's own disposition: "A selector of any other
 * shape, a reversed range, or a ref outside the presented array is rejected." A malformed selector
 * that silently narrowed to something valid would answer a question the agent did not ask, about a
 * context it cannot re-examine.
 *
 * `--after` IS CONTINUATION ONLY. Mixing a cursor with a view selector or any selection flag is
 * "rejected without mutation — it is ambiguous whether the agent meant to continue or to
 * re-select, and guessing would silently discard one of them." The without-mutation half is why
 * this is decided HERE, before any registry touch.
 */
export function parseEnumerateArgs(args: readonly string[]): SelectorParse {
    let klass: EnumerateClass | null = null
    const messageSet: MessageSetMember[] = []
    let managedOnly = false
    let bands: number[] = []
    let sort: EnumerateSort = "position"
    let limit: number | null = null
    let cursor: string | null = null
    let sawSelection = false

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === "--help" || arg === "-h" || arg === "help") {
            return { kind: "help" }
        }
        if (arg === "--after") {
            const value = args[++i]
            if (value === undefined || value.length === 0) {
                return { kind: "reject", message: "`--after` needs a cursor." }
            }
            if (cursor !== null) {
                return { kind: "reject", message: "`--after` was given more than once." }
            }
            cursor = value
            continue
        }
        if (arg === "--managed") {
            managedOnly = true
            sawSelection = true
            continue
        }
        if (arg === "--sort") {
            const value = args[++i]
            if (value !== "size") {
                return {
                    kind: "reject",
                    message: "`--sort` takes `size`. Position is the default order.",
                }
            }
            sort = "size"
            sawSelection = true
            continue
        }
        if (arg === "--band") {
            const value = args[++i]
            const parsed = parseBands(value)
            if (parsed === null) {
                return { kind: "reject", message: "`--band` takes bands 1-5, comma-separated." }
            }
            bands = parsed
            sawSelection = true
            continue
        }
        if (arg === "--limit") {
            const value = args[++i]
            const parsed = parseLimit(value)
            if (parsed === null) {
                return {
                    kind: "reject",
                    message: `\`--limit\` takes ${ENUMERATE_LIMIT_MIN}-${ENUMERATE_LIMIT_MAX}.`,
                }
            }
            limit = parsed
            sawSelection = true
            continue
        }
        if (CLASSES.has(arg)) {
            if (klass !== null) {
                return { kind: "reject", message: "Name at most one class." }
            }
            klass = arg as EnumerateClass
            sawSelection = true
            continue
        }
        const member = parseMessageSetMember(arg)
        if (member === null) {
            return { kind: "reject", message: `Unrecognized argument: ${arg}` }
        }
        messageSet.push(member)
        sawSelection = true
    }

    if (cursor !== null) {
        if (sawSelection) {
            return {
                kind: "reject",
                message:
                    "`--after <cursor>` takes no other arguments. Continue the walk, or start a fresh query — not both.",
            }
        }
        return { kind: "continuation", cursor }
    }

    return {
        kind: "fresh",
        selector: { klass, messageSet, managedOnly, bands, sort, limit },
    }
}

/** `1`-`5`, CSV, duplicates normalized. Any other value rejects (§4.3). */
function parseBands(value: string | undefined): number[] | null {
    if (value === undefined) return null
    const seen = new Set<number>()
    for (const piece of value.split(",")) {
        if (!/^[1-5]$/.test(piece)) return null
        seen.add(Number(piece))
    }
    if (seen.size === 0) return null
    return [...seen].sort((a, b) => a - b)
}

function parseLimit(value: string | undefined): number | null {
    if (value === undefined || !/^\d+$/.test(value)) return null
    const n = Number(value)
    if (n < ENUMERATE_LIMIT_MIN || n > ENUMERATE_LIMIT_MAX) return null
    return n
}

/**
 * A message-set member: `msgNNNN`, or `msgNNNN..msgMMMM` inclusive.
 *
 * `..` RATHER THAN `-` (§4.3), so the range form stays disjoint from the compound-ref grammar —
 * `msg0005-01NFqK` is an output address, and a range separator that collided with it would make
 * one string mean two things.
 */
function parseMessageSetMember(arg: string): MessageSetMember | null {
    const dots = arg.indexOf("..")
    if (dots < 0) {
        return MESSAGE_REF.test(arg) ? { from: arg, to: arg } : null
    }
    const from = arg.slice(0, dots)
    const to = arg.slice(dots + 2)
    if (!MESSAGE_REF.test(from) || !MESSAGE_REF.test(to)) return null
    return { from, to }
}

// ============================================================================
// Scope — §4.3. Membership and order fixed at opening; values, status and position live.
// ============================================================================

/**
 * A retained scope: identity and order, and nothing else.
 *
 * §4.3: "A thin identity-and-order spine is retained. No bodies are copied and no property replica
 * is frozen." So this holds the member KEYS in their chosen order, plus enough identity to detect
 * that the observation underneath has been replaced. Every value a row prints is recomputed.
 */
export interface EnumerateScope {
    readonly id: string
    readonly createdAt: number
    readonly view: "messages" | EnumerateClass
    readonly selector: EnumerateSelector
    /** The transform whose observation opened this scope — the restart detector. */
    readonly transformGeneration: number
    /** Ordered member keys: message IDs for the messages view, occurrence keys for a class view. */
    readonly members: readonly string[]
}

/** Stable per-occurrence key, matching the spine's own grouping. */
export function occurrenceKey(o: SpineOccurrence): string {
    if (o.callId !== undefined) return `t:${o.callId}`
    if (o.regionKey !== undefined) return `r:${o.regionKey}`
    return `b:${o.blockId}`
}

/**
 * The bounded scope registry — process-local, per session, never persisted (§4.4, §8.1).
 *
 * Owned by the command module rather than by session accounting state, because it is navigation
 * state and nothing else reads it. It is deliberately NOT `manageableListSurfacedRefs`' successor:
 * "enumeration is pull-based and mints no authority, so reuse would conflate observation, admission
 * and browsing state against §4.2" (P-7).
 */
const scopeRegistry = new Map<string, EnumerateScope[]>()

export function registerScope(sessionId: string, scope: EnumerateScope): void {
    const held = scopeRegistry.get(sessionId) ?? []
    held.push(scope)
    while (held.length > ENUMERATE_MAX_SCOPES) held.shift()
    scopeRegistry.set(sessionId, held)
}

export function lookupScope(sessionId: string, id: string): EnumerateScope | undefined {
    return scopeRegistry.get(sessionId)?.find((s) => s.id === id)
}

/** Test seam only — the registry is process-local and has no lifecycle of its own. */
export function clearScopeRegistry(sessionId?: string): void {
    if (sessionId === undefined) scopeRegistry.clear()
    else scopeRegistry.delete(sessionId)
}

let scopeCounter = 0

/**
 * §4.3's cursor: "an opaque position boundary carrying scope identity."
 *
 * Opaque to the AGENT, not encrypted — §4.3 leaves the encoding free within its stated properties
 * (§0 item 2), and the example tokens are "opaque placeholders, not a mandated encoding". Base64url
 * of `<scopeId>:<offset>` satisfies every stated property: it carries scope identity, it is a
 * position boundary, and it stays far inside 256 bytes.
 */
export function encodeCursor(scopeId: string, offset: number): string {
    return Buffer.from(`${scopeId}:${offset}`, "utf8").toString("base64url")
}

export function decodeCursor(cursor: string): { scopeId: string; offset: number } | null {
    if (Buffer.byteLength(cursor, "utf8") > ENUMERATE_MAX_CURSOR_BYTES) return null
    let decoded: string
    try {
        decoded = Buffer.from(cursor, "base64url").toString("utf8")
    } catch {
        return null
    }
    const colon = decoded.lastIndexOf(":")
    if (colon <= 0) return null
    const offset = Number(decoded.slice(colon + 1))
    if (!Number.isInteger(offset) || offset < 0) return null
    return { scopeId: decoded.slice(0, colon), offset }
}

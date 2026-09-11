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

import type { PluginConfig } from "../config"
import type { SessionState } from "../state"
import type {
    ObservationSpine,
    SpineMessage,
    SpineOccurrence,
} from "../messages/observation-spine"
import { mintCallIdFragment } from "../ref-grammar"
import { isStepProtected } from "../state/utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { stagedPrimaryToolFor, stagedRegionToolFor } from "../state/staged-queue"
import { currentPresentationCoordinate } from "../messages/utils"
import { bandForOrdinal, formatTopologyTokens } from "../messages/topology-surface"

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

// ============================================================================
// Authority on the row — §5.3's THREE SOURCES, and §5.1's positive-reason ruling
// ============================================================================

/** The operations a row can be protected against, in §4.3's fixed rendering order. */
export type EnabledOp = "extract-distill" | "prune" | "compress"
const OP_ORDER: readonly EnabledOp[] = ["extract-distill", "prune", "compress"]

/** A hold promotion cannot release — named in parentheses so no futile promote is attempted. */
export type NonPromotableHold = "file" | "step" | "user message"

export interface EnabledOps {
    readonly distill: boolean
    readonly prune: boolean
    readonly compress: boolean
}

/**
 * What a row states about one occurrence — its EXCEPTIONS only (§5.3, U-8).
 *
 * `protectedOps` empty, `queued` null and `withheld` false together mean "currently eligible for
 * every enabled operation that applies to its form". Absence states eligibility; there is no
 * `eligible` token, and neither `queued` nor a hold implies eligibility either.
 */
export interface RowAuthority {
    readonly protectedOps: readonly EnabledOp[]
    readonly hold: NonPromotableHold | null
    /** §5.1's RESIDUAL: no positive reason explains the missing name, so the address is dead. */
    readonly deadAddress: boolean
    readonly queued: "prune" | "extract-distill" | null
    readonly withheld: boolean
}

const orderOps = (s: ReadonlySet<EnabledOp>): EnabledOp[] => OP_ORDER.filter((op) => s.has(op))

/**
 * Derive a tool occurrence's exceptions.
 *
 * === THE ORDER IS THE RULING, NOT A STYLE CHOICE (§5.1, user 2026-09-10) ===
 *
 * "Derive `protected:` from POSITIVE REASONS, never from a missing tool name." Step protection and
 * FIFO eviction produce the SAME OBSERVABLE — `toolNameFor` returns `undefined` for both, because
 * a step-held part is skipped upstream in `syncToolCache` (`inject.ts:387-391`) and never enters
 * `toolParameters` at all. The census meanwhile walks the PRESENTED array, so the occurrence is
 * fully present and IS a row either way. Testing for the tool name first therefore renders one of
 * these two as the other, collapsing a KNOWN-PROTECTED occurrence into an UNDECIDABLE one.
 *
 * So every positive fact is asked first, each from a source that does not need the cache entry:
 *
 *   step            `occ.step` (frozen history) + `isStepProtected` (LIVE against currentStep)
 *   user container  the spine's `role`, which is the CONTAINER's and which the occurrence has none of
 *   file            the cache entry's parameters — needs the entry, so it is asked after the two above
 *
 * and ONLY when none of them explains the absence is a missing entry read as eviction. That keeps
 * the two epistemic states distinct — one known-protected, the other undecidable — rather than
 * collapsing them into a single "not protected" answer that is right for one by luck.
 *
 * WHY A STEP OR FILE HOLD PROTECTS `compress` TOO. Grounding §3.3: step protection "anchors either
 * class against compress", and a file pattern "hard-anchors its containing message". Neither is
 * promotion-liftable. The user-container hold is deliberately NOT extended to compress: §5.3
 * sources its parenthetical from `isManageableEligible`'s BODY gate (`inject.ts:394-401`), and
 * whether the containing message also anchors a range is a separate question about user AUTHORSHIP
 * that the spine's bare `role` cannot answer. Claiming it from role alone would report a container
 * hold this row cannot establish.
 */
export function toolAuthority(
    occ: SpineOccurrence,
    message: SpineMessage | undefined,
    state: SessionState,
    config: PluginConfig,
    enabled: EnabledOps,
): RowAuthority {
    const callId = occ.callId as string
    const withheld = state.overflowWithheldCallIds?.has(callId) === true
    const queued = stagedPrimaryToolFor(state, callId)
    const protectedOps = new Set<EnabledOp>()

    const bodyOps = (): void => {
        if (enabled.distill) protectedOps.add("extract-distill")
        if (enabled.prune) protectedOps.add("prune")
    }
    const everyOp = (): void => {
        bodyOps()
        if (enabled.compress) protectedOps.add("compress")
    }

    // --- POSITIVE REASON 1: a step hold, established without the cache entry -------------------
    if (occ.step !== undefined && isStepProtected(state, config, occ.step)) {
        everyOp()
        return { protectedOps: orderOps(protectedOps), hold: "step", deadAddress: false, queued, withheld }
    }

    // --- POSITIVE REASON 2: a user-role container, established from the spine ------------------
    if (config.protectedUserMessages === true && message?.role === "user") {
        bodyOps()
        return {
            protectedOps: orderOps(protectedOps),
            hold: "user message",
            deadAddress: false,
            queued,
            withheld,
        }
    }

    const entry = state.toolParameters?.get(callId)

    // --- THE RESIDUAL: no positive reason accounts for the absent name -------------------------
    if (entry === undefined) {
        return { protectedOps: [], hold: null, deadAddress: true, queued, withheld }
    }

    // --- POSITIVE REASON 3: a protected file pattern, which promotion never lifts --------------
    if (isProtected(getFilePathsFromParameters(entry.tool, entry.parameters), config.protectedFilePatterns)) {
        everyOp()
        return { protectedOps: orderOps(protectedOps), hold: "file", deadAddress: false, queued, withheld }
    }

    // --- SOURCE 1: the grant relation (§5.2's column, asked per occurrence) ---------------------
    const granted = state.allPromoted === true || state.promotedCallIds?.has(callId) === true
    if (!granted && config.tools.settings.protectedTools.includes(entry.tool)) bodyOps()

    // --- SOURCE 3: the compress relation, which `body-protected.ts` never reads -----------------
    if (enabled.compress && config.tools.compress.protectedTools.includes(entry.tool)) {
        protectedOps.add("compress")
    }

    return { protectedOps: orderOps(protectedOps), hold: null, deadAddress: false, queued, withheld }
}

/**
 * A region's exceptions.
 *
 * Its body relation is its source task's tool NAME, which for a callback region is always `task`
 * (`inject.ts:505` decides it with the same literal), and its grant is keyed by `regionGrantKey` —
 * the spine's `grantKey`, never its `regionKey`. Asking the grant store in the census domain
 * "misses every time while reading as a plain set lookup" (`body-protected.ts:92-101`).
 *
 * An ABSENT `grantKey` makes the grant UNDECIDABLE rather than absent, so the row declines to
 * claim protection it cannot establish — the same safe direction the spine's own field records.
 */
export function regionAuthority(
    occ: SpineOccurrence,
    state: SessionState,
    config: PluginConfig,
    enabled: EnabledOps,
): RowAuthority {
    const regionKey = occ.regionKey as string
    const withheld = state.overflowWithheldRegionKeys?.has(regionKey) === true
    const queued = stagedRegionToolFor(state, regionKey)
    const protectedOps = new Set<EnabledOp>()

    const granted =
        state.allPromoted === true ||
        (occ.grantKey !== undefined && state.promotedCallIds?.has(occ.grantKey) === true)

    if (!granted && config.tools.settings.protectedTools.includes("task")) {
        if (enabled.distill) protectedOps.add("extract-distill")
        if (enabled.prune) protectedOps.add("prune")
    }
    if (enabled.compress && config.tools.compress.protectedTools.includes("task")) {
        protectedOps.add("compress")
    }

    return { protectedOps: orderOps(protectedOps), hold: null, deadAddress: false, queued, withheld }
}

/**
 * A block's exceptions — the block-prune grant relation, and ONLY where prune is enabled.
 *
 * §5.2: "Blocks count only the block-prune grant relation, and only where prune is enabled.
 * Compress replacement is a different operation with a different grant and is not counted here."
 * `utils.ts:567-569` records that a block has no extract-distill reach to grant at all, so there
 * is no distill limb to write.
 */
export function blockAuthority(
    occ: SpineOccurrence,
    state: SessionState,
    enabled: EnabledOps,
): RowAuthority {
    const protectedOps = new Set<EnabledOp>()
    if (enabled.prune) {
        const granted =
            state.allPromoted === true ||
            state.promotedCallIds?.has(`block:${occ.blockId}`) === true
        if (!granted) protectedOps.add("prune")
    }
    return { protectedOps: orderOps(protectedOps), hold: null, deadAddress: false, queued: null, withheld: false }
}

// ============================================================================
// Row rendering — §4.1's field list and §4.3's row grammar
// ============================================================================

/**
 * `protected: <ops>` — `all` when EVERY enabled operation protects it (§4.3, user 2026-09-08).
 *
 * `all` is relative to what is ENABLED, so in a single-operation configuration a protected
 * occurrence reads `protected: all`. That is deliberate: the field names the operations the agent
 * actually has, not an abstract set it does not.
 */
export function formatProtected(auth: RowAuthority, enabled: EnabledOps): string | null {
    if (auth.protectedOps.length === 0) return null
    const enabledCount = (enabled.distill ? 1 : 0) + (enabled.prune ? 1 : 0) + (enabled.compress ? 1 : 0)
    const body =
        auth.protectedOps.length === enabledCount && enabledCount > 0
            ? "all"
            : auth.protectedOps.join("/")
    return auth.hold ? `protected: ${body} (${auth.hold})` : `protected: ${body}`
}

/** §4.1's channel breakdown: a 20K input beside a 10-token stub renders as BOTH, never as one. */
export function formatChannels(occ: SpineOccurrence): string | null {
    const c = occ.channels
    const sum = (...keys: (keyof typeof c)[]): number =>
        keys.reduce((n, k) => n + (c[k] ?? 0), 0)

    if (occ.kind === "tool") {
        const input = sum("tool-input", "tool-input-framing")
        const result = sum("tool-result", "tool-error")
        const parts: string[] = []
        if (input > 0) parts.push(`input ~${formatTopologyTokens(input)}`)
        if (result > 0) parts.push(`result ~${formatTopologyTokens(result)}`)
        return parts.length > 0 ? parts.join(", ") : null
    }
    if (occ.kind === "region") {
        const envelope = sum("callback-envelope")
        const region = sum("callback-region")
        const parts: string[] = []
        if (envelope > 0) parts.push(`envelope ~${formatTopologyTokens(envelope)}`)
        if (region > 0) parts.push(`region ~${formatTopologyTokens(region)}`)
        return parts.length > 0 ? parts.join(", ") : null
    }
    return null
}

/**
 * The occurrence's displayed ref, COMPUTED — never admitted (§4.2).
 *
 * `admitManageableCallID` is not called and `manageableIdMap` is not written: that map is
 * admission state, and populating it for display "would silently widen what the body tools
 * accept". A tool ref is a pure function of its MESSAGE's CallIDs under D-11's shared mint, so
 * admission, promotion and enumeration all compute the same string with no issuance record.
 *
 * Returns null when no address can be formed — a region with no captured tag, or a message whose
 * ref this session never minted. The caller renders §4.2 item 3's descriptive form instead of
 * inventing an address the resolver would then reject.
 */
export function occurrenceRef(
    occ: SpineOccurrence,
    message: SpineMessage | undefined,
    state: SessionState,
): string | null {
    if (occ.kind === "block") return `b${occ.blockId}`
    const messageRef = state.messageRefs?.byRawId?.get(occ.messageId)
    if (!messageRef) return null
    if (occ.kind === "region") {
        return occ.regionTag === undefined ? null : `${messageRef}-${occ.regionTag}`
    }
    const siblings = message?.toolCallIds ?? []
    if (occ.callId === undefined || siblings.length === 0) return null
    return `${messageRef}-${mintCallIdFragment(occ.callId, siblings)}`
}

/** §3.6's ONE coordinate — the same denominator `formatPositionHint` and `bandForOrdinal` use. */
export function positionPct(state: SessionState, messageId: string): number | null {
    const coordinate = currentPresentationCoordinate(state)
    if (!coordinate) return null
    const idx = coordinate.indexById.get(messageId)
    if (idx === undefined) return null
    return Math.round((idx / Math.max(1, coordinate.total - 1)) * 100)
}

/** The band an occurrence currently sits in — live, so it may leave the band a scope selected. */
export function occurrenceBand(state: SessionState, messageId: string): number | null {
    const coordinate = currentPresentationCoordinate(state)
    if (!coordinate) return null
    const idx = coordinate.indexById.get(messageId)
    if (idx === undefined) return null
    return bandForOrdinal(idx, coordinate.total)
}

/**
 * `tool (hint)` — the label, whose hint carries a FILE NAME AND NEVER A PATH (U-8, §4.1).
 *
 * "The agent holds the path in its own context and matches the name to the message", so a path
 * would spend the row's width re-stating what the agent already has. One line, at most 80 code
 * points — measured in CODE POINTS, not UTF-16 units, so an astral character counts once.
 *
 * Returns null when the cache entry is gone. That is the deliberate consequence of leaving the
 * tool name OFF the spine: `toolParameters` answers for every live entry, and the two populations
 * it misses are both non-actionable — a step-held output is protected, an evicted one is a dead
 * address — so a row without a label is always a row the agent was not going to target. The
 * exception field carries the reason in both cases.
 */
export function occurrenceLabel(occ: SpineOccurrence, state: SessionState): string | null {
    if (occ.kind !== "tool" || occ.callId === undefined) return null
    const entry = state.toolParameters?.get(occ.callId)
    if (entry === undefined) return null
    const hint = labelHint(entry.tool, entry.parameters)
    const label = hint ? `${entry.tool} (${hint})` : entry.tool
    return capCodePoints(label, ENUMERATE_LABEL_MAX_CODE_POINTS)
}

function labelHint(tool: string, parameters: unknown): string | null {
    // A file tool names its FILE, stripped of every directory — the one rule U-8 states outright.
    const files = getFilePathsFromParameters(tool, parameters)
    if (files.length > 0) {
        const last = files[0].split(/[\\/]/).filter(Boolean).pop()
        if (last) return oneLine(last)
    }
    const p = (parameters ?? {}) as Record<string, unknown>
    for (const key of ["description", "command", "pattern", "query", "url"]) {
        const value = p[key]
        if (typeof value === "string" && value.trim().length > 0) return oneLine(value.trim())
    }
    return null
}

/** Collapse to one line — a row is one line, and an embedded newline would forge a second. */
const oneLine = (s: string): string => s.replace(/\s+/g, " ")

/** Cap by CODE POINTS. `slice` would cut UTF-16 units and can split a surrogate pair in half. */
export function capCodePoints(s: string, max: number): string {
    const points = [...s]
    return points.length <= max ? s : points.slice(0, max).join("")
}

/**
 * One occurrence row (§4.3's grammar).
 *
 * Fields are `;`-separated and the size breakdown follows the total after `:`. Only exceptions are
 * rendered: `managed` appears only when nonzero, `protected:` only when protected, the hold
 * parenthetical only when promotion cannot release it. A row showing none of them is currently
 * eligible for every enabled operation that applies to its form — absence states eligibility, and
 * no `eligible` token is ever emitted.
 */
export function renderOccurrenceRow(
    occ: SpineOccurrence,
    message: SpineMessage | undefined,
    state: SessionState,
    config: PluginConfig,
    enabled: EnabledOps,
): string {
    const auth =
        occ.kind === "tool"
            ? toolAuthority(occ, message, state, config, enabled)
            : occ.kind === "region"
              ? regionAuthority(occ, state, config, enabled)
              : blockAuthority(occ, state, enabled)

    const ref = occurrenceRef(occ, message, state)
    const fields: string[] = []

    // §4.2 item 3: a classified occurrence with no formable address is DESCRIPTIVE, not actionable.
    const identity = ref ?? `${state.messageRefs?.byRawId?.get(occ.messageId) ?? occ.messageId} part ?`
    const label = occurrenceLabel(occ, state)
    const head = label ? `${identity}  ${label}` : identity

    // §4.3: `withheld` REPLACES a withheld result's size rather than sitting beside it.
    const channels = formatChannels(occ)
    const size = auth.withheld
        ? "withheld"
        : channels
          ? `~${formatTopologyTokens(occ.total)}: ${channels}`
          : `~${formatTopologyTokens(occ.total)}`
    fields.push(`${head}  ${size}`)

    if (occ.managed > 0) fields.push(`managed ~${formatTopologyTokens(occ.managed)}`)
    const pos = positionPct(state, occ.messageId)
    if (pos !== null) fields.push(`pos ~${pos}%`)
    if (ref === null && occ.kind === "region") fields.push("no region ref (no host evidence)")
    if (auth.deadAddress) fields.push("no ref (address evicted)")
    const prot = formatProtected(auth, enabled)
    if (prot) fields.push(prot)
    if (auth.queued) fields.push(`queued: ${auth.queued}`)

    return fields.join("; ")
}

/**
 * One messages-view row.
 *
 * `all` is a PART-row value: a message row names `compress`, the one operation that takes a
 * message (§4.3). Body protection is per occurrence and is never aggregated onto the message —
 * doing so would report a message as protected because something inside it was.
 */
export function renderMessageRow(
    msg: SpineMessage,
    state: SessionState,
    enabled: EnabledOps,
    compressProtected: boolean,
    queuedCount: number,
): string {
    const fields: string[] = []
    const ref = state.messageRefs?.byRawId?.get(msg.messageId) ?? msg.messageId

    const classes: string[] = []
    if (msg.columns.text > 0) classes.push(`text ~${formatTopologyTokens(msg.columns.text)}`)
    if (msg.columns.tools > 0)
        classes.push(`tools ~${formatTopologyTokens(msg.columns.tools)} (${msg.toolCount})`)
    if (msg.columns.regions > 0)
        classes.push(`regions ~${formatTopologyTokens(msg.columns.regions)} (${msg.regionCount})`)
    if (msg.columns.blocks > 0)
        classes.push(`blocks ~${formatTopologyTokens(msg.columns.blocks)} (${msg.blockCount})`)

    const parts = `${msg.partCount} part${msg.partCount === 1 ? "" : "s"}`
    fields.push(
        classes.length > 0
            ? `${ref}  ~${formatTopologyTokens(msg.total)}, ${parts}: ${classes.join(", ")}`
            : `${ref}  ~${formatTopologyTokens(msg.total)}, ${parts}`,
    )

    if (msg.managed > 0) fields.push(`managed ~${formatTopologyTokens(msg.managed)}`)
    const pos = positionPct(state, msg.messageId)
    if (pos !== null) fields.push(`pos ~${pos}%`)
    if (compressProtected && enabled.compress) fields.push("protected: compress")
    // §4.3: the field COUNTS a message's queued targets when there is more than one, because
    // prune and extract-distill take outputs rather than messages.
    if (queuedCount === 1) fields.push("queued: prune")
    else if (queuedCount > 1) fields.push(`queued: prune ×${queuedCount}`)

    return fields.join("; ")
}

// ============================================================================
// Paging — §4.3's bounds. A view returns its WHOLE scope; only the byte bound divides one (D-14).
// ============================================================================

export interface PageFill {
    readonly shown: readonly string[]
    /** Members past this page — the remainder line is computed over THESE, never the whole scope. */
    readonly remainingCount: number
    readonly exhausted: boolean
}

/**
 * Fill a page in stable order until the next row would cross the byte bound.
 *
 * NO ROW IS SPLIT (§4.3): a row that would cross the bound ends the page instead. The bound counts
 * UTF-8 BYTES including the remainder and cursor lines, which is why `reserve` exists — computing
 * the page first and appending its trailer afterwards is how a response passes its own bound and
 * then exceeds it on the wire.
 *
 * A nonempty remainder MUST advance by at least one complete row; a single row too large for the
 * whole budget is still emitted, because a page that advanced by nothing would make the cursor a
 * loop rather than a boundary.
 */
export function fillPage(
    rows: readonly string[],
    limit: number | null,
    byteBudget: number = ENUMERATE_RESPONSE_BYTES,
    reserve = 0,
): PageFill {
    const ceiling = Math.max(0, byteBudget - reserve)
    const shown: string[] = []
    let used = 0
    const wanted = limit === null ? rows.length : Math.min(limit, rows.length)

    for (let i = 0; i < wanted; i++) {
        const cost = Buffer.byteLength(rows[i], "utf8") + 1
        if (shown.length > 0 && used + cost > ceiling) break
        shown.push(rows[i])
        used += cost
    }

    const remainingCount = rows.length - shown.length
    return { shown, remainingCount, exhausted: remainingCount === 0 }
}

/**
 * §4.3's remainder line, over the scope's UNSHOWN members only.
 *
 * "Row count alone does not decide whether the rest is worth another call: fifty unseen rows may
 * hold 8K or 300K, and under the default order nothing on the page bounds what is below it." So
 * the mass and the largest single member are both stated. An exhausted page states no remainder.
 */
export function formatRemainder(unshownTotals: readonly number[]): string | null {
    if (unshownTotals.length === 0) return null
    const mass = unshownTotals.reduce((a, b) => a + b, 0)
    const largest = unshownTotals.reduce((a, b) => (b > a ? b : a), 0)
    return `remaining: ${unshownTotals.length} rows, ~${formatTopologyTokens(mass)}; largest ~${formatTopologyTokens(largest)}`
}

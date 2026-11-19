import { configuredTool, semanticToolInList } from "../host/tool-binding"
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
import type { Logger } from "../logger"
import type { SessionState } from "../state"
import type { CommandResult } from "./types"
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
import { resolveManagementCapabilities } from "../state/reset-eligibility"
import { compressedBlocksProtected } from "../messages/body-protected"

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
    /**
     * The identity a continuation is checked against — §4.3's restart table.
     *
     * NOT `transformGeneration`, which an earlier draft of this file named "the restart detector"
     * and which cannot be one: it advances on EVERY transform, so keying on it would restart a
     * walk on the next ordinary step. §4.3 says the opposite outright — "New tail material,
     * recency changes, and promotions do not invalidate a scope or restart a walk."
     */
    readonly identity: ScopeIdentity
    /** Ordered member keys: message IDs for the messages view, occurrence keys for a class view. */
    readonly members: readonly string[]
}

/**
 * The four facts a retained scope is validated against, each answering one row of §4.3's table.
 *
 * Every one of them is a POSITIVE signal of a change that reorders or reconstitutes the
 * transcript. None is a proxy for "something happened": `transformGeneration` and the spine's own
 * contents both change on ordinary steps, and §4.3 requires those to leave a walk alone.
 */
export interface ScopeIdentity {
    /** §4.3 row 1 — applied management, explicit execute OR autonomous overflow. */
    readonly queueApplicationGeneration: number
    /** §4.3 row 2 — `icm-cmd reset`. */
    readonly resetCount: number
    /** §4.3 row 4 — native compaction or rewind. */
    readonly lastCompaction: number
    /** §4.3 row 3 — a later phase expires an older cursor rather than restarting it. */
    readonly managementCycleCount: number
}

export function captureScopeIdentity(state: SessionState): ScopeIdentity {
    return {
        queueApplicationGeneration: state.queueApplicationGeneration ?? 0,
        resetCount: state.resetCount ?? 0,
        lastCompaction: state.icmPopulation?.boundary ?? state.lastCompaction ?? 0,
        managementCycleCount: state.contextAwareness?.managementCycleCount ?? 0,
    }
}

/**
 * §4.3's dispositions, as a returned RESULT rather than a silent skip or a substituted scope.
 *
 * "Named restart cases — returned as a named result, never a silent skip or a substituted scope."
 * The distinction between `restart` and `expired` is §4.3's own: a phase change EXPIRES a cursor
 * ("expired: phase changed; start a fresh query"), while the events that reconstitute the
 * transcript RESTART the walk.
 */
export type ScopeStatus =
    | { readonly kind: "live" }
    | { readonly kind: "restart"; readonly cause: string }
    | { readonly kind: "expired"; readonly cause: string }

/**
 * Validate a retained scope against current state.
 *
 * ORDER IS SEMANTIC. The phase check comes first because §4.3 gives it a different disposition —
 * expiry, not restart — and a cursor from a closed phase should say so rather than report whichever
 * transcript event happened to also fire. After that the three reconstitution causes are checked in
 * the order §4.3 lists them, so a session that both applied management and compacted names the
 * management, which is the one the agent acted on.
 *
 * WHAT IS DELIBERATELY NOT CHECKED: the spine's contents. New tail material, refreshed values,
 * changed recency and new promotions all leave a scope alone (§4.3), and a scope's members are
 * fixed at opening precisely so later arrivals cannot appear behind a cursor.
 */
export function scopeStatus(scope: EnumerateScope, state: SessionState): ScopeStatus {
    const now = captureScopeIdentity(state)
    const was = scope.identity

    if (now.managementCycleCount !== was.managementCycleCount) {
        return { kind: "expired", cause: "phase changed; start a fresh query" }
    }
    if (now.queueApplicationGeneration !== was.queueApplicationGeneration) {
        return { kind: "restart", cause: "management was applied; start a fresh query" }
    }
    if (now.resetCount !== was.resetCount) {
        return { kind: "restart", cause: "in-session reset; start a fresh query" }
    }
    if (now.lastCompaction !== was.lastCompaction) {
        return { kind: "restart", cause: "the conversation was compacted; start a fresh query" }
    }
    return { kind: "live" }
}

/**
 * §4.3's sixth row, asked over the spine rather than over state: has a RETAINED member's identity
 * or segmentation changed so its original ownership no longer resolves?
 *
 * "A new tail member alone is not such a change" — which falls out of asking only about members
 * the scope already holds, never about what the spine has gained.
 */
export function membersStillResolve(
    scope: EnumerateScope,
    live: ReadonlySet<string>,
): boolean {
    for (const key of scope.members) {
        if (!live.has(key)) return false
    }
    return true
}

// ============================================================================
// Ordering and member selection — §4.1's default order, §4.3's scope rules
// ============================================================================

const CLASS_RANK: Readonly<Record<SpineOccurrence["kind"], number>> = {
    tool: 0,
    region: 1,
    block: 2,
}

/**
 * §4.1's default order: presented-message ordinal, then opening part ordinal, then class rank
 * `tools < regions < blocks`, then identity in deterministic code-unit order.
 *
 * "Chronological, the map's own axis and the reprocessing-cost axis." CP-ctx-066 retired the
 * cost half (grounding §6.6 holds the measured routes and limits), so chronological order stands
 * as the map's own axis. D-13 declined size-as-default for occurrence views, so `--sort size` is
 * a sort the agent asks for rather than a second default.
 */
function compareDefault(a: SpineOccurrence, b: SpineOccurrence): number {
    if (a.messageOrdinal !== b.messageOrdinal) return a.messageOrdinal - b.messageOrdinal
    if (a.partOrdinal !== b.partOrdinal) return a.partOrdinal - b.partOrdinal
    if (a.kind !== b.kind) return CLASS_RANK[a.kind] - CLASS_RANK[b.kind]
    return occurrenceKey(a) < occurrenceKey(b) ? -1 : occurrenceKey(a) > occurrenceKey(b) ? 1 : 0
}

/** `--sort size`: largest first, ties in the default order (§4.1). */
function compareSize(a: SpineOccurrence, b: SpineOccurrence): number {
    return b.total !== a.total ? b.total - a.total : compareDefault(a, b)
}

export interface MessageSetResolution {
    readonly ids: ReadonlySet<string> | null
    readonly error: string | null
}

/**
 * CP-ctx-087 C2 — a message-set ref that did not resolve: unmapped in the current ref map, or
 * mapped to a message absent from the recorded spine. One body for both sides of a range, so they
 * cannot drift. "Is not in this conversation" was false for a message folded into a block. The
 * spine is written only by a management render (C3's condition) and holds the PRESENTED messages,
 * so its two fixed exclusions are stated as facts about the record, not as a diagnosis of this
 * ref. "Removed from view", not "compressed into a block": ICM can compress a native checkpoint's
 * text and keep the emptied checkpoint in view, in the record.
 */
export const unresolvedMessageRef = (ref: string): string =>
    `${ref} could not be resolved in the messages ICM last recorded for management. That record does not include messages that compression had removed from view before it was taken, or messages added since.`

/**
 * CP-ctx-087 C3 — appended to `enumerate unavailable (no observation captured yet)`. The spine is
 * recorded while a model request is processed with the phase open and a staging tool enabled
 * (`host/v2/driver-services.ts`); a deferred capture runs after the request has gone, hence
 * "processing". All of one batch's tool calls run before the next model request, and a shell retry
 * does not itself cause a capture; within the batch, only a sibling management tool call can
 * complete a deferred capture (`host/v2/request-driver.ts`, `beforeTool`). Conditional: an agent
 * with every staging tool disabled never gets a record, and the phase can close before the next
 * request is processed.
 */
export const NO_OBSERVATION_GUIDANCE =
    "ICM records the messages that enumerate reads only while processing a model request with a management phase open and extract-distill, compress or prune enabled for you. Calls in one batch all run before the next model request, so if the phase stays open and one of those tools is enabled for you, run enumerate again in your next batch of tool calls."

/**
 * Resolve a message set to raw message IDs against the PRESENTED array.
 *
 * A ref outside the presented array is REJECTED rather than skipped (§4.3): silently narrowing to
 * the members that happened to resolve would answer a question the agent did not ask, about a
 * context it cannot re-examine. A reversed range rejects for the same reason — `msg0150..msg0100`
 * is far more likely a mistake than a request for nothing.
 */
export function resolveMessageSet(
    members: readonly MessageSetMember[],
    spine: Extract<ObservationSpine, { kind: "available" }>,
    state: SessionState,
): MessageSetResolution {
    if (members.length === 0) return { ids: null, error: null }
    const indexOf = new Map<string, number>()
    spine.messageIds.forEach((id, i) => indexOf.set(id, i))

    const ids = new Set<string>()
    for (const member of members) {
        const fromRaw = state.messageRefs?.byRef?.get(member.from)
        const toRaw = state.messageRefs?.byRef?.get(member.to)
        const fromIdx = fromRaw === undefined ? undefined : indexOf.get(fromRaw)
        const toIdx = toRaw === undefined ? undefined : indexOf.get(toRaw)
        if (fromIdx === undefined) return { ids: null, error: unresolvedMessageRef(member.from) }
        if (toIdx === undefined) return { ids: null, error: unresolvedMessageRef(member.to) }
        if (toIdx < fromIdx) {
            return { ids: null, error: `${member.from}..${member.to} is reversed; give the earlier ref first.` }
        }
        // Members UNION and an overlap lists each occurrence once — which a Set gives for free.
        for (let i = fromIdx; i <= toIdx; i++) ids.add(spine.messageIds[i])
    }
    return { ids, error: null }
}

export interface BuiltScope {
    readonly view: "messages" | EnumerateClass
    readonly members: readonly string[]
    readonly error: string | null
}

/**
 * Fix membership and order ONCE, at query opening (§4.3).
 *
 * Class membership is independent of eligibility, so "promotion or recency does not add previously
 * skipped rows behind a cursor". Band and `--managed` are applied HERE, at opening, against the
 * live coordinate — after which a row's position may move outside the band originally selected
 * while the scope keeps its original concrete members. §4.3 calls that deliberate: "freezing
 * position to preserve a tidy band would report a stale coordinate."
 */
export function buildScope(
    spine: Extract<ObservationSpine, { kind: "available" }>,
    selector: EnumerateSelector,
    state: SessionState,
): BuiltScope {
    const set = resolveMessageSet(selector.messageSet, spine, state)
    if (set.error) return { view: "messages", members: [], error: set.error }

    const bandOk = (messageId: string): boolean => {
        if (selector.bands.length === 0) return true
        const band = occurrenceBand(state, messageId)
        return band !== null && selector.bands.includes(band)
    }
    const inSet = (messageId: string): boolean => set.ids === null || set.ids.has(messageId)

    // The coarse messages view omits only ordinary host user records with no served part. The
    // complete spine and `messageIds` coordinate remain available to explicit read-only selectors.
    if (selector.klass === null) {
        const members = spine.messages
            .filter((m) => !m.storedOnlyUser)
            .filter((m) => inSet(m.messageId) && bandOk(m.messageId))
            .filter((m) => !selector.managedOnly || m.managed > 0)
            .sort((a, b) =>
                selector.sort === "size" ? b.total - a.total || a.ordinal - b.ordinal : a.ordinal - b.ordinal,
            )
            .map((m) => m.messageId)
        return { view: "messages", members, error: null }
    }

    const wantKind: SpineOccurrence["kind"] =
        selector.klass === "tools" ? "tool" : selector.klass === "regions" ? "region" : "block"

    const members = spine.occurrences
        .filter((o) => o.kind === wantKind && inSet(o.messageId) && bandOk(o.messageId))
        .filter((o) => !selector.managedOnly || o.managed > 0)
        .sort(selector.sort === "size" ? compareSize : compareDefault)
        .map((o) => occurrenceKey(o))

    return { view: selector.klass, members, error: null }
}

// ============================================================================
// The handler — §7 item 7. Management-gated, authority-free, and it logs.
// ============================================================================

/**
 * Block 9b — the APPROVED help text, byte-exact from CP-ctx-047 §11.
 *
 * NOT PARAPHRASED AND NOT REGENERATED. This is user-approved model-visible text: it spells the
 * whole grammar, and the command is atomic on it — registering while advertising something the
 * command does not honour is the one failure this piece has spent six sessions avoiding. The
 * em-dash on the first body line is U+2014; a console renders it as a plain hyphen, so it was
 * copied from the source file after a codepoint audit rather than transcribed from a terminal.
 *
 * It states that a view returns its whole scope, because that is what tells an agent it does not
 * need to plan for paging — and what makes `--limit` legible as a request for less rather than a
 * cap to work around. What a row's FIELDS mean is single-homed in Block 1, not repeated here.
 */
export const ENUMERATE_HELP = `icm-cmd enumerate [tools|regions|blocks] [<msgNNNN>|<msgNNNN>..<msgMMMM> ...] [--managed] [--band <1-5[,1-5...]>] [--sort size] [--limit <n>]
icm-cmd enumerate --after <cursor>

  No selector: one row per message — size and part count, size by class with
  tool-output and region counts, position, protection. tools|regions|blocks:
  one row per occurrence, with its ref. Message refs and ranges low..high,
  in any combination: those messages' occurrences; with a class, only that
  class.
  --managed: only rows with managed content. --band: bands 1-5, oldest to
  newest, comma-separated. --sort size: largest first. --limit: fewer rows
  than the scope holds, 1-999.
  A view returns its whole scope. A page that did not exhaust it states the
  rows, mass and largest member it did not show, then the cursor that
  continues past them; --after <cursor> takes no other arguments.
  A query fixes which rows you browse and their order; values and positions
  refresh per page. New material needs a fresh query. Management phase only.`

export interface EnumerateHandlerInput {
    readonly state: SessionState
    readonly config: PluginConfig
    readonly logger: Logger
    readonly args: readonly string[]
}

/**
 * `icm-cmd enumerate`.
 *
 * IT OBSERVES AND DOES NOT ADMIT. `admitManageableCallID` is never called and `manageableIdMap` is
 * never written: a ref is COMPUTED from the containing message's own CallIDs (§4.2). It also does
 * NOT set `cliManagementOccurredLastStep` the way `promote.ts:221` and `queue-clear.ts:83` do —
 * that flag resets the Tier-3 sunset counter, so setting it from a read would silently extend
 * management phases. The only state it writes is the bounded scope registry (§4.4).
 *
 * OUTSIDE `AUTHORITY_COMMANDS`, so `ipc-server.ts:306-308` already dispatches it outside the
 * mutation lane; that set needs no change.
 */
export function handleEnumerate(input: EnumerateHandlerInput): CommandResult {
    const { state, config, logger, args } = input

    // U-6's gate, in `queue-clear.ts:37`'s exact shape: addresses and authority detail are not
    // live in every phase, so the command is management-gated rather than always-on.
    if (!state.contextAwareness?.managementPhaseActive) {
        logger.info("enumerate rejected - not in management phase")
        return { success: false, message: "enumerate requires active management phase." }
    }

    const parsed = parseEnumerateArgs(args)
    if (parsed.kind === "reject") {
        logger.info("enumerate rejected - invalid selector", { args: [...args] })
        return { success: false, message: parsed.message }
    }
    if (parsed.kind === "help") {
        return { success: true, message: ENUMERATE_HELP }
    }

    const spine = state.observationSpine
    if (!spine || spine.kind !== "available") {
        const cause = spine?.kind === "unavailable" ? spine.cause : "no observation captured yet"
        logger.info("enumerate unavailable", { cause })
        // CP-ctx-087 C3: with nothing recorded, say what recording needs and when to retry. A
        // recorded `unavailable` cause is a different fault and keeps its bare form.
        return {
            success: true,
            message: spine ? `enumerate unavailable (${cause})` : `enumerate unavailable (${cause}): ${NO_OBSERVATION_GUIDANCE}`,
        }
    }

    const capabilities = resolveManagementCapabilities(state, config)
    const enabled: EnabledOps = {
        distill: capabilities.distill,
        prune: capabilities.prune,
        compress: capabilities.compress,
    }

    let scope: EnumerateScope
    let offset = 0
    let continuation = false

    if (parsed.kind === "continuation") {
        continuation = true
        const decoded = decodeCursor(parsed.cursor)
        const found = decoded === null ? undefined : lookupScope(state.sessionId ?? "", decoded.scopeId)
        if (decoded === null || !found) {
            return { success: true, message: "expired: unknown cursor; start a fresh query" }
        }
        const status = scopeStatus(found, state)
        if (status.kind !== "live") {
            return { success: true, message: `${status.kind}: ${status.cause}` }
        }
        const liveKeys = liveMemberKeys(spine, found.view)
        if (!membersStillResolve(found, liveKeys)) {
            return { success: true, message: "restart: a scope member changed; start a fresh query" }
        }
        scope = found
        offset = decoded.offset
    } else {
        const built = buildScope(spine, parsed.selector, state)
        if (built.error) {
            logger.info("enumerate rejected - unresolvable selector", { cause: built.error })
            return { success: false, message: built.error }
        }
        scope = {
            id: `s${++scopeCounter}`,
            createdAt: Date.now(),
            view: built.view,
            selector: parsed.selector,
            identity: captureScopeIdentity(state),
            members: built.members,
        }
        registerScope(state.sessionId ?? "", scope)
    }

    const rendered = renderScopePage(scope, spine, state, config, enabled, offset)

    // §7 item 7's REQUIRED diagnostic record, following `promote.ts:222`'s per-handler convention.
    // §10.6's merge gate reads agent reports against this log, and the transcript is no substitute:
    // Bash is not in `compress.protectedTools`, so compress can fold the command into a summary and
    // prune can remove the response — the real-management sessions the gate most wants are the
    // likeliest to have erased their own usage record.
    logger.info("enumerate completed", {
        view: scope.view,
        ...(scope.selector.klass ? { class: scope.selector.klass } : {}),
        messageSetProvided: scope.selector.messageSet.length > 0,
        sort: scope.selector.sort,
        ...(scope.selector.limit === null ? {} : { limit: scope.selector.limit }),
        remainderReported: rendered.remainderReported,
        continuation,
    })

    return { success: true, message: rendered.text }
}

/** The member keys a view would currently produce — §4.3's sixth row asks against this. */
export function liveMemberKeys(
    spine: Extract<ObservationSpine, { kind: "available" }>,
    view: "messages" | EnumerateClass,
): ReadonlySet<string> {
    if (view === "messages") {
        return new Set(spine.messages.filter((m) => !m.storedOnlyUser).map((m) => m.messageId))
    }
    const wantKind = view === "tools" ? "tool" : view === "regions" ? "region" : "block"
    return new Set(spine.occurrences.filter((o) => o.kind === wantKind).map((o) => occurrenceKey(o)))
}

export interface RenderedPage {
    readonly text: string
    readonly remainderReported: boolean
}

/** Compose one page: header, rows, and — only when the scope did not exhaust — its remainder. */
export function renderScopePage(
    scope: EnumerateScope,
    spine: Extract<ObservationSpine, { kind: "available" }>,
    state: SessionState,
    config: PluginConfig,
    enabled: EnabledOps,
    offset: number,
): RenderedPage {
    const byMessage = new Map(spine.messages.map((m) => [m.messageId, m]))
    const byKey = new Map(spine.occurrences.map((o) => [occurrenceKey(o), o]))
    const remaining = scope.members.slice(offset)

    const rowFor = (key: string): { row: string; total: number } | null => {
        if (scope.view === "messages") {
            const m = byMessage.get(key)
            if (!m) return null
            const occs = spine.occurrences.filter((o) => o.messageId === key)
            const compressProtected = occs.some((o) => {
                const a =
                    o.kind === "tool"
                        ? toolAuthority(o, m, state, config, enabled)
                        : o.kind === "region"
                          ? regionAuthority(o, state, config, enabled)
                          : blockAuthority(o, state, config, enabled)
                return a.protectedOps.includes("compress") || a.hold === "step" || a.hold === "file"
            })
            const queued = occs.filter((o) => {
                const a =
                    o.kind === "tool"
                        ? toolAuthority(o, m, state, config, enabled)
                        : o.kind === "region"
                          ? regionAuthority(o, state, config, enabled)
                          : blockAuthority(o, state, config, enabled)
                return a.queued !== null
            }).length
            return { row: renderMessageRow(m, state, enabled, compressProtected, queued), total: m.total }
        }
        const o = byKey.get(key)
        if (!o) return null
        return {
            row: renderOccurrenceRow(o, byMessage.get(o.messageId), state, config, enabled),
            total: o.total,
        }
    }

    const built = remaining.map(rowFor).filter((r): r is { row: string; total: number } => r !== null)
    // `--limit` BINDS TO THE CALL THAT GAVE IT, never to the scope (D-14).
    //
    // Re-applying it on continuation would make it a PAGE SIZE, which is the thing D-14 removed:
    // "A view returns its whole scope ... the 48 KiB bound alone divides a scope." It would also
    // be unescapable — §4.3 rejects a cursor mixed with any selection flag, so an agent that once
    // said `--limit 3` could never ask for more without abandoning the walk. That is precisely the
    // "session setting becomes hidden state the agent forgets it set" the pre-field poll rejected
    // (§10.6). So a continuation returns the rest of the scope, bounded only by the byte budget.
    const fill = fillPage(built.map((b) => b.row), offset === 0 ? scope.selector.limit : null)
    const unshown = built.slice(fill.shown.length).map((b) => b.total)
    const remainder = formatRemainder(unshown)

    const first = offset + 1
    const last = offset + fill.shown.length
    const bands = scope.selector.bands.length > 0 ? ` · band ${scope.selector.bands.join(",")}` : ""
    const sort = scope.selector.sort === "size" ? " · sort size" : ""
    const state_ = remainder === null ? "exhausted" : "continue"
    const header = `${scope.view}${bands}${sort} · rows ${first}-${last} of ${scope.members.length} · ${state_}`

    const lines = [header, "", ...fill.shown]
    if (remainder !== null) {
        lines.push("", remainder)
        lines.push(`continue: icm-cmd enumerate --after ${encodeCursor(scope.id, last)}`)
    }
    return { text: lines.join("\n"), remainderReported: remainder !== null }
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
 * The row reports protection, holds, address availability, queued work and withholding.
 * An absent protection field is not a complete targetability verdict; applicability and
 * address availability remain independent. No `eligible` token is rendered.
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
 *   re-refinement   `occ.reRefinementGrantRequired` (frozen FORM) + the live grant — §5.2's own
 *                   second grant relation, which never consults the tool name
 *   file            the cache entry's parameters — needs the entry, so it is asked after the three above
 *
 * and ONLY when none of them explains the absence is a missing entry read as eviction. That keeps
 * the two epistemic states distinct — one known-protected, the other undecidable — rather than
 * collapsing them into a single "not protected" answer that is right for one by luck.
 *
 * WHY RE-REFINEMENT IS ONE OF THEM. §5.3 line 685 states source 1 as TWO relations — "the S-list
 * tool-name relation **and** journal-body re-refinement" — and this function implemented only the
 * first. A journal body is ICM's own extract-distilled content: `inject.ts:574` keeps it out of
 * `manageableIdMap` until a grant re-admits it, and `body-protected.ts` counts it in the ambient
 * column. Omitting it here made the two surfaces contradict each other on the same occurrences —
 * `<context-topology>` counting them as `body-protected` while the row that exists to help the agent
 * FIND them rendered no `protected:` field, which line 679 defines as "currently eligible". The
 * field-witnessed consequence was an agent targeting such a ref and receiving `no matching tool
 * output` — false, since the output exists and merely wants promotion.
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

    // APPLICABILITY IS ASKED HERE, ONCE, SO EVERY ARM INHERITS IT (§5.3 line 679; §4.3 line 487).
    //
    // The contract scopes the row's silence to "every enabled operation THAT APPLIES TO ITS FORM",
    // so an arm may only claim an operation that exists for this occurrence. Gating the helper
    // rather than each caller is the whole fix for defect (a): the step hold, the user-container
    // hold, the re-refinement relation, the file hold and the S-name relation all add body
    // operations through here, and every one of them previously claimed both regardless of form.
    //
    // NOT A SINGLE BIT. `raw-terminal`'s `ordinary-error`, `question-completed`, `question-error`,
    // `edit-*` and `write-*` forms are prune-supported and extract-distill-rejected, so a lone
    // "body-operable" flag would either suppress a real prune protection or keep a false
    // extract-distill one.
    //
    // WHICH OCCURRENCES ACTUALLY CHANGE, measured rather than inferred from the S list. `classifyForm`
    // (`active-representation.ts:147-151`) maps only THREE tool names off `ordinary` — `question`,
    // `edit`, `write` — so of the pre-CP-ctx-067 S default (shipped S is now empty) it is those three
    // whose completed calls move from
    // `extract-distill/prune` to `prune`. `task`, `multiedit`, `apply_patch` and `skill` are
    // `ordinary-completed` and are UNCHANGED. The population is wider in a different direction
    // instead: ANY tool whose call ERRORS resolves `ordinary-error`, which is prune-only — which is
    // why an errored `task` or `skill` row also changes. An earlier form of this comment said the S
    // default "is made of exactly those forms", which is false for four of its seven members; two
    // lists looked co-extensive and the inference was asserted without being measured.
    //
    // A spent `journal-prune` stub is operable under NEITHER operation, which is why its row now
    // falls silent — and so are `journal-part-removed`, `nonterminal`, `absent`, `external-bodyless`
    // and both `legacy-opaque-*` forms.
    //
    // COMPRESS IS NOT GATED BY IT, and that asymmetry is the point rather than an omission: compress
    // removes MESSAGES, so it applies to every occurrence whatever its body form. A spent stub's
    // containing message is still compressible, and saying so is true.
    const bodyOps = (): void => {
        if (enabled.distill && occ.bodyOperable.distill) protectedOps.add("extract-distill")
        if (enabled.prune && occ.bodyOperable.prune) protectedOps.add("prune")
    }
    const everyOp = (): void => {
        bodyOps()
        if (enabled.compress) protectedOps.add("compress")
    }

    // --- POSITIVE REASON 1: a step hold, established without the cache entry -------------------
    //
    // CP-ctx-066 P6(a) — TWO CASES, told apart by the cache. An output inside the hold that the
    // tool cache has NOT admitted is out of every operation's reach: the body tools resolve through
    // the cache, and compress holds its message. An output inside the hold that the cache HAS
    // admitted was admitted before its hold applied — during an in-session reset, which bypasses
    // the hold, or before an `/undo` rewound the step count each transform recomputes from the
    // transcript — and the cache never re-ages an admitted entry (`tool-cache.ts:87-102`). The body
    // tools treat it like any cached output, so the hold claims only compress, which still holds
    // its message (`compress.ts:364-390`), and the relations below decide its body operations as
    // for any cached output. Cache presence grants nothing by itself.
    const stepHeld = occ.step !== undefined && isStepProtected(state, config, occ.step)
    if (stepHeld && state.toolParameters?.get(callId) === undefined) {
        everyOp()
        return { protectedOps: orderOps(protectedOps), hold: "step", deadAddress: false, queued, withheld }
    }
    if (stepHeld && enabled.compress) protectedOps.add("compress")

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

    // One grant answers BOTH of source 1's relations (§5.2: "honouring per-phase promotion and
    // `allPromoted`"), read LIVE here while the form it releases was frozen at capture.
    const granted = state.allPromoted === true || state.promotedCallIds?.has(callId) === true

    // --- POSITIVE REASON 3: journal-body re-refinement — source 1's OTHER relation -------------
    // ASKED ABOVE THE RESIDUAL, and the position is §5.1's ruling rather than a preference. Its
    // Tool-cache row: eviction "removes the tool NAME as well as the address ... while a journal
    // body's re-refinement relation, which never consults the name, stays fully decidable.
    // Eviction's effect is therefore FORM-DEPENDENT, and any surface deriving protection from this
    // input must distinguish 'decided out' from 'undecidable'". Asked BELOW, it would return `[]`
    // for an evicted journal body and an evicted raw body alike — one answer right for one form by
    // luck, the exact collapse the ruling exists to prevent. BODY OPS ONLY: the relation governs
    // body reach, and managed content remains an ordinary compress candidate.
    if (!granted && occ.reRefinementGrantRequired) bodyOps()

    const entry = state.toolParameters?.get(callId)

    // --- THE RESIDUAL: no positive reason accounts for the absent name -------------------------
    // The dead address is reported whatever the form; what the form decides is whether a DECIDED
    // protection travels beside it. An evicted RAW body carries none — its relation is undecidable
    // and the row declines to claim it — while an evicted JOURNAL body carries the one relation
    // eviction cannot hide. Returning a bare `[]` here would discard that.
    if (entry === undefined) {
        return { protectedOps: orderOps(protectedOps), hold: null, deadAddress: true, queued, withheld }
    }

    // --- POSITIVE REASON 4: a protected file pattern, which promotion never lifts --------------
    if (isProtected(getFilePathsFromParameters(entry.tool, entry.parameters), config.protectedFilePatterns)) {
        everyOp()
        return { protectedOps: orderOps(protectedOps), hold: "file", deadAddress: false, queued, withheld }
    }

    // --- SOURCE 1: the tool-NAME half of the grant relation (§5.2's column, per occurrence) -----
    if (!granted && configuredTool(config.tools.settings.protectedTools, entry.tool)) bodyOps()

    // --- SOURCE 3: the compress relation, which `body-protected.ts` never reads -----------------
    // GATED ON THE SAME LIVE GRANT AS SOURCE 1 — defect (b). The real tool applies its C-name
    // protection with an explicit promotion override: `compress.ts:364-370` protects only when
    // `protectedTools.includes(toolName) && !state.allPromoted && !state.promotedCallIds.has(...)`,
    // under its own comment "Protection check with promotion override (§5.5)". This row read
    // authority LIVE for body operations and FROZEN for compress in the same breath, so a promoted
    // occurrence reported `protected: compress` while compress would have accepted it — against
    // `system.md:21` and CP-047 §4.4's rule that authority is read live and never cached.
    //
    // The FILE and STEP holds above are deliberately unaffected: compress checks those first, in
    // `hardHeldToolIds`, BEFORE the grant, so they survive promotion there exactly as they do here.
    if (enabled.compress && !granted && configuredTool(config.tools.compress.protectedTools, entry.tool)) {
        protectedOps.add("compress")
    }

    // CP-ctx-066 P6(a) — a cached output inside the hold. `(step)` names why compress holds it
    // when compress is its only protected operation; otherwise the relation that protects its body
    // operations labels the row, as it would for any cached output.
    const holdOnlyCompress = stepHeld && protectedOps.size === 1 && protectedOps.has("compress")
    return {
        protectedOps: orderOps(protectedOps),
        hold: holdOnlyCompress ? "step" : null,
        deadAddress: false,
        queued,
        withheld,
    }
}

/**
 * A region's exceptions.
 *
 * Its body relations are TWO, exactly as `regionGrantMissing` composes them: its source task's tool
 * NAME, which for a callback region is always `task` (`inject.ts:505` decides it with the same
 * literal), and the journal-body re-refinement its FORM may require regardless of that name. Its
 * grant is keyed by `regionGrantKey` — the spine's `grantKey`, never its `regionKey`. Asking the
 * grant store in the census domain "misses every time while reading as a plain set lookup"
 * (`body-protected.ts:92-101`).
 *
 * AN ABSENT `grantKey` CLAIMS PROTECTION — it does not decline to. `granted` is
 * `allPromoted || (occ.grantKey !== undefined && …)`, so a missing key yields `granted === false`,
 * `!granted` is true, and both relations fire. That is the safe direction, because the row never
 * claims false ELIGIBILITY; what it declines to claim is eligibility, not protection. An earlier
 * form of this sentence said the opposite of what the code does — the comment-states-a-reason-while-
 * the-code-tests-a-proxy shape this file's own §5.1 ruling exists to prevent — and it became
 * load-bearing when the compress arm below started consulting the same `granted`.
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

    // EITHER relation protects, and neither substitutes for the other.
    //
    // THE TWO ARMS ARE INDEPENDENT, AND NEITHER MASKS THE OTHER. The NAME arm follows
    // `tools.settings.protectedTools`, which replaces rather than unions at each config layer
    // (grounding §3.3). The FORM arm is `occ.reRefinementGrantRequired`, frozen by the spine from
    // the one predicate, which since CP-ctx-067 Part A holds only while `protectedDistilledOutputs`
    // is on. Under the shipped default both are off (empty list, key false), so a journal-body
    // region is unprotected; with only the key on, the form arm alone keeps the row true, which is
    // why it is asked here rather than inferred from the name arm.
    // Applicability first, on the REGION matrix (§5.2) — the tool matrix would lose the row that
    // gives `overflow-withheld` and the reserved `storage-only` one bodyless arm. Defect (a) on the
    // region side: the `task`-NAME limb previously claimed both body operations regardless of form,
    // so a bodyless or spent region reported a protection no grant could convert into an operation.
    if (
        !granted &&
        (occ.reRefinementGrantRequired || semanticToolInList(config.tools.settings.protectedTools, "task"))
    ) {
        if (enabled.distill && occ.bodyOperable.distill) protectedOps.add("extract-distill")
        if (enabled.prune && occ.bodyOperable.prune) protectedOps.add("prune")
    }
    // Defect (b), region side: `compress.ts:538-548` computes `granted` from `regionGrantKey` and
    // skips its C-name protection when it holds, so the row must consult the same grant. `granted`
    // above is already keyed by `occ.grantKey` — the same domain — so this is that one condition.
    if (enabled.compress && !granted && semanticToolInList(config.tools.compress.protectedTools, "task")) {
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
    config: PluginConfig,
    enabled: EnabledOps,
): RowAuthority {
    const protectedOps = new Set<EnabledOp>()
    // CP-ctx-067 Part A — the block relation holds only while configured (`compressedBlocksProtected`,
    // the relation's one home); off, a block row carries no `protected:` field.
    if (enabled.prune && compressedBlocksProtected(config)) {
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
 * parenthetical only when promotion cannot release it.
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
              : blockAuthority(occ, state, config, enabled)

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
    // CP-ctx-065 §7.4 — enumerate gains nothing for notices: a notice's text stays `text`, exactly
    // as it read when the census counted it under `user`.
    const textTokens = msg.columns.user + msg.columns.notices + msg.columns.assistant
    if (textTokens > 0) classes.push(`text ~${formatTopologyTokens(textTokens)}`)
    if (msg.columns.reasoning > 0) classes.push(`reasoning ~${formatTopologyTokens(msg.columns.reasoning)}`)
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

/**
 * CP-ctx-099: the row before which ICM's staged application changes nothing, declared to Core in `project`
 * (`Projection.cacheAnchor`, feature "cache-anchor") so Core can keep one cache breakpoint there.
 *
 * Why. Core's Anthropic layout keeps one conversation breakpoint, at the newest message, and Anthropic finds an entry
 * only at or within 20 positions before a breakpoint. So an application that edits further back made the next request
 * rewrite everything after the system prompt (104 of 137 field applications, Nov 25-27). A breakpoint placed inside a
 * prefix the request already reads creates a readable entry at no write cost, and an entry outlives its TTL only
 * while it is marked on every request (the report's T1/T2, 2026-11-27). So ICM names, on every request while a queue
 * is staged and on the requests after an accepted application of it, the last row the application leaves unchanged.
 * It names that row on one request more (R14): the successor of the request that carried it after the application,
 * known by that request's own reading. The provider sometimes returns no entry at the applying request's tail; the
 * held row keeps an earlier entry in reach.
 *
 * Content never changes: a marker changes nothing the model reads. One rule for cost (CP-ctx-099 §0): a declined anchor
 * leaves Core's ordinary layout; an emitted one moves one marker slot and promises no particular read or billed write.
 * Every entry point here is total: an exception yields no anchor and a debug line.
 *
 * Process memory only, keyed by the session slot object. The staged queue does not survive a restart
 * (context-management:1987), so neither do its anchors (CP-ctx-099 D9).
 */
import type { Message } from "@opencode/ai/effect"
import type { StagedOperation } from "../../state/types"
import { isBlockPrune, isRegionExtractDistill, isRegionPrune, regionTargetsOf } from "../../state/staged-queue"
import { buildRawMessageIndex } from "../../messages/active-representation"
import { admittedCompressBlocks } from "./applied-call-display"
import type { PolicyBasis } from "./policy-view"
import type { Projection, Reading } from "./owner-contract"
import type { OwnApplicationTransition } from "./cold-selection"

/** Core's feature name for `Projection.cacheAnchor` (CP-ctx-099 §2.1). */
export const CACHE_ANCHOR_FEATURE = "cache-anchor"
/** A pending anchor dispatched this many times without a reading prepared after its application is dropped (D15). */
export const PENDING_DISPATCH_CAP = 3

/** The row a `Projection.cacheAnchor` names (`owner-contract.ts`, mirrored from C0 a39968a9be). */
export type AnchorRow = NonNullable<Projection["cacheAnchor"]>["row"]
type AnchorSources = ReadonlyMap<Message, { readonly row: AnchorRow; readonly item?: number }>
/** A declared row and its stored seq, so two anchors compare without a request. `walkedFrom`: the row selected before
 * the tool-result follower walk-back moved the declaration to this one (R13). */
export interface Anchor { readonly row: AnchorRow; readonly seq: number; readonly walkedFrom?: AnchorRow }
export interface CacheAnchorLog { debug(message: string, data?: Record<string, unknown>): void }

/**
 * What a staged operation will change, by the identities it records (lib/state/types.ts).
 * - `rows`, `calls`, `blocks`: targets that must all resolve, or the operation is unbounded (D6).
 * - `start`: a compress range's own start (its anchor row, and the carriers of the blocks it consumes). The range is
 *   contiguous from there, so at least one must resolve; the rows and calls inside it (`inside`) then only lower the
 *   bound where they resolve.
 * - `staging`: the staging call's row, which carries the operation's own applied-call display (CP-ctx-090 pair,
 *   CP-ctx-083 stub, CP-ctx-097 removal). It is created after every target it names, so it never lowers the bound;
 *   it is counted where it resolves.
 */
export interface OperationTargets {
    readonly rows: readonly string[]
    readonly calls: readonly string[]
    readonly blocks: readonly number[]
    readonly start?: { readonly rows: readonly string[]; readonly blocks: readonly number[] }
    readonly inside?: { readonly rows: readonly string[]; readonly calls: readonly string[] }
    readonly staging: readonly string[]
}

export function operationTargets(op: StagedOperation): OperationTargets {
    const staging = op.authoredKey?.messageId ? [op.authoredKey.messageId] : []
    if (isBlockPrune(op)) return { rows: [], calls: [], blocks: op.blocks.map((block) => block.blockId), staging }
    if (isRegionPrune(op) || isRegionExtractDistill(op))
        return { rows: regionTargetsOf(op).map((target) => target.parentMessageId), calls: [], blocks: [], staging }
    if (op.tool === "prune") return { rows: [], calls: op.callIDs, blocks: [], staging }
    if (op.tool === "extract-distill") return { rows: [], calls: [op.callID], blocks: [], staging }
    return { rows: [], calls: [], blocks: [], staging,
        start: { rows: [op.anchorMessageId], blocks: op.consumedBlockIds },
        inside: { rows: op.manageableMessageIds, calls: op.manageableToolIds } }
}

/** The queue's identity: each operation's seq, tool and targets, so a partial supersession that edits an operation's
 * targets in place (prune `callIDs`) is a new queue. */
export function queueKey(ops: readonly StagedOperation[]): string {
    return JSON.stringify(ops.map((op) => [op.seq, op.tool, operationTargets(op)]))
}

/** Stored positions from one raw policy read, and the application co-effects it shows. */
export interface BoundTable {
    readonly row: (id: string) => number | undefined
    readonly block: (blockId: number) => number | undefined
    readonly call: (callID: string) => number | undefined
    /** The lowest seq a deliberate application changes beyond its own targets (C1 step 3), or Infinity; "unbounded"
     * when a co-effect's position is unknown (review r2 M05). */
    readonly coEffects: number | "unbounded"
    /** The basis's indexed read missed a leaf after the table was built (S2): the table is no longer usable. */
    readonly missed: () => boolean
}

type BasisView = Pick<PolicyBasis, "view" | "policyGraph" | "mapped" | "indexed" | "revision">
const tables = new WeakMap<object, BoundTable | null>()

/** The basis's table, built once per basis object. `null` when the basis read an unloaded leaf (S2): unusable. */
export function boundTable(basis: Omit<BasisView, "revision">): BoundTable | null {
    const known = tables.get(basis)
    if (known !== undefined) return known && !known.missed() ? known : null
    const rows = new Map<string, number>()
    for (const row of basis.view.rows) rows.set(row.id, row.seq)
    const carriers = new Map<string, number>()
    for (const record of basis.view.records)
        if (record.kind === "carrier" && !record.retired && record.anchorSeq !== undefined) carriers.set(record.id, record.anchorSeq)
    for (const [id, seq] of carriers) if (!rows.has(`ctx_${id}`)) rows.set(`ctx_${id}`, seq)
    // The compiler's own call identity (records/compile.ts `resolveTargetIdentity`), user shell rows included.
    const calls = buildRawMessageIndex(basis.mapped.messages).toolsByCallId
    let coEffects: number | "unbounded" = Infinity
    const lower = (seq: number | undefined) => {
        if (coEffects === "unbounded") return
        coEffects = seq === undefined ? "unbounded" : Math.min(coEffects, seq)
    }
    // CP-ctx-090 D4 / CP-ctx-097: a deliberate application admits every block overflow created since the last one, and
    // converts (or removes) their calls. A block's carrier precedes its creating call, so its anchor bounds that change.
    const admitted = admittedCompressBlocks(basis.view)
    for (const record of basis.view.records) {
        const meta = record.meta as { kind?: unknown; blockId?: unknown } | undefined
        if (record.kind === "carrier" && !record.retired && (meta?.kind === "exact-compress" || meta?.kind === "legacy-compress") &&
            Number.isSafeInteger(meta.blockId) && !admitted.has(meta.blockId as number))
            lower(record.anchorSeq)
        // The application's withholding recovery can restore any live withheld output; an unknown target is unbounded.
        if (meta?.kind === "withholding" && !record.retired)
            for (const target of record.targets) lower(rows.get(target))
    }
    const missed = () => basis.indexed?.missed() === true
    const table: BoundTable | null = missed() ? null : { missed,
        row: (id) => rows.get(id),
        block: (blockId) => { const carrier = basis.policyGraph.carriers.get(blockId); return carrier === undefined ? undefined : carriers.get(carrier) },
        call: (callID) => { const parent = calls.get(callID)?.parentMessageId; return parent === undefined ? undefined : rows.get(parent) },
        coEffects,
    }
    tables.set(basis, table)
    return table
}

/** The lowest seq the staged queue's application changes, or why it cannot be bounded. */
export function stagedBound(ops: readonly StagedOperation[], table: BoundTable): number | "unbounded" {
    if (table.coEffects === "unbounded") return "unbounded"
    let earliest = table.coEffects
    const known = (seqs: readonly (number | undefined)[]) => seqs.filter((seq): seq is number => seq !== undefined)
    for (const op of ops) {
        const targets = operationTargets(op)
        const required = [...targets.rows.map(table.row), ...targets.calls.map(table.call), ...targets.blocks.map(table.block)]
        // A target that must resolve and does not leaves the operation unbounded (D6).
        if (required.some((seq) => seq === undefined)) return "unbounded"
        // A compress's start is its anchor row, which staging resolves, a block start included (compress.ts
        // `resolveAnchorMessageId`); the blocks it consumes are anywhere in the range, so each must resolve too, but none
        // stands in for the start (review r2 M05).
        const start = targets.start ? known(targets.start.rows.map(table.row)) : []
        if (targets.start && start.length !== targets.start.rows.length) return "unbounded"
        const blocks = targets.start ? targets.start.blocks.map(table.block) : []
        if (blocks.some((seq) => seq === undefined)) return "unbounded"
        const lower = [...(required as number[]), ...start, ...(blocks as number[]), ...known(targets.staging.map(table.row)),
            ...(targets.inside ? known([...targets.inside.rows.map(table.row), ...targets.inside.calls.map(table.call)]) : [])]
        if (!lower.length) return "unbounded"
        earliest = Math.min(earliest, ...lower)
    }
    return earliest
}

/** The anchor for a bound: the source row of the last request message, not a system message, sourced to a row with a
 * known seq below `earliest`, before the first sourced message whose seq is unknown or not below it. None when the
 * bound reaches the request's first user message, whose first text a request transform can copy into a system-level
 * header (D14). */
export function selectAnchor(earliest: number, messages: readonly Message[], sources: AnchorSources,
    seqOf: (row: string) => number | undefined): Anchor | "first-user" | "none-before" {
    let anchor: Anchor | undefined
    let firstUser: number | undefined
    for (const message of messages) {
        const source = sources.get(message)
        if (!source) continue
        const seq = seqOf(source.row)
        if (firstUser === undefined && message.role === "user" && seq !== undefined) firstUser = seq
        if (seq === undefined || seq >= earliest) break
        if (message.role !== "system") anchor = { row: source.row, seq }
    }
    if (firstUser === undefined || earliest <= firstUser) return "first-user"
    return anchor ?? "none-before"
}

/**
 * CP-ctx-099 R13, the staged follower after which a tool_result anchor missed in the field (report
 * `2026-11-30T09-32_report_cache-anchor-tool-result-miss.md`): an assistant message whose first Anthropic block is
 * signed thinking and which carries a local tool call, `[thinking, ..., tool_use]` on the wire. When the application
 * then puts a compressed block, a user message, right after the tool result, the provider returned no entry at the
 * marked block in 10 of 11 such cases; text anchors with the same change read 14 of 14. The mechanism is unconfirmed,
 * so the predicate is kept narrow and lives only here. It reads the first part Core's Anthropic lowering emits (blank
 * text emits nothing): signed reasoning is thinking; anything else first, including unsigned or redacted reasoning and
 * native compaction, is not identified as the pattern (review r7 M02). A signature is read as Core's lowering reads it:
 * `encrypted`, else the signature under the serving request's provider-metadata key (`servingMetadataKey`); a present
 * but blank `encrypted` wins and is no signature. With no key, nothing is identified.
 */
export function isToolResultMissFollower(message: Message | undefined, metadataKey: string | undefined): boolean {
    if (message?.role !== "assistant") return false
    const first = message.content.find((part) => part.type !== "text" || part.text.trim().length > 0)
    return first?.type === "reasoning" && signedThinking(first, metadataKey)
        && message.content.some((part) => part.type === "tool-call" && part.providerExecuted !== true)
}
function signedThinking(part: Message["content"][number], metadataKey: string | undefined): boolean {
    if (metadataKey === undefined) return false
    const reasoning = part as { readonly encrypted?: string; readonly providerMetadata?: Record<string, unknown> }
    const fromMetadata = (reasoning.providerMetadata?.[metadataKey] as { readonly signature?: unknown } | undefined)?.signature
    const signature = reasoning.encrypted ?? (typeof fromMetadata === "string" ? fromMetadata : undefined)
    return typeof signature === "string" && signature.trim().length > 0
}
/** The key Core's Anthropic lowering reads reasoning signatures under: the request route's `providerMetadataKey`, else
 * its provider (acf-opencode 1375574 `anthropic-messages.ts`; the same key and signature reading at 09a6cf0d73, CP-ctx-101 C7). */
export function servingMetadataKey(request: { readonly model?: unknown }): string | undefined {
    const model = request.model as { readonly provider?: unknown; readonly route?: { readonly providerMetadataKey?: unknown } } | undefined
    const key = model?.route?.providerMetadataKey ?? model?.provider
    return typeof key === "string" ? key : undefined
}
/** The `walkback` value on the dispatched debug line when the rule below moved the declaration. */
export const WALKBACK_TOOL_RESULT_FOLLOWER = "tool-result-follower"

/** Core's rule for a part that can carry an inline marker (acf-opencode `anthropic-marker.ts` `emits`, CP-ocp-126). */
function emitsMarker(part: Message["content"][number], role: Message["role"]): boolean {
    if (part.type === "text") return (role === "user" || role === "assistant") && part.text.trim().length > 0
    if (part.type === "media") return role === "user"
    return part.type === "tool-result" && role === "tool" && part.providerExecuted !== true
}

/** Where Core would key a declared row in this request (CP-ocp-126 `resolveCacheAnchor`, acf-opencode 1375574; that file and
 * `anthropic-marker.ts` are unchanged at 09a6cf0d73, CP-ctx-101 C7): the
 * kind of key and the index of the message it marks, or undefined when Core would key nothing. A prediction from the
 * same array Core resolves on, used only to choose between two rows; Core's own resolution still governs. */
export function predictedCoreKey(messages: readonly Message[], sources: AnchorSources, row: AnchorRow):
    { readonly kind: "tool-result" | "message"; readonly index: number; readonly id?: string } | undefined {
    let candidate = -1
    for (let i = messages.length - 1; i >= 0; i--) if (sources.get(messages[i]!)?.row === row) { candidate = i; break }
    if (candidate < 0) return undefined
    // Core's request-only cutoff (`Message.requestOnly`, not in the type ICM compiles against).
    const cutoff = messages.findIndex((message) => (message as { readonly requestOnly?: boolean }).requestOnly === true)
    if (cutoff >= 0 && candidate >= cutoff) return undefined
    for (let i = candidate; i >= 0; i--) {
        const message = messages[i]!
        const part = message.content.findLast((part) => emitsMarker(part, message.role))
        if (!part) continue
        if (part.type === "tool-result") return { kind: "tool-result", index: i, id: part.id }
        if (message.id !== undefined) return { kind: "message", index: i }
    }
    return undefined
}

/** Whether a staged compress range starts at `row` itself: its carrier is then placed at that row, so the application
 * puts the new compressed block, a user message, where the row was. Only the range's own start row counts (review r7
 * S01): a consumed block or a compiler-moved start does not establish where the new block lands, and an in-place prune
 * or extract-distill of the row leaves it. */
export function compressStartsAt(ops: readonly StagedOperation[], row: string): boolean {
    return ops.some((op) => operationTargets(op).start?.rows.includes(row) === true)
}

/**
 * CP-ctx-101 C7 (review S6). Since the v2.4.3 merge (acf-opencode 09a6cf0d73), Core's Anthropic lowering holds a tool-change marker (a system
 * message carrying `tools`) that sits between a tool call and its result and releases it just before the next assistant
 * message (`anthropic-messages.ts` `releaseHeld`), so on the wire the result is followed by that marker, not by the
 * follower this request shows next to it. The request is then the shape where a marker follows the result, which the
 * rule leaves alone. Planning may instead fold the marker into the request's tools (`tool-updates.ts`); the anchor is
 * then kept where a walk-back might have helped: a conservative miss, no worse than before the rule.
 */
export function heldToolUpdateAcross(messages: readonly Message[], resultIndex: number, callID: string | undefined): boolean {
    let callAt = -1
    for (let i = resultIndex - 1; i >= 0; i--) {
        const message = messages[i]!
        if (message.role === "assistant" && message.content.some((part) => part.type === "tool-call" && part.id === callID)) {
            callAt = i
            break
        }
    }
    for (let i = callAt + 1; i < resultIndex; i++) {
        const message = messages[i]!
        if (message.role === "system" && (message as { readonly tools?: unknown }).tools !== undefined) return true
    }
    return false
}

export type WalkBack =
    | { readonly kind: "walked"; readonly anchor: Anchor }
    | { readonly kind: "kept"; readonly reason: "no-eligible-row" | "no-message-id" | "ambiguous-id" | "core-key" | "before-first-user" }
    | { readonly kind: "not-applicable" }
const NOT_APPLICABLE: WalkBack = { kind: "not-applicable" }

/**
 * CP-ctx-099 R13. When all three hold in this request:
 * 1. Core would key the selected anchor at a client tool_result: the row's own last request message, a tool message
 *    whose result ID the request carries once (review r7 S02);
 * 2. the message after that tool message is the miss follower (`isToolResultMissFollower`);
 * 3. that follower's row is the earliest change, and a staged compress range starts at it (`startsBlock`), so the
 *    application puts a compressed block right after the tool result;
 * declare instead the nearest earlier row, in request order, whose last request message carries text (or user media)
 * that Core keys by message: a user row, a `ctx_` carrier or an assistant row with nonblank text. A carrier presented
 * before the tool row can share its seq (review r7 M01); every row before the selected one is below the change. The
 * walk goes back only, from the selected row, through rows this request presents. Where no such row exists, or Core
 * would not key the one found (no ID, an ID twice in the request, a different predicted key) or it precedes the first
 * user message, the selected anchor is kept: no worse than before.
 */
export function toolResultFollowerWalkBack(anchor: Anchor, earliest: number, messages: readonly Message[], sources: AnchorSources,
    seqOf: (row: string) => number | undefined, startsBlock: (row: AnchorRow) => boolean, metadataKey: string | undefined): WalkBack {
    const key = predictedCoreKey(messages, sources, anchor.row)
    if (key?.kind !== "tool-result" || sources.get(messages[key.index]!)?.row !== anchor.row
        || messages.findLastIndex((message) => sources.get(message)?.row === anchor.row) !== key.index) return NOT_APPLICABLE
    let results = 0
    for (const message of messages) if (message.role === "tool")
        for (const part of message.content) if (part.type === "tool-result" && part.id === key.id) results++
    if (results !== 1) return NOT_APPLICABLE
    const follower = messages[key.index + 1]
    if (!isToolResultMissFollower(follower, metadataKey)) return NOT_APPLICABLE
    if (heldToolUpdateAcross(messages, key.index, key.id)) return NOT_APPLICABLE
    const followerRow = sources.get(follower!)?.row
    if (followerRow === undefined || seqOf(followerRow) !== earliest || !startsBlock(followerRow)) return NOT_APPLICABLE
    let firstUser: number | undefined
    for (const message of messages) {
        const source = sources.get(message)
        const seq = source ? seqOf(source.row) : undefined
        if (message.role === "user" && seq !== undefined) { firstUser = seq; break }
    }
    const first = messages.findIndex((message) => sources.get(message)?.row === anchor.row)
    const seen = new Set<string>([anchor.row])
    for (let i = first - 1; i >= 0; i--) {
        const message = messages[i]!
        const row = sources.get(message)?.row
        if (row === undefined || seen.has(row)) continue
        // The first message met for a row, walking back, is the row's last request message.
        seen.add(row)
        const seq = seqOf(row)
        if (message.role === "system" || seq === undefined || seq >= earliest) continue
        if (!message.content.some((part) => part.type !== "tool-result" && emitsMarker(part, message.role))) continue
        if (message.id === undefined) return { kind: "kept", reason: "no-message-id" }
        if (messages.filter((other) => other.id === message.id).length !== 1) return { kind: "kept", reason: "ambiguous-id" }
        const target = predictedCoreKey(messages, sources, row)
        if (target?.kind !== "message" || target.index !== i) return { kind: "kept", reason: "core-key" }
        if (firstUser === undefined || seq < firstUser) return { kind: "kept", reason: "before-first-user" }
        return { kind: "walked", anchor: { row, seq, walkedFrom: anchor.row } }
    }
    return { kind: "kept", reason: "no-eligible-row" }
}

/**
 * CP-ctx-099 R14. Why the row the applying request carried is not held on the next request, or undefined to hold it:
 * - `absent`: the request no longer presents the row;
 * - `first-user`: the row's last request message precedes the request's first user message (ICM's D14 policy, not a
 *   Core decline);
 * - `core-key`: Core would key nothing for the row (`resolveCacheAnchor`); or, for a walked-back row, not the row's own
 *   message (R13);
 * - `ambiguous-id`: Core's endpoint lookup would find the key more than once: the ID on another user or assistant
 *   message, or the result ID on another client tool result (acf-opencode 1375574 `packages/ai/src/cache-anchor.ts`).
 * A row that passes can still go unmarked: the route, manual hints, the donor and tail slots and a base-URL or body
 * override are Core's gates, not predicted here (review r8 S02).
 */
export function heldDecline(anchor: Anchor, messages: readonly Message[], sources: AnchorSources):
    "absent" | "first-user" | "core-key" | "ambiguous-id" | undefined {
    const last = messages.findLastIndex((message) => sources.get(message)?.row === anchor.row)
    if (last < 0) return "absent"
    const firstUser = messages.findIndex((message) => message.role === "user" && sources.has(message))
    if (firstUser < 0 || last < firstUser) return "first-user"
    const key = predictedCoreKey(messages, sources, anchor.row)
    if (!key || (anchor.walkedFrom !== undefined && (key.kind !== "message" || key.index !== last))) return "core-key"
    let count = 0
    if (key.kind === "tool-result") {
        for (const message of messages) if (message.role === "tool")
            for (const part of message.content) if (part.type === "tool-result" && emitsMarker(part, "tool") && part.id === key.id) count++
    } else {
        const id = messages[key.index]!.id
        for (const message of messages) if ((message.role === "user" || message.role === "assistant") && message.id === id) count++
    }
    return count === 1 ? undefined : "ambiguous-id"
}

type TransitionView = OwnApplicationTransition["view"]
type ViewRecord = TransitionView["records"][number] & { readonly anchorSeq?: number }
const rowsOf = (view: TransitionView) => new Map(view.rows.map((row) => [row.id, row.seq] as const))
const recordsOf = (view: TransitionView) => new Map(view.records.map((record) => [record.id, record as ViewRecord] as const))

/** The lowest seq an existing record presents at, or undefined when any of its positions is unknown. Fail closed
 * (review r2 M06): every target must resolve, and a hide, which names no row, is placed by its carrier from its body. */
function presentedAt(id: string, rows: ReadonlyMap<string, number>, existing: ReadonlyMap<string, ViewRecord>, depth = 0): number | undefined {
    const record = existing.get(id)
    if (!record) return undefined
    if (record.kind === "hideCarrier") {
        const carrier = (record.record as { carrier?: unknown } | undefined)?.carrier
        return depth === 0 && typeof carrier === "string" ? presentedAt(carrier, rows, existing, 1) : undefined
    }
    const targets = record.targets ?? []
    if (!targets.length && record.anchorSeq === undefined) return undefined
    let lowest = record.anchorSeq ?? Infinity
    for (const target of targets) {
        const seq = rows.get(target)
        if (seq === undefined) return undefined
        lowest = Math.min(lowest, seq)
    }
    return lowest
}

/** The lowest seq an accepted commit changes: new records where they land, and every record it retires, supersedes or
 * closes. `undefined` when any landing position is unknown. */
export function footprint(transition: Pick<OwnApplicationTransition, "view" | "records" | "supersede" | "retire" | "closure">): number | undefined {
    const rows = rowsOf(transition.view), existing = recordsOf(transition.view)
    let lowest = Infinity
    const at = (seq: number | undefined) => { if (seq === undefined) return false; lowest = Math.min(lowest, seq); return true }
    for (const record of transition.records) {
        const placed = record.kind === "omit" ? record.intervals?.length ? at(Math.min(...record.intervals.map((interval) => interval.lo))) : false
            : record.kind === "carrier" ? at(record.anchor === undefined ? undefined : rows.get(record.anchor))
            : record.kind === "hideCarrier" ? record.carrier !== undefined && at(presentedAt(record.carrier, rows, existing))
            : record.target?.messageID !== undefined ? at(rows.get(record.target.messageID))
            : false
        if (!placed) return undefined
    }
    for (const id of [...transition.retire, ...transition.closure, ...transition.supersede.flatMap((edge) => edge.ids)])
        if (!at(presentedAt(id, rows, existing))) return undefined
    // A commit that changes nothing it can place (state only, or an execute whose queue all dropped) is not the predicted
    // application, so it arms nothing (review r2 M04).
    return Number.isFinite(lowest) ? lowest : undefined
}

/** The lowest seq presented by a record change in `view` after revision `after`, other than one made at `except` (the
 * transition's own commit): Infinity when there is none, undefined when one cannot be placed. A retired record stays in
 * Core's view with its retirement revision, so retirements count too (review r3 M02). */
export function changesSince(view: TransitionView, after: number, except: number): number | undefined {
    let rows: ReadonlyMap<string, number> | undefined, existing: ReadonlyMap<string, ViewRecord> | undefined
    let lowest = Infinity
    for (const record of view.records) {
        const created = record.createdSeq > after && record.createdSeq !== except
        const retired = record.retired !== undefined && record.retired.rev > after && record.retired.rev !== except
        if (!created && !retired) continue
        const seq = presentedAt(record.id, rows ??= rowsOf(view), existing ??= recordsOf(view))
        if (seq === undefined) return undefined
        lowest = Math.min(lowest, seq)
    }
    return lowest
}

/** A render's claim on the anchor state, taken before `project` awaits (review r3 M01). */
export interface RenderTicket { readonly slot: object; readonly token: object }
type Arming = "arm" | "no-operation" | "normalized"

interface SessionAnchors {
    /** The bound for the current queue, from one basis known current when it was computed (D5; review r3 M04). Only the
     * key, a weak basis reference and the earliest seq: the table is fetched again from its WeakMap with the supplied
     * basis, so session state holds no closure over the basis (review r4 S02). */
    bound?: { readonly key: string; readonly basis: WeakRef<object>; readonly earliest: number }
    staged?: Anchor
    /** The newest render's ticket token; `prepared` expires it (review r3 M01). */
    render?: object
    /** What the latest `project` declared, for the attempt it answered. */
    declared?: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number
        /** The answered request's message array: Core's fitted request keeps it, a re-render builds a new one (r2 M02). */
        readonly messages: WeakRef<readonly Message[]>; readonly key: string; readonly watermark?: number; readonly anchor: Anchor
        readonly source: "staged" | "pending" | "held" }
    /** The staged anchor that went out on a prepared request, for the queue it was computed from (D13; r2 M03), the
     * record watermark it went out at, and the render revision it presented (review r3 M02). */
    dispatched?: Anchor & { readonly key: string; readonly watermark?: number; readonly revision: number }
    /** `witness`: the latest final preparation, if it carried this pending anchor (review r8 M01): Core binds a reading to
     * its request's final preparation by assistant message, attempt and render revision. A later final preparation that
     * did not carry it ends the witness (r8 fold check). */
    pending?: { readonly anchor: Anchor; readonly revision: number; dispatches: number
        witness?: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number } }
    /** R14: the pending anchor the applying request carried, held on that request's successor, the request whose reading
     * is the witness's own: that request only, its retries and re-renders included. */
    held?: { readonly anchor: Anchor; readonly revision: number; readonly assistantMessageID: string; dispatches: number }
    /** Why the latest `project` declared nothing, for the attempt it answered; `prepared` logs it once for that request. */
    none?: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number
        readonly messages: WeakRef<readonly Message[]>; readonly reason: string; readonly cleared?: string }
    /** Why the last `staged` call found no anchor. */
    declined?: string
    logged?: string
}

/** Per-activation service. Keyed by the session slot object, so a released, handed-over or reloaded session's slot
 * takes its anchors with it. */
export function createCacheAnchors<Slot extends object>() {
    const entries = new WeakMap<Slot, SessionAnchors>()
    const entry = (slot: Slot) => { let value = entries.get(slot); if (!value) entries.set(slot, value = {}); return value }
    const once = (state: SessionAnchors, log: CacheAnchorLog | undefined, message: string, data: Record<string, unknown>) => {
        const key = `${message}${JSON.stringify(data)}`
        if (state.logged === key) return
        state.logged = key
        log?.debug(message, data)
    }
    const staged = (state: SessionAnchors, input: ProjectFacts, ops: readonly StagedOperation[],
        basis: BasisView | null | undefined, log?: CacheAnchorLog, watermark?: number): Anchor | undefined => {
        state.declined = undefined
        const decline = (reason: string, data: Record<string, unknown>) => {
            state.declined = reason
            once(state, log, "ICM cache anchor unavailable", { reason, ...data })
            return undefined
        }
        if (!ops.length) { state.bound = undefined; state.declined = "nothing-staged"; return undefined }
        const key = queueKey(ops)
        // A changed queue retires the evidence that its predecessor's anchor went out (r2 M03).
        if (state.dispatched && state.dispatched.key !== key) state.dispatched = undefined
        if (!basis) { state.bound = undefined; return decline("no-basis", { ops: ops.length }) }
        // review r3 M04: the retained basis is current for this render only if no record changed after it was read. A
        // state-only commit leaves the watermark (accounting's recordChangeRevision), so it keeps the basis usable.
        if (watermark !== undefined && !(basis.revision >= watermark)) {
            state.bound = undefined
            return decline("stale-basis", { basis: basis.revision, watermark })
        }
        // The table is cached per basis and rechecks a late index miss (review r2 M05, r3 M04).
        const table = boundTable(basis)
        if (!table) { state.bound = undefined; return decline("index-miss", { ops: ops.length }) }
        let bound = state.bound?.key === key && state.bound.basis.deref() === basis ? state.bound : undefined
        if (!bound) {
            state.bound = undefined
            const earliest = stagedBound(ops, table)
            if (earliest === "unbounded" || !Number.isFinite(earliest)) {
                return decline("unbounded", { ops: ops.length })
            }
            bound = state.bound = { key, basis: new WeakRef(basis), earliest }
        }
        const selected = selectAnchor(bound.earliest, input.request.messages, input.sources, table.row)
        if (typeof selected === "string") return decline(selected, { earliest: bound.earliest })
        const earliest = bound.earliest
        const walk = toolResultFollowerWalkBack(selected, earliest, input.request.messages, input.sources, table.row,
            (row) => compressStartsAt(ops, row), servingMetadataKey(input.request))
        if (walk.kind === "walked") return walk.anchor
        if (walk.kind === "kept") once(state, log, "ICM cache anchor walk-back kept", { reason: walk.reason, row: selected.row })
        return selected
    }
    /** An accepted application committed at `revision`, changing nothing below `lowest`, read through `view` (the
     * transition's own: execute's base or the floor's receipt): the dispatched staged anchor becomes pending if it lies
     * before every change, this one's and any made since it went out (D3/D13; review r3 M02). */
    const applied = (slot: Slot, revision: number, lowest: number | undefined, view: TransitionView | undefined,
        arming: Arming = "arm", log?: CacheAnchorLog) => {
        const state = entries.get(slot)
        if (!state) return
        const anchor = state.dispatched
        // Dispatch evidence is consumed by any application, armed or not (review r2 M03).
        state.dispatched = undefined
        // R14: a later application ends a hold; its own anchor starts a new cycle.
        if (state.held) {
            once(state, log, "ICM cache anchor cleared", { reason: "later-application", row: state.held.anchor.row, revision })
            state.held = undefined
        }
        // A change since the evidence went out, at or before it, invalidates the evidence before this application could
        // re-stamp it (review r3 M02). Without the transition's view nothing is proved.
        const since = (after: number) => view ? changesSince(view, after, revision) : undefined
        if (state.pending) {
            const seq = state.pending.anchor.seq, later = since(state.pending.revision)
            if (lowest === undefined || lowest <= seq || later === undefined || later <= seq) {
                once(state, log, "ICM cache anchor cleared", { reason: "later-application", row: state.pending.anchor.row, revision })
                state.pending = undefined
            }
        }
        if (!anchor) { once(state, log, "ICM cache anchor not armed", { reason: "not-dispatched", revision }); return }
        if (arming !== "arm") { once(state, log, "ICM cache anchor not armed", { reason: arming, revision }); return }
        if (lowest === undefined) { once(state, log, "ICM cache anchor not armed", { reason: "unbounded", revision }); return }
        if (anchor.seq >= lowest) { once(state, log, "ICM cache anchor not armed", { reason: "footprint-earlier", revision, row: anchor.row, footprint: lowest }); return }
        const between = since(anchor.revision)
        if (between === undefined || between <= anchor.seq) {
            once(state, log, "ICM cache anchor not armed", { reason: "intervening-change", revision, row: anchor.row, change: between ?? "unplaced" }); return
        }
        const own: Anchor = { row: anchor.row, seq: anchor.seq, ...(anchor.walkedFrom ? { walkedFrom: anchor.walkedFrom } : {}) }
        const earlier = state.pending && state.pending.anchor.seq <= own.seq ? state.pending.anchor : own
        state.pending = { anchor: earlier, revision: Math.max(revision, state.pending?.revision ?? 0), dispatches: 0 }
        once(state, log, "ICM cache anchor armed", { row: earlier.row, revision, footprint: lowest })
    }
    const notArmed = (slot: Slot, revision: number, reason: "operator" | "withholding-only", log?: CacheAnchorLog) => {
        const state = entries.get(slot)
        if (!state) return
        // The sweep's own selection can have changed any prefix: no dispatch or pending evidence survives it (review r3 M02).
        state.dispatched = undefined
        state.pending = undefined
        state.held = undefined
        once(state, log, "ICM cache anchor not armed", { reason, revision })
    }
    const inRequest = (row: AnchorRow, input: ProjectFacts) => {
        for (const message of input.request.messages) if (input.sources.get(message)?.row === row) return true
        return false
    }
    return {
        applied,
        /** An application that does not arm (the operator's sweep, a withholding-only batch) still changed presentation. */
        notArmed,
        /** A record commit that is not an application of the queue and that the record watermark may not reflect yet (the
         * preparation's applied-call writes): evidence at or after its footprint is discarded (review r3 M02). Never
         * throws. */
        changed(slot: Slot, revision: number, change: Parameters<typeof footprint>[0], log?: CacheAnchorLog) {
            try {
                const state = entries.get(slot)
                if (!state || (!state.pending && !state.dispatched && !state.held)) return
                const lowest = footprint(change)
                if (state.pending && (lowest === undefined || lowest <= state.pending.anchor.seq)) {
                    once(state, log, "ICM cache anchor cleared", { reason: "later-change", row: state.pending.anchor.row, revision })
                    state.pending = undefined
                }
                if (state.held && (lowest === undefined || lowest <= state.held.anchor.seq)) {
                    once(state, log, "ICM cache anchor cleared", { reason: "later-change", row: state.held.anchor.row, revision })
                    state.held = undefined
                }
                if (state.dispatched && (lowest === undefined || lowest <= state.dispatched.seq)) state.dispatched = undefined
            } catch (error) { log?.debug("ICM cache anchor cleared", { reason: "error", error: String(error) }) }
        },
        /** The tool bridge's live installation of an accepted commit (CP-ctx-096's transition). execute-management arms
         * when at least one queued operation applied (review r3 M03); the operator's sweep selects its own targets and does
         * not (D13); a normalized batch is not the proposal, so its footprint is unbounded. Never throws. */
        ownApplication(slot: Slot, transition: Pick<OwnApplicationTransition, "view" | "records" | "supersede" | "retire" | "closure"
            | "revision" | "operator" | "normalized" | "opCount">, log?: CacheAnchorLog) {
            try {
                if (transition.operator) notArmed(slot, transition.revision, "operator", log)
                else applied(slot, transition.revision, transition.normalized ? undefined : footprint(transition), transition.view,
                    transition.normalized ? "normalized" : (transition.opCount ?? 0) > 0 ? "arm" : "no-operation", log)
            } catch (error) { log?.debug("ICM cache anchor not armed", { reason: "error", error: String(error) }) }
        },
        /** The floor's accepted batch that applied the queue, with its receipt view. Never throws. */
        floorApplied(slot: Slot, revision: number, change: Parameters<typeof footprint>[0] & { readonly normalized: boolean }, log?: CacheAnchorLog) {
            try { applied(slot, revision, change.normalized ? undefined : footprint(change), change.view, change.normalized ? "normalized" : "arm", log) }
            catch (error) { log?.debug("ICM cache anchor not armed", { reason: "error", error: String(error) }) }
        },
        /** A lifecycle discontinuity (a typed event, or a reconcile publication after a missed one): every anchor state of the
         * session goes, the render ticket included. A revert deletes records, so the surviving-record watermark can fall and
         * cannot see what was removed (review r4 M01). Never throws. */
        reset(slot: Slot, log?: CacheAnchorLog) {
            const state = entries.get(slot)
            if (!state) return
            entries.delete(slot)
            const armed = state.pending ?? state.held
            if (armed || state.dispatched)
                log?.debug("ICM cache anchor cleared", { reason: "lifecycle", ...(armed ? { row: armed.anchor.row } : {}) })
        },
        /** Take this render's ticket before `project` awaits; a ticket a newer render or a preparation replaced publishes
         * nothing (review r3 M01). */
        begin(slot: Slot): RenderTicket {
            const token = {}
            entry(slot).render = token
            return { slot, token }
        },
        /** The row to declare on this request, or undefined. Call only when Core advertises the feature. `watermark` is
         * accounting's `recordChangeRevision`; `ticket` the one this render took before it awaited. Never throws. */
        project(slot: Slot, input: ProjectFacts, ops: readonly StagedOperation[], basis: BasisView | null | undefined,
            log?: CacheAnchorLog, watermark?: number, ticket?: RenderTicket): AnchorRow | undefined {
            if (ticket && (ticket.slot !== slot || entries.get(slot)?.render !== ticket.token)) {
                log?.debug("ICM cache anchor unavailable", { reason: "superseded-render", attempt: input.attempt, revision: input.revision })
                return undefined
            }
            const state = entry(slot)
            let identity: NonNullable<SessionAnchors["none"]> | undefined
            let cleared: string | undefined
            try {
                identity = { assistantMessageID: input.assistantMessageID, attempt: input.attempt, revision: input.revision,
                    messages: new WeakRef(input.request.messages), reason: "" }
                // A record change after an anchor's evidence can have changed its prefix, so the evidence is discarded
                // rather than carried through (review r2 M03).
                if (watermark !== undefined) {
                    if (state.pending && watermark > state.pending.revision) {
                        once(state, log, "ICM cache anchor cleared", { reason: "intervening-commit", row: state.pending.anchor.row, revision: state.pending.revision, watermark })
                        state.pending = undefined
                        cleared = "intervening-commit"
                    }
                    if (state.held && watermark > state.held.revision) {
                        once(state, log, "ICM cache anchor cleared", { reason: "intervening-commit", row: state.held.anchor.row, revision: state.held.revision, watermark })
                        state.held = undefined
                    }
                    if (state.dispatched?.watermark !== undefined && watermark > state.dispatched.watermark) state.dispatched = undefined
                }
                // R14: a hold serves one request, its retries and re-renders included, within the dispatch cap. A render older
                // than the application neither carries nor spends it (review r8 S01).
                const heldRender = state.held !== undefined && input.revision >= state.held.revision
                if (state.held && heldRender && state.held.assistantMessageID !== input.assistantMessageID) {
                    once(state, log, "ICM cache anchor cleared", { reason: "held-spent", row: state.held.anchor.row, revision: state.held.revision })
                    state.held = undefined
                } else if (state.held && heldRender && state.held.dispatches >= PENDING_DISPATCH_CAP) {
                    once(state, log, "ICM cache anchor cleared", { reason: "cap", row: state.held.anchor.row, revision: state.held.revision })
                    state.held = undefined
                }
                const skipHold = (reason: string, row: AnchorRow) => once(state, log, "ICM cache anchor held-skipped",
                    { reason, row, attempt: input.attempt, assistantMessageID: input.assistantMessageID })
                const pending = state.pending
                if (pending && input.reading?.revision !== undefined && input.reading.revision >= pending.revision) {
                    once(state, log, "ICM cache anchor cleared", { reason: "newer-reading", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                    cleared = "newer-reading"
                    // R14: hold the row on the successor of the request that carried it: the reading must be that request's
                    // own, its final preparation by assistant message, attempt and render revision (review r8 M01). A
                    // reading of another request, such as an unanchored recovery after a refusal, proves no carried row.
                    const witness = pending.witness, reading = input.reading
                    if (!witness) skipHold(pending.dispatches > 0 ? "unwitnessed" : "not-dispatched", pending.anchor.row)
                    else if (reading.assistantMessageID !== witness.assistantMessageID || reading.attempt !== witness.attempt
                        || reading.revision !== witness.revision || input.assistantMessageID === witness.assistantMessageID)
                        skipHold("unwitnessed", pending.anchor.row)
                    else if (input.revision < pending.revision) skipHold("older-render", pending.anchor.row)
                    else state.held = { anchor: pending.anchor, revision: pending.revision, assistantMessageID: input.assistantMessageID, dispatches: 0 }
                } else if (pending && pending.dispatches >= PENDING_DISPATCH_CAP) {
                    once(state, log, "ICM cache anchor cleared", { reason: "cap", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                    cleared = "cap"
                } else if (pending && input.revision >= pending.revision && !inRequest(pending.anchor.row, input)) {
                    // review r3 M02: a row the request no longer carries cannot hold the prefix it was armed for. Only a render
                    // at or after the application decides that; an older one is not this anchor's request (review r4 S01).
                    once(state, log, "ICM cache anchor cleared", { reason: "absent", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                    cleared = "absent"
                }
                // A render older than the application it would serve does not carry its anchor (review r3 M02).
                const armed = state.pending && input.revision >= state.pending.revision ? state.pending.anchor : undefined
                const current = state.staged = staged(state, input, ops, basis, log, watermark)
                if (!current) state.dispatched = undefined
                // R14: a new staged declaration supersedes the hold; a staged change at or before its row, or at a place
                // ICM cannot bound, ends it; so does a decline ICM predicts for its row in this request.
                let carried: Anchor | undefined
                if (state.held && input.revision >= state.held.revision) {
                    const hold = state.held.anchor
                    const skip = current ? "superseded"
                        : ops.length && !(state.bound && state.bound.earliest > hold.seq) ? (state.bound ? "change-point" : "change-unknown")
                        : heldDecline(hold, input.request.messages, input.sources)
                    if (skip) { skipHold(skip, hold.row); state.held = undefined } else carried = hold
                }
                const chosen = carried ?? (armed && current ? (armed.seq <= current.seq ? armed : current) : armed ?? current)
                const source = carried ? "held" as const : chosen && chosen === armed ? "pending" as const : "staged" as const
                const { reason: _unused, ...answered } = identity
                state.declared = chosen ? { ...answered, key: state.bound?.key ?? "", watermark, anchor: chosen, source } : undefined
                // A pending anchor this render is older than; else why `staged` found none; else nothing is staged.
                state.none = chosen ? undefined : { ...identity, ...(cleared ? { cleared } : {}),
                    reason: state.pending || state.held ? "older-render" : ops.length ? state.declined ?? "no-row" : "nothing-staged" }
                if (chosen) once(state, log, "ICM cache anchor proposed", { row: chosen.row, seq: chosen.seq, source, ops: ops.length })
                return chosen?.row
            } catch (error) {
                state.declared = undefined
                state.none = identity ? { ...identity, reason: "error" } : undefined
                log?.debug("ICM cache anchor unavailable", { reason: "error", error: String(error) })
                return undefined
            }
        },
        /** Core prepared this request for transport: the anchor its `project` answer carried went out (D13), on the same
         * attempt, at the same render revision and with the same message array, so a discarded floor render's answer is never
         * taken for its re-render's (review r2 M02). Best effort: Core echoes no receipt. Expires the render's ticket. */
        prepared(slot: Slot, input: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number
            readonly request: { readonly messages: readonly Message[] } }, log?: CacheAnchorLog) {
            const state = entries.get(slot)
            if (!state) {
                // Reset between this request's `project` and its preparation: nothing it declared can be matched.
                log?.debug("ICM cache anchor none", { reason: "unmatched", attempt: input.attempt, assistantMessageID: input.assistantMessageID })
                return
            }
            state.render = undefined
            const answered = (record: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number
                readonly messages: WeakRef<readonly Message[]> } | undefined) => record !== undefined &&
                record.assistantMessageID === input.assistantMessageID && record.attempt === input.attempt &&
                record.revision === input.revision && record.messages.deref() === input.request.messages
            const declared = state.declared
            const none = state.none
            state.declared = undefined
            state.none = undefined
            const request = { attempt: input.attempt, assistantMessageID: input.assistantMessageID }
            // r8 fold check: a final preparation that did not carry the pending row ends its witness, so a later reading of
            // the request before it cannot start a hold one request late.
            if (state.pending && !(answered(declared) && declared!.source === "pending" && declared!.anchor === state.pending.anchor))
                state.pending.witness = undefined
            // One line per prepared request, for joining each provider cache read to what ICM declared on it (debug only).
            if (!answered(declared)) {
                log?.debug("ICM cache anchor none", answered(none)
                    ? { reason: none!.reason, ...request, ...(none!.cleared ? { cleared: none!.cleared } : {}) }
                    : { reason: "unmatched", ...request })
                return
            }
            const anchor = declared!.anchor
            let counted = false
            if (declared!.source === "pending" && state.pending?.anchor === anchor) {
                state.pending.dispatches++
                state.pending.witness = { assistantMessageID: input.assistantMessageID, attempt: input.attempt, revision: input.revision }
                counted = true
            }
            else if (declared!.source === "held" && state.held?.anchor === anchor) { state.held.dispatches++; counted = true }
            else if (declared!.source === "staged" && state.staged === anchor) {
                state.dispatched = { ...anchor, key: declared!.key, watermark: declared!.watermark, revision: declared!.revision }
                counted = true
            }
            // `counted: false`: the request carried the row, but evidence changed after `project`, so it arms nothing.
            log?.debug("ICM cache anchor dispatched", { row: anchor.row, ...request, seq: anchor.seq, source: declared!.source, counted,
                ...(anchor.walkedFrom ? { walkback: WALKBACK_TOOL_RESULT_FOLLOWER, from: anchor.walkedFrom } : {}) })
        },
        /** Test seam. */
        inspect(slot: Slot) { const state = entries.get(slot); return state ? { ...state } : undefined },
    }
}

export interface ProjectFacts {
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    /** Core's `LLMRequest`; only `messages`, and `model` for its provider-metadata key, are read. */
    readonly request: { readonly messages: readonly Message[]; readonly model?: unknown }
    readonly sources: AnchorSources
    readonly reading?: Reading
}

export type CacheAnchors<Slot extends object> = ReturnType<typeof createCacheAnchors<Slot>>

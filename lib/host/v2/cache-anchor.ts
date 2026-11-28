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
 *
 * Content never changes: a marker changes nothing the model reads. One rule for cost (CP-ctx-099 §0): a declined anchor
 * leaves Core's ordinary layout; an emitted one moves one marker slot and promises no particular read or billed write.
 * Every entry point here is total: an exception yields no anchor and a debug line.
 *
 * Process memory only, keyed by the session slot object. The staged queue does not survive a restart
 * (context-management:1987), so neither do its anchors (CP-ctx-099 D9).
 */
import type { Message } from "@opencode/ai/effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { StagedOperation } from "../../state/types"
import { isBlockPrune, isRegionExtractDistill, isRegionPrune, regionTargetsOf } from "../../state/staged-queue"
import { buildRawMessageIndex } from "../../messages/active-representation"
import { admittedCompressBlocks } from "./applied-call-display"
import type { PolicyBasis } from "./policy-view"
import type { Reading } from "./owner-contract"
import type { OwnApplicationTransition } from "./cold-selection"

/** Core's feature name for `Projection.cacheAnchor` (CP-ctx-099 §2.1). */
export const CACHE_ANCHOR_FEATURE = "cache-anchor"
/** A pending anchor dispatched this many times without a reading prepared after its application is dropped (D15). */
export const PENDING_DISPATCH_CAP = 3

export type AnchorRow = SessionMessage.ID | `ctx_${string}`
/** The `project` answer with CP-ctx-099 §2.1's field. Kept here, not in `owner-contract.ts`, until Core's C0 pin carries
 * the field: the local contract mirrors the pinned Core key for key (`host-v2-m1c.test.ts`), and moves at the re-pin. */
export type AnchoredProjection = import("./owner-contract").Projection & { readonly cacheAnchor?: { readonly row: AnchorRow } }
type AnchorSources = ReadonlyMap<Message, { readonly row: AnchorRow; readonly item?: number }>
/** A declared row and its stored seq, so two anchors compare without a request. */
export interface Anchor { readonly row: AnchorRow; readonly seq: number }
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
        readonly source: "staged" | "pending" }
    /** The staged anchor that went out on a prepared request, for the queue it was computed from (D13; r2 M03), the
     * record watermark it went out at, and the render revision it presented (review r3 M02). */
    dispatched?: Anchor & { readonly key: string; readonly watermark?: number; readonly revision: number }
    pending?: { readonly anchor: Anchor; readonly revision: number; dispatches: number }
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
        if (!ops.length) { state.bound = undefined; return undefined }
        const key = queueKey(ops)
        // A changed queue retires the evidence that its predecessor's anchor went out (r2 M03).
        if (state.dispatched && state.dispatched.key !== key) state.dispatched = undefined
        if (!basis) { state.bound = undefined; once(state, log, "ICM cache anchor unavailable", { reason: "no-basis", ops: ops.length }); return undefined }
        // review r3 M04: the retained basis is current for this render only if no record changed after it was read. A
        // state-only commit leaves the watermark (accounting's recordChangeRevision), so it keeps the basis usable.
        if (watermark !== undefined && !(basis.revision >= watermark)) {
            state.bound = undefined
            once(state, log, "ICM cache anchor unavailable", { reason: "stale-basis", basis: basis.revision, watermark }); return undefined
        }
        // The table is cached per basis and rechecks a late index miss (review r2 M05, r3 M04).
        const table = boundTable(basis)
        if (!table) { state.bound = undefined; once(state, log, "ICM cache anchor unavailable", { reason: "index-miss", ops: ops.length }); return undefined }
        let bound = state.bound?.key === key && state.bound.basis.deref() === basis ? state.bound : undefined
        if (!bound) {
            state.bound = undefined
            const earliest = stagedBound(ops, table)
            if (earliest === "unbounded" || !Number.isFinite(earliest)) {
                once(state, log, "ICM cache anchor unavailable", { reason: "unbounded", ops: ops.length }); return undefined
            }
            bound = state.bound = { key, basis: new WeakRef(basis), earliest }
        }
        const selected = selectAnchor(bound.earliest, input.request.messages, input.sources, table.row)
        if (typeof selected === "string") { once(state, log, "ICM cache anchor unavailable", { reason: selected, earliest: bound.earliest }); return undefined }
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
        const own: Anchor = { row: anchor.row, seq: anchor.seq }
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
                if (!state || (!state.pending && !state.dispatched)) return
                const lowest = footprint(change)
                if (state.pending && (lowest === undefined || lowest <= state.pending.anchor.seq)) {
                    once(state, log, "ICM cache anchor cleared", { reason: "later-change", row: state.pending.anchor.row, revision })
                    state.pending = undefined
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
            if (state.pending || state.dispatched)
                log?.debug("ICM cache anchor cleared", { reason: "lifecycle", ...(state.pending ? { row: state.pending.anchor.row } : {}) })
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
            try {
                // A record change after an anchor's evidence can have changed its prefix, so the evidence is discarded
                // rather than carried through (review r2 M03).
                if (watermark !== undefined) {
                    if (state.pending && watermark > state.pending.revision) {
                        once(state, log, "ICM cache anchor cleared", { reason: "intervening-commit", row: state.pending.anchor.row, revision: state.pending.revision, watermark })
                        state.pending = undefined
                    }
                    if (state.dispatched?.watermark !== undefined && watermark > state.dispatched.watermark) state.dispatched = undefined
                }
                const pending = state.pending
                if (pending && input.reading?.revision !== undefined && input.reading.revision >= pending.revision) {
                    once(state, log, "ICM cache anchor cleared", { reason: "newer-reading", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                } else if (pending && pending.dispatches >= PENDING_DISPATCH_CAP) {
                    once(state, log, "ICM cache anchor cleared", { reason: "cap", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                } else if (pending && input.revision >= pending.revision && !inRequest(pending.anchor.row, input)) {
                    // review r3 M02: a row the request no longer carries cannot hold the prefix it was armed for. Only a render
                    // at or after the application decides that; an older one is not this anchor's request (review r4 S01).
                    once(state, log, "ICM cache anchor cleared", { reason: "absent", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                }
                // A render older than the application it would serve does not carry its anchor (review r3 M02).
                const held = state.pending && input.revision >= state.pending.revision ? state.pending.anchor : undefined
                const current = state.staged = staged(state, input, ops, basis, log, watermark)
                if (!current) state.dispatched = undefined
                const chosen = held && current ? (held.seq <= current.seq ? held : current) : held ?? current
                const source = chosen && chosen === held ? "pending" as const : "staged" as const
                state.declared = chosen ? { assistantMessageID: input.assistantMessageID, attempt: input.attempt, revision: input.revision,
                    messages: new WeakRef(input.request.messages), key: state.bound?.key ?? "", watermark, anchor: chosen, source } : undefined
                if (chosen) once(state, log, "ICM cache anchor proposed", { row: chosen.row, seq: chosen.seq, source, ops: ops.length })
                return chosen?.row
            } catch (error) {
                state.declared = undefined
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
            if (!state) return
            state.render = undefined
            const declared = state.declared
            if (!declared || declared.assistantMessageID !== input.assistantMessageID || declared.attempt !== input.attempt ||
                declared.revision !== input.revision || declared.messages.deref() !== input.request.messages) return
            if (declared.source === "pending" && state.pending?.anchor === declared.anchor) state.pending.dispatches++
            else if (declared.source === "staged" && state.staged === declared.anchor) {
                if (state.dispatched?.row !== declared.anchor.row) once(state, log, "ICM cache anchor dispatched", { row: declared.anchor.row, attempt: input.attempt })
                state.dispatched = { ...declared.anchor, key: declared.key, watermark: declared.watermark, revision: declared.revision }
            }
            state.declared = undefined
        },
        /** Test seam. */
        inspect(slot: Slot) { const state = entries.get(slot); return state ? { ...state } : undefined },
    }
}

export interface ProjectFacts {
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    readonly request: { readonly messages: readonly Message[] }
    readonly sources: AnchorSources
    readonly reading?: Reading
}

export type CacheAnchors<Slot extends object> = ReturnType<typeof createCacheAnchors<Slot>>

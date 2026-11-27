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
 * Cost only, never content: a marker changes nothing the model reads, and a declined or stale anchor costs what the
 * request costs without one. Every entry point here is total: an exception yields no anchor and a debug line.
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
    /** The lowest seq a deliberate application changes beyond its own targets (C1 step 3), or Infinity. */
    readonly coEffects: number
}

type BasisView = Pick<PolicyBasis, "view" | "policyGraph" | "mapped" | "indexed">
const tables = new WeakMap<object, BoundTable | null>()

/** The basis's table, built once per basis object. `null` when the basis read an unloaded leaf (S2): unusable. */
export function boundTable(basis: BasisView): BoundTable | null {
    const known = tables.get(basis)
    if (known !== undefined) return known
    const rows = new Map<string, number>()
    for (const row of basis.view.rows) rows.set(row.id, row.seq)
    const carriers = new Map<string, number>()
    for (const record of basis.view.records)
        if (record.kind === "carrier" && !record.retired && record.anchorSeq !== undefined) carriers.set(record.id, record.anchorSeq)
    for (const [id, seq] of carriers) if (!rows.has(`ctx_${id}`)) rows.set(`ctx_${id}`, seq)
    // The compiler's own call identity (records/compile.ts `resolveTargetIdentity`), user shell rows included.
    const calls = buildRawMessageIndex(basis.mapped.messages).toolsByCallId
    let coEffects = Infinity
    // CP-ctx-090 D4 / CP-ctx-097: a deliberate application admits every block overflow created since the last one, and
    // converts (or removes) their calls. A block's carrier precedes its creating call, so its anchor bounds that change.
    const admitted = admittedCompressBlocks(basis.view)
    for (const record of basis.view.records) {
        const meta = record.meta as { kind?: unknown; blockId?: unknown } | undefined
        if (record.kind === "carrier" && !record.retired && record.anchorSeq !== undefined &&
            (meta?.kind === "exact-compress" || meta?.kind === "legacy-compress") &&
            Number.isSafeInteger(meta.blockId) && !admitted.has(meta.blockId as number))
            coEffects = Math.min(coEffects, record.anchorSeq)
        // The application's withholding recovery can restore any live withheld output.
        if (meta?.kind === "withholding" && !record.retired)
            for (const target of record.targets) { const seq = rows.get(target); if (seq !== undefined) coEffects = Math.min(coEffects, seq) }
    }
    const table: BoundTable | null = basis.indexed?.missed() ? null : {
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
    let earliest = table.coEffects
    const known = (seqs: readonly (number | undefined)[]) => seqs.filter((seq): seq is number => seq !== undefined)
    for (const op of ops) {
        const targets = operationTargets(op)
        const required = [...targets.rows.map(table.row), ...targets.calls.map(table.call), ...targets.blocks.map(table.block)]
        // A target that must resolve and does not leaves the operation unbounded (D6).
        if (required.some((seq) => seq === undefined)) return "unbounded"
        const start = targets.start ? known([...targets.start.rows.map(table.row), ...targets.start.blocks.map(table.block)]) : []
        if (targets.start && !start.length) return "unbounded"
        const lower = [...(required as number[]), ...start, ...known(targets.staging.map(table.row)),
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

/** The lowest seq an accepted commit changes: new records where they land, and every record it retires, supersedes or
 * closes. `undefined` when any landing position is unknown. */
export function footprint(transition: Pick<OwnApplicationTransition, "view" | "records" | "supersede" | "retire" | "closure">): number | undefined {
    const rows = new Map(transition.view.rows.map((row) => [row.id, row.seq] as const))
    const existing = new Map(transition.view.records.map((record) => [record.id, record] as const))
    let lowest = Infinity
    const at = (seq: number | undefined) => { if (seq === undefined) return false; lowest = Math.min(lowest, seq); return true }
    const ofExisting = (id: string) => {
        const record = existing.get(id) as (typeof transition.view.records[number] & { readonly anchorSeq?: number }) | undefined
        if (!record) return false
        let found = false
        if (record.anchorSeq !== undefined) found = at(record.anchorSeq) || found
        for (const target of record.targets ?? []) found = at(rows.get(target)) || found
        return found || (record.targets?.length === 0 && record.anchorSeq === undefined)
    }
    for (const record of transition.records) {
        const placed = record.kind === "omit" ? record.intervals?.length ? at(Math.min(...record.intervals.map((interval) => interval.lo))) : false
            : record.kind === "carrier" ? at(record.anchor === undefined ? undefined : rows.get(record.anchor))
            : record.kind === "hideCarrier" ? record.carrier !== undefined && ofExisting(record.carrier)
            : record.target?.messageID !== undefined ? at(rows.get(record.target.messageID))
            : false
        if (!placed) return undefined
    }
    for (const id of [...transition.retire, ...transition.closure, ...transition.supersede.flatMap((edge) => edge.ids)])
        if (!ofExisting(id)) return undefined
    return lowest
}

interface SessionAnchors {
    /** The bound for the current queue, at one presentation revision (D5). */
    bound?: { readonly key: string; readonly revision: number; readonly earliest: number; readonly seqOf: (row: string) => number | undefined }
    staged?: Anchor
    /** What the latest `project` declared, for the attempt it answered. */
    declared?: { readonly assistantMessageID: string; readonly attempt: number; readonly anchor: Anchor; readonly source: "staged" | "pending" }
    /** The staged anchor that went out on a prepared request (D13). */
    dispatched?: Anchor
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
        basis: BasisView | null | undefined, log?: CacheAnchorLog): Anchor | undefined => {
        if (!ops.length) { state.bound = undefined; return undefined }
        const key = queueKey(ops)
        let bound = state.bound?.key === key && state.bound.revision === input.revision ? state.bound : undefined
        if (!bound) {
            state.bound = undefined
            if (!basis) { once(state, log, "ICM cache anchor unavailable", { reason: "no-basis", ops: ops.length }); return undefined }
            const table = boundTable(basis)
            if (!table) { once(state, log, "ICM cache anchor unavailable", { reason: "index-miss", ops: ops.length }); return undefined }
            const earliest = stagedBound(ops, table)
            if (earliest === "unbounded" || !Number.isFinite(earliest)) {
                once(state, log, "ICM cache anchor unavailable", { reason: "unbounded", ops: ops.length }); return undefined
            }
            bound = state.bound = { key, revision: input.revision, earliest, seqOf: table.row }
        }
        const selected = selectAnchor(bound.earliest, input.request.messages, input.sources, bound.seqOf)
        if (typeof selected === "string") { once(state, log, "ICM cache anchor unavailable", { reason: selected, earliest: bound.earliest }); return undefined }
        return selected
    }
    return {
        /** The row to declare on this request, or undefined. Call only when Core advertises the feature. Never throws. */
        project(slot: Slot, input: ProjectFacts, ops: readonly StagedOperation[], basis: BasisView | null | undefined,
            log?: CacheAnchorLog): AnchorRow | undefined {
            const state = entry(slot)
            try {
                const pending = state.pending
                if (pending && input.reading?.revision !== undefined && input.reading.revision >= pending.revision) {
                    once(state, log, "ICM cache anchor cleared", { reason: "processed", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                } else if (pending && pending.dispatches >= PENDING_DISPATCH_CAP) {
                    once(state, log, "ICM cache anchor cleared", { reason: "cap", row: pending.anchor.row, revision: pending.revision })
                    state.pending = undefined
                }
                const current = state.staged = staged(state, input, ops, basis, log)
                if (!current) state.dispatched = undefined
                const held = state.pending?.anchor
                const chosen = held && current ? (held.seq <= current.seq ? held : current) : held ?? current
                const source = chosen && chosen === held ? "pending" as const : "staged" as const
                state.declared = chosen ? { assistantMessageID: input.assistantMessageID, attempt: input.attempt, anchor: chosen, source } : undefined
                if (chosen) once(state, log, "ICM cache anchor proposed", { row: chosen.row, seq: chosen.seq, source, ops: ops.length })
                return chosen?.row
            } catch (error) {
                state.declared = undefined
                log?.debug("ICM cache anchor unavailable", { reason: "error", error: String(error) })
                return undefined
            }
        },
        /** Core prepared this attempt for transport: the anchor its `project` answer carried went out (D13). */
        prepared(slot: Slot, input: { readonly assistantMessageID: string; readonly attempt: number }, log?: CacheAnchorLog) {
            const state = entries.get(slot), declared = state?.declared
            if (!state || !declared || declared.assistantMessageID !== input.assistantMessageID || declared.attempt !== input.attempt) return
            if (declared.source === "pending" && state.pending?.anchor === declared.anchor) state.pending.dispatches++
            else if (declared.source === "staged" && state.staged === declared.anchor) {
                if (state.dispatched?.row !== declared.anchor.row) once(state, log, "ICM cache anchor dispatched", { row: declared.anchor.row, attempt: input.attempt })
                state.dispatched = declared.anchor
            }
            state.declared = undefined
        },
        /** An accepted application of the staged queue (execute-management, or the floor applying it) committed at
         * `revision`, changing nothing below `lowest`. The dispatched staged anchor becomes pending if it lies before every
         * change (D3/D13). An operator sweep, a withholding-only batch or an unbounded footprint arms nothing. */
        applied(slot: Slot, revision: number, lowest: number | undefined, log?: CacheAnchorLog) {
            const state = entries.get(slot)
            const anchor = state?.dispatched
            if (!state || !anchor) { if (state) once(state, log, "ICM cache anchor not armed", { reason: "not-dispatched", revision }); return }
            if (lowest === undefined) { once(state, log, "ICM cache anchor not armed", { reason: "unbounded", revision }); return }
            if (anchor.seq >= lowest) { once(state, log, "ICM cache anchor not armed", { reason: "footprint-earlier", revision, row: anchor.row, footprint: lowest }); return }
            const earlier = state.pending && state.pending.anchor.seq <= anchor.seq ? state.pending.anchor : anchor
            state.pending = { anchor: earlier, revision: Math.max(revision, state.pending?.revision ?? 0), dispatches: 0 }
            state.dispatched = undefined
            once(state, log, "ICM cache anchor armed", { row: earlier.row, revision, footprint: lowest })
        },
        /** An application that does not arm (the operator's sweep, a withholding-only batch) still changed presentation. */
        notArmed(slot: Slot, revision: number, reason: "operator" | "withholding-only", log?: CacheAnchorLog) {
            const state = entries.get(slot)
            if (state) once(state, log, "ICM cache anchor not armed", { reason, revision })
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

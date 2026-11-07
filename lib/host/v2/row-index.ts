/**
 * Cost fix S2 (D1 design checkpoint section 11, R-93): a per-session, in-memory index of stored rows.
 *
 * A management-state policy read used to read and decode every stored row on every request
 * (`core.bodies(sessionID, undefined, ...)`), O(stored) in time and bytes. This index keeps each
 * ASSISTANT row as Core's decoded row minus its content leaves (text and reasoning `text`,
 * reasoning `native`, tool `state.input`/`state.metadata`/`state.content`); every other row type is
 * kept as `{id, type}` and fetched in full on each action. Each action then reads its fresh view,
 * refreshes the index through S14 (`ctx.session.changes`, on the index's OWN cursor), fetches the
 * bodies its policy can read (`demand`, below), takes one more S14 fence pull, and assembles the
 * rows in the view's order. Rows outside the fetched set are skeletons whose missing leaves are
 * typed accessors: reading one records a miss, and the reader's attempt is discarded and re-run on
 * today's full read. A gap in the demand costs speed, never correctness.
 *
 * The index is disposable and Core-derived: never persisted, never a policy authority. It is
 * dropped on every lifecycle event, an S14 reset, a change of owner, enrollment or handover, and
 * disabled for the session after a miss. It holds no body of any row it did not just read.
 *
 * Cold build (section 11.5): the S14 revision is captured FIRST (`changesRevision`, which reads no
 * rows), then the action's own view is the ID census, then bodies are read in batches that yield
 * between them, then `changes({after})` delivers everything since the capture, merged by ID. A
 * reset discards the build; a partial build is never published.
 *
 * Lazy build (cold fix, after the S2 re-measure): the index is built only for a session that takes a
 * management-state action (a management, post-floor or checkpoint render, withholding recovery), in the
 * background, through a process-wide FIFO admitting `buildSlots` builds at a time. The action that found
 * no index declines to the full read at once. Cold restore selection and lifecycle restore never start a
 * build; they use an index only when one is already published. A session that never manages holds none.
 */
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Logger } from "../../logger"
import { coordinationHolder } from "../coordination"
import { v2ToolRow } from "../tool-binding"
import type { StoredRow } from "./evidence"
import type { View } from "./owner-contract"
import type { IcmV2Boundary } from "./session-state"

/** The S14 surface, decoded only for IDs and stored seqs here; bodies are re-read through Core. */
export type RowIndexChanges = (input: { sessionID: Session.ID; after?: string }) => Promise<{
    revision: string
    reset: boolean
    entries: readonly { seq: number; message: { id: string; type: string } }[]
}>
export type SessionChangesRevision = (input: { sessionID: Session.ID }) => Promise<{ revision: string }>
type Bodies = (sessionID: Session.ID, ids: readonly SessionMessage.ID[]) => Promise<readonly unknown[]>

/** A body leaf the index does not hold was read before mapping. Always a miss, ledger entry or not. */
export class IcmV2UnloadedBody extends Error {
    constructor(readonly rowID: string, readonly field: string) {
        super(`ICM row index: ${field} of row ${rowID} was not loaded`)
        this.name = "IcmV2UnloadedBody"
    }
}
/** One attempt's record of unloaded leaves read through mapped accessors. Inside the policy read an
 * unloaded leaf returns a placeholder, so the kernel completes and the miss is judged once, at the
 * end. Once the read has returned (`strict`), a later consumer's read records the miss AND throws:
 * a consumer then never computes, let alone publishes, from a placeholder (review F2). */
export interface MissLedger {
    readonly misses: { readonly rowID: string; readonly field: string }[]
    strict: boolean
}
export const createMissLedger = (): MissLedger => ({ misses: [], strict: false })
/** Whether an error was caused by an unloaded body, whatever any ledger says. */
export function missedError(error: unknown): boolean {
    for (let cause = error, depth = 0; cause && depth < 8; depth++) {
        if (cause instanceof IcmV2UnloadedBody) return true
        cause = (cause as { cause?: unknown }).cause
    }
    return false
}
/** Whether an attempt's exit was caused by, or saw, an unloaded body. */
export function attemptMissed(ledger: MissLedger, error?: unknown): boolean {
    return ledger.misses.length > 0 || missedError(error)
}

/** Non-enumerable list of a skeleton object's (or mapped part's) unloaded leaves. */
export const UNLOADED = Symbol.for("icm.v2.row-index.unloaded")
const SKELETON = Symbol.for("icm.v2.row-index.skeleton")
export function unloadedLeaves(value: unknown): readonly string[] | undefined {
    return value !== null && typeof value === "object"
        ? ((value as Record<symbol, unknown>)[UNLOADED] as readonly string[] | undefined)
        : undefined
}
export const isSkeletonRow = (row: unknown): boolean =>
    row !== null && typeof row === "object" && (row as Record<symbol, unknown>)[SKELETON] === true

/**
 * A mapped leaf the index did not load. Reading it records `{rowID, field}` in the attempt's ledger
 * and returns a typed placeholder; without a ledger it throws. It is an enumerable own accessor, so
 * spread, `structuredClone` and JSON all read it: even a copy of an unloaded part counts as a miss.
 */
export function lazyLeaf(target: object, key: string, rowID: string, field: string,
    placeholder: () => unknown, ledger?: MissLedger): void {
    Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get() {
            if (!ledger) throw new IcmV2UnloadedBody(rowID, field)
            ledger.misses.push({ rowID, field })
            if (ledger.strict) throw new IcmV2UnloadedBody(rowID, field)
            return placeholder()
        },
    })
}
export function markUnloaded(target: object, fields: readonly string[]): void {
    if (fields.length) Object.defineProperty(target, UNLOADED, { value: fields, enumerable: false })
}

const ICM_TOOLS = new Set(["prune", "extract-distill", "compress", "execute-management"])
const record = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value)

/** One stored row. Assistant rows carry their skeleton; every other type is fetched per action. */
export interface RowIndexEntry {
    readonly id: string
    readonly type: string
    readonly seq: number
    readonly bytes: number
    /** Approximate decoded size of the content leaves the skeleton dropped (the cold build's slice feedback). */
    readonly bodyBytes: number
    /** Assistant skeleton: Core's decoded row with content leaves replaced by throwing accessors. */
    readonly row?: StoredRow
    /** A task-kind (native binding, any status) or ICM management tool: its body is always demanded. */
    readonly toolDemand: boolean
    /** Not yet settled (in progress, or a tool still pending/running): always demanded. */
    readonly unsettled: boolean
}

function throwingLeaves(target: Record<string, unknown>, leaves: readonly string[], rowID: string, prefix: string) {
    for (const leaf of leaves)
        Object.defineProperty(target, leaf, {
            enumerable: true,
            configurable: false,
            get() { throw new IcmV2UnloadedBody(rowID, `${prefix}${leaf}`) },
        })
    markUnloaded(target, leaves)
}
const TEXT_LEAVES = ["text", "native"] as const
const STATE_LEAVES = ["input", "metadata", "content"] as const

/** Production construction of an index entry from Core's decoded row. Every field is copied
 * generically except the named content leaves; their presence is recorded, so an unloaded leaf is
 * never confused with an absent, empty or `{}` one. */
export function rowIndexEntry(raw: unknown, seq: number): RowIndexEntry {
    const row = raw as StoredRow
    // Recheck SH3: a non-assistant body (user, synthetic, compaction) is not retained, but its decoded
    // size still counts toward the cold build's byte feedback.
    if (row.type !== "assistant" || !Array.isArray(row.content))
        return { id: row.id, type: row.type, seq, bytes: 96 + 2 * (row.id.length + row.type.length),
            bodyBytes: 2 * (JSON.stringify(row)?.length ?? 0), toolDemand: false, unsettled: false }
    let toolDemand = false, unsettled = row.time?.completed === undefined, bodyBytes = 0
    const size = (value: unknown) => typeof value === "string" ? 2 * value.length
        : value === undefined ? 0 : 2 * (JSON.stringify(value)?.length ?? 0)
    const plain: unknown[] = [], leavesOf: { leaves: string[]; state: boolean }[] = []
    for (const item of row.content as unknown[]) {
        if (!record(item)) { plain.push(item); leavesOf.push({ leaves: [], state: false }); continue }
        if (item.type === "text" || item.type === "reasoning") {
            const { text: _text, native: _native, ...rest } = item
            bodyBytes += size(item.text) + size(item.native)
            plain.push(rest)
            leavesOf.push({ leaves: TEXT_LEAVES.filter((leaf) => item[leaf] !== undefined), state: false })
        } else if (item.type === "tool" && record(item.state)) {
            if (typeof item.name === "string" && (ICM_TOOLS.has(item.name) || v2ToolRow(item.name).kind === "task"))
                toolDemand = true
            if (item.state.status !== "completed" && item.state.status !== "error") unsettled = true
            const { input: _input, metadata: _metadata, content: _content, ...state } = item.state
            bodyBytes += size(item.state.input) + size(item.state.metadata) + size(item.state.content)
            plain.push({ ...item, state })
            leavesOf.push({ leaves: STATE_LEAVES.filter((leaf) => item.state[leaf] !== undefined), state: true })
        } else { plain.push(item); leavesOf.push({ leaves: [], state: false }) }
    }
    const skeleton = { ...row, content: plain } as Record<string | symbol, unknown>
    // A size estimate of what is retained: UTF-16 JSON plus a per-object allowance.
    const bytes = 2 * JSON.stringify(skeleton).length + 64 * (2 + 2 * plain.length)
    plain.forEach((item, n) => {
        const { leaves, state } = leavesOf[n]
        if (!leaves.length) return
        const target = (state ? (item as { state: Record<string, unknown> }).state : item) as Record<string, unknown>
        throwingLeaves(target, leaves, row.id, state ? `content.${n}.state.` : `content.${n}.`)
    })
    Object.defineProperty(skeleton, SKELETON, { value: true, enumerable: false })
    return { id: row.id, type: row.type, seq, bytes, bodyBytes, row: skeleton as unknown as StoredRow, toolDemand, unsettled }
}

/** Test-only: entries are never written. Shallow per object; accessors are not invoked. */
function freezeEntryForTests(entry: RowIndexEntry) {
    const visit = (value: unknown) => {
        if (value === null || typeof value !== "object" || Object.isFrozen(value)) return
        Object.freeze(value)
        for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value)))
            if ("value" in descriptor) visit(descriptor.value)
    }
    visit(entry)
}

interface Published {
    readonly generation: number
    readonly cursor: string
    readonly entries: ReadonlyMap<string, RowIndexEntry>
    readonly bytes: number
    readonly newest?: RowIndexEntry
    readonly owner?: string
    readonly enrolledSeq?: number
}
interface SessionIndex {
    generation: number
    published?: Published
    building?: Promise<void>
    refreshing?: Promise<unknown>
    reserved: number
    disabled?: string
    consecutiveResets: number
    evictions: number[]
    heldUntil?: number
    inflight: number
    lastUsed: number
}
export interface RowIndexStats {
    builds: number
    /** Background builds queued (cold fix) and builds that failed or were superseded without publishing. */
    scheduled: number
    unbuilt: number
    buildDeclines: number
    oversized: number
    evictions: number
    thrashHolds: number
    resets: number
    refreshes: number
    fences: number
    hydrations: number
    fallbacks: number
    misses: number
    hydratedRows: number
    skeletonRows: number
    buildBatches: number
    maxBatchMs: number
    retainedBytes: number
    sessions: number
}
export interface RowIndexDemand {
    /** The last prepared model-view intervals: the tool cache reads inputs of rows omitted since. */
    readonly prepared?: readonly { readonly lo: number; readonly hi: number }[]
    /** Blocks a staged operation removes or supersedes: their covered rows are valued again. */
    readonly stagedBlockIds?: ReadonlySet<number>
}
export interface RowIndexHydrateInput {
    readonly sessionID: Session.ID
    /** The caller's own authority/census read (`presented: false`, record bodies). */
    readonly view: (boundary: IcmV2Boundary) => Promise<View>
    /** Select the read's boundary; `newest` is the newest stored assistant row the index knows. */
    readonly select: (newest?: StoredRow) => IcmV2Boundary
    readonly demand: RowIndexDemand
    /** The caller's readiness/lifetime check, run after every await. */
    readonly check: () => void
    /** Each view the index reads for this action, so a caller whose action declines can reuse it
     * instead of reading another metadata head (R-87; review F6). */
    readonly onView?: (view: View, boundary: IcmV2Boundary) => void
}
export interface RowIndexHydrated {
    readonly view: View
    readonly boundary: IcmV2Boundary
    /** Stored rows in the view's order: fetched bodies, or skeletons for the rest. */
    readonly rows: readonly StoredRow[]
    readonly hydrated: number
    readonly skeletons: number
}
export interface RowSource {
    /** True when this host has both S14 seams and the session's index is not disabled or held. */
    available(sessionID: string): boolean
    /** Undefined when this action must take today's full read (a decline, reset, membership change).
     * Cold fix: with no published index this action declines at once, and a background build is queued
     * through the process-wide build queue; it reads nothing on this action's behalf. */
    hydrate(input: RowIndexHydrateInput): Promise<RowIndexHydrated | undefined>
    /** A published, usable index exists now: readers that must never START a build (cold restore
     * selection, lifecycle restore) use the index only then. */
    published(sessionID: string): boolean
    /** The session's queued or running background build, if any (tests and measurement). */
    pending(sessionID: string): Promise<void> | undefined
    /** After a miss: full reads for this session until its next lifecycle drop or restart. */
    disable(sessionID: string, reason: string): void
    /** A lifecycle event, set-aside or owner/enrollment/handover change. */
    drop(sessionID: string, reason: string): void
    /** The current published entries, for readers that serve metadata-only facts from them. */
    entries(sessionID: string): ReadonlyMap<string, RowIndexEntry> | undefined
    /** The entries after one S14 refresh on the index's own cursor; undefined without a published index. */
    fresh(sessionID: Session.ID): Promise<ReadonlyMap<string, RowIndexEntry> | undefined>
    /** S14's revision with no rows read, for a capture-first baseline (R-89's first pull). */
    capture(sessionID: Session.ID): Promise<string>
    readonly changes: RowIndexChanges
    stats(): RowIndexStats
    dispose(): void
}

const TEST_FREEZE = process.env.ICM_TEST_RAW_FREEZE === "1"
/** Test-only: a plant run where a consumer of an indexed read begins its own work (render, withholding,
 * floor, lifecycle restore), so a test can make that consumer read an unloaded leaf late (review F2). */
let latePlant: ((consumer: string, messages: readonly unknown[]) => void) | undefined
export function plantLateReadForTests(plant?: (consumer: string, messages: readonly unknown[]) => void): void {
    if (!TEST_FREEZE) throw new Error("plantLateReadForTests is test-only")
    latePlant = plant
}
/** The consumer seam above; a no-op outside tests. */
export function lateReadPoint(consumer: string, messages: readonly unknown[]): void { latePlant?.(consumer, messages) }
/** Test-only: drop rows from an action's demand, planting a prefetch gap (a forced miss). */
let demandPlant: ((ids: string[]) => string[]) | undefined
export function plantDemandGapForTests(plant?: (ids: string[]) => string[]): void {
    if (!TEST_FREEZE) throw new Error("ICM row index demand plants exist only under the test preload")
    demandPlant = plant
}
const MiB = 1024 * 1024
export const ROW_INDEX_DEFAULTS = {
    budgetBytes: 256 * MiB,
    /** The design's per-row estimate before a build has measured anything (section 11.6). */
    perRowEstimate: 700,
    batchTargetMs: 8,
    batchTargetBytes: 4 * 1024 * 1024,
    firstBatch: 64,
    minBatch: 16,
    maxBatch: 1024,
    thrashWindowMs: 10 * 60_000,
    /** Cold fix: background builds the process admits at a time (director: one or two). */
    buildSlots: 2,
} as const

/** A macrotask boundary, so other sessions' work runs between cold-build batches. */
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Recheck SH2: one budget for every row index in the process. Each manager (one per ICM activation,
 * so one per Location) is a member; room is counted across all members and eviction takes the
 * least-recently-used idle index of any of them. */
export interface RowIndexPool { readonly budgetBytes: number; readonly members: Set<RowIndexPoolMember>; builds?: RowIndexBuildQueue }
export interface RowIndexPoolMember {
    /** Published plus reserved bytes. */
    used(): number
    /** Idle published indexes (no action in flight, not building), never `except`. */
    idle(except?: string): { lastUsed: number; evict(): void }[]
}
/** Cold fix: the process-wide FIFO that admits background index builds, `slots` at a time. Plain data,
 * so every member (one per ICM activation) shares one queue through the coordination holder. */
export interface RowIndexBuildQueue { readonly slots: number; active: number; readonly waiting: (() => void)[] }
export function createRowIndexPool(budgetBytes: number, buildSlots: number = ROW_INDEX_DEFAULTS.buildSlots): RowIndexPool {
    return { budgetBytes, members: new Set(), builds: { slots: buildSlots, active: 0, waiting: [] } }
}
/** The process pool, held by the existing process coordination holder (`Symbol.for("icm.coordination")`). */
export function processRowIndexPool(): RowIndexPool {
    const holder = coordinationHolder()
    holder.rowIndexPool ??= createRowIndexPool(ROW_INDEX_DEFAULTS.budgetBytes)
    const pool = holder.rowIndexPool as RowIndexPool
    // A pool created by a packet that predates the build queue gains it here, additively.
    pool.builds ??= { slots: ROW_INDEX_DEFAULTS.buildSlots, active: 0, waiting: [] }
    return pool
}
/** Wait for a build slot (FIFO); the returned release is idempotent and admits the next waiter. */
function admitBuild(queue: RowIndexBuildQueue): Promise<() => void> {
    return new Promise((resolve) => {
        const grant = () => {
            queue.active++
            let released = false
            resolve(() => {
                if (released) return
                released = true
                queue.active--
                queue.waiting.shift()?.()
            })
        }
        if (queue.active < queue.slots) grant()
        else queue.waiting.push(grant)
    })
}
class BuildSuperseded extends Error {
    constructor() { super("ICM row index build superseded"); this.name = "BuildSuperseded" }
}

export function createRowIndex(options: {
    readonly changes: RowIndexChanges
    readonly changesRevision: SessionChangesRevision
    readonly bodies: Bodies
    /** The background build's own census read (`presented: false`, record bodies); default: the asking
     * action's `view`. Production passes Core's view, so the build depends on nothing the action owns. */
    readonly view?: (sessionID: Session.ID, boundary: IcmV2Boundary) => Promise<View>
    readonly logger: Logger
    /** An explicit pool (tests). Default: the process pool, or a private one for an explicit `budgetBytes`. */
    readonly pool?: RowIndexPool
    readonly budgetBytes?: number
    readonly now?: () => number
}): RowSource {
    const { changes, changesRevision, bodies, logger } = options
    const pool = options.pool ?? (options.budgetBytes !== undefined ? createRowIndexPool(options.budgetBytes) : processRowIndexPool())
    const budget = pool.budgetBytes
    const perIndexLimit = Math.floor(budget / 4)
    const now = options.now ?? Date.now
    const sessions = new Map<string, SessionIndex>()
    const queue = pool.builds ??= { slots: ROW_INDEX_DEFAULTS.buildSlots, active: 0, waiting: [] }
    const counters: Omit<RowIndexStats, "retainedBytes" | "sessions"> = {
        builds: 0, scheduled: 0, unbuilt: 0, buildDeclines: 0, oversized: 0, evictions: 0, thrashHolds: 0, resets: 0, refreshes: 0,
        fences: 0, hydrations: 0, fallbacks: 0, misses: 0, hydratedRows: 0, skeletonRows: 0, buildBatches: 0, maxBatchMs: 0,
    }
    let closed = false
    const debug = (sessionID: string, message: string, data?: Record<string, unknown>) =>
        logger.forSession(sessionID).debug(message, data)
    const state = (id: string) => {
        let entry = sessions.get(id)
        if (!entry) {
            entry = { generation: 0, reserved: 0, consecutiveResets: 0, evictions: [], inflight: 0, lastUsed: now() }
            sessions.set(id, entry)
        }
        return entry
    }
    const used = () => {
        let total = 0
        for (const entry of sessions.values()) total += (entry.published?.bytes ?? 0) + entry.reserved
        return total
    }
    const unpublish = (id: string, entry: SessionIndex) => {
        entry.published = undefined
        entry.generation++
    }
    const evict = (id: string, entry: SessionIndex) => {
        if (!entry.published) return
        const freed = entry.published.bytes
        unpublish(id, entry)
        counters.evictions++
        const t = now()
        entry.evictions = [...entry.evictions.filter((at) => t - at < ROW_INDEX_DEFAULTS.thrashWindowMs), t]
        if (entry.evictions.length >= 2) {
            entry.heldUntil = t + ROW_INDEX_DEFAULTS.thrashWindowMs
            counters.thrashHolds++
            debug(id, "ICM row index thrash hold", { until: entry.heldUntil })
        }
        debug(id, "ICM row index evicted", { bytes: freed })
    }
    const member: RowIndexPoolMember = {
        used,
        idle: (except) => [...sessions].filter(([id, entry]) => id !== except && entry.published && !entry.inflight && !entry.building)
            .map(([id, entry]) => ({ lastUsed: entry.lastUsed, evict: () => evict(id, entry) })),
    }
    pool.members.add(member)
    /** Bytes held by every member of the process pool. */
    const pooled = () => {
        let total = 0
        for (const other of pool.members) total += other.used()
        return total
    }
    /** Evict least-recently-used IDLE indexes of any pool member (never `except` here) until `bytes` fit. */
    const makeRoom = (bytes: number, except: string): boolean => {
        if (pooled() + bytes <= budget) return true
        const idle = [...pool.members].flatMap((other) => other.idle(other === member ? except : undefined))
            .sort((a, b) => a.lastUsed - b.lastUsed)
        for (const candidate of idle) {
            candidate.evict()
            if (pooled() + bytes <= budget) return true
        }
        return pooled() + bytes <= budget
    }
    const held = (entry: SessionIndex) => {
        if (entry.heldUntil !== undefined && now() < entry.heldUntil) return true
        entry.heldUntil = undefined
        return false
    }
    const decline = (id: string, reason: string, data?: Record<string, unknown>) => {
        counters.buildDeclines++
        debug(id, "ICM row index declined; this action takes the full read", { reason, ...data })
        return undefined
    }
    const newestOf = (entries: ReadonlyMap<string, RowIndexEntry>) => {
        let newest: RowIndexEntry | undefined
        for (const entry of entries.values())
            if (entry.type === "assistant" && (!newest || entry.seq > newest.seq)) newest = entry
        return newest
    }
    const entryFor = (row: unknown, seq: number) => {
        const built = rowIndexEntry(row, seq)
        if (TEST_FREEZE) freezeEntryForTests(built)
        return built
    }
    /** Merge S14 entries after re-reading them through Core's decoded `bodies`. Undefined when a
     * delivered row is no longer stored: a removal resets S14 at the next pull, so drop now. */
    const merge = async (sessionID: Session.ID, base: ReadonlyMap<string, RowIndexEntry>,
        delivered: Awaited<ReturnType<RowIndexChanges>>["entries"]) => {
        const seqs = new Map<string, number>()
        for (const item of delivered) seqs.set(item.message.id, item.seq)
        if (!seqs.size) return { entries: base, changed: new Set<string>() }
        const rows = await bodies(sessionID, [...seqs.keys()] as SessionMessage.ID[])
        if (rows.length !== seqs.size) return undefined
        const entries = new Map(base)
        for (const row of rows) {
            const id = (row as StoredRow).id
            entries.set(id, entryFor(row, seqs.get(id)!))
        }
        return { entries, changed: new Set(seqs.keys()) }
    }
    const bytesOf = (entries: ReadonlyMap<string, RowIndexEntry>) => {
        let bytes = 0
        for (const entry of entries.values()) bytes += entry.bytes
        return bytes
    }

    /** Section 11.5. Returns the census view and the published value, or undefined (declined). */
    async function build(sessionID: Session.ID, entry: SessionIndex, input: RowIndexHydrateInput) {
        const generation = entry.generation
        const started = performance.now()
        const captured = (await changesRevision({ sessionID })).revision
        input.check()
        // The census is the action's own view, read AFTER the capture: every row present at the
        // capture is in it, and every later insertion, update or removal reaches `changes(after)`.
        let boundary = input.select(undefined)
        let census = await input.view(boundary)
        input.onView?.(census, boundary)
        input.check()
        const estimate = census.rows.length * ROW_INDEX_DEFAULTS.perRowEstimate
        if (estimate > perIndexLimit) { counters.oversized++; entry.heldUntil = Infinity; return decline(sessionID, "oversized", { rows: census.rows.length }) }
        if (!makeRoom(estimate, sessionID)) return decline(sessionID, "budget", { estimate, used: used(), pooled: pooled() })
        entry.reserved = estimate
        try {
            const seqOf = new Map(census.rows.map((row) => [row.id as string, row.seq]))
            const ids = census.rows.map((row) => row.id as SessionMessage.ID)
            const entries = new Map<string, RowIndexEntry>()
            let bytes = 0, size: number = ROW_INDEX_DEFAULTS.firstBatch
            for (let start = 0; start < ids.length;) {
                const batch = ids.slice(start, start + size)
                const t0 = performance.now()
                const rows = await bodies(sessionID, batch)
                let read = 0
                for (const row of rows) {
                    const built = entryFor(row, seqOf.get((row as StoredRow).id) ?? 0)
                    entries.set(built.id, built)
                    bytes += built.bytes
                    read += built.bytes + built.bodyBytes
                }
                const ms = performance.now() - t0
                counters.buildBatches++
                counters.maxBatchMs = Math.max(counters.maxBatchMs, ms)
                start += batch.length
                if (bytes > perIndexLimit) { counters.oversized++; entry.heldUntil = Infinity; return decline(sessionID, "oversized", { bytes }) }
                if (bytes > entry.reserved) {
                    entry.reserved = 0
                    if (!makeRoom(bytes, sessionID)) return decline(sessionID, "budget", { bytes, used: used(), pooled: pooled() })
                    entry.reserved = bytes
                }
                // Targets, not bounds: the next batch aims at about batchTargetMs of read plus decode and at
                // about batchTargetBytes of decoded rows, whichever is smaller (section 11.5).
                const byTime = Math.round(batch.length * ROW_INDEX_DEFAULTS.batchTargetMs / Math.max(ms, 0.25))
                const byBytes = Math.floor(ROW_INDEX_DEFAULTS.batchTargetBytes / Math.max(1, read / Math.max(1, rows.length)))
                size = Math.max(ROW_INDEX_DEFAULTS.minBatch, Math.min(ROW_INDEX_DEFAULTS.maxBatch, byTime, byBytes))
                if (start < ids.length) {
                    await yieldTurn()
                    if (closed || entry.generation !== generation) return decline(sessionID, "superseded")
                    input.check()
                }
            }
            const delta = await changes({ sessionID, after: captured })
            input.check()
            if (delta.reset) {
                counters.resets++
                entry.consecutiveResets++
                if (entry.consecutiveResets >= 2) entry.heldUntil = Infinity
                return decline(sessionID, "reset", { consecutive: entry.consecutiveResets })
            }
            const merged = await merge(sessionID, entries, delta.entries)
            input.check()
            if (!merged) return decline(sessionID, "removed")
            if (closed || entry.generation !== generation) return decline(sessionID, "superseded")
            const finalBytes = bytesOf(merged.entries)
            entry.reserved = 0
            if (finalBytes > perIndexLimit) { counters.oversized++; entry.heldUntil = Infinity; return decline(sessionID, "oversized", { bytes: finalBytes }) }
            if (!makeRoom(finalBytes, sessionID)) return decline(sessionID, "budget", { bytes: finalBytes, used: used(), pooled: pooled() })
            // Recheck SH2: the final reservation is held across the boundary view below, until publication,
            // so no other builder can spend the room this build has admitted.
            entry.reserved = finalBytes
            const published: Published = { generation, cursor: delta.revision, entries: merged.entries, bytes: finalBytes,
                newest: newestOf(merged.entries), owner: census.owner, enrolledSeq: census.enrolledSeq }
            // A boundary chosen before any row was known may now resolve differently.
            const selected = input.select(published.newest?.row)
            if (JSON.stringify(selected) !== JSON.stringify(boundary)) {
                const again = await input.view(selected)
                input.onView?.(again, selected)
                input.check()
                // F4: a drop or disable during this last await supersedes the build.
                if (closed || entry.generation !== generation) return decline(sessionID, "superseded")
                if (again.rows.length !== census.rows.length || again.rows.some((row, i) => row.id !== census.rows[i].id))
                    return decline(sessionID, "census-moved")
                census = again
                boundary = selected
            }
            entry.published = published
            entry.consecutiveResets = 0
            counters.builds++
            debug(sessionID, "ICM row index built", { rows: merged.entries.size, bytes: finalBytes,
                ms: Math.round(performance.now() - started), delta: delta.entries.length })
            return { view: census, boundary, published, changed: merged.changed }
        } finally { entry.reserved = 0 }
    }

    /** Cold fix: build the index in the background, admitted through the process-wide queue. The action
     * that asked has already declined to the full read. The build owns only its row facts: its checks are
     * this index's generation and lifetime, never the asking action's readiness, which ends with it. */
    function schedule(sessionID: Session.ID, entry: SessionIndex, input: RowIndexHydrateInput) {
        const generation = entry.generation, queued = performance.now()
        const check = () => { if (closed || entry.generation !== generation || entry.disabled) throw new BuildSuperseded() }
        counters.scheduled++
        let finish!: () => void
        entry.building = new Promise<void>((resolve) => { finish = resolve })
        void (async () => {
            const release = await admitBuild(queue)
            let built: Awaited<ReturnType<typeof build>> | undefined
            try {
                check()
                debug(sessionID, "ICM row index build admitted", { waitMs: Math.round(performance.now() - queued), active: queue.active })
                const view = options.view ? (boundary: IcmV2Boundary) => options.view!(sessionID, boundary) : input.view
                built = await build(sessionID, entry, { sessionID, view, select: input.select, demand: input.demand, check })
            } catch (error) {
                if (!(error instanceof BuildSuperseded))
                    debug(sessionID, "ICM row index build failed; actions keep the full read", { error: String(error) })
            } finally {
                if (!built) counters.unbuilt++
                release()
                entry.building = undefined
                finish()
            }
        })()
    }

    /** One refresh at a time per session; an old job cannot repopulate a dropped index. */
    function refresh(sessionID: Session.ID, entry: SessionIndex) {
        const run = async () => {
            const previous = entry.published
            if (!previous) return undefined
            const generation = entry.generation
            const delta = await changes({ sessionID, after: previous.cursor })
            if (entry.generation !== generation || entry.published !== previous) return undefined
            if (delta.reset) {
                counters.resets++
                unpublish(sessionID, entry)
                debug(sessionID, "ICM row index reset by S14")
                return undefined
            }
            counters.refreshes++
            const merged = await merge(sessionID, previous.entries, delta.entries)
            if (entry.generation !== generation || entry.published !== previous) return undefined
            if (!merged) { unpublish(sessionID, entry); return undefined }
            // The cursor moves only with every entry of the pull that produced it merged.
            let bytes = previous.bytes
            if (merged.changed.size) {
                bytes = bytesOf(merged.entries)
                if (bytes > perIndexLimit) { counters.oversized++; entry.heldUntil = Infinity; unpublish(sessionID, entry); return undefined }
                if (bytes > previous.bytes && !makeRoom(bytes - previous.bytes, sessionID)) {
                    unpublish(sessionID, entry)
                    decline(sessionID, "budget", { bytes })
                    return undefined
                }
            }
            const next: Published = { ...previous, cursor: delta.revision, entries: merged.entries, bytes,
                newest: merged.changed.size ? newestOf(merged.entries) : previous.newest }
            entry.published = next
            return { published: next, changed: merged.changed }
        }
        const job = (entry.refreshing ?? Promise.resolve()).then(run)
        // F3: the session keeps only a result-free tail for ordering. A settled job's value (the
        // published entries) is held by its own waiter, never by the session after an eviction.
        entry.refreshing = job.then(() => undefined, () => undefined)
        return job
    }

    return {
        changes,
        available(id) {
            if (closed) return false
            const entry = sessions.get(id)
            return !entry || (!entry.disabled && !held(entry))
        },
        async hydrate(input) {
            const { sessionID } = input
            if (closed) return undefined
            const entry = state(sessionID)
            if (entry.disabled || held(entry)) return undefined
            entry.inflight++
            try {
                if (!entry.published) {
                    // Cold fix: the index is built lazily, in the background, never on an action's path.
                    // F4's one producer per session holds: a build already queued or running is not doubled.
                    if (entry.building) return decline(sessionID, "building")
                    schedule(sessionID, entry, input)
                    return decline(sessionID, "build-queued", { queued: queue.waiting.length, active: queue.active })
                }
                let view: View, boundary: IcmV2Boundary, published: Published, changed: ReadonlySet<string>
                {
                    const known = entry.published
                    boundary = input.select(known.newest?.row)
                    view = await input.view(boundary)
                    input.onView?.(view, boundary)
                    input.check()
                    const refreshed = await refresh(sessionID, entry)
                    input.check()
                    if (!refreshed) return decline(sessionID, "refresh")
                    ;({ published, changed } = refreshed)
                    if (JSON.stringify(input.select(published.newest?.row)) !== JSON.stringify(boundary))
                        return decline(sessionID, "boundary-moved")
                }
                if (view.owner !== published.owner || view.enrolledSeq !== published.enrolledSeq) {
                    unpublish(sessionID, entry)
                    return decline(sessionID, "enrollment-moved")
                }
                // Prefetch: the bodies this action's policy can read (section 11.4's D).
                const computed = demand(view, published.entries, input.demand, changed)
                const wanted = demandPlant ? demandPlant(computed) : computed
                const fetched = new Map<string, StoredRow>()
                if (wanted.length)
                    for (const row of await bodies(sessionID, wanted as SessionMessage.ID[])) fetched.set((row as StoredRow).id, row as StoredRow)
                input.check()
                // Same-ID coherence: one more pull on the index's cursor. Entries patch only this
                // action's rows; the retained cursor stays, so the next refresh delivers them again.
                const fence = await changes({ sessionID, after: published.cursor })
                counters.fences++
                input.check()
                if (fence.reset) {
                    counters.resets++
                    if (entry.published === published) unpublish(sessionID, entry)
                    return decline(sessionID, "fence-reset")
                }
                const inView = new Set(view.rows.map((row) => row.id as string))
                const late = [...new Set(fence.entries.map((item) => item.message.id))].filter((id) => inView.has(id))
                if (late.length) {
                    for (const row of await bodies(sessionID, late as SessionMessage.ID[])) fetched.set((row as StoredRow).id, row as StoredRow)
                    input.check()
                }
                const rows: StoredRow[] = []
                let skeletons = 0
                for (const meta of view.rows) {
                    const full = fetched.get(meta.id as string)
                    if (full) { rows.push(full); continue }
                    const indexed = published.entries.get(meta.id as string)
                    if (!indexed?.row || late.includes(meta.id as string)) return decline(sessionID, "membership", { row: meta.id })
                    rows.push(indexed.row)
                    skeletons++
                }
                counters.hydrations++
                counters.hydratedRows += rows.length - skeletons
                counters.skeletonRows += skeletons
                return { view, boundary, rows, hydrated: rows.length - skeletons, skeletons }
            } finally {
                entry.inflight--
                entry.lastUsed = now()
            }
        },
        disable(id, reason) {
            const entry = state(id)
            counters.misses++
            counters.fallbacks++
            if (!entry.disabled) logger.forSession(id).warn("ICM row index disabled for this session after a miss; full reads until the next lifecycle event", { reason })
            entry.disabled = reason
            unpublish(id, entry)
        },
        drop(id, reason) {
            const entry = sessions.get(id)
            if (!entry) return
            if (entry.published) debug(id, "ICM row index dropped", { reason })
            sessions.delete(id)
            entry.generation++
            entry.published = undefined
        },
        published(id) {
            const entry = sessions.get(id)
            return !closed && !!entry?.published && !entry.disabled && !held(entry)
        },
        pending: (id) => sessions.get(id)?.building,
        entries: (id) => sessions.get(id)?.published?.entries,
        async fresh(sessionID) {
            const entry = sessions.get(sessionID)
            if (closed || !entry?.published || entry.disabled || held(entry)) return undefined
            entry.inflight++
            try { return (await refresh(sessionID, entry))?.published.entries } finally { entry.inflight--; entry.lastUsed = now() }
        },
        capture: async (sessionID) => (await changesRevision({ sessionID })).revision,
        stats: () => ({ ...counters, retainedBytes: used(), sessions: [...sessions.values()].filter((entry) => entry.published).length }),
        dispose() { closed = true; pool.members.delete(member); for (const entry of sessions.values()) { entry.generation++; entry.published = undefined }; sessions.clear() },
    }
}

/**
 * Section 11.4's D: every row whose body the action's policy may read, from metadata alone.
 * It affects cost only; anything it misses is a recorded miss and a full re-run.
 */
export function demand(view: View, entries: ReadonlyMap<string, RowIndexEntry>, input: RowIndexDemand,
    changed: ReadonlySet<string>): string[] {
    const covered: { lo: number; hi: number }[] = [], staged: { lo: number; hi: number }[] = []
    const keep = new Set<string>(), targets = new Set<string>()
    for (const entry of view.records) {
        if (entry.retired || entry.masked) continue
        const body = entry.record
        if (body?.kind === "omit") {
            covered.push(...body.intervals)
            for (const id of body.keep ?? []) keep.add(id)
            const blockId = record(entry.meta) && typeof entry.meta.blockId === "number" ? entry.meta.blockId : undefined
            if (blockId !== undefined && input.stagedBlockIds?.has(blockId)) staged.push(...body.intervals)
        } else if (body?.kind === "replace" || body?.kind === "dropItem") targets.add(body.target.messageID)
        else if (!body && entry.kind === "omit") return view.rows.map((row) => row.id as string) // no interval evidence
    }
    const inside = (intervals: readonly { lo: number; hi: number }[], seq: number) =>
        intervals.some((interval) => seq >= interval.lo && seq <= interval.hi)
    const population = view.population
    const skipped = new Set(population?.skipped ?? [])
    const wanted: string[] = []
    for (const row of view.rows) {
        const id = row.id as string
        const indexed = entries.get(id)
        if (row.type !== "assistant" || !indexed?.row || indexed.toolDemand || indexed.unsettled ||
            changed.has(id) || keep.has(id) || targets.has(id) ||
            !inside(covered, row.seq) || inside(staged, row.seq) ||
            (input.prepared && inside(input.prepared, row.seq)) ||
            !population || row.seq < population.boundary || skipped.has(row.seq))
            wanted.push(id)
    }
    return wanted
}

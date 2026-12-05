import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ContextDomain } from "./owner-contract"
import type { CoreView, RecordCore } from "./records/types"
import { bindSessionLifetimes, createSessionLifetimes } from "./lifetimes"

export const ICM_NOT_MANAGING = "ICM is not managing this session now; it has been handed over to native compaction."
type Body = { readonly id: string; readonly type: string; readonly status?: unknown; readonly metadata?: unknown }
const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
function markedHandover(body: Body): boolean {
    if (body.type !== "compaction" || body.status !== "completed" || !object(body.metadata)) return false
    const acf = body.metadata.acf
    if (!object(acf) || acf.copyOf !== undefined || !object(acf.handover) || typeof acf.handover.owner !== "string") return false
    return true
}

/** The durable mark, not the serving population or enrollment, is the cut.
 * A copied row's inherited metadata is not a newly published handover. */
export function handoverBoundaryOf(view: Pick<CoreView, "rows">, bodies: readonly Body[]): number | null {
    const seqs = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    let boundary: number | null = null
    for (const body of bodies) {
        if (!markedHandover(body)) continue
        const seq = seqs.get(body.id)
        if (seq !== undefined && (boundary === null || seq > boundary)) boundary = seq
    }
    return boundary
}

/** Core raw bodies are in durable-seq order (also required by callback pairing).
 * Keep the full segment, including management-omitted correlation operands. */
export function scopeOrderedHandoverBodies<T extends Body>(bodies: readonly T[]): readonly T[] {
    const boundary = bodies.findLastIndex(markedHandover)
    return boundary < 0 ? bodies : bodies.slice(boundary)
}

/** The model view's row set: after any handover cut, and never a user-only note (Q-AT). A note is
 * not model input, so no turn, step, author, newest-row guard or label reads it; raw readers that
 * need physical seqs (watermarks, CAS fences, catch-up) do not come through here. */
const modelRow = (row: CoreView["rows"][number], boundary: number | null) =>
    row.userOnly !== true && (boundary === null || row.seq >= boundary)

/** Core's view lists a note an omit's interval covers among that record's `targets`. A note is never a
 * target or an omitted row (Q-AT), so the model view's records name model rows only; otherwise an exact
 * compress spanning a receipt reads back as R-79's legacy projection. */
function withoutNoteTargets<R extends { readonly targets: readonly SessionMessage.ID[] }>(records: readonly R[], notes: ReadonlySet<string>): readonly R[] {
    if (!notes.size || !records.some((record) => record.targets.some((id) => notes.has(id)))) return records
    return records.map((record) => record.targets.some((id) => notes.has(id))
        ? { ...record, targets: record.targets.filter((id) => !notes.has(id)) } : record)
}

/** CP-ctx-103 S4: the current tenure's first seq, when Core says another owner took the session over.
 * A Core without owner takeover never sends it and cannot hold a foreign tenure, so nothing is fenced
 * there. Never `enrolledSeq`: a same-owner return also advances it, and same-owner normalization
 * recovery still reads the commits before it (CP-ocp-097 §17.54 D-S1). */
export function tenureStartOf(view: { readonly tenureStart?: unknown }): number | null {
    const start = view.tenureStart
    return typeof start === "number" && Number.isSafeInteger(start) && start > 0 ? start : null
}

/** CP-ctx-103 R5: the view is of another tenure than `lifetime`, the tenure an ICM lifetime (an entry, or a writer's
 * composing read) began in: null when it began with none, undefined when unknown (no check). Only a takeover by a
 * different owner starts a tenure, ICM's own retake included; a same-owner return, a rewind and a fork keep it. So
 * equality, never an order against an enrollment or a revision: a fork child's revisions restart below its
 * inherited tenure, and an accounting refresh advances the enrollment it copies (review r4 items 1 and 3). */
export function tenureChanged(view: { readonly tenureStart?: unknown }, lifetime: number | null | undefined): boolean {
    return lifetime !== undefined && tenureStartOf(view) !== lifetime
}

/** The refusal every not-managing path throws; the context hook returns without its fallback on it (review r4 item 3). */
export const notManaging = (error: unknown): boolean => error instanceof Error && error.message === ICM_NOT_MANAGING

/** Call only AFTER the unscoped K-8/high-water census. No durable data is removed.
 * Notes leave with the cut and also without one, as rows and as record targets; pair bodies
 * through `scopeHandoverBodies`. Records and commits before the current tenure leave too, with or
 * without a surviving mark (CP-ctx-103 S4): a rewind can remove the latest mark and leave an earlier
 * one, so the mark cannot be the fence. Rows stay: the transcript is the session's, not an owner's. */
export function scopeToHandover<T extends Pick<CoreView, "rows" | "records" | "commits" | "tenureStart">>(view: T, boundary: number | null): T {
    const tenure = tenureStartOf(view)
    if (tenure !== null && (view.records.some((record) => record.createdSeq < tenure) || view.commits.some((commit) => commit.revision < tenure)))
        view = { ...view,
            records: view.records.filter((record) => record.createdSeq >= tenure),
            commits: view.commits.filter((commit) => commit.revision >= tenure) }
    const notes = new Set(view.rows.filter((row) => row.userOnly === true).map((row) => row.id as string))
    if (boundary === null)
        return notes.size
            ? { ...view, rows: view.rows.filter((row) => modelRow(row, null)), records: withoutNoteTargets(view.records, notes) }
            : view
    return { ...view,
        rows: view.rows.filter((row) => modelRow(row, boundary)),
        records: withoutNoteTargets(view.records.filter((record) => record.createdSeq > boundary), notes),
        commits: view.commits.filter((commit) => commit.revision > boundary),
    }
}

/** The same row set as `scopeToHandover`, taken from the UNSCOPED view the bodies were read with,
 * so `mapRows` never meets a body without its row. */
export function scopeHandoverBodies<T extends Body>(view: Pick<CoreView, "rows">, bodies: readonly T[], boundary: number | null): readonly T[] {
    if (boundary === null) {
        // Only the notes leave; any other body keeps its earlier unscoped treatment.
        if (!view.rows.some((row) => row.userOnly === true)) return bodies
        const notes = new Set(view.rows.filter((row) => row.userOnly === true).map((row) => row.id as string))
        return bodies.filter((body) => !notes.has(body.id))
    }
    const ids = new Set(view.rows.filter((row) => modelRow(row, boundary)).map((row) => row.id as string))
    return bodies.filter((body) => ids.has(body.id))
}

/** Metadata-only readers need the compaction bodies, never the transcript.
 * With no older products/commits there is nothing to scope; explicit authority
 * checks force the mark read even for an otherwise empty handed-over session. */
export async function readHandoverBoundary(
    core: Pick<RecordCore, "bodies">, sessionID: Session.ID,
    view: Pick<CoreView, "rows" | "records" | "commits">, force = false,
): Promise<number | null> {
    const rows = view.rows.filter((row) => row.type === "compaction")
    if (!rows.length) return null
    const newest = Math.max(...rows.map((row) => row.seq))
    if (!force && !view.records.some((record) => record.createdSeq <= newest) &&
        !view.commits.some((commit) => commit.revision <= newest)) return null
    return handoverBoundaryOf(view, await core.bodies(sessionID, rows.map((row) => row.id as SessionMessage.ID), { presented: false }))
}

export const isHandedOver = (view: Pick<CoreView, "enrolledSeq">, boundary: number | null): boolean =>
    boundary !== null && (view.enrolledSeq === undefined || boundary > view.enrolledSeq)

// Activation wiring only, like the normalization-reader binding. A local action
// captures the existing policy identity, never raw bodies or an ownership ledger.
const handoverObservers = new WeakMap<object, {
    current(id: Session.ID): object | undefined
    setAside(id: Session.ID, ended?: LifetimeEnd): void
}>()
export function captureHandoverRefusal(core: object, id: Session.ID, existingOnly = false): (() => void) | undefined {
    const observer = handoverObservers.get(core)
    if (!observer) return
    const lifetime = observer.current(id)
    // CP-ctx-103 R5: a writer that began with no entry (a cold restore's write) has no lifetime to set aside.
    if (existingOnly && lifetime === undefined) return
    return () => { if (observer.current(id) === lifetime) observer.setAside(id) }
}
/** CP-ctx-103 R5 (review r4 item 2): set aside exactly the lifetime whose policy is `policy`, if it is still the
 * current one. Code bound to one entry refuses through this, so a refusal found after an await never parks the
 * successor a restore installed meanwhile. */
export function refuseLifetime(core: object, id: Session.ID, policy: object | null | undefined): void {
    const observer = handoverObservers.get(core)
    if (observer && policy && observer.current(id) === policy) observer.setAside(id)
}
export function rejectHandedOver(view: Pick<CoreView, "enrolledSeq">, boundary: number | null, refuse: (() => void) | undefined): void {
    if (!isHandedOver(view, boundary)) return
    refuse?.()
    throw new Error(ICM_NOT_MANAGING)
}

/** The commit refusals that mean the session is no longer ICM's: handed over, or (CP-ctx-103 M5) its
 * row names another owner, which Core refuses as a session-level `not-owner` naming no record. A
 * `not-owner` naming a record is that record's lane, not the session's ownership. */
const notManagingRejection = (item: { readonly code: string; readonly record?: string }) =>
    item.code === "handed-over" || (item.code === "not-owner" && item.record === undefined)

/** CP-ctx-103 R6: how a Core view ends the lifetime of an ICM entry that belongs to `enrollment`. "not-managing": another
 * owner holds the session (a takeover). "returned": Core enrolled the session for ICM again (a same-owner return after a
 * handover, or ICM's own retake elsewhere); the entry's phase, queue and grants are that earlier enrollment's. A view
 * older than the entry's enrollment is a stale read and ends nothing, so a successor restored from a newer view is
 * never retired by an earlier read. A handover to native compaction keeps the enrollment; the mark checks
 * (`isHandedOver`) detect it. Without an enrollment on either side only the owner is compared. */
export type LifetimeEnd = "not-managing" | "returned"
export function lifetimeEnded(view: { readonly owner?: unknown; readonly enrolledSeq?: unknown }, enrollment: number | undefined): LifetimeEnd | undefined {
    const seq = typeof view.enrolledSeq === "number" ? view.enrolledSeq : undefined
    const known = seq !== undefined && enrollment !== undefined
    if (known && seq! < enrollment!) return undefined
    if (view.owner !== undefined && view.owner !== "icm") return "not-managing"
    return known && seq! > enrollment! ? "returned" : undefined
}

/** One activation-bound observation covers tool, CLI, timer and repair writers.
 * Preserve Core's result unchanged; cancellation prevents stale local publication.
 * CP-ctx-103 R6: every Core view ICM reads arrives here, and in the same synchronous step, before any caller sees it,
 * a view that ends the current entry's lifetime (`lifetimeEnded` against `enrollment(id)`) sets that entry aside.
 * Code still holding the old entry then fails its own currency check (identity, or its application, which the
 * set-aside revokes) before it publishes.
 * CP-ctx-103 A2: the same step advances the session's lifetime registry (lifetimes.ts), entry or not, so a
 * `LifetimeCells` holder drops what an ended lifetime's work writes later, cold work included. */
export function observeHandoverContext(core: ContextDomain, setAside: (id: Session.ID, ended?: LifetimeEnd) => void,
    current: (id: Session.ID) => object | undefined, enrollment?: (id: Session.ID) => number | undefined): ContextDomain {
    const lifetimes = createSessionLifetimes()
    const context: ContextDomain = { ...core,
        view: (async (...args: Parameters<ContextDomain["view"]>) => {
            const view = await core.view(...args)
            const id = args[0] as Session.ID
            lifetimes.observe(id, view)
            // The entry is ended by its own enrollment (R6), not by the registry's: the registry knows only the views
            // this wrapper has seen, and an entry is the lifetime of the view that composed it.
            if (enrollment && current(id) !== undefined) {
                const ended = lifetimeEnded(view, enrollment(id))
                if (ended) setAside(id, ended)
            }
            return view
        }) as ContextDomain["view"],
        commit: async (id, batch) => {
            const refuse = captureHandoverRefusal(context, id)
            const result = await core.commit(id, batch)
            if (!result.ok && result.rejected.some(notManagingRejection)) refuse?.()
            return result
        } }
    handoverObservers.set(context, { current, setAside })
    bindSessionLifetimes(context, lifetimes)
    return context
}

/** Existing callers keep their ordinary refusal carrier; Part 2 codes override it. */
export function commitRefusalMessage(result: { readonly rejected: readonly { readonly code: string }[] },
    fallback = `Core rejected ICM management: ${result.rejected.map((item) => item.code).join(", ")}`): string {
    if (result.rejected.some((item) => item.code === "handed-over")) return ICM_NOT_MANAGING
    if (result.rejected.some((item) => item.code === "floor-window"))
        return "ICM management is busy preparing a request; retry after the current preparation."
    return fallback
}

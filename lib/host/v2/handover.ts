import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ContextDomain } from "./owner-contract"
import type { CoreView, RecordCore } from "./records/types"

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

/** Call only AFTER the unscoped K-8/high-water census. No durable data is removed. */
export function scopeToHandover<T extends Pick<CoreView, "rows" | "records" | "commits">>(view: T, boundary: number | null): T {
    if (boundary === null) return view
    return { ...view,
        rows: view.rows.filter((row) => row.seq >= boundary),
        records: view.records.filter((record) => record.createdSeq > boundary),
        commits: view.commits.filter((commit) => commit.revision > boundary),
    }
}

export function scopeHandoverBodies<T extends Body>(view: Pick<CoreView, "rows">, bodies: readonly T[], boundary: number | null): readonly T[] {
    if (boundary === null) return bodies
    const ids = new Set(view.rows.filter((row) => row.seq >= boundary).map((row) => row.id as string))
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
    setAside(id: Session.ID): void
}>()
export function captureHandoverRefusal(core: object, id: Session.ID): (() => void) | undefined {
    const observer = handoverObservers.get(core)
    if (!observer) return
    const lifetime = observer.current(id)
    return () => { if (observer.current(id) === lifetime) observer.setAside(id) }
}
export function rejectHandedOver(view: Pick<CoreView, "enrolledSeq">, boundary: number | null, refuse: (() => void) | undefined): void {
    if (!isHandedOver(view, boundary)) return
    refuse?.()
    throw new Error(ICM_NOT_MANAGING)
}

/** One activation-bound observation covers tool, CLI, timer and repair writers.
 * Preserve Core's result unchanged; cancellation prevents stale local publication. */
export function observeHandoverContext(core: ContextDomain, setAside: (id: Session.ID) => void,
    current: (id: Session.ID) => object | undefined): ContextDomain {
    const context: ContextDomain = { ...core, commit: async (id, batch) => {
        const refuse = captureHandoverRefusal(context, id)
        const result = await core.commit(id, batch)
        if (!result.ok && result.rejected.some((item) => item.code === "handed-over")) refuse?.()
        return result
    } }
    handoverObservers.set(context, { current, setAside })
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

import type { MappedRows } from "./evidence"
import { mapRows, type StoredRow } from "./evidence"
import { classifyV2Callbacks, nativeCallbackSpan } from "./async"
import { RecordMeta } from "./records/meta"
import { CoreRecordReadRefusal } from "./records/errors"
import type { CoreView } from "./records/types"
import type { ContextDomain, PreRenderFacts, View } from "./owner-contract"
import type { Logger } from "../../logger"
import { assertIcmReady, type IcmV2Application } from "./state-commit"
import { readHandoverBoundary, scopeToHandover, scopeHandoverBodies } from "./handover"

/** Only source coordinates: false is a non-region, null a proved absent launch. */
export type ForkRegionLaunch = number | null | false
export const FORK_REGION_RESTORATION = Object.freeze({ icm: 3, restoration: "fork-orphan-regions" })
export const isForkRegionRestoration = (value: unknown): boolean =>
    !!value && typeof value === "object" && (value as any).icm === 3 &&
    (value as any).restoration === "fork-orphan-regions"

/** One fork-only record census. New records carry the launch seq; old records can
 * establish the same coordinate from a caller's current raw read. No body is retained. */
export function forkRegionCensus(view: CoreView, known: ReadonlyMap<string, ForkRegionLaunch> = new Map(), mapped?: MappedRows) {
    const launches = new Map<string, ForkRegionLaunch>(), orphaned = new Set<string>(), rawOrphaned = new Set<string>()
    if (!view.fork) return { launches, orphaned, rawOrphaned, unknown: false }
    const rows = new Map(view.rows.map((row) => [row.id as string, row]))
    const assistants = new Set(view.rows.filter((row) => row.type === "assistant").map((row) => row.seq))
    let raw: {
        messages: Map<string, MappedRows["messages"][number]>
        outcomes: ReturnType<typeof classifyV2Callbacks>
        unpaired: Map<string, number>
        launchSeqs: Map<string, number>
    } | undefined
    const sourceLaunch = (id: string): ForkRegionLaunch | undefined => {
        if (!raw) {
            const unpaired = new Map<string, number>()
            raw = {
                messages: new Map(mapped!.messages.map((message) => [message.info.id, message])),
                outcomes: classifyV2Callbacks(mapped!.messages, (id, count) => unpaired.set(id, count)),
                unpaired,
                launchSeqs: new Map(mapped!.messages.flatMap((message) => {
                    const seq = rows.get(message.info.id)?.seq
                    return seq === undefined ? [] : message.parts.flatMap((part) =>
                        part.type === "tool" ? [[part.callID, seq] as const] : [])
                })),
            }
        }
        const message = raw.messages.get(id)
        const source = message?.host?.row, part = message?.parts[0]
        if (!source || message!.parts.length !== 1 || part?.type !== "text" ||
            !nativeCallbackSpan(source, part.text)) return false
        const outcome = raw.outcomes.get(id)
        return outcome?.kind === "classified" ? raw.launchSeqs.get(outcome.witness.sourceTaskCallId) :
            raw.unpaired.get(id) === 0 ? null : undefined
    }
    let unknown = false
    for (const entry of view.records) {
        if (entry.retired || entry.kind !== "replace" ||
            !["region", "withholding"].includes(String((entry.meta as any)?.kind))) continue
        const parsed = RecordMeta.safeParse(entry.meta)
        if (!parsed.success) throw new CoreRecordReadRefusal(entry.id, entry.kind, parsed.error)
        const meta = parsed.data, target = entry.targets[0], row = target && rows.get(target)
        if (!row) continue // Core owns target lifetime; a missing callback is not an orphan launch.
        let launch: ForkRegionLaunch | undefined = meta.region?.launchSeq ?? known.get(entry.id)
        const rawDependent = meta.region?.launchSeq === undefined && row.type === "synthetic"
        // A cached raw absence (or a now-missing cached raw launch) cannot retire
        // a record. Re-establish it from this invocation's actual correlation.
        if (rawDependent && (launch === null || typeof launch === "number" && !assistants.has(launch))) launch = undefined
        if (launch === undefined && row.type !== "synthetic") launch = false
        if (launch === undefined && mapped) launch = sourceLaunch(target)
        // v1 drops a region product whose callback no longer classifies: it renders raw and management
        // continues (V async-task-return.ts corroborateRegionRecord). A fork child can lose a pairing its
        // parent had: fork re-mints row IDs, so correlation falls back to the child ID, and a settled
        // child relaunched before its callback was admitted leaves two candidates. A launch coordinate
        // alone therefore does not prove the product still reads. A reader holding raw (`mapped`) always
        // confirms it, because a launch row's content can change without a lifecycle event; only the
        // raw-free preparation census may use the caller's cached confirmation. An unconfirmed product
        // joins the R-83 retirement batch instead of refusing the whole read; its null entry keeps the
        // preparation census running until that batch lands (cold-selection's R8 latch).
        if (meta.kind === "region" && row.type === "synthetic") {
            const expected = meta.region?.launchSeq, cached = known.get(entry.id)
            if (!mapped && typeof cached === "number" && assistants.has(cached) && (expected === undefined || cached === expected))
                launch = cached
            else if (!mapped) { unknown = true; continue }
            else {
                const source = sourceLaunch(target)
                launch = typeof source === "number" && (expected === undefined || source === expected) ? source : null
            }
        }
        if (launch === undefined) { unknown = true; continue }
        launches.set(entry.id, launch)
        if (launch === null || (typeof launch === "number" && !assistants.has(launch))) {
            orphaned.add(entry.id)
            // R89 fences live WH only. Ordinary regions and masked predecessors
            // still participate in the complete R83 retirement batch above.
            if (rawDependent && meta.kind === "withholding" && !entry.masked) rawOrphaned.add(entry.id)
        }
    }
    return { launches, orphaned, rawOrphaned, unknown }
}

/** R-83/R-62: retire every live sibling, including masks/withholding, together.
 * Refusal leaves Core's presentation standing; readers expose it as foreign, not owned. */
export async function retireForkRegions(core: ContextDomain, facts: PreRenderFacts, initial: View,
    known: ReadonlyMap<string, ForkRegionLaunch>, logger: Logger, current: () => void, operation?: IcmV2Application,
    publication?: (id: PreRenderFacts["sessionID"], basis: { mapped: MappedRows; view: View; handoverBoundary: number | null },
        ids: readonly string[]) => () => Promise<unknown>) {
    let view = initial
    for (let attempt = 0; attempt < 2; attempt++) {
        const handover = await readHandoverBoundary(core, facts.sessionID, view)
        const scoped = scopeToHandover(view, handover)
        let census = forkRegionCensus(scoped, known)
        let mapped: MappedRows | undefined
        if (census.unknown) {
            // A record whose launch the stored rows cannot establish (pre-launchSeq products, raw-
            // dependent withholding) or a region product not yet confirmed against raw correlation.
            // This exceptional read is not a cross-request raw/history cache.
            const raw = await core.bodies(facts.sessionID, undefined, { presented: false })
            current()
            mapped = mapRows(facts.sessionID, scopeHandoverBodies(view, raw, handover) as unknown as StoredRow[], scoped.rows)
            census = forkRegionCensus(scoped, known, mapped)
        }
        // Settled: nothing to retire and every launch established. Preparation stops re-checking (R8)
        // until a lifecycle invalidates it or a reader holding raw records an unconfirmed product.
        if (!census.orphaned.size) return { view, launches: census.launches, committed: false, settled: !census.unknown }
        if (census.rawOrphaned.size) {
            if (!publication || !mapped) throw new Error("ICM raw-dependent fork retirement lacks its publication fence")
            const ids = [...census.rawOrphaned]
            await publication(facts.sessionID, { mapped, view, handoverBoundary: handover }, ids)()
            current()
        }
        if (operation) { operation.check(); operation.dispatched = true }
        else assertIcmReady(core, facts.sessionID)
        const result = await core.commit(facts.sessionID, { base: view.revision, author: { kind: "preparation" },
            records: [], retire: [...census.orphaned], delta: FORK_REGION_RESTORATION })
        current()
        if (result.ok) {
            const fresh = await core.view(facts.sessionID, { presented: false, bodies: true, boundary: facts.model })
            current()
            return { view: fresh, launches: census.launches, committed: true, settled: false }
        }
        if (attempt === 0 && result.rejected.length && result.rejected.every((item) => item.code === "stale-base")) {
            view = await core.view(facts.sessionID, { presented: false, bodies: true, boundary: facts.model })
            current()
            continue
        }
        logger.forSession(facts.sessionID).debug("Fork orphan region retirement refused; presenting frozen foreign product and retrying next preparation", {
            records: [...census.orphaned], rejected: result.rejected,
        })
        // A final stale refusal can leave our base behind the competing commit.
        // Enroll from current facts without another retirement attempt, rather
        // than passing an obsolete base into the cold selector's revision gate.
        const fresh = await core.view(facts.sessionID, { presented: false, bodies: true, boundary: facts.model })
        current()
        return { view: fresh, launches: census.launches, committed: false, settled: false }
    }
    throw new Error("ICM fork region retirement exhausted its single rebase")
}

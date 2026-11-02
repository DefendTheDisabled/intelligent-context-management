import type { View, Reading, LifecycleEvent } from "./owner-contract"
import type { AccountingFacts, AccountingSlot } from "./accounting-facts"
import { assertAccountingReading, refreshAccountingFacts } from "./accounting-facts"
import { loadContextRuntime } from "./capability"
import { isForkRegionRestoration } from "./fork-regions"

export interface RestoredTarget {
    readonly messageID: string
    readonly callID?: string
    readonly ordinal?: number
    readonly field: "row" | "item" | "tool.output" | "tool.input" | "text"
}
export interface RetirementRestoration {
    readonly revision: number
    readonly targets: readonly RestoredTarget[]
    readonly carriers: readonly string[]
}
type Entry = View["records"][number]
type Runtime = Awaited<ReturnType<typeof loadContextRuntime>>
const restorationRevisions = (view: View): ReadonlySet<number> => new Set(view.commits
    .filter((commit) => isForkRegionRestoration(commit.delta)).map((commit) => commit.revision))
const restoring = (entry: Entry, revisions: ReadonlySet<number>) => entry.retired?.reason === "content-changed" ||
    (!!entry.retired && ["owner", "closure"].includes(entry.retired.reason) &&
        revisions.has(entry.retired.rev))

/** Structural masks precede the population gate, exactly as in Core. The shared
 * lineage/applies functions retain inherited-unit semantics across compaction. */
function active(entries: readonly Entry[], view: View, runtime: Runtime) {
    const live = entries.filter((entry) => !entry.retired)
    if (!view.population) throw new Error("ICM retirement requires a named Core population")
    const population = { lo: view.population.boundary, hi: Number.MAX_SAFE_INTEGER }
    const lineage = runtime.lineage(live, population)
    const masked = new Set(live.flatMap((entry) => entry.supersedes))
    const candidates = live.filter((entry) => !masked.has(entry.id) &&
        runtime.applies(entry, population, lineage) &&
        (entry.kind !== "carrier" || (entry.anchorSeq !== undefined &&
            runtime.contains([population], entry.anchorSeq))))
    const hidden = new Set(candidates.flatMap((entry) =>
        entry.record?.kind === "hideCarrier" ? [entry.record.carrier] : []))
    return candidates.filter((entry) => entry.kind !== "carrier" || !hidden.has(entry.id))
}
const targetKey = (target: RestoredTarget) =>
    JSON.stringify([target.messageID, target.field, target.callID, target.ordinal])

/** One rare lifecycle view, not a request-time raw-history walk. Record payloads
 * are read only to obtain typed target selectors; no product/body is retained.
 * Warm reactions know earlier retirement stamps, so upgrading an already dead
 * stamp cannot manufacture an exposure. */
export async function retirementRestoration(
    view: View, ids: readonly string[], previousRetired: ReadonlySet<string>,
    revisions?: ReadonlySet<number>,
): Promise<RetirementRestoration | null> {
    const changed = new Set(ids.filter((id) => !previousRetired.has(id)))
    if (!changed.size) return null
    const restoringRevisions = revisions ?? restorationRevisions(view)
    // C0's metadata-only view omits typed selectors. Reading the same view with
    // bodies:true includes our product records, not raw session bodies. Refuse
    // incomplete evidence instead of silently losing a restoration charge.
    for (const entry of view.records)
        if (!entry.record && (entry.kind === "hideCarrier" || (changed.has(entry.id) &&
            (entry.kind === "replace" || entry.kind === "dropItem"))))
            throw new Error(`ICM retirement needs the typed record selector: ${entry.id}`)
    const runtime = await loadContextRuntime()
    const actual = active(view.records, view, runtime)
    const before = active(view.records.map((entry) => changed.has(entry.id) && restoring(entry, restoringRevisions)
        ? { ...entry, retired: undefined } : entry), view, runtime)
    const hiddenBefore = new Set(before.filter((entry) => entry.kind === "omit").flatMap((entry) => entry.targets))
    const hiddenAfter = new Set(actual.filter((entry) => entry.kind === "omit").flatMap((entry) => entry.targets))
    const targets = new Map<string, RestoredTarget>()
    for (const messageID of hiddenBefore) if (!hiddenAfter.has(messageID)) {
        const target: RestoredTarget = { messageID, field: "row" }
        targets.set(targetKey(target), target)
    }
    const surviving = new Set(actual.map((entry) => entry.id))
    for (const entry of before) {
        if (surviving.has(entry.id) || !changed.has(entry.id)) continue
        const record = entry.record
        if (record?.kind !== "replace" && record?.kind !== "dropItem") continue
        const target: RestoredTarget = {
            messageID: record.target.messageID,
            field: record.kind === "dropItem" ? "item" : record.field,
            ...(record.target.callID === undefined ? {} : { callID: record.target.callID }),
            ...("ordinal" in record.target && record.target.ordinal !== undefined ? { ordinal: record.target.ordinal } : {}),
        }
        if (!hiddenBefore.has(record.target.messageID)) targets.set(targetKey(target), target)
    }
    const oldCarriers = new Set(before.filter((entry) => entry.kind === "carrier").map((entry) => entry.id))
    const carriers = actual.filter((entry) => entry.kind === "carrier" && !oldCarriers.has(entry.id))
        .map((entry) => `ctx_${entry.id}`)
    const revision = Math.max(0, ...view.records.filter((entry) => changed.has(entry.id))
        .map((entry) => entry.retired?.rev ?? 0))
    return targets.size || carriers.length ? { revision, targets: [...targets.values()], carriers } : null
}

/** sync.ts:727–785's approved-but-unlanded later-reading discriminator, adopted
 * for v2 by CP-ctx-074 Rev39. A surviving measured reading can predate retirement.
 * Unbound copies cannot prove inclusion and therefore retain every pending charge. */
export function pendingRestorations(
    facts: AccountingFacts, reading: Reading | undefined,
): readonly RetirementRestoration[] {
    assertAccountingReading(facts, reading)
    return reading?.revision === undefined ? facts.restorations ?? [] :
        (facts.restorations ?? []).filter((item) => item.revision > reading.revision!)
}

/** Cold restart/reconcile re-derives candidates from Core's durable stamps. Older
 * owner/closure retirements stay dead except R-83's explicit restoration commit;
 * restoring stamps after the bound
 * reading can represent unseen restoration. No extra store or per-step write. */
export async function restoreRetirementFacts(
    facts: AccountingFacts, view: View, reading: Reading | undefined,
): Promise<void> {
    facts.restorations = await deriveRetirementFacts(view, reading, new Set())
    if (reading?.revision !== undefined)
        facts.prunedThrough = Math.max(facts.prunedThrough ?? 0, reading.revision)
}

/** The view may already contain later or missed events. Group every new stamp
 * by revision, not only the callback's IDs. Known dead effects stay dead when a
 * later upgraded stamp is rewound; a warm observer need not forget that proof. */
async function deriveRetirementFacts(
    view: View, reading: Reading | undefined, knownRetired: ReadonlySet<string>,
): Promise<RetirementRestoration[]> {
    const revisions = new Map<number, string[]>(), restoringRevisions = restorationRevisions(view)
    for (const entry of view.records) {
        const stamp = entry.retired
        if (knownRetired.has(entry.id) || !stamp || !restoring(entry, restoringRevisions) ||
            (reading?.revision !== undefined && stamp.rev <= reading.revision)) continue
        const ids = revisions.get(stamp.rev) ?? []
        ids.push(entry.id)
        revisions.set(stamp.rev, ids)
    }
    const result: RetirementRestoration[] = []
    for (const [revision, ids] of [...revisions].sort((a, b) => a[0] - b[0])) {
        const future = view.records.filter((entry) => entry.createdSeq <= revision).map((entry) =>
            !knownRetired.has(entry.id) && entry.retired && entry.retired.rev > revision && entry.retired.reason !== "released"
                ? { ...entry, retired: undefined } : entry)
        const restored = await retirementRestoration({ ...view, records: future }, ids, knownRetired, restoringRevisions)
        if (restored) result.push(restored)
    }
    return result
}

/** Event ordering is owned here: diff against the ledger BEFORE this event,
 * then replace metadata. A full lifecycle repair uses refresh + cold restore
 * instead, which discards stale pending facts and permits reading regression. */
export async function observeRetirementFacts(
    slot: AccountingSlot, view: View, _event: Extract<LifecycleEvent, { type: "retired" }>,
    reading: Reading | undefined,
): Promise<void> {
    const previous = slot.accounting
    // An own commit or another repair may have advanced while this view was
    // being read. Never overwrite its newer proof with the callback's old view.
    if (previous && view.revision < previous.expectedRevision) return
    if (!previous) {
        refreshAccountingFacts(slot, view)
        await restoreRetirementFacts(slot.accounting!, view, reading)
        return
    }
    const pending = previous.restorations ?? []
    const next = await deriveRetirementFacts(view, reading, previous.retired)
    refreshAccountingFacts(slot, view)
    slot.accounting!.restorations = [...pending, ...next]
    slot.accounting!.prunedThrough = reading?.revision === undefined ? previous.prunedThrough :
        Math.max(previous.prunedThrough ?? 0, reading.revision)
}

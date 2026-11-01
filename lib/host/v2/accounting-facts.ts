import type { Session } from "@opencode/schema/session"
import type { CommitResult, ContextDomain, PreRenderFacts, Reading, View } from "./owner-contract"
import type { SessionState } from "../../state/types"
import type { RetirementRestoration } from "./restoration-facts"
import { restoreRetirementFacts } from "./restoration-facts"

type Commit = View["commits"][number]
export type AccountingCommitFact = Pick<Commit, "revision" | "authorSeq" | "delta" | "deltaStale">
export interface CarrierFact {
    readonly id: string
    readonly anchorSeq: number
    readonly revision: number
}
/** ICM-owned authority, not a cache of rows, bodies, eligibility or a policy view. */
export interface AccountingFacts {
    expectedRevision: number
    commits: Map<number, AccountingCommitFact>
    carriers: Map<string, CarrierFact>
    retired: Set<string>
    restorations?: RetirementRestoration[]
    prunedThrough?: number
}
export interface AccountingSlot {
    accounting: AccountingFacts | null
    policy: SessionState | null
    ownerState: { accumulationEpochStart: number | null }
}
export type AccountingCore = Pick<ContextDomain, "view" | "readings">
export const knownWindow = (value: number): boolean => Number.isFinite(value) && value > 0

/** Core resolves percentage buffers; both sentinels remain unknown, never zero capacity. */
export function bindCapacity(policy: SessionState, capacity: PreRenderFacts["capacity"]): void {
    policy.modelContextLimit = knownWindow(capacity.context) ? capacity.context : undefined
    policy.modelInputLimit = knownWindow(capacity.input) ? capacity.input :
        knownWindow(capacity.context) ? capacity.context : undefined
    // v1's selectors fall back from undefined to the context limit. Infinity
    // deliberately keeps an unknown ceiling from becoming a capacity trigger.
    policy.contextAwareness.usableCapacity = knownWindow(capacity.ceiling) ? capacity.ceiling : Infinity
}
export function readingCount(reading: Reading): number {
    const { input, output, cache } = reading.tokens
    return input + output + cache.read + cache.write
}
/** CP §2.14: positive reading deltas, not per-step persistence or a restored phase. */
export function deriveAccumulation(readings: readonly Reading[], epoch: number | null): number {
    let previous: number | undefined, total = 0
    for (const reading of [...readings].sort((a, b) => a.seq - b.seq)) {
        const count = readingCount(reading)
        if (previous !== undefined && (epoch === null || reading.seq > epoch))
            total += Math.max(0, count - previous)
        previous = count
    }
    return total
}
export function refreshAccountingFacts(slot: AccountingSlot, view: View): void {
    const commits = new Map<number, AccountingCommitFact>()
    for (const commit of view.commits) commits.set(commit.revision, {
        revision: commit.revision, authorSeq: commit.authorSeq,
        delta: commit.delta, deltaStale: commit.deltaStale,
    })
    slot.accounting = {
        expectedRevision: view.revision,
        commits,
        carriers: new Map(view.records.flatMap((record) => record.kind === "carrier" &&
            !record.retired && record.anchorSeq !== undefined ? [[record.id, {
                id: record.id, anchorSeq: record.anchorSeq, revision: record.createdSeq,
            }] as const] : [])),
        retired: new Set(view.records.filter((record) => record.retired).map((record) => record.id)),
        restorations: [],
    }
}
/** First load is permitted; ordinary equal-revision steps perform no Core read. */
export async function ensureAccountingFacts(
    core: AccountingCore, slot: AccountingSlot, facts: PreRenderFacts,
    debug: (message: string, detail?: unknown) => void,
): Promise<void> {
    const old = slot.accounting
    const regressed = old?.prunedThrough !== undefined &&
        (facts.reading?.revision === undefined || facts.reading.revision < old.prunedThrough)
    if (old?.expectedRevision === facts.revision && !regressed) return
    // A delta-only commit list cannot prove which commits a missed revert deleted.
    // This remains the same ONE rare metadata read; replacement needs its full list.
    // A repair must also recover pending typed targets; the same one-time/rare
    // view includes our product records, never raw transcript bodies. The serving
    // model names the population, including native-window fallback.
    const view = await core.view(facts.sessionID, {
        presented: false, bodies: true, boundary: facts.model,
    })
    refreshAccountingFacts(slot, view)
    await restoreRetirementFacts(slot.accounting!, view, facts.reading)
    if (old) debug("ICM accounting revision refresh", {
        expected: old.expectedRevision, observed: facts.revision, loaded: view.revision,
    })
    else if (slot.policy) {
        slot.policy.accumulationCounter = deriveAccumulation(
            await core.readings(facts.sessionID, {}), slot.ownerState.accumulationEpochStart,
        )
        slot.policy.accumulationNeedsDerive = false
    }
}
/** The caller supplies its known author/anchor facts from the invocation's own read.
 * retired is the input retire list UNION CommitResult.closure. No read, retry
 * or guessed row position is hidden in this observation. */
export function observeAccountingCommit(
    slot: AccountingSlot,
    commit: Pick<Commit, "revision" | "authorSeq" | "delta" | "deltaStale"> & { readonly base: number },
    carriers: readonly CarrierFact[] = [], retired: readonly string[] = [],
): void {
    const facts = slot.accounting
    if (!facts) return // The first preRender will derive all of it from Core.
    if (commit.base !== facts.expectedRevision) return // Never step over an unobserved Core change.
    facts.expectedRevision = commit.revision
    facts.commits.set(commit.revision, commit)
    for (const carrier of carriers) facts.carriers.set(carrier.id, carrier)
    for (const id of retired) {
        facts.carriers.delete(id)
        facts.retired.add(id)
    }
}
/** Context-hook K-8 phase writes explain a revision, not a change in counted mass.
 * Never use this for a valuation correction (which carries delta) or a record batch. */
export function observeStateOnlyAccountingCommit(
    slot: AccountingSlot, base: number, result: CommitResult,
): boolean {
    const facts = slot.accounting
    if (!facts || !result.ok || facts.expectedRevision !== base) return false
    facts.expectedRevision = result.revision
    return true
}
const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
export interface AccountingDelta { readonly total: number; readonly pre: number; readonly post: number }
function delta(value: unknown): AccountingDelta | null {
    return object(value) && [value.total, value.pre, value.post].every(
        (number) => typeof number === "number" && Number.isFinite(number),
    ) ? value as unknown as AccountingDelta : null
}
export function assertAccountingReading(facts: AccountingFacts, reading: Reading | undefined): void {
    if (reading?.revision !== undefined && facts.prunedThrough !== undefined &&
        reading.revision < facts.prunedThrough)
        throw new Error("ICM accounting requires lifecycle repair after a reading revision regression")
}
/** Explicit mutation at the authoritative preRender reading, never during an
 * oracle/query. Lifecycle refresh + retirement reconstruction repairs regressions. */
export function pruneAccountingFacts(facts: AccountingFacts, reading: Reading | undefined): void {
    assertAccountingReading(facts, reading)
    if (reading?.revision === undefined) return
    for (const [revision, commit] of facts.commits)
        if (revision <= reading.revision || (object(commit.delta) &&
            typeof commit.delta.correctsRevision === "number" && commit.delta.correctsRevision <= reading.revision))
            facts.commits.delete(revision)
    facts.restorations = (facts.restorations ?? []).filter((item) => item.revision > reading.revision!)
    facts.prunedThrough = reading.revision
}
/** Corrections replace the original valuation at its revision; never add a second credit. */
export function creditAfterReading(facts: AccountingFacts, reading: Reading | undefined): AccountingDelta {
    assertAccountingReading(facts, reading)
    const result = { total: 0, pre: 0, post: 0 }
    if (reading?.revision === undefined) return result
    const corrections = new Map<number, AccountingDelta>()
    for (const commit of [...facts.commits.values()].sort((a, b) => a.revision - b.revision))
        if (object(commit.delta) && typeof commit.delta.correctsRevision === "number") {
            const value = delta(commit.delta.value)
            if (value) corrections.set(commit.delta.correctsRevision, value)
        }
    for (const commit of facts.commits.values()) {
        if (commit.revision <= reading.revision) continue
        const value = corrections.get(commit.revision) ??
            (commit.deltaStale ? null : delta(commit.delta))
        if (!value) continue // An unvalued/stale effect never earns invented credit.
        result.total += value.total
        result.pre += value.pre
        result.post += value.post
    }
    return result
}

/** Local consuming requirements, NOT the provisional M2c event accessor. Values
 * live only in the current invocation. before is the head at the supplied bound
 * reading (null when unknown), after is the actually installed current head.
 * A pending restoration's after is still its placeholder, never its desired full
 * input. Application provenance identifies any signed effect already in commits. */
export interface AppliedInputHead {
    readonly input: Readonly<Record<string, unknown>>
    readonly kind: "raw" | "placeholder" | "restored"
    readonly revision?: number
}
export interface AppliedInputRestoration {
    readonly fullInput: Readonly<Record<string, unknown>>
    readonly placeholder: Readonly<Record<string, unknown>>
    readonly messageID: string
    readonly callID: string
    readonly seq: number
    readonly revision: number
    readonly before: AppliedInputHead | null
    readonly after: AppliedInputHead
    readonly pending: boolean
    readonly applicationDeltas: readonly {
        readonly revision: number
        readonly delta: AccountingDelta | null
        readonly counter: string | null
    }[]
}
export type AppliedInputRestorations = (
    sessionID: Session.ID, reading?: Reading,
) => readonly AppliedInputRestoration[]

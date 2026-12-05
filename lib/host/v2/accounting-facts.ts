import type { CommitResult, ContextDomain, PreRenderFacts, Reading, View, LabelTemplate } from "./owner-contract"
import type { SessionState } from "../../state/types"
import type { RetirementRestoration, RestoredTarget } from "./restoration-facts"
import { restoreRetirementFacts } from "./restoration-facts"
import { guardRemovalApplication, type ScopedRemovalAccounting } from "../../accounting/removal-guard"
import { omitsReasoningCredit, type RemovalRoute } from "../../messages/reasoning-credit"
import { observeLabelTemplate, type LabelTemplateObservation } from "./labels"
import { decodeIcmV2State, type IcmV2State } from "./state"
import { admitIcmV2Reading, enrollmentReading } from "./loaded-state"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { OrdinaryBodyCounterDescriptor } from "../../accounting/ordinary-body-counter"
import { ordinaryBodyCounterDescriptorsEqual } from "../../accounting/ordinary-body-counter"
import { epochBodyDescriptor } from "../../state/ordinary-accounting"
import { ICM_NOT_MANAGING, readHandoverBoundary, refuseLifetime, scopeToHandover, tenureChanged, tenureStartOf } from "./handover"
import { IcmV2Superseded } from "./superseded"

type Commit = View["commits"][number]
export type AccountingCommitFact = Pick<Commit, "revision" | "authorSeq" | "delta" | "deltaStale"> & {
    /** Same-source, memoized alternate-counter prices; never raw/rendered bodies. */
    readonly valuations?: readonly AccountingDelta[]
}
export interface CarrierFact {
    readonly id: string
    readonly anchorSeq: number
    readonly revision: number
}
/** ICM-owned authority, not a cache of rows, bodies, eligibility or a policy view. */
export interface AccountingFacts {
    expectedRevision: number
    /** Core's durable enrollment fact, copied only by an existing metadata load. */
    enrolledSeq?: number
    /** CP-ctx-103 R5: the tenure (Core's `tenureStart`, null when none) this entry's lifetime began in, stamped by the
     * first refresh and kept by every later one. The lifetime guards compare it (`tenureChanged`); `enrolledSeq`
     * above follows Core's current fact, which the R-88 credit fence reads. */
    lifetimeTenure?: number | null
    /** Conservative presentation watermark; explained state-only writes leave it unchanged. */
    presentationRevision?: number
    /** Record/suppression authority; an explained label-only commit does not change it. */
    recordRevision?: number
    /** CP-ctx-099: the latest revision at which a record was created or retired, from the view this was refreshed
     * from and the record commits observed since. Unlike `recordRevision`, a refresh never raises it past the last
     * record change, so a state-only commit leaves it. */
    recordChangeRevision?: number
    commits: Map<number, AccountingCommitFact>
    carriers: Map<string, CarrierFact>
    retired: Set<string>
    restorations?: RetirementRestoration[]
    prunedThrough?: number
    /** Numeric usage, shared with C9's one restart query; never message bodies. */
    reasoning?: Map<string, number>
    template?: LabelTemplateObservation
    labelState?: Pick<IcmV2State, "writerSessionID" | "labelTemplateBase" | "labelTemplateHash">
    effects?: Map<string, { readonly revision: number; readonly target: RestoredTarget }>
    /** Admission hint only. The authoritative pull supplies every head/transition. */
    appliedRevision?: number
    appliedIDs?: Set<string>
    /** Admission hint for recovery; actual decisions use a fresh full policy basis. */
    withholdingIDs?: Set<string>
    fork?: View["fork"]
}
export interface AccountingSlot {
    accounting: AccountingFacts | null
    policy: SessionState | null
}
export type AccountingCore = Pick<ContextDomain, "view" | "readings" | "bodies">
// fix4: ICM's own timing, never a failure (superseded.ts); re-exported for accounting's existing imports.
export { IcmV2Superseded }
export const knownWindow = (value: number): boolean => Number.isFinite(value) && value > 0
/** A sent load may precede our own context-hook K8 write without its bytes changing. */
export const sameAccountingPresentation = (facts: AccountingFacts | null | undefined, revision: number): facts is AccountingFacts =>
    !!facts && revision <= facts.expectedRevision && (facts.presentationRevision ?? facts.expectedRevision) <= revision
export function observeAccountingTemplate(facts: AccountingFacts, template: LabelTemplate | null, revision: number, state?: unknown): void {
    facts.template = observeLabelTemplate(facts.template, template, revision)
    if (state !== undefined) {
        const { writerSessionID, labelTemplateBase, labelTemplateHash } = decodeIcmV2State(state)
        facts.labelState = { writerSessionID, labelTemplateBase, labelTemplateHash }
    }
}

/** Core resolves percentage buffers; both sentinels remain unknown, never zero capacity. */
export function bindCapacity(policy: SessionState, capacity: PreRenderFacts["capacity"]): void {
    policy.modelContextLimit = knownWindow(capacity.context) ? capacity.context : undefined
    policy.modelInputLimit = knownWindow(capacity.input) ? capacity.input :
        knownWindow(capacity.context) ? capacity.context : undefined
    // Read only by the serving request's reply-room reserve (R-118); unknown stays undefined (Core's 32K fallback).
    policy.modelOutputLimit = knownWindow(capacity.output) ? capacity.output : undefined
    // v1's selectors fall back from undefined to the context limit. Infinity
    // deliberately keeps an unknown ceiling from becoming a capacity trigger.
    policy.contextAwareness.usableCapacity = knownWindow(capacity.ceiling) ? capacity.ceiling : Infinity
}
export function readingCount(reading: Reading): number {
    const { input, output, cache } = reading.tokens
    return input + output + cache.read + cache.write
}
/** The tenure an entry's lifetime began in, or undefined while it has no facts (nothing to compare yet). */
export const lifetimeTenureOf = (facts: Pick<AccountingFacts, "lifetimeTenure"> | null | undefined): number | null | undefined =>
    facts?.lifetimeTenure
/** CP-ctx-103 R5: the view belongs to the lifetime these facts began in: ICM still owns the session, and Core
 * reports the same tenure. A view without an owner (an older fake) is not taken as another owner's. */
export const sameLifetime = (facts: Pick<AccountingFacts, "lifetimeTenure"> | null | undefined,
    view: { readonly owner?: unknown; readonly tenureStart?: unknown }): boolean =>
    (view.owner === undefined || view.owner === "icm") && !tenureChanged(view, lifetimeTenureOf(facts))
export function refreshAccountingFacts(slot: AccountingSlot, view: View): void {
    const commits = new Map<number, AccountingCommitFact>()
    const stamp = (c: AccountingCommitFact) => [c.authorSeq ?? null, JSON.parse(JSON.stringify(c.delta ?? null)), c.deltaStale]
    const correctionStamps = (items: Iterable<AccountingCommitFact>) => {
        const result = new Map<number, unknown[]>()
        for (const item of items) if (object(item.delta) && typeof item.delta.correctsRevision === "number") {
            const key = item.delta.correctsRevision, group = result.get(key) ?? []
            group.push(stamp(item)); result.set(key, group)
        }
        return result
    }
    const oldCorrections = correctionStamps(slot.accounting?.commits.values() ?? []), newCorrections = correctionStamps(view.commits)
    for (const commit of view.commits) {
        const old = slot.accounting?.commits.get(commit.revision)
        const unchanged = old?.valuations?.length && stableCanonicalJson(stamp(old)) === stableCanonicalJson(stamp(commit)) &&
            stableCanonicalJson(oldCorrections.get(commit.revision) ?? []) === stableCanonicalJson(newCorrections.get(commit.revision) ?? [])
        commits.set(commit.revision, {
        revision: commit.revision, authorSeq: commit.authorSeq,
        delta: commit.delta, deltaStale: commit.deltaStale,
        ...(unchanged && old.valuations ? { valuations: old.valuations } : {}),
        })
    }
    slot.accounting = {
        expectedRevision: view.revision,
        enrolledSeq: view.enrolledSeq,
        // CP-ctx-103 R5: kept from the lifetime's first refresh. The publishing callers refuse another lifetime's
        // view before refreshing (`sameLifetime`), so a later refresh never re-stamps it.
        lifetimeTenure: slot.accounting?.lifetimeTenure !== undefined ? slot.accounting.lifetimeTenure : tenureStartOf(view),
        presentationRevision: view.revision,
        recordRevision: view.revision,
        recordChangeRevision: view.records.reduce((latest, record) => Math.max(latest, record.createdSeq, record.retired?.rev ?? 0), 0),
        fork: view.fork,
        commits,
        carriers: new Map(view.records.flatMap((record) => record.kind === "carrier" &&
            !record.retired && record.anchorSeq !== undefined ? [[record.id, {
                id: record.id, anchorSeq: record.anchorSeq, revision: record.createdSeq,
            }] as const] : [])),
        retired: new Set(view.records.filter((record) => record.retired).map((record) => record.id)),
        restorations: [],
        appliedRevision: Math.max(0, ...view.records.filter((entry) => (entry.meta as any)?.kind === "applied-call")
            .flatMap((entry) => [entry.createdSeq, entry.retired?.rev ?? 0])),
        appliedIDs: new Set(view.records.filter((entry) => (entry.meta as any)?.kind === "applied-call").map((entry) => entry.id)),
        withholdingIDs: new Set(view.records.filter((entry) => !entry.retired && !entry.masked &&
            (entry.meta as any)?.kind === "withholding").map((entry) => entry.id)),
        effects: new Map(view.records.flatMap((entry) => {
            const record = entry.record
            if (entry.retired || entry.masked || (entry.meta as any)?.kind === "applied-call" ||
                (record?.kind !== "replace" && record?.kind !== "dropItem")) return []
            return [[entry.id, { revision: entry.createdSeq, target: { ...record.target,
                field: record.kind === "dropItem" ? "item" as const : record.field } }]] as const
        })),
    }
}
/** First load is permitted; ordinary equal-revision steps perform no Core read. */
export function accountingRefreshNeeded(old: AccountingFacts | null, facts: PreRenderFacts): boolean {
    const reading = enrollmentReading(old ?? {}, facts.reading)
    const regressed = old?.prunedThrough !== undefined &&
        (reading?.revision === undefined || reading.revision < old.prunedThrough)
    return !old || !sameAccountingPresentation(old, facts.revision) || regressed
}
export async function ensureAccountingFacts(
    core: AccountingCore, slot: AccountingSlot, facts: PreRenderFacts,
    debug: (message: string, detail?: unknown) => void,
    current?: () => boolean,
    /** CP-ctx-103 R5, a view of another lifetime: "refuse" sets this entry aside and throws ICM_NOT_MANAGING;
     * "report" (the owner's warm preparation, which sets the entry aside itself) returns the view unpublished. */
    otherLifetime: "refuse" | "report" = "refuse",
): Promise<View | undefined> {
    const old = slot.accounting
    if (!accountingRefreshNeeded(old, facts)) return
    // A delta-only commit list cannot prove which commits a missed revert deleted.
    // This remains the same ONE rare metadata read; replacement needs its full list.
    // A repair must also recover pending typed targets; the same one-time/rare
    // view includes our product records, never raw transcript bodies. The serving
    // model names the population, including native-window fallback.
    const view = await core.view(facts.sessionID, {
        presented: false, bodies: true, boundary: facts.model,
    })
    // CP-ctx-103 R5 (review r4 items 1 and 3): before anything is refreshed or decoded. Another owner's state, or a
    // later tenure's, is not this lifetime's: its label fields, enrollment and receipts are never published here.
    if (old && !sameLifetime(old, view)) {
        if (otherLifetime === "report") {
            // As the publishing path below: the caller sets ITS entry aside only while that entry is still current.
            if (current && !current()) throw new IcmV2Superseded("ICM accounting preparation was superseded")
            return view
        }
        refuseLifetime(core, facts.sessionID, slot.policy)
        throw new Error(ICM_NOT_MANAGING)
    }
    const draft = { accounting: old, policy: slot.policy }
    const scoped = scopeToHandover(view, await readHandoverBoundary(core, facts.sessionID, view))
    refreshAccountingFacts(draft, scoped)
    draft.accounting!.reasoning = old?.reasoning
    draft.accounting!.template = old?.template
    observeAccountingTemplate(draft.accounting!, view.template, view.revision, view.state)
    await restoreRetirementFacts(draft.accounting!, scoped, enrollmentReading(view, facts.reading))
    if (old) debug("ICM accounting revision refresh", {
        expected: old.expectedRevision, observed: facts.revision, loaded: view.revision,
    })
    else if (slot.policy) {
        const readings = (await core.readings(facts.sessionID, {})).map((reading) => admitIcmV2Reading(view, reading)!)
        draft.accounting!.reasoning = new Map(readings.map((reading) => [reading.assistantMessageID, reading.tokens.reasoning]))
    }
    if (current && !current()) throw new IcmV2Superseded("ICM accounting preparation was superseded")
    slot.accounting = draft.accounting
    return view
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
    if (object(commit.delta) && typeof commit.delta.correctsRevision === "number") {
        const corrected = facts.commits.get(commit.delta.correctsRevision)
        if (corrected) facts.commits.set(corrected.revision, { ...corrected, valuations: undefined })
    }
    for (const carrier of carriers) facts.carriers.set(carrier.id, carrier)
    for (const id of retired) {
        facts.carriers.delete(id)
        facts.retired.add(id)
        facts.effects?.delete(id)
        facts.withholdingIDs?.delete(id)
    }
}
/** Context-hook K-8 phase writes explain a revision, not a change in counted mass.
 * Never use this for a valuation correction (which carries delta) or a record batch. */
export function observeStateOnlyAccountingCommit(
    slot: AccountingSlot, base: number, result: CommitResult,
): boolean {
    const facts = slot.accounting
    if (!facts || !result.ok || facts.expectedRevision !== base) return false
    facts.presentationRevision ??= base
    facts.expectedRevision = result.revision
    return true
}
const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
export interface AccountingDelta {
    readonly total: number; readonly pre: number; readonly post: number
    /** Signed management E change before floor withholding; stats credit is max(0,total). */
    readonly management?: { readonly total: number; readonly epoch: string | null }
    readonly counter?: string
    /** The counting implementation is distinct from the credited statistics epoch:
     * a zero-credit B application can legitimately retain statistics bucket A. */
    readonly body?: OrdinaryBodyCounterDescriptor
    readonly raw?: { readonly total: number; readonly pre: number; readonly post: number }
    readonly inputTransitions?: readonly string[]
    readonly restoration?: { readonly before: number; readonly after: number }
    /** R-123 (CP-ctx-074 Rev 46 §2.24): the restoration terms this delta's own pricing substituted bytes for after a
     * failed count, as `<source>:<term>` (`markedRestoration`). The arithmetic keeps the conservative byte fallback; an
     * estimate built from the delta records the terms (CP-ctx-058 §5.4), as v1 records them on its live transaction.
     * Absent: nothing degraded, so deltas written before the mark stay valid. */
    readonly degraded?: readonly string[]
    readonly currencies?: readonly AccountingDelta[]
    readonly scopes?: readonly {
        readonly assistantMessageID: string; readonly revision?: number; readonly pre: number; readonly post: number
        readonly removal?: ScopedRemovalAccounting
        readonly beforePost?: number
        readonly restoration?: { readonly before: number; readonly after: number }
    }[]
}
/** R81c changes only this application's credited epoch, never a sum of current products. */
export function correctedManagementState(state: IcmV2State, original: AccountingDelta,
    actual: AccountingDelta | null, revision: number, cold: boolean, commits: View["commits"]): IcmV2State {
    const own = original.management
    if (!own || state.normalizationsAdoptedThrough >= revision) return state
    if (!Number.isSafeInteger(own.total) || (own.epoch !== null && (typeof own.epoch !== "string" || !own.epoch)))
        throw new Error("ICM correction has no original revision valuation")
    if (commits.some((c) => c.revision > state.normalizationsAdoptedThrough && c.revision < revision &&
        c.normalized?.length && (accountingDelta(c.delta)?.management?.total ?? 0) > 0))
        throw new Error("ICM normalization must adopt earlier credited revisions first")
    const previous = Math.max(0, own.total)
    const supported = actual && original.counter && actual.counter === original.counter &&
        actual.management?.epoch === own.epoch && Number.isFinite(actual.management.total)
        ? Math.max(0, actual.management.total) : 0
    const change = (cold ? Math.min(previous, supported) : supported) - previous
    const stats = structuredClone(state.stats), epoch = own.epoch
    const pair = epoch === (stats.counterEpoch ?? null) ? stats : epoch === null ? undefined : stats.epochTotals?.[epoch]
    // N-5: the revision's credit was folded into the total at install, with the counter left 0 (v1's
    // install, V `lib/state/staged-queue.ts:2686-2687`), so its correction belongs to the total alone.
    // A positive warm change added to the counter would reach the total twice at the next fold.
    if (pair) pair.totalManageTokens = Math.max(0, pair.totalManageTokens + change)
    return { ...state, stats, normalizationsAdoptedThrough: revision }
}
export function accountingDelta(value: unknown, counter?: string): AccountingDelta | null {
    if (object(value) && counter !== undefined && value.counter !== counter && Array.isArray(value.currencies))
        return value.currencies.map((item) => accountingDelta(item, counter)).find(Boolean) ?? null
    return object(value) && (counter === undefined || value.counter === counter) && [value.total, value.pre, value.post].every(
        (number) => typeof number === "number" && Number.isFinite(number),
    ) ? value as unknown as AccountingDelta : null
}
/** Concrete wire decoder used by the floor and the projection. `pre`/`post`
 * are ALREADY reading-relative; raw is reporting only and must not be corrected again. Only `pre` is spent as
 * stored credit; `post` (= raw total - pre) can carry reasoning CP-ctx-084 omits and is not relief. */
export const decodeAccountingDelta = accountingDelta
/** Coverage of the ORIGINAL price, not statistics adoption or proof of its amounts.
 * Qualified arithmetic must retain its descriptor; a current same-name profile
 * cannot establish the asset which priced an earlier application. Missing alternate
 * prices stay absent and the current-counter repair may price them when needed. */
export function admittedAccountingCorrection(original: AccountingDelta, value: unknown, counter = original.counter): AccountingDelta | null {
    const before = accountingDelta(original, counter), after = accountingDelta(value, counter)
    if (!before || !after || !before.counter || before.counter !== after.counter) return null
    const primary = before.counter === original.counter
    const body = before.body ?? (primary ? epochBodyDescriptor(original.management?.epoch) : null)
    if (body ? !after.body || !ordinaryBodyCounterDescriptorsEqual(body, after.body) : !!after.body) return null
    if (primary && original.management && (!after.management ||
        after.management.epoch !== original.management.epoch || !Number.isFinite(after.management.total))) return null
    const scope = (price: AccountingDelta) => price.scopes?.map(({ assistantMessageID, revision }) => [assistantMessageID, revision ?? null])
    if (stableCanonicalJson(scope(before) ?? null) !== stableCanonicalJson(scope(after) ?? null) ||
        stableCanonicalJson(before.inputTransitions ?? []) !== stableCanonicalJson(after.inputTransitions ?? [])) return null
    return after
}
export function pricedAccountingCommit(facts: AccountingFacts, revision: number, counter: string): AccountingDelta | null {
    return accountingPriceIndex(facts, counter).get(revision)?.value ?? null
}
/** One numeric index per calculation, not a scan/sort for every commit/cut. The
 * correction's revision is part of AP proof even when its transition IDs agree. */
export function accountingPriceIndex(facts: Pick<AccountingFacts, "commits">, counter?: string) {
    const ordered = [...facts.commits.values()].sort((a, b) => a.revision - b.revision)
    const corrections = new Map<number, { revision: number; value: unknown }>()
    for (const commit of ordered) if (!commit.deltaStale && object(commit.delta) && typeof commit.delta.correctsRevision === "number")
        corrections.set(commit.delta.correctsRevision, { revision: commit.revision, value: commit.delta.value })
    const result = new Map<number, { revision: number; value: AccountingDelta }>()
    for (const commit of ordered) {
        const correction = corrections.get(commit.revision)
        const original = accountingDelta(commit.delta)
        const value = (correction ? original && admittedAccountingCorrection(original, correction.value, counter ?? original.counter) :
            commit.deltaStale ? null : accountingDelta(commit.delta, counter)) ??
            commit.valuations?.find((value) => value.counter === counter)
        if (value) result.set(commit.revision, { revision: correction?.revision ?? commit.revision, value })
    }
    return result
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
/** CP-ctx-084 C-3: `route` is the caller's removal route (`resolveRemovalRoute`); an absent route is unknown, so
 * a re-guarded stored removal earns no reasoning credit unless a known non-Anthropic route is supplied. */
export function creditAfterReading(facts: AccountingFacts, reading: Reading | undefined, counter?: string, afterRevision?: number, base?: number, exceptRevision?: number, scope: "current" | "historical" = "current", route?: RemovalRoute): AccountingDelta {
    assertAccountingReading(facts, reading)
    const creditReasoning = !omitsReasoningCredit(route)
    const result: { total: number; pre: number; post: number; degraded?: string[] } = { total: 0, pre: 0, post: 0 }
    if (reading?.revision === undefined) return result
    const enrollment = scope === "current" ? facts.enrolledSeq : undefined
    for (const [revision, { value }] of accountingPriceIndex(facts, counter)) {
        if (revision === exceptRevision || revision <= Math.max(reading.revision, afterRevision ?? 0)) continue
        if (enrollment !== undefined && revision <= enrollment) continue
        const scoped = value.scopes?.find((scope) => scope.assistantMessageID === reading.assistantMessageID && scope.revision === reading.revision)
        result.total += value.total
        // A scoped value proves only its named readings. Unknown inherited cuts
        // receive additions, never unearned positive removal credit.
        // An executing row's provider usage can arrive AFTER its commit. Spend
        // the same v1 guard against that reading's actual D, not the older D
        // available when the future cut was valued. Metadata is numeric only.
        const pre = scoped?.removal && scoped.restoration ? guardRemovalApplication(
            Math.max(0, (base ?? readingCount(reading)) - result.pre) + scoped.restoration.before,
            scoped.beforePost ?? 0, scoped.removal, undefined, undefined, { creditReasoning },
        ).preDelta + scoped.restoration.after - scoped.restoration.before :
            scoped?.pre ?? (value.scopes ? Math.min(0, value.pre) : value.pre)
        result.pre += pre
        result.post += value.total - pre
        // R-123: a credited delta's degraded terms travel with the credit to the figure it adjusts.
        for (const term of value.degraded ?? []) if (!(result.degraded ??= []).includes(term)) result.degraded.push(term)
    }
    return result
}

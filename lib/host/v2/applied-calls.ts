import { randomUUID } from "node:crypto"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "../../config"
import type { OverflowTokenCounter } from "../../token-utils"
import {
    appliedCallKey, deriveAppliedCallIndex, withAppliedCallPlaceholders,
    type AppliedCallIndex,
} from "../../messages/active-representation"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { WithParts } from "../../state/types"
import { mapRows, type MappedRows, type StoredRow } from "./evidence"
import { RecordMeta, type IcmRecordMeta } from "./records/meta"
import { readAppliedCallEvidence } from "./records/read"
import type { CoreAuthor, CoreCommit, CoreRecord, CoreRecordView, CoreView, RecordCore } from "./records/types"
import type { FinishedGraph } from "./records/compile"
import type { PolicyBasis, RecordsSession } from "./policy-view"
import type { OwnerHooks } from "./owner-contract"
import { prepareAppliedCallRestore, acceptedAppliedCallRestore, restoresInput,
    type AppliedCallRestore } from "./applied-call-restorations"
export type { AppliedCallRestore, AppliedCallRestoredInput } from "./applied-call-restorations"
export { readAppliedCallRestorations } from "./applied-call-restorations"

type InputRecord = Extract<CoreRecord, { field: "tool.input" }>
const equal = (a: unknown, b: unknown) => stableCanonicalJson(a) === stableCanonicalJson(b)
const recordKey = (record: InputRecord) => `${record.target.messageID}\0${record.target.callID}`
const isApplied = (entry: CoreRecordView): boolean =>
    !entry.retired && (entry.meta as any)?.kind === "applied-call"
const enabled = (config: PluginConfig) => config.tools.settings.appliedCallPlaceholders !== false

export interface AppliedCallPlan {
    readonly records: readonly InputRecord[]
    readonly retire: readonly string[]
    readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[]
    /** Includes same-row and unsettled calls. Never put these records in the application. */
    readonly deferred: readonly InputRecord[]
    readonly deferredSupersede?: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly waiting: number
}
interface Evidence {
    readonly view: CoreView
    readonly mapped: MappedRows
    readonly index: AppliedCallIndex
}

/** Only metadata and the staging/product rows by ID, never an all-history bodies read. */
async function readEvidence(core: RecordCore, sessionID: Session.ID, view: CoreView): Promise<Evidence> {
    const ids = new Set<SessionMessage.ID>()
    const bySeq = new Map(view.rows.map((row) => [row.seq, row.id as SessionMessage.ID]))
    for (const entry of view.records) {
        if (entry.retired) continue
        const meta = RecordMeta.parse(entry.meta)
        if (meta.authored) {
            const id = bySeq.get(meta.authored.seq)
            if (!id) throw new Error(`ICM applied-call author missing: ${meta.authored.seq}`)
            ids.add(id)
            if (entry.record?.kind === "replace" && entry.record.field === "text")
                ids.add(entry.record.target.messageID)
        }
        if (isApplied(entry) && entry.record?.kind === "replace" && entry.record.field === "tool.input")
            ids.add(entry.record.target.messageID)
    }
    const rows = ids.size ? await core.bodies(sessionID, [...ids], { presented: false }) : []
    const mapped = mapRows(sessionID, rows as unknown as StoredRow[], view.rows)
    const sourceText = new Map<string, string>(rows.flatMap((row) =>
        "text" in row && typeof row.text === "string" ? [[row.id, row.text]] : []))
    return { view, mapped, index: readAppliedCallEvidence(view, mapped, sourceText) }
}

function qualify(message: WithParts, part: ToolPart, index: AppliedCallIndex,
    counter: OverflowTokenCounter, suppressed: ReadonlySet<number>): InputRecord | undefined {
    const key = appliedCallKey(message.info.id, part.id, part.callID)
    let basis: "token" | "character" = "token"
    // No callKey: v1's helper stays the one qualifier, without its cross-render memo.
    const next = withAppliedCallPlaceholders(part, index.get(key), {
        counter, onDegradation: () => { basis = "character" },
    }, suppressed)
    if (!next) return
    return { id: `icm_applied_${randomUUID()}`, kind: "replace", field: "tool.input",
        target: { messageID: message.info.id as SessionMessage.ID, callID: part.callID },
        value: next.state.input, meta: { v: 1, kind: "applied-call", counter: counter.kind, basis } satisfies IcmRecordMeta }
}

/** The one set-diff, used by an application and by background reconciliation. */
export function planAppliedCalls(evidence: Evidence, config: PluginConfig,
    counter: OverflowTokenCounter, author: CoreAuthor,
    suppressed: ReadonlySet<number> = new Set(), excluded: ReadonlySet<string> = new Set()): AppliedCallPlan {
    const present = evidence.view.records.filter(isApplied)
    const desired = new Map<string, InputRecord>(), deferred: InputRecord[] = []
    const later = new Set<string>(), unsettledKeys = new Set<string>()
    let waiting = 0
    if (enabled(config)) for (const message of evidence.mapped.messages) {
        for (const part of message.parts) {
            if (part.type !== "tool") continue
            if (!evidence.index.has(appliedCallKey(message.info.id, part.id, part.callID))) continue
            const record = qualify(message, part, evidence.index, counter, suppressed)
            const unsettled = message.info.role === "assistant" && message.info.time.completed === undefined
            if (!record) continue
            const key = recordKey(record)
            if (unsettled || (author.kind === "tool-call" && author.messageID === message.info.id)) {
                later.add(key)
                if (unsettled) unsettledKeys.add(key)
            }
            desired.set(key, record)
        }
    }
    const records: InputRecord[] = [], retire: string[] = [], supersede: { by: string; ids: string[] }[] = []
    const deferredSupersede: { by: string; ids: string[] }[] = []
    const add = (record: InputRecord, previous?: string) => {
        const key = recordKey(record)
        if (later.has(key)) {
            deferred.push(record)
            if (unsettledKeys.has(key)) waiting++
            if (previous) deferredSupersede.push({ by: record.id, ids: [previous] })
        } else {
            records.push(record)
            if (previous) supersede.push({ by: record.id, ids: [previous] })
        }
    }
    for (const entry of present) {
        if (entry.record?.kind !== "replace" || entry.record.field !== "tool.input")
            throw new Error("ICM applied-call record is not an input replacement")
        const key = recordKey(entry.record), wanted = desired.get(key)
        if (excluded.has(entry.id)) { desired.delete(key); continue }
        if (entry.masked) continue
        if (!wanted) {
            // Retire the whole input history, not just its head: no masked fallback returns.
            retire.push(...present.filter((item) => item.record?.kind === "replace" &&
                item.record.field === "tool.input" && recordKey(item.record) === key).map((item) => item.id))
        } else {
            if (!equal(wanted.value, entry.record.value) || !equal(wanted.meta, entry.meta)) {
                add(wanted, entry.id)
            }
            desired.delete(key)
        }
    }
    for (const record of desired.values()) add(record)
    return { records, retire: [...new Set(retire)], supersede, deferred, deferredSupersede, waiting }
}

/** Finished results plus retained historical products; no second operation planner. */
export function planApplicationAppliedCalls(basis: PolicyBasis, finished: FinishedGraph,
    config: PluginConfig, counter: OverflowTokenCounter, author: CoreAuthor,
    suppressed: ReadonlySet<number> = new Set()): AppliedCallPlan {
    const graph = structuredClone(basis.history.graph), regions = structuredClone(basis.history.regions)
    const unique = <T>(before: readonly T[], after: readonly T[], key: (item: T) => string) =>
        [...new Map([...before, ...after].map((item) => [key(item), item])).values()]
    const revisionKey = (item: { source?: string; authoredKey?: unknown; representation?: unknown }) =>
        stableCanonicalJson([item.source, item.authoredKey ?? null, item.representation ?? null])
    graph.records = unique(graph.records, finished.graph.records, (item) => String(
        item.kind === "recorded-v6-exact-compress" ? item.record.createdBlockId : item.createdBlockId))
    for (const [key, stream] of Object.entries(finished.graph.outputs.revisions)) {
        const old = graph.outputs.revisions[key]
        graph.outputs.revisions[key] = { ...stream, revisions: unique(old?.revisions ?? [], stream.revisions, revisionKey) }
    }
    for (const [key, stream] of Object.entries(finished.regions))
        regions[key as keyof typeof regions] = unique(regions[key as keyof typeof regions] ?? [], stream, revisionKey)
    return planAppliedCalls({ view: basis.view, mapped: basis.mapped,
        index: deriveAppliedCallIndex(graph, regions, () => true) }, config, counter, author, suppressed)
}

interface Work {
    generation: number
    completed: number
    blocked: number
    counter?: string
    checkHistory: boolean
    seeded: boolean
    fallback: Set<string>
    ready?: { generation: number; base: number; plan: AppliedCallPlan }
    deferred?: { base: number; records: readonly InputRecord[]; supersede?: AppliedCallPlan["deferredSupersede"] }
    job?: Promise<void>
    restoreFailure?: Error
}
export class AppliedCallRestoreRefusal extends Error {
    constructor(result: unknown) {
        super(`ICM applied-call restoration was not accepted: ${JSON.stringify(result)}`)
        this.name = "AppliedCallRestoreRefusal"
    }
}

/** Transient scheduling only. The activation owns work; Core owns every accepted input.
 * Accounting consumes accepted restoration facts; this module invents no token arithmetic. */
export function createAppliedCallReconciler(options: {
    core: RecordCore
    config: PluginConfig
    counter: (facts: Parameters<OwnerHooks["preRender"]>[0], slot: RecordsSession) => OverflowTokenCounter
    track: (work: Promise<void>) => unknown
    restored: (sessionID: Session.ID, fact: AppliedCallRestore) => void
    log: (message: string, details: Record<string, unknown>) => void
    now?: () => number
    active?: () => boolean
    suppressed?: (slot: RecordsSession) => ReadonlySet<number>
}) {
    const work = new Map<Session.ID, Work>(), now = options.now ?? (() => performance.now())
    const get = (id: Session.ID) => {
        let current = work.get(id)
        if (!current) {
            current = { generation: 1, completed: 0, blocked: 0, checkHistory: true,
                seeded: false, fallback: new Set() }
            work.set(id, current)
        }
        return current
    }
    const raise = (state: Work) => { state.generation++; state.ready = undefined; state.restoreFailure = undefined }
    const logRejection = (id: Session.ID, result: unknown) =>
        options.log("ICM applied-call reconciliation rejected", { sessionID: id, result })
    const commit = async (id: Session.ID, state: Work, view: CoreView, batch: CoreCommit) => {
        const inputs = await prepareAppliedCallRestore(options.core, id, view, batch)
        const result = await options.core.commit(id, batch)
        if (!result.ok) {
            if (!result.rejected.every((item) => item.code === "stale-base")) state.blocked = state.generation
            logRejection(id, result)
        } else {
            const fact = acceptedAppliedCallRestore(result.revision, inputs)
            if (fact) try { options.restored(id, fact) }
            catch (error) { options.log("ICM accepted restoration observer failed", { sessionID: id, error: String(error) }) }
        }
        return result
    }
    // A failed count may recover between the job and this preparation, before
    // these new records have entered the outstanding fallback set. Never install
    // an obsolete character decision; untried hides stay pending, not hidden.
    const currentFallbacks = async (id: Session.ID, records: readonly InputRecord[], counter: OverflowTokenCounter) => {
        const pending = records.filter((record) => (record.meta as IcmRecordMeta).basis === "character")
        if (!pending.length) return { records: [...records], waiting: 0 }
        const rows = await options.core.bodies(id, [...new Set(pending.map((record) => record.target.messageID))], { presented: false })
        const byID = new Map(rows.map((row) => [row.id, row]))
        const start = now(), kept: InputRecord[] = []
        let tried = 0, waiting = 0
        for (const record of records) {
            if ((record.meta as IcmRecordMeta).basis !== "character") { kept.push(record); continue }
            if (tried && now() - start >= 10) { waiting++; continue }
            tried++
            const row = byID.get(record.target.messageID)
            const part = row?.type === "assistant" ? row.content.find((part) => part.type === "tool" && part.id === record.target.callID) : undefined
            if (part?.type !== "tool") continue
            try {
                const before = counter.count(JSON.stringify(part.state.input)), after = counter.count(JSON.stringify(record.value))
                if (![before, after].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid input count")
                if (after < before) kept.push({ ...record, meta: { ...record.meta as IcmRecordMeta, basis: "token" } })
            } catch { kept.push(record) }
        }
        return { records: kept, waiting }
    }
    return {
        invalidate(sessionID: Session.ID) { const state = get(sessionID); raise(state); state.checkHistory = true; state.deferred = undefined },
        forget(sessionID: Session.ID) { work.delete(sessionID) },
        /** Called only after an application was accepted (or a prepared floor accepted tier 0). */
        applied(sessionID: Session.ID, plan: AppliedCallPlan, revision: number, restoration?: AppliedCallRestore) {
            const state = get(sessionID)
            raise(state)
            const priced = plan.records[0] ?? plan.deferred[0]
            if (priced) state.counter = (priced.meta as IcmRecordMeta).counter
            state.deferred = plan.deferred.length ? { base: revision, records: plan.deferred, supersede: plan.deferredSupersede } : undefined
            for (const record of plan.records)
                if ((record.meta as IcmRecordMeta).basis === "character") state.fallback.add(record.id)
            if (restoration) options.restored(sessionID, restoration)
        },
        status(sessionID: Session.ID) {
            const state = get(sessionID)
            return { pending: state.generation > state.completed, fallback: state.fallback.size,
                running: !!state.job, ready: !!state.ready, blocked: state.blocked === state.generation }
        },
        async preRender(facts: Parameters<OwnerHooks["preRender"]>[0], slot: RecordsSession): Promise<void> {
            if (options.active?.() === false) return
            const id = facts.sessionID, state = get(id), counter = options.counter(facts, slot)
            const changed = state.counter !== undefined && state.counter !== counter.kind
            if (changed) { raise(state); state.deferred = undefined }
            state.counter = counter.kind
            if (state.blocked === state.generation) {
                if (state.restoreFailure) throw state.restoreFailure
                return
            }
            try {
            if (!state.seeded || changed || state.checkHistory || state.fallback.size || state.ready || state.deferred) {
                let view = await options.core.view(id, { presented: false })
                let present = view.records.filter(isApplied)
                const bodies = async () => {
                    if (view.records.some((entry) => !entry.record)) {
                        view = await options.core.view(id, { presented: false, bodies: true })
                        present = view.records.filter(isApplied)
                    }
                    return view
                }
                for (const recordID of state.fallback)
                    if (!present.some((entry) => entry.id === recordID && !entry.masked)) state.fallback.delete(recordID)
                if (!state.seeded) {
                    for (const entry of present)
                        if (!entry.masked && (entry.meta as IcmRecordMeta).basis === "character") state.fallback.add(entry.id)
                    state.seeded = true
                }
                const retire = new Set<string>(present.filter((entry) =>
                    !enabled(options.config) ||
                    (entry.meta as IcmRecordMeta).counter !== counter.kind).map((entry) => entry.id))
                // Recheck historical qualification after activation/lifecycle, not
                // current product visibility. This only restores; no token decision
                // or hiding is made with the character-only structural probe.
                if (state.checkHistory && enabled(options.config) && present.some((entry) => !entry.masked && !retire.has(entry.id))) {
                    const evidence = await readEvidence(options.core, id, await bodies())
                    const characters: OverflowTokenCounter = { kind: "structural-characters",
                        count: (text) => text.length, countBatch: (texts) => texts.join(" ").length }
                    for (const entry of present) {
                        if (entry.masked || retire.has(entry.id)) continue
                        const record = entry.record as InputRecord
                        const message = evidence.mapped.messages.find((message) => message.info.id === record.target.messageID)
                        const part = message?.parts.find((part) => part.type === "tool" && part.callID === record.target.callID)
                        const next = part?.type === "tool" && message
                            ? withAppliedCallPlaceholders(part, evidence.index.get(appliedCallKey(message.info.id, part.id, part.callID)),
                                { counter: characters }, options.suppressed?.(slot)) : null
                        if (!next || (part?.type === "tool" && restoresInput(record.value, next.state.input, part.state.input))) retire.add(entry.id)
                    }
                }
                state.checkHistory = false
                const retry = present.filter((entry) => !entry.masked && state.fallback.has(entry.id) && !retire.has(entry.id))
                const records: InputRecord[] = [], supersede: { by: string; ids: string[] }[] = []
                const succeeded = new Set<string>()
                if (retry.length) {
                    await bodies()
                    const raw = await options.core.bodies(id, [...new Set(retry.map((entry) =>
                        (present.find((item) => item.id === entry.id)!.record as InputRecord).target.messageID))], { presented: false })
                    const mapped = mapRows(id, raw as unknown as StoredRow[], view.rows)
                    const start = now()
                    for (const [n, entry] of retry.entries()) {
                        if (now() - start >= 10 && n > 0) {
                            if (succeeded.size) {
                                for (const untried of retry.slice(n)) retire.add(untried.id)
                                raise(state)
                            }
                            break
                        }
                        const record = present.find((item) => item.id === entry.id)!.record as InputRecord
                        const message = mapped.messages.find((message) => message.info.id === record.target.messageID)
                        const part = message?.parts.find((part) => part.type === "tool" && part.callID === record.target.callID)
                        if (!message || part?.type !== "tool") { retire.add(entry.id); continue }
                        // Original qualification is durable evidence. This retry asks only
                        // whether its formerly failing count has recovered, on the same pair.
                        let falls: boolean
                        try {
                            const before = counter.count(JSON.stringify(part.state.input))
                            const after = counter.count(JSON.stringify(record.value))
                            if (![before, after].every((value) => Number.isSafeInteger(value) && value >= 0)) continue
                            falls = after < before
                        } catch { continue }
                        succeeded.add(entry.id)
                        if (!falls) retire.add(entry.id)
                        else {
                            const wanted: InputRecord = { ...record, id: `icm_applied_${randomUUID()}`,
                                meta: { ...entry.meta as IcmRecordMeta, basis: "token" } }
                            records.push(wanted); supersede.push({ by: wanted.id, ids: [entry.id] })
                        }
                    }
                }
                // Retiring a head must also retire its masked predecessors.
                if (retire.size) await bodies()
                for (const entry of present) if (retire.has(entry.id) && entry.record?.kind === "replace" && entry.record.field === "tool.input") {
                    const key = recordKey(entry.record)
                    for (const old of present) if (old.record?.kind === "replace" && old.record.field === "tool.input" && recordKey(old.record) === key) retire.add(old.id)
                }
                if (retire.size || records.length) {
                    const result = await commit(id, state, view, { base: view.revision, author: { kind: "preparation" },
                        records, supersede, retire: [...retire] })
                    if (!result.ok) {
                        const failure = new AppliedCallRestoreRefusal(result)
                        if (state.blocked === state.generation) state.restoreFailure = failure
                        throw failure // Component refusal only: C0 catches hook failures and continues the load.
                    }
                    slot.latestViewRevision = result.revision
                    for (const recordID of [...retire, ...succeeded]) state.fallback.delete(recordID)
                    if (retire.size) raise(state)
                    view = { ...view, revision: result.revision }
                } else {
                    for (const recordID of succeeded) state.fallback.delete(recordID)
                }
                if (state.deferred && enabled(options.config)) {
                    const deferred = state.deferred
                    state.deferred = undefined
                    const rows = await options.core.bodies(id,
                        [...new Set(deferred.records.map((record) => record.target.messageID))], { presented: false })
                    // A preparation retry may still be inside the executing row. The
                    // generation already raised by applied() owns its later settled retry.
                    if (!rows.some((row) => row.type === "assistant" && row.time.completed === undefined)) {
                        const current = await currentFallbacks(id, deferred.records, counter)
                        const kept = new Set(current.records.map((record) => record.id))
                        let batch: CoreCommit = { base: deferred.base, author: { kind: "preparation" }, records: current.records,
                            supersede: deferred.supersede?.filter((edge) => kept.has(edge.by)) }
                        let result = batch.records.length ? await commit(id, state, view, batch)
                            : { ok: true as const, revision: view.revision }
                        if (!result.ok && result.rejected.every((item) => item.code === "stale-base")) {
                            const fresh = await options.core.view(id, { presented: false, bodies: true })
                            const evidence = await readEvidence(options.core, id, fresh)
                            const plan = planAppliedCalls(evidence, options.config, counter, { kind: "preparation" }, options.suppressed?.(slot))
                            batch = { base: fresh.revision, author: { kind: "preparation" },
                                records: plan.records, retire: plan.retire, supersede: plan.supersede }
                            if (batch.records.length || batch.retire?.length) result = await commit(id, state, fresh, batch)
                        }
                        if (result.ok) {
                            slot.latestViewRevision = result.revision
                            for (const record of batch.records)
                                if ((record.meta as IcmRecordMeta)?.basis === "character") state.fallback.add(record.id)
                        }
                    }
                }
                // A ready batch is always CAS-bound to its own read. No rebasing old values.
                const ready = state.ready
                if (ready && ready.generation === state.generation) {
                    state.ready = undefined
                    // Core settles an abandoned assistant at the next Step.Started.
                    // Reuse the already-computed decision at this preparation so the
                    // first preRender after that settlement lands it, without a third request.
                    const raw = ready.plan.deferred.length ? await options.core.bodies(id,
                        [...new Set(ready.plan.deferred.map((record) => record.target.messageID))], { presented: false }) : []
                    const settled = new Set(raw.filter((row) => row.type !== "assistant" || row.time.completed !== undefined).map((row) => row.id))
                    const deferred = ready.plan.deferred.filter((record) => settled.has(record.target.messageID))
                    const current = await currentFallbacks(id, [...ready.plan.records, ...deferred], counter)
                    const waiting = ready.plan.waiting - deferred.length + current.waiting
                    const records = current.records, kept = new Set(records.map((record) => record.id))
                    if (!records.length && !ready.plan.retire.length) {
                        if (!waiting) state.completed = ready.generation
                    } else {
                        const result = await commit(id, state, view, { base: ready.base, author: { kind: "preparation" },
                            records, retire: ready.plan.retire, supersede: [...ready.plan.supersede,
                                ...ready.plan.deferredSupersede ?? []].filter((edge) => kept.has(edge.by)) })
                        if (result.ok) {
                            slot.latestViewRevision = result.revision
                            if (!waiting) state.completed = ready.generation
                            for (const entry of records)
                                if ((entry.meta as IcmRecordMeta).basis === "character") state.fallback.add(entry.id)
                        }
                    }
                }
            }
            } catch (error) {
                options.log("ICM applied-call preparation failed", { sessionID: id, error: String(error) })
                if (error instanceof AppliedCallRestoreRefusal) { state.checkHistory = true; throw error }
                state.blocked = state.generation
                return // A failed deferred recompile is contained; no unproved hiding is installed.
            }
            if (!enabled(options.config)) { state.completed = state.generation; return }
            if (state.job || state.completed >= state.generation || state.blocked === state.generation) return
            const generation = state.generation
            const job = (async () => {
                const view = await options.core.view(id, { presented: false, bodies: true })
                const evidence = await readEvidence(options.core, id, view)
                const plan = planAppliedCalls(evidence, options.config, counter, { kind: "preparation" },
                    options.suppressed?.(slot) ?? new Set(), state.fallback)
                if (work.get(id) === state && state.generation === generation && options.active?.() !== false)
                    state.ready = { generation, base: view.revision, plan }
            })().catch((error) => {
                state.blocked = generation
                options.log("ICM applied-call reconciliation failed", { sessionID: id, error: String(error) })
            }).finally(() => { if (state.job === job) state.job = undefined })
            state.job = job
            options.track(job)
        },
    }
}

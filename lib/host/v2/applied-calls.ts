import { randomUUID } from "node:crypto"
import type { Session } from "@opencode/schema/session"
import { assertIcmReady, IcmV2ReadinessDeclined } from "./state-commit"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "../../config"
import type { OverflowTokenCounter } from "../../token-utils"
import {
    appliedCallKey,
    deriveAppliedCallIndex,
    withAppliedCallPlaceholders,
    type AppliedCallIndex,
} from "../../messages/active-representation"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { WithParts } from "../../state/types"
import { mapRows, type MappedRows, type StoredRow } from "./evidence"
import {
    CarrierMeta,
    ICM_RECORD_META_VERSION,
    RecordMeta,
    type IcmRecordMeta,
} from "./records/meta"
import { CoreRecordReadRefusal } from "./records/errors"
import { readAppliedCallEvidence } from "./records/read"
import type {
    CoreAuthor,
    CoreCommit,
    CoreRecord,
    CoreRecordView,
    CoreView,
    RecordCore,
} from "./records/types"
import type { FinishedGraph } from "./records/compile"
import type { PolicyBasis, RecordsSession } from "./policy-view"
import type { OwnerHooks } from "./owner-contract"
import type { SelectAppliedCalls } from "./applied-call-policy"
import { createRestorationObservation } from "./restoration-observation"
import { readHandoverBoundary, scopeToHandover } from "./handover"
import {
    prepareAppliedCallRestore,
    acceptedAppliedCallRestore,
    restoresInput,
    type AppliedCallRestore,
} from "./applied-call-restorations"
export type { AppliedCallRestore, AppliedCallRestoredInput } from "./applied-call-restorations"
export { readAppliedCallAccounting } from "./applied-call-restorations"
export type {
    AppliedCallAccountingView,
    AppliedCallHead,
    AppliedCallHeadTransition,
} from "./applied-call-restorations"

type InputRecord = Extract<CoreRecord, { field: "tool.input" }>
type RestoreSlot = RecordsSession | (() => RecordsSession | undefined)
const equal = (a: unknown, b: unknown) => stableCanonicalJson(a) === stableCanonicalJson(b)
const recordKey = (record: InputRecord) => `${record.target.messageID}\0${record.target.callID}`
/** The read a plan was made from: its revision, and how many (handover-scoped) commits it held, where it counted them. */
type PlanBasis = { readonly base: number; readonly commits?: number }
/** Evidence that every change since `basis.base` was a commit that changed no record, so a plan valid there is the
 * plan now. A plan's inputs are the records, the rows they target and the selection (counter, suppression; a change
 * raises the generation, which `commit` checks before each write). Core also moves the revision on enrollment,
 * content-changed retirement and revert; a revert deletes the rows from its boundary on and, by author cascade, the
 * commits and records they authored, and un-retires what those commits retired (Core lifecycle.ts `revert`), leaving
 * no stamp on what survives. So: no record created or retired after `base`, and the same commits at or before it (their
 * count in `read()`'s handover scope; where only an application's revision is known, that application's own commit).
 * Authorship does not follow revision order (a preparation commit is authored by the newest settled row, a tool call by
 * its own row), so the latest commit surviving would not do. A target row precedes its application's author row (the
 * execute row, or an import's last row), so a revert reaching it deletes a counted commit; a new enrollment's handover
 * cut drops counted commits from the scope. */
const unchangedSince = (basis: PlanBasis, current: Pick<CoreView, "commits" | "records">) => {
    const base = basis.base
    if (basis.commits === undefined
        ? !current.commits.some((commit) => commit.revision === base)
        : current.commits.filter((commit) => commit.revision <= base).length !== basis.commits) return false
    return !current.records.some((entry) => entry.createdSeq > base || (entry.retired !== undefined && entry.retired.rev > base))
}
/** A plan moved onto the current revision when only commits that changed no record intervened, instead of a CAS refusal. */
const rebased = (batch: CoreCommit, current: CoreView, basis: PlanBasis): CoreCommit =>
    batch.base !== current.revision && unchangedSince(basis, current) ? { ...batch, base: current.revision } : batch
/** The bodies of the records a ready plan retires or supersedes, from the full read that built it. A record's body
 * never changes under its ID, so the restoration detector and D5's input-only proof need no second full read. */
const knownBodies = (view: CoreView, plan: AppliedCallPlan): ReadonlyMap<string, CoreRecord> => {
    const ids = new Set([...plan.retire, ...plan.supersede.flatMap((edge) => edge.ids),
        ...(plan.deferredSupersede ?? []).flatMap((edge) => edge.ids)])
    return new Map(view.records.flatMap((entry) => ids.has(entry.id) && entry.record ? [[entry.id, entry.record] as const] : []))
}
const withBodies = (view: CoreView, known?: ReadonlyMap<string, CoreRecord>): CoreView =>
    known?.size && view.records.some((entry) => !entry.record && known.has(entry.id))
        ? { ...view, records: view.records.map((entry) => !entry.record && known.has(entry.id) ? { ...entry, record: known.get(entry.id)! } : entry) }
        : view
const isApplied = (entry: CoreRecordView): boolean =>
    !entry.retired && (entry.meta as any)?.kind === "applied-call"
/** A call's whole input history, head and masked predecessors: retiring only a head would resurrect one. */
const inputHistory = (present: readonly CoreRecordView[], key: string) =>
    present
        .filter(
            (item) =>
                item.record?.kind === "replace" &&
                item.record.field === "tool.input" &&
                recordKey(item.record) === key,
        )
        .map((item) => item.id)
const isCharacter = (record: InputRecord) => (record.meta as IcmRecordMeta).basis === "character"
const enabled = (config: PluginConfig) => config.tools.settings.appliedCallPlaceholders !== false
const metadata = (entry: CoreRecordView): IcmRecordMeta => {
    try {
        return (entry.kind === "carrier" ? CarrierMeta : RecordMeta).parse(entry.meta)
    } catch (error) {
        throw new CoreRecordReadRefusal(entry.id, entry.kind, error)
    }
}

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
async function readEvidence(
    core: RecordCore,
    sessionID: Session.ID,
    view: CoreView,
    calls?: ReadonlySet<string>,
): Promise<Evidence> {
    view = scopeToHandover(view, await readHandoverBoundary(core, sessionID, view))
    const ids = new Set<SessionMessage.ID>()
    const bySeq = new Map(view.rows.map((row) => [row.seq, row.id as SessionMessage.ID]))
    if (calls)
        view = {
            ...view,
            records: view.records.filter((entry) => {
                const meta = metadata(entry)
                return (
                    (meta.authored &&
                        calls.has(`${bySeq.get(meta.authored.seq)}\0${meta.authored.callId}`)) ||
                    (entry.record?.kind === "replace" &&
                        entry.record.field === "tool.input" &&
                        calls.has(recordKey(entry.record)))
                )
            }),
        }
    for (const entry of view.records) {
        if (entry.retired) continue
        const meta = metadata(entry)
        if (meta.authored) {
            const id = bySeq.get(meta.authored.seq)
            if (!id) throw new Error(`ICM applied-call author missing: ${meta.authored.seq}`)
            ids.add(id)
            if (entry.record?.kind === "replace" && entry.record.field === "text")
                ids.add(entry.record.target.messageID)
        }
        if (
            isApplied(entry) &&
            entry.record?.kind === "replace" &&
            entry.record.field === "tool.input"
        )
            ids.add(entry.record.target.messageID)
    }
    const rows = ids.size ? await core.bodies(sessionID, [...ids], { presented: false }) : []
    const mapped = mapRows(sessionID, rows as unknown as StoredRow[], view.rows)
    const sourceText = new Map<string, string>(
        rows.flatMap((row) =>
            "text" in row && typeof row.text === "string" ? [[row.id, row.text]] : [],
        ),
    )
    return { view, mapped, index: readAppliedCallEvidence(view, mapped, sourceText) }
}

function qualify(
    message: WithParts,
    part: ToolPart,
    index: AppliedCallIndex,
    counter: OverflowTokenCounter,
    suppressed: ReadonlySet<number>,
): InputRecord | undefined {
    const key = appliedCallKey(message.info.id, part.id, part.callID)
    let basis: "token" | "character" = "token"
    // No callKey: v1's helper stays the one qualifier, without its cross-render memo.
    const next = withAppliedCallPlaceholders(
        part,
        index.get(key),
        {
            counter,
            onDegradation: () => {
                basis = "character"
            },
        },
        suppressed,
    )
    if (!next) return
    return {
        id: `icm_applied_${randomUUID()}`,
        kind: "replace",
        field: "tool.input",
        target: { messageID: message.info.id as SessionMessage.ID, callID: part.callID },
        value: next.state.input,
        meta: {
            v: ICM_RECORD_META_VERSION,
            kind: "applied-call",
            counter: counter.kind,
            basis,
        } satisfies IcmRecordMeta,
    }
}

/** The one set-diff, used by an application and by background reconciliation. */
export function planAppliedCalls(
    evidence: Evidence,
    config: PluginConfig,
    counter: OverflowTokenCounter,
    author: CoreAuthor,
    suppressed: ReadonlySet<number> = new Set(),
    excluded: ReadonlySet<string> = new Set(),
): AppliedCallPlan {
    const present = evidence.view.records.filter(isApplied)
    const desired = new Map<string, InputRecord>(),
        deferred: InputRecord[] = []
    const later = new Set<string>(),
        unsettledKeys = new Set<string>()
    let waiting = 0
    if (enabled(config))
        for (const message of evidence.mapped.messages) {
            for (const part of message.parts) {
                if (part.type !== "tool") continue
                if (!evidence.index.has(appliedCallKey(message.info.id, part.id, part.callID)))
                    continue
                const record = qualify(message, part, evidence.index, counter, suppressed)
                const unsettled =
                    message.info.role === "assistant" && message.info.time.completed === undefined
                if (!record) continue
                const key = recordKey(record)
                if (
                    unsettled ||
                    (author.kind === "tool-call" && author.messageID === message.info.id)
                ) {
                    later.add(key)
                    if (unsettled) unsettledKeys.add(key)
                }
                desired.set(key, record)
            }
        }
    const records: InputRecord[] = [],
        retire: string[] = [],
        supersede: { by: string; ids: string[] }[] = []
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
        const key = recordKey(entry.record),
            wanted = desired.get(key)
        if (excluded.has(entry.id)) {
            desired.delete(key)
            continue
        }
        if (entry.masked) continue
        if (!wanted) {
            // Retire the whole input history, not just its head: no masked fallback returns.
            retire.push(...inputHistory(present, key))
        } else {
            // CP-ctx-088 Revision 8 (code review R2-S1): a failed count of the same operands is no evidence
            // against a token proof already held for the same value and counter. Keep that head instead of
            // superseding it with a character copy, which a flapping counter would repeat at every recovery.
            // Only this basis downgrade is exempt; a new value, counter or other metadata still supersedes.
            const keepsTokenProof =
                (entry.meta as IcmRecordMeta)?.basis === "token" &&
                (wanted.meta as IcmRecordMeta).basis === "character" &&
                equal(wanted.value, entry.record.value) &&
                equal({ ...(wanted.meta as IcmRecordMeta), basis: "token" }, entry.meta)
            if (!keepsTokenProof && (!equal(wanted.value, entry.record.value) || !equal(wanted.meta, entry.meta))) {
                add(wanted, entry.id)
            }
            desired.delete(key)
        }
    }
    for (const record of desired.values()) add(record)
    return {
        records,
        retire: [...new Set(retire)],
        supersede,
        deferred,
        deferredSupersede,
        waiting,
    }
}

/** Finished results plus retained historical products; no second operation planner. */
export function planApplicationAppliedCalls(
    basis: PolicyBasis,
    finished: FinishedGraph,
    config: PluginConfig,
    counter: OverflowTokenCounter,
    author: CoreAuthor,
    suppressed: ReadonlySet<number> = new Set(),
): AppliedCallPlan {
    const graph = structuredClone(basis.history.graph),
        regions = structuredClone(basis.history.regions)
    const revisionKey = (item: {
        source?: string
        authoredKey?: unknown
        representation?: unknown
    }) => stableCanonicalJson([item.source, item.authoredKey ?? null, item.representation ?? null])
    // Overlapping views share products, but equal occurrences within either view
    // remain independent evidence. Join by maximum multiplicity, not by a set.
    const mergeProducts = <T extends Parameters<typeof revisionKey>[0]>(
        before: readonly T[],
        after: readonly T[],
    ) => {
        const remaining = new Map<string, number>()
        for (const item of before) {
            const key = revisionKey(item)
            remaining.set(key, (remaining.get(key) ?? 0) + 1)
        }
        const merged = [...before]
        for (const item of after) {
            const key = revisionKey(item),
                count = remaining.get(key) ?? 0
            if (count) remaining.set(key, count - 1)
            else merged.push(item)
        }
        return merged
    }
    const blockID = (item: (typeof graph.records)[number]) =>
        String(
            item.kind === "recorded-v6-exact-compress"
                ? item.record.createdBlockId
                : item.createdBlockId,
        )
    // R-79: an old population projection is not a new historical product. In particular,
    // legacy-projected B cannot replace the exact B that proves its authoring call applied.
    const historical = new Set(graph.records.map(blockID))
    graph.records.push(...finished.graph.records.filter((item) => !historical.has(blockID(item))))
    for (const [key, stream] of Object.entries(finished.graph.outputs.revisions)) {
        const old = graph.outputs.revisions[key]
        graph.outputs.revisions[key] = {
            ...stream,
            revisions: mergeProducts(old?.revisions ?? [], stream.revisions),
        }
    }
    for (const [key, stream] of Object.entries(finished.regions))
        regions[key as keyof typeof regions] = mergeProducts(
            regions[key as keyof typeof regions] ?? [],
            stream,
        )
    return planAppliedCalls(
        {
            view: basis.view,
            mapped: basis.mapped,
            index: deriveAppliedCallIndex(graph, regions, () => true),
        },
        config,
        counter,
        author,
        suppressed,
    )
}

interface Work {
    generation: number
    completed: number
    blocked: number
    counter?: string
    suppressed?: Set<number>
    checkHistory: boolean
    restorePending: boolean
    seeded: boolean
    fallback: Set<string>
    /** Same-facts pass mark; restorePending distinguishes exhaustion. No bodies/plans. */
    mandatory?: { facts: Parameters<OwnerHooks["preRender"]>[0]; generation: number }
    ready?: { generation: number; base: number; plan: AppliedCallPlan; known?: ReadonlyMap<string, CoreRecord>; commits?: number }
    deferred?: {
        base: number
        records: readonly InputRecord[]
        supersede?: AppliedCallPlan["deferredSupersede"]
    }
    job?: Promise<void>
}

/** Transient scheduling only. The activation owns work; Core owns every accepted input.
 * Accounting pulls the authoritative head view; facts only notify it to refresh. */
export function createAppliedCallReconciler(options: {
    core: RecordCore
    config: PluginConfig
    select: SelectAppliedCalls
    track: (work: Promise<void>) => unknown
    restored: (sessionID: Session.ID, fact: AppliedCallRestore) => void
    /** Cost fix D5: every accepted applied-call write, with its CAS base and the view it was built
     * from, so the restore selection can recognize its own input-only commit as no record change. */
    committed?: (sessionID: Session.ID, base: number, revision: number, batch: CoreCommit, view: CoreView) => void
    log: (message: string, details: Record<string, unknown>) => void
    warn: (sessionID: Session.ID, message: string, details: Record<string, unknown>) => void
    now?: () => number
    active?: () => boolean
}) {
    const work = new Map<Session.ID, Work>(),
        now = options.now ?? (() => performance.now())
    const observation = createRestorationObservation({ now, log: options.log })
    const get = (id: Session.ID) => {
        let current = work.get(id)
        if (!current) {
            current = {
                generation: 1,
                completed: 0,
                blocked: 0,
                checkHistory: true,
                restorePending: true,
                seeded: false,
                fallback: new Set(),
            }
            work.set(id, current)
        }
        return current
    }
    const raise = (state: Work) => {
        state.generation++
        state.ready = undefined
    }
    const defect = (
        id: Session.ID,
        state: Work,
        message: string,
        details: Record<string, unknown>,
    ) => {
        state.blocked = state.generation
        options.log(message, { sessionID: id, ...details })
        try {
            options.warn(id, message, details)
        } catch (error) {
            options.log("ICM applied-call operator warning failed", {
                sessionID: id,
                error: String(error),
            })
        }
    }
    const stale = (result: Awaited<ReturnType<RecordCore["commit"]>>) =>
        !result.ok &&
        result.rejected.length > 0 &&
        result.rejected.every((item) => item.code === "stale-base")
    const floorWindow = (result: Awaited<ReturnType<RecordCore["commit"]>>) =>
        !result.ok && result.rejected.length > 0 &&
        result.rejected.every((item) => item.code === "floor-window")
    const commit = async (
        id: Session.ID,
        state: Work,
        view: CoreView,
        batch: CoreCommit,
        run: ReturnType<typeof observation.begin>,
        cause: string,
        restoringOnly: boolean,
        known?: ReadonlyMap<string, CoreRecord>,
        generation?: number,
    ) => {
        assertIcmReady(options.core, id)
        view = withBodies(view, known)
        if (restoringOnly && batch.base !== view.revision)
            return {
                ok: false as const,
                rejected: [{ code: "stale-base" as const }],
                batch: undefined,
            }
        const heads = new Set<string>(),
            upkeep = new Set<string>()
        const inputs = await prepareAppliedCallRestore(
            options.core,
            id,
            view,
            batch,
            (target, required, unchanged) => {
                if (required) heads.add(target.recordID)
                else heads.delete(target.recordID)
                if (unchanged) upkeep.add(unchanged)
                observation.target(run, target, required, cause)
            },
        )
        if (restoringOnly) {
            const keys = new Set(inputs.map((input) => `${input.messageID}\0${input.callID}`))
            const records = batch.records.filter(
                (record) =>
                    record.kind === "replace" &&
                    record.field === "tool.input" &&
                    (keys.has(recordKey(record)) || upkeep.has(record.id)),
            )
            const kept = new Set(records.map((record) => record.id))
            batch = {
                ...batch,
                records,
                supersede: batch.supersede?.filter((edge) => kept.has(edge.by)),
            }
            if (!records.length && !batch.retire?.length)
                return { ok: true as const, revision: view.revision, batch: undefined }
        }
        if (work.get(id) !== state || options.active?.() === false)
            throw new Error("ICM applied-call work ended before commit")
        // A plan invalidated while it awaited (undo, fork, retirement, selection change) is not written: its raised
        // generation plans again. Not a CAS refusal, so no retry or retain branch fires.
        if (generation !== undefined && state.generation !== generation)
            return { ok: false as const, rejected: [], batch: undefined }
        assertIcmReady(options.core, id)
        const result = await options.core.commit(id, batch)
        if (!result.ok) {
            if (floorWindow(result)) {
                state.restorePending = true
                options.log("ICM applied-call write deferred by floor window", { sessionID: id })
            } else if (!stale(result))
                defect(
                    id,
                    state,
                    "ICM applied-call write rejected; existing input remains until a raising event",
                    { rejected: result.rejected },
                )
            else
                options.log("ICM applied-call CAS race", {
                    sessionID: id,
                    rejected: result.rejected,
                })
        } else {
            const fact = acceptedAppliedCallRestore(result.revision, inputs, batch)
            observation.accepted(run, result.revision, inputs, heads)
            try {
                options.committed?.(id, batch.base, result.revision, batch, view)
            } catch (error) {
                options.log("ICM applied-call commit observer failed", { sessionID: id, error: String(error) })
            }
            if (fact)
                try {
                    options.restored(id, fact)
                } catch (error) {
                    options.log("ICM accepted restoration observer failed", {
                        sessionID: id,
                        error: String(error),
                    })
                }
        }
        return { ...result, batch }
    }
    // v1 never memoizes a failed count, so a character decision is retried at each preparation
    // on the pair it was made from: the call's stored input and its placeholder. One ~10 ms
    // slice (R-34); a time slice is not evidence of recovery, so untried items stay undecided.
    const recountCharacter = async (
        id: Session.ID,
        records: readonly InputRecord[],
        counter: OverflowTokenCounter,
    ) => {
        const decided = new Map<string, "token" | "restore" | "failed" | "missing" | "untried">()
        if (!records.length) return decided
        const rows = await options.core.bodies(
            id,
            [...new Set(records.map((record) => record.target.messageID))],
            { presented: false },
        )
        const byID = new Map(rows.map((row) => [row.id, row]))
        const start = now()
        for (const [n, record] of records.entries()) {
            if (n && now() - start >= 10) {
                decided.set(record.id, "untried")
                continue
            }
            const row = byID.get(record.target.messageID)
            const part =
                row?.type === "assistant"
                    ? row.content.find(
                          (part) => part.type === "tool" && part.id === record.target.callID,
                      )
                    : undefined
            if (part?.type !== "tool") {
                decided.set(record.id, "missing")
                continue
            }
            try {
                const before = counter.count(JSON.stringify(part.state.input)),
                    after = counter.count(JSON.stringify(record.value))
                if (![before, after].every((n) => Number.isSafeInteger(n) && n >= 0))
                    throw new Error("Invalid input count")
                decided.set(record.id, after < before ? "token" : "restore")
            } catch {
                decided.set(record.id, "failed")
            }
        }
        return decided
    }
    // A failed count may recover between the job and this preparation, before these new
    // records have entered the outstanding fallback set. Never install an obsolete character
    // decision; untried hides stay pending, not hidden.
    const currentFallbacks = async (
        id: Session.ID,
        records: readonly InputRecord[],
        counter: OverflowTokenCounter,
    ) => {
        const decided = await recountCharacter(id, records.filter(isCharacter), counter)
        const kept: InputRecord[] = []
        let waiting = 0
        for (const record of records) {
            const decision = decided.get(record.id)
            if (decision === undefined || decision === "failed") kept.push(record)
            else if (decision === "token")
                kept.push({ ...record, meta: { ...(record.meta as IcmRecordMeta), basis: "token" } })
            else if (decision === "untried") waiting++
        }
        return { records: kept, waiting }
    }
    const reconciler = {
        invalidate(
            sessionID: Session.ID,
            reason:
                | "revert"
                | "fork"
                | "import"
                | "retired"
                | "reconcile" = "reconcile",
        ) {
            const state = get(sessionID)
            raise(state)
            // Revert/reconcile can revive older heads, including character fallbacks.
            state.seeded = false
            state.checkHistory ||= reason === "retired" || reason === "reconcile"
            state.deferred = undefined
        },
        forget(sessionID: Session.ID) {
            work.delete(sessionID)
            observation.forget(sessionID)
        },
        dispose() {
            work.clear()
            observation.dispose()
        },
        observePrepared: observation.prepared,
        /** Called only after an application was accepted (or a prepared floor accepted tier 0). */
        applied(
            sessionID: Session.ID,
            plan: AppliedCallPlan,
            revision: number,
            restoration?: AppliedCallRestore,
        ) {
            const state = get(sessionID)
            raise(state)
            const priced = plan.records[0] ?? plan.deferred[0]
            if (priced) state.counter = (priced.meta as IcmRecordMeta).counter
            state.deferred = plan.deferred.length
                ? { base: revision, records: plan.deferred, supersede: plan.deferredSupersede }
                : undefined
            for (const record of plan.records)
                if ((record.meta as IcmRecordMeta).basis === "character")
                    state.fallback.add(record.id)
            if (restoration) options.restored(sessionID, restoration)
        },
        status(sessionID: Session.ID) {
            const state = get(sessionID)
            return {
                pending: state.generation > state.completed,
                fallback: state.fallback.size,
                running: !!state.job,
                ready: !!state.ready,
                blocked: state.blocked === state.generation,
            }
        },
        async run(
            facts: Parameters<OwnerHooks["preRender"]>[0],
            slot: RestoreSlot | undefined,
            phase: "restoring" | "optional",
            run: ReturnType<typeof observation.begin>,
            state: Work,
            census?: RecordsSession["accounting"],
        ): Promise<void> {
            if (options.active?.() === false || work.get(facts.sessionID) !== state) return
            const id = facts.sessionID,
                selected = enabled(options.config)
                    ? options.select(id, { kind: "preparation", facts })
                    : undefined,
                counter = selected?.counter,
                suppressed = selected?.suppressed
            const changed = state.counter !== undefined && state.counter !== counter?.kind
            const suppressionChanged =
                !!suppressed &&
                !!state.suppressed &&
                (suppressed.size !== state.suppressed.size ||
                    [...suppressed].some((id) => !state.suppressed!.has(id)))
            if (suppressed) state.suppressed = new Set(suppressed)
            if (suppressionChanged) {
                raise(state)
                state.deferred = undefined
                state.checkHistory = true
            }
            if (changed) {
                raise(state)
                state.deferred = undefined
                state.restorePending = true
            }
            state.counter = counter?.kind
            if (state.blocked === state.generation) return
            const sameMandatory =
                state.mandatory?.facts === facts && state.mandatory.generation === state.generation
            if (phase === "optional" && state.restorePending && sameMandatory) return
            const skipMandatory = phase === "optional" && sameMandatory
            let mandatoryGeneration = state.generation
            const raiseHere = () => {
                // Our accepted writes advance this pass; an external invalidation
                // must leave the mark stale so the late phase checks again.
                if (mandatoryGeneration === state.generation) mandatoryGeneration++
                raise(state)
            }
            const checked = () => {
                if (mandatoryGeneration === state.generation)
                    state.mandatory = { facts, generation: mandatoryGeneration }
            }
            if (phase === "restoring" && !state.seeded && !state.fallback.size && !state.ready && !state.deferred &&
                census?.expectedRevision === facts.revision && census.appliedIDs?.size === 0) {
                // Lifecycle's complete, current OWN metadata census proves no AP
                // restoration exists. Do not spend another cold head read proving
                // the same empty set. Optional planning still runs in its own phase.
                state.seeded = true
                state.restorePending = false
                state.checkHistory = false
                checked()
                return
            }
            const candidates = (
                records: readonly InputRecord[],
                edges: AppliedCallPlan["supersede"] = [],
            ) =>
                phase === "restoring"
                    ? records.filter((record) => edges.some((edge) => edge.by === record.id))
                    : records
            const write = async (before: CoreView, batch: CoreCommit, cause: string, known?: ReadonlyMap<string, CoreRecord>, generation?: number) => {
                const result = await commit(id, state, before, batch, run, cause, phase === "restoring", known, generation)
                if (floorWindow(result)) checked() // The unchanged optional pass must not repeat it.
                return result
            }
            let view: CoreView | undefined
            let retained = false
            const read = async (bodies = false): Promise<CoreView> => {
                if (!view || (bodies && view.records.some((entry) => !entry.record))) {
                    view = await options.core.view(id, {
                        presented: false,
                        ...(bodies ? { bodies: true } : {}),
                    })
                    view = scopeToHandover(view, await readHandoverBoundary(options.core, id, view))
                    observation.reconcile(run, view)
                }
                return view
            }
            const accepted = (batch: CoreCommit, revision: number) => {
                const currentSlot = typeof slot === "function" ? slot() : slot
                if (currentSlot)
                    currentSlot.latestViewRevision = Math.max(
                        currentSlot.latestViewRevision ?? revision,
                        revision,
                    )
                view = undefined // Never pair old records with a new revision.
                if (phase === "restoring" && (state.ready || state.deferred)) {
                    raiseHere()
                    state.deferred = undefined // Never rebase the remaining optional values.
                }
                for (const key of [
                    ...(batch.retire ?? []),
                    ...(batch.supersede ?? []).flatMap((edge) => edge.ids),
                ])
                    state.fallback.delete(key)
                for (const record of batch.records)
                    if ((record.meta as IcmRecordMeta)?.basis === "character")
                        state.fallback.add(record.id)
            }
            // A CAS race gets one fresh-metadata retry; exhaustion stays pending.
            // Other defects are visible, do not abort peer work, and cannot loop.
            const restore = async (
                build: (current: CoreView) => Promise<Omit<CoreCommit, "base" | "author">>,
                cause: string,
                known?: ReadonlyMap<string, CoreRecord>,
                generation?: number,
            ) => {
                for (let attempt = 0; attempt < 2; attempt++) {
                    const changes = await build(await read())
                    if (!changes.records.length && !changes.retire?.length) return true
                    const before = await read()
                    const batch: CoreCommit = {
                        ...changes,
                        base: before.revision,
                        author: { kind: "preparation" },
                    }
                    const result = await write(before, batch, cause, known, generation)
                    if (result.ok) {
                        if (result.batch) {
                            accepted(result.batch, result.revision)
                            if (result.batch.retire?.length) raiseHere()
                        }
                        return true
                    }
                    if (!stale(result)) return false // floor-window stays pending; never retry inside its window.
                    view = undefined
                }
                options.log("ICM applied-call restoration deferred after two CAS races", {
                    sessionID: id,
                })
                state.restorePending = true
                checked() // Do not repeat this exhausted attempt in the unchanged late phase.
                return false
            }
            try {
                if (
                    !state.seeded ||
                    changed ||
                    state.restorePending ||
                    state.checkHistory ||
                    state.fallback.size ||
                    state.ready ||
                    state.deferred
                ) {
                    const observedGeneration = state.generation
                    if (!skipMandatory) {
                        const present = (await read()).records.filter(isApplied)
                        for (const recordID of state.fallback)
                            if (!present.some((entry) => entry.id === recordID && !entry.masked))
                                state.fallback.delete(recordID)
                        if (!state.seeded) {
                            for (const entry of present)
                                if (
                                    !entry.masked &&
                                    (entry.meta as IcmRecordMeta).basis === "character"
                                )
                                    state.fallback.add(entry.id)
                            state.seeded = state.generation === observedGeneration
                        }
                    }
                    // FIRST: metadata-only mandatory sets. Optional evidence cannot
                    // obstruct feature-off or counter-change restoration.
                    if (
                        !skipMandatory &&
                        !(await restore(
                            async (current) => ({
                                records: [],
                                retire: current.records
                                    .filter(
                                        (entry) =>
                                            isApplied(entry) &&
                                            (!enabled(options.config) ||
                                                (entry.meta as IcmRecordMeta).counter !==
                                                    counter?.kind),
                                    )
                                    .map((entry) => entry.id),
                            }),
                            enabled(options.config) ? "counter-change" : "feature-off",
                        ))
                    )
                        return
                    state.restorePending = false
                    if (!counter || !suppressed) {
                        state.checkHistory = false
                        checked()
                        state.completed = state.generation
                        return
                    }
                    if (!skipMandatory && state.checkHistory && enabled(options.config)) {
                        const cause = suppressionChanged
                            ? "suppression-change"
                            : "product-retirement"
                        if (
                            !(await restore(async () => {
                                const metadata = await read()
                                const liveHeads = metadata.records.filter(
                                    (entry) => isApplied(entry) && !entry.masked,
                                )
                                if (!liveHeads.length) return { records: [] }
                                const oldest = Math.min(
                                    ...liveHeads.map((entry) => entry.createdSeq),
                                )
                                if (
                                    !suppressed.size &&
                                    !metadata.records.some(
                                        (entry) =>
                                            (entry.meta as IcmRecordMeta)?.kind !==
                                                "applied-call" &&
                                            (entry.retired?.reason === "content-changed" ||
                                                entry.retired?.reason === "closure") &&
                                            entry.retired.rev > oldest,
                                    )
                                )
                                    return { records: [] }
                                const full = await read(true),
                                    heads = full.records.filter(
                                        (entry) => isApplied(entry) && !entry.masked,
                                    )
                                if (!heads.length) return { records: [] }
                                let evidence: Evidence
                                try {
                                    evidence = await readEvidence(
                                        options.core,
                                        id,
                                        full,
                                        new Set(
                                            heads.map((entry) =>
                                                recordKey(entry.record as InputRecord),
                                            ),
                                        ),
                                    )
                                } catch (error) {
                                    options.log("ICM unverified applied-call inputs restored", {
                                        sessionID: id,
                                        error: String(error),
                                    })
                                    return {
                                        records: [],
                                        retire: full.records
                                            .filter(isApplied)
                                            .map((entry) => entry.id),
                                    }
                                }
                                const characters: OverflowTokenCounter = {
                                    kind: "structural-characters",
                                    count: (text) => text.length,
                                    countBatch: (texts) => texts.join(" ").length,
                                }
                                const keys = new Set<string>()
                                for (const entry of heads) {
                                    const record = entry.record as InputRecord
                                    const message = evidence.mapped.messages.find(
                                        (message) => message.info.id === record.target.messageID,
                                    )
                                    const part = message?.parts.find(
                                        (part) =>
                                            part.type === "tool" &&
                                            part.callID === record.target.callID,
                                    )
                                    const next =
                                        part?.type === "tool" && message
                                            ? withAppliedCallPlaceholders(
                                                  part,
                                                  evidence.index.get(
                                                      appliedCallKey(
                                                          message.info.id,
                                                          part.id,
                                                          part.callID,
                                                      ),
                                                  ),
                                                  { counter: characters },
                                                  suppressed,
                                              )
                                            : null
                                    if (
                                        !next ||
                                        (part?.type === "tool" &&
                                            restoresInput(
                                                record.value,
                                                next.state.input,
                                                part.state.input,
                                            ))
                                    )
                                        keys.add(recordKey(record))
                                    else
                                        observation.target(
                                            run,
                                            { recordID: entry.id, ...record.target },
                                            false,
                                            cause,
                                        )
                                }
                                return {
                                    records: [],
                                    retire: full.records
                                        .filter(
                                            (entry) =>
                                                isApplied(entry) &&
                                                keys.has(recordKey(entry.record as InputRecord)),
                                        )
                                        .map((entry) => entry.id),
                                }
                            }, cause))
                        )
                            return
                    }
                    if (mandatoryGeneration === state.generation) state.checkHistory = false
                    if (!skipMandatory && state.fallback.size) {
                        let promoted: boolean = false
                        if (
                            !(await restore(async () => {
                                promoted = false
                                const present = (await read(true)).records.filter(isApplied)
                                const retry = present.filter(
                                    (entry) => !entry.masked && state.fallback.has(entry.id),
                                )
                                const decided = await recountCharacter(
                                    id,
                                    retry.map((entry) => entry.record as InputRecord),
                                    counter,
                                )
                                // Once the count has recovered, an untried character decision is
                                // obsolete: restore it in this load; the job re-hides what qualifies.
                                const recovered = [...decided.values()].some(
                                    (decision) => decision === "token" || decision === "restore",
                                )
                                const records: InputRecord[] = [],
                                    supersede: { by: string; ids: string[] }[] = []
                                const retire = new Set<string>()
                                for (const entry of retry) {
                                    const record = entry.record as InputRecord,
                                        decision = decided.get(entry.id)
                                    if (decision === "token") {
                                        // Original qualification is durable evidence; only the basis changes.
                                        const wanted: InputRecord = {
                                            ...record,
                                            id: `icm_applied_${randomUUID()}`,
                                            meta: { ...(entry.meta as IcmRecordMeta), basis: "token" },
                                        }
                                        records.push(wanted)
                                        supersede.push({ by: wanted.id, ids: [entry.id] })
                                        promoted = true
                                    } else if (
                                        decision === "restore" ||
                                        decision === "missing" ||
                                        (decision === "untried" && recovered)
                                    )
                                        for (const old of inputHistory(present, recordKey(record)))
                                            retire.add(old)
                                }
                                return { records, supersede, retire: [...retire] }
                            }, "counter-recovery"))
                        )
                            return
                        // CP-ctx-088 C3: a promotion keeps the form the head was written in, which may be
                        // another packet's. Once counting works, the ordinary job re-plans the call from its
                        // raw input under the serving form; a head already in that form is a no-op there.
                        if (promoted) raiseHere()
                    }
                    if (state.deferred && enabled(options.config) &&
                        (phase === "optional" || candidates(state.deferred.records, state.deferred.supersede).length)) {
                        const deferred = state.deferred, deferredGeneration = state.generation
                        if (phase === "optional") state.deferred = undefined
                        const restoring = candidates(deferred.records, deferred.supersede)
                        const rows = restoring.length
                            ? await options.core.bodies(
                                  id,
                                  [...new Set(restoring.map((record) => record.target.messageID))],
                                  { presented: false },
                              )
                            : []
                        // A preparation retry may still be inside the executing row. The
                        // generation already raised by applied() owns its later settled retry.
                        if (
                            !rows.some(
                                (row) =>
                                    row.type === "assistant" && row.time.completed === undefined,
                            )
                        ) {
                            const current = await currentFallbacks(id, restoring, counter)
                            const kept = new Set(current.records.map((record) => record.id))
                            const head = await read(), basis: PlanBasis = { base: deferred.base }
                            let batch: CoreCommit = rebased({
                                base: deferred.base,
                                author: { kind: "preparation" },
                                records: current.records,
                                supersede: deferred.supersede?.filter((edge) => kept.has(edge.by)),
                            }, head, basis)
                            let result =
                                batch.records.length ||
                                (phase === "restoring" && batch.base !== head.revision)
                                    ? await write(head, batch, "deferred-reconcile", undefined, deferredGeneration)
                                    : {
                                          ok: true as const,
                                          revision: head.revision,
                                          batch: undefined,
                                      }
                            if (stale(result)) view = undefined
                            const latest = stale(result) ? await read() : undefined
                            // A write that changed no record landed between this read and Core's check: one rebased retry.
                            if (latest && batch.records.length && unchangedSince(basis, latest))
                                result = await write(latest, { ...batch, base: latest.revision }, "deferred-reconcile", undefined, deferredGeneration)
                            else if (stale(result)) {
                                // A record changed since the application: plan these calls again from the current evidence.
                                const fresh = await read(true)
                                const evidence = await readEvidence(
                                    options.core,
                                    id,
                                    fresh,
                                    new Set(
                                        fresh.records
                                            .filter((entry) => isApplied(entry) && !entry.masked)
                                            .map((entry) => recordKey(entry.record as InputRecord))
                                            .filter((key) =>
                                                deferred.records.some(
                                                    (record) => recordKey(record) === key,
                                                ),
                                            ),
                                    ),
                                )
                                const plan = planAppliedCalls(
                                    evidence,
                                    options.config,
                                    counter,
                                    { kind: "preparation" },
                                    suppressed,
                                )
                                batch = {
                                    base: fresh.revision,
                                    author: { kind: "preparation" },
                                    records: plan.records,
                                    retire: plan.retire,
                                    supersede: plan.supersede,
                                }
                                if (batch.records.length || batch.retire?.length)
                                    result = await write(fresh, batch, "deferred-reconcile", undefined, deferredGeneration)
                            }
                            if (result.ok && result.batch) accepted(result.batch, result.revision)
                            if (floorWindow(result)) return
                            if (stale(result) && phase === "restoring") {
                                state.restorePending = true
                                checked()
                                return
                            }
                            if (stale(result) && phase === "optional" && latest && unchangedSince(basis, latest) &&
                                !state.deferred && state.generation === deferredGeneration) {
                                state.deferred = deferred // Refused twice, no record changed: the next preparation retries it.
                                retained = true
                            }
                            if (state.blocked === state.generation) return
                        }
                    }
                    // A ready batch is CAS-bound to its own read, rebased only past state-only commits (unchangedSince).
                    const ready = state.ready
                    if (ready && ready.generation === state.generation &&
                        (phase === "optional" || ready.plan.retire.length ||
                            candidates([...ready.plan.records, ...ready.plan.deferred],
                                [...ready.plan.supersede, ...(ready.plan.deferredSupersede ?? [])]).length)) {
                        if (phase === "optional") state.ready = undefined
                        const edges = [
                            ...ready.plan.supersede,
                            ...(ready.plan.deferredSupersede ?? []),
                        ]
                        const deferredCandidates = candidates(ready.plan.deferred, edges)
                        // Core settles an abandoned assistant at the next Step.Started.
                        // Reuse the already-computed decision at this preparation so the
                        // first preRender after that settlement lands it, without a third request.
                        const raw = deferredCandidates.length
                            ? await options.core.bodies(
                                  id,
                                  [
                                      ...new Set(
                                          deferredCandidates.map(
                                              (record) => record.target.messageID,
                                          ),
                                      ),
                                  ],
                                  { presented: false },
                              )
                            : []
                        const settled = new Set(
                            raw
                                .filter(
                                    (row) =>
                                        row.type !== "assistant" ||
                                        row.time.completed !== undefined,
                                )
                                .map((row) => row.id),
                        )
                        const deferred = deferredCandidates.filter((record) =>
                            settled.has(record.target.messageID),
                        )
                        const current = await currentFallbacks(
                            id,
                            [...candidates(ready.plan.records, edges), ...deferred],
                            counter,
                        )
                        const waiting = ready.plan.waiting - deferred.length + current.waiting
                        const records = current.records,
                            kept = new Set(records.map((record) => record.id))
                        const nothing = !records.length && !ready.plan.retire.length
                        const basis: PlanBasis = { base: ready.base, commits: ready.commits }
                        // An optional pass with nothing to write reads nothing, as before.
                        const head = nothing && phase === "optional" ? undefined : await read()
                        if (nothing && (!head || ready.base === head.revision || unchangedSince(basis, head))) {
                            if (!waiting && phase === "optional") state.completed = ready.generation
                        } else {
                            const batch: CoreCommit = {
                                base: ready.base,
                                author: { kind: "preparation" },
                                records,
                                retire: ready.plan.retire,
                                supersede: [
                                    ...ready.plan.supersede,
                                    ...(ready.plan.deferredSupersede ?? []),
                                ].filter((edge) => kept.has(edge.by)),
                            }
                            const result = await write(head!, rebased(batch, head!, basis), "ready-reconcile", ready.known, ready.generation)
                            if (floorWindow(result)) return
                            if (result.ok && result.batch) {
                                accepted(result.batch, result.revision)
                                if (!waiting && phase === "optional")
                                    state.completed = ready.generation
                            } else if (stale(result) && phase === "optional") {
                                // Refused: a write landed between this read and Core's check. Judged on a fresh metadata
                                // read (no bodies), since `head` predates it. No record changed: keep the plan for the next
                                // preparation, which rebases it again; no new job, no full read. A record change since the
                                // plan's read drops it, and a new job plans again.
                                view = undefined
                                const latest = await read()
                                if (unchangedSince(basis, latest) && !state.ready && state.generation === ready.generation) {
                                    state.ready = ready
                                    retained = true
                                }
                            } else if (stale(result) && phase === "restoring") {
                                view = undefined
                                if (
                                    !(await restore(async (latest) => unchangedSince(basis, latest)
                                        ? { records: batch.records, retire: batch.retire, supersede: batch.supersede }
                                        : await (async () => {
                                        // A record changed since the plan's read: plan these calls again from current evidence.
                                        const fresh = await read(true)
                                        const calls = new Set(
                                            fresh.records
                                                .filter(
                                                    (entry) => isApplied(entry) && !entry.masked,
                                                )
                                                .map((entry) =>
                                                    recordKey(entry.record as InputRecord),
                                                ),
                                        )
                                        const plan = planAppliedCalls(
                                            await readEvidence(options.core, id, fresh, calls),
                                            options.config,
                                            counter,
                                            { kind: "preparation" },
                                            suppressed,
                                            state.fallback,
                                        )
                                        return {
                                            records: plan.records,
                                            retire: plan.retire,
                                            supersede: plan.supersede,
                                        }
                                    })(), "ready-reconcile", ready.known, ready.generation))
                                )
                                    return
                            }
                        }
                    }
                    if (!skipMandatory) checked()
                }
            } catch (error) {
                if (error instanceof IcmV2ReadinessDeclined) return
                if (work.get(id) !== state || options.active?.() === false) return
                defect(id, state, "ICM applied-call preparation failed; existing input remains", {
                    error: String(error),
                })
                return
            }
            if (!counter || !suppressed) {
                state.completed = state.generation
                return
            }
            if (phase === "restoring") return
            if (
                retained || // A refused plan kept for the next preparation is this generation's plan; no new job.
                state.job ||
                state.completed >= state.generation ||
                state.blocked === state.generation
            )
                return
            const generation = state.generation
            const job = (async () => {
                const view = await options.core.view(id, { presented: false, bodies: true })
                const evidence = await readEvidence(options.core, id, view)
                const plan = planAppliedCalls(
                    evidence,
                    options.config,
                    counter,
                    { kind: "preparation" },
                    suppressed,
                    state.fallback,
                )
                // Commits counted in the scope `read()` compares them in (the handover boundary moves only with enrollment).
                const commits = scopeToHandover(view, await readHandoverBoundary(options.core, id, view)).commits.length
                if (state.generation === generation && options.active?.() !== false)
                    state.ready = { generation, base: view.revision, plan, known: knownBodies(view, plan), commits }
            })()
                .catch((error) => {
                    if (
                        work.get(id) !== state ||
                        state.generation !== generation ||
                        options.active?.() === false
                    )
                        return
                    defect(
                        id,
                        state,
                        "ICM applied-call reconciliation failed; existing inputs remain",
                        { error: String(error) },
                    )
                })
                .finally(() => {
                    if (state.job === job) state.job = undefined
                })
            state.job = job
            options.track(job)
        },
    }
    const prepareRestore = (
        facts: Parameters<OwnerHooks["preRender"]>[0],
        slot?: RestoreSlot,
        cold = !work.has(facts.sessionID),
        known?: RecordsSession,
    ) => {
        if (options.active?.() === false) return async () => {}
        const run = observation.begin(facts.sessionID, cold),
            state = get(facts.sessionID)
        // Own metadata is a separate read operand; never dereference the dynamic
        // publication getter just to inspect a possible empty census.
        return () => reconciler.run(facts, slot, "restoring", run, state, known?.accounting)
    }
    const restoreFirst = (facts: Parameters<OwnerHooks["preRender"]>[0], slot?: RestoreSlot) =>
        prepareRestore(facts, slot)()
    const afterRestore = (facts: Parameters<OwnerHooks["preRender"]>[0], slot: RecordsSession) => {
        const state = work.get(facts.sessionID)
        return state
            ? reconciler.run(
                  facts,
                  slot,
                  "optional",
                  observation.begin(facts.sessionID, false),
                  state,
              )
            : Promise.resolve()
    }
    const { run: _run, ...api } = reconciler
    return {
        ...api,
        prepareRestore,
        restoreFirst,
        afterRestore,
        async preRender(facts: Parameters<OwnerHooks["preRender"]>[0], slot: RecordsSession) {
            await restoreFirst(facts, slot)
            await afterRestore(facts, slot)
        },
    }
}

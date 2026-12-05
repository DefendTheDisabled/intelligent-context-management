import type { Session } from "@opencode/schema/session"
import { createHash } from "node:crypto"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { classifyAsyncCallbacks } from "../../messages/async-task-return"
import { asyncLaunchOf, asyncCallbackOf } from "../tool-binding"
import { callbackOperandClosure, type NativeCallbackOperands } from "./async"
import { beginIcmApplication, type IcmV2Application } from "./state-commit"
import { createIcmV2SessionState } from "./session-state"
import { restorePolicyHistory } from "./lifecycle"
import { enrollmentReading, loadIcmV2State } from "./loaded-state"
import type { MappedRows } from "./evidence"
import { stableCanonicalJson } from "../../state/fingerprints"
import { IcmV2LiveWriteViolation, readPolicyView, type PolicyBasis, type PolicyRead, type RecordsSession } from "./policy-view"
import { commitFinishedGraph } from "./records/compile"
import { liveWithholding, planWithholdingRecovery, storedWithholdingRegion, type WithholdingPlan, type WithholdingPublicationFence } from "./withholding"
import type { ContextDomain, PreRenderFacts, View } from "./owner-contract"
import type { CoreRecord } from "./records/types"
import type { IcmV2Accounting } from "./accounting"
import type { RecordApplicationValued } from "./records/tool-bridge"
import { refreshAccountingFacts, type AccountingFacts } from "./accounting-facts"
import { restoreRetirementFacts } from "./restoration-facts"
import { readHandoverBoundary, scopeToHandover, commitRefusalMessage } from "./handover"
import { lateReadPoint, missedError, type RowSource } from "./row-index"
import { LifetimeCells, sessionLifetimes, type LifetimeToken } from "./lifetimes"

/** Existing ACF S14 wire subset. Revisions are opaque; reset replaces the baseline.
 * Encoded rows are inspected only for dependency metadata, never retained. */
export type SessionChanges = (input: { sessionID: Session.ID; after?: string }) => Promise<{
    revision: string; reset: boolean;
    entries: readonly { seq: number; message: { id: string; type: string; description?: string; metadata?: unknown; content?: readonly unknown[] } }[];
}>
/** S2: a consumer of an indexed basis read an unloaded leaf; re-run on the full read. */
class RecoveryLateMiss extends Error { constructor() { super("ICM withholding recovery read an unloaded row body") } }
/** A first-pull stamp needs a row the read holds but did not map to a message (a system/control row or
 * a folded companion): its presence is not proof of absence, so the old full baseline proves it (F5). */
class RecoveryNeedsBaseline extends Error { constructor() { super("ICM withholding recovery needs a full S14 baseline for an unmapped row") } }
type Attempt = { read?: PolicyRead }
let fencePlant: (() => void) | undefined
/** Test-only: run `plant` once, at the start of the next pre-retirement publication fence, that is
 * after a retirement plan exists and before its S14 pull (the boundary the fence protects). */
export function plantPublicationFenceForTests(plant?: () => void): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("plantPublicationFenceForTests is test-only")
    fencePlant = plant
}
let executeQualificationOff = false
/** Test-only: turn gap Phase 2 P5-b off, so a test can compare its qualification with the ordinary path's. */
export function setExecuteRecoveryQualificationForTests(enabled: boolean): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setExecuteRecoveryQualificationForTests is test-only")
    executeQualificationOff = !enabled
}
/** Gap Phase 2 P5-b: what an `execute` tool read hands to its own installation. `captured` is S14's revision taken
 * BEFORE that read's full raw read; `predecessor` is the qualification present at that capture (null for none). */
export interface ExecuteRecoveryCapture {
    readonly slot: RecordsSession
    readonly captured: string
    readonly predecessor: object | null
}
/** The accepted, unnormalized transition the installation made: the batch Core applied at the read's revision. */
export interface ExecuteRecoveryTransition {
    readonly basis: PolicyBasis
    readonly plan: WithholdingPlan | undefined
    readonly compiled: { readonly records: readonly CoreRecord[]; readonly retire?: readonly string[];
        readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[] }
    readonly base: number
    readonly revision: number
    readonly closure?: readonly string[]
    readonly normalized: boolean
}
let ownQualificationOff = false
/** Test-only: turn cost fix D3 P2 off, so a test can compare its qualification with the ordinary path's. */
export function setOwnRecoveryQualificationForTests(enabled: boolean): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setOwnRecoveryQualificationForTests is test-only")
    ownQualificationOff = !enabled
}
interface Dependencies { rows: Set<string>; children: Set<string> }
interface Qualified extends Dependencies { cursor: string; recordRevision: number; model: string; metadata: ReadonlyMap<string, string> }
/** Cost fix D3 P2: a management render's read, retained until this request is prepared (or its floor's own
 * withholding commit is observed), with the S14 revision captured BEFORE that read's first source observation. */
export interface RecoveryCandidate {
    readonly slot: RecordsSession
    readonly captured: string
    readonly read: PolicyRead
    readonly model: PreRenderFacts["model"]
    /** Recheck R3: the request whose render took this read, by Core's own preparation identity (the assistant row
     * and attempt it gives project, floor and prepared). The render knows the row; the attempt is bound once, at
     * that request's own `project`. A read whose origin is not the floor offer's exact request never qualifies. */
    readonly origin: RecoveryOrigin
}
export interface RecoveryOrigin {
    readonly assistantMessageID: string
    /** Undefined until this request's `project` binds it; an unbound origin matches no floor offer. */
    readonly attempt?: number
}
const modelKey = (facts: Pick<PreRenderFacts, "model">) => JSON.stringify([facts.model.providerID, facts.model.id])
const scopeChanges = (change: Awaited<ReturnType<SessionChanges>>, boundary: number | null | undefined) =>
    boundary == null ? change : { ...change, entries: change.entries.filter((entry) => entry.seq >= boundary) }
const hasWithholding = (view: View) => view.records.some((entry) => !entry.retired && !entry.masked &&
    (entry.meta as { kind?: string } | undefined)?.kind === "withholding")
function dependencies(basis: Pick<PolicyBasis, "mapped" | "view">, sessionID: string, ids?: ReadonlySet<string>): Dependencies {
    const rows = new Set<string>(), children = new Set<string>(), launches = new Map<string, { row: string; notification?: string; child?: string }>()
    const regionRows = new Set<string>(), operands: NativeCallbackOperands = { callbacks: [], launches: [] }
    for (const message of basis.mapped.messages) for (const part of message.parts)
        if (part.type === "tool") {
            const launch = asyncLaunchOf({ type: "tool", id: part.callID, name: part.tool, state: part.state } as Parameters<typeof asyncLaunchOf>[0])
            launches.set(part.callID, { row: message.info.id, notification: launch?.notificationID, child: launch?.childID })
        }
    const outcomes = classifyAsyncCallbacks(basis.mapped.messages, operands)
    for (const entry of basis.view.records.filter((entry) => ids ? ids.has(entry.id) : liveWithholding(entry))) {
        const target = entry.record && "target" in entry.record ? entry.record.target : undefined
        if (!target) continue
        rows.add(target.messageID)
        const callback = basis.mapped.messages.find((message) => message.info.id === target.messageID)?.host?.row
        const child = callback && asyncCallbackOf(callback)
        if (child?.childID) children.add(child.childID)
        const original = storedWithholdingRegion(entry, sessionID, basis.view.fork)
        if (original) children.add(original.original.childSessionId)
        const outcome = outcomes.get(target.messageID)
        if (callback?.type === "synthetic" || original || outcome?.kind === "classified") regionRows.add(target.messageID)
        if (outcome?.kind !== "classified") continue
        children.add(outcome.witness.childSessionId)
        const parent = launches.get(outcome.witness.sourceTaskCallId)
        if (parent) { rows.add(parent.row); if (parent.notification) rows.add(parent.notification) }
    }
    for (const launch of launches.values())
        if (launch.notification && rows.has(launch.notification) || launch.child && children.has(launch.child)) rows.add(launch.row)
    if (regionRows.size) {
        const closure = callbackOperandClosure(operands, regionRows, children)
        for (const row of closure.rows) rows.add(row)
        for (const child of closure.children) children.add(child)
    }
    return { rows, children }
}
const metadataDigest = (value: unknown) => createHash("sha256").update(stableCanonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex")
const rawMetadata = (message: Awaited<ReturnType<SessionChanges>>["entries"][number]["message"]) => metadataDigest({
    row: { id: message.id, type: message.type, description: message.description ?? null, metadata: message.metadata ?? null },
    tools: (message.content ?? []).flatMap((value) => {
        const part = value as any
        const launch = part?.type === "tool" && asyncLaunchOf(part)
        return launch ? [{ callID: part.id, ...launch }] : []
    }),
})
const observedMetadata = (change: Awaited<ReturnType<SessionChanges>>, previous?: ReadonlyMap<string, string>) => {
    const result = new Map(change.reset ? [] : previous)
    for (const { message } of change.entries) result.set(message.id, rawMetadata(message))
    return result
}
const absentMetadata = metadataDigest(null)
const retainedMetadata = (deps: Dependencies, observed: ReadonlyMap<string, string>, complete = false) =>
    new Map([...deps.rows].flatMap((id) => observed.has(id) ? [[id, observed.get(id)!] as const] :
        complete ? [[id, absentMetadata] as const] : []))
const dependencyMetadata = (mapped: MappedRows, id: string, byID?: ReadonlyMap<string, MappedRows["messages"][number]>) => {
    const message = byID ? byID.get(id) : mapped.messages.find((message) => message.info.id === id)
    return metadataDigest(message ? { row: { id: message.info.id, type: message.host?.row.type,
        description: message.host?.row.description ?? null, metadata: message.host?.row.metadata ?? null },
        tools: message.parts.flatMap((part) => {
            const launch = part.type === "tool" && asyncLaunchOf({ type: "tool", id: part.callID, name: part.tool,
                state: part.state } as Parameters<typeof asyncLaunchOf>[0])
            return launch && part.type === "tool" ? [{ callID: part.callID, ...launch }] : []
        }) } : null)
}
/** R-89's capture-first stamps (S2): each row's digest from the complete read after the capture.
 * Undefined when a row is HELD but maps to no message (a system/control row, a folded companion):
 * mapped absence is not physical absence, so the caller takes the old full baseline (review F5).
 * Only a row the read does not hold at all gets the absent stamp. */
export function firstPullStamps(mapped: MappedRows, rows: Iterable<string>): Map<string, string> | undefined {
    const byID = new Map(mapped.messages.map((message) => [message.info.id, message]))
    const stamps = new Map<string, string>()
    for (const row of rows) {
        if (!byID.has(row) && mapped.rowByID.has(row as never)) return undefined
        stamps.set(row, dependencyMetadata(mapped, row, byID))
    }
    return stamps
}
export function withholdingChangesAffect(change: Awaited<ReturnType<SessionChanges>>, known: Dependencies): boolean {
    if (change.reset) return true
    return change.entries.some(({ message }) => {
        if (known.rows.has(message.id) || message.type === "compaction") return true
        const callback = asyncCallbackOf(message)
        if (callback?.childID && known.children.has(callback.childID)) return true
        return message.type === "assistant" && (message.content ?? []).some((value) => {
            if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== "tool") return false
            const launch = asyncLaunchOf(value as Parameters<typeof asyncLaunchOf>[0])
            return !!launch && (!!launch.childID && known.children.has(launch.childID) ||
                !!launch.notificationID && known.rows.has(launch.notificationID))
        })
    })
}

/** The only retained material is S14's cursor, live-WH dependency IDs and their
 * observed metadata digests (not bodies). The existing application token owns
 * all awaited work; this is not another lane.
 * R89: raw launch/callback edits can leave the presentation revision, latest
 * usage and tail unchanged. Volatile events are not an awaited read barrier.
 * R90: at most one ordinary S14 pull per preRender call while WH is live. The
 * facts-object handoff shares a cold poll with that invocation's warm continuation;
 * a re-render with new facts gets its own pull. The immediate pre-retirement fence
 * is separate. Post-floor changes remain an accepted interim residual, not a
 * barrier this coordinator supplies. No-WH returns before either view or delta. */
export function createWithholdingRecovery(options: {
    context: ContextDomain; config: PluginConfig; logger: Logger; changes?: SessionChanges
    /** Cost fix S2: the stored-row index; its capture seam replaces the no-cursor full first pull. */
    rows?: RowSource
    getSlot(id: Session.ID): RecordsSession | undefined
    value: IcmV2Accounting["valueRecovery"]
    /** Called only for a durable outcome, with no captured pre-write graph. */
    changed(id: Session.ID, view: View, value: RecordApplicationValued, accounting: AccountingFacts): void
}) {
    const { context, config, logger } = options
    // CP-ctx-103 A2 (review r6 finding 5): a qualification belongs to the lifetime that proved it. A job that outlives
    // its lifetime writes or deletes nothing its successor reads.
    const lifetimes = sessionLifetimes(context)
    const qualified = new LifetimeCells<Qualified>(lifetimes)
    /** Invocation-local metadata proof using the SAME S14 cursor/dependencies.
     * A delta may predate the caller's raw basis; reject an obsolete decision, not
     * a stable decision whose already-observed change also appears in that delta.
     * No body or extra cursor is retained across invocations. */
    const publication = (id: Session.ID, basis: Pick<PolicyBasis, "mapped" | "view" | "handoverBoundary">,
        ids: readonly string[], proof?: Pick<Qualified, "cursor" | "rows" | "metadata"> & { strict?: Dependencies }) => {
        const deps = dependencies(basis, id, new Set(ids)), known = proof ?? qualified.get(id)
        const byID = new Map(basis.mapped.messages.map((message) => [message.info.id, message]))
        // A cursor is evidence for its observed metadata, NOT whichever raw basis
        // happened to be read later. Missing dependency proof takes S14's reset
        // form in this same fence call, never an additional ordinary poll.
        // A launch that ceased qualifying may have disappeared from deps. Its
        // earlier link proof must not silently qualify this new absence.
        const priorLinksQualified = !known || [...known.rows].every((row) => deps.rows.has(row) ||
            known.metadata.get(row) === dependencyMetadata(basis.mapped, row, byID))
        const cursor = known && priorLinksQualified && [...deps.rows].every((row) => known.metadata.has(row)) ? known.cursor : undefined
        const stamps = new Map([...deps.rows].map((row) => [row, dependencyMetadata(basis.mapped, row, byID)]))
        return async () => {
            if (fencePlant) { const plant = fencePlant; fencePlant = undefined; plant() }
            if (!options.changes) throw new Error("ICM live withholding recovery requires the existing S14 session.changes capability")
            const change = scopeChanges(await options.changes({ sessionID: id, after: cursor }), basis.handoverBoundary)
            if (proof?.strict && cursor && withholdingChangesAffect(change, proof.strict))
                throw new Error("ICM withholding dependencies changed during recovery; retry from fresh evidence")
            const observed = retainedMetadata(deps, observedMetadata(change, cursor ? known!.metadata : undefined), change.reset)
            if ([...stamps].some(([row, stamp]) => observed.get(row) !== stamp))
                throw new Error("ICM withholding dependencies changed during recovery; retry from fresh evidence")
            // A newly introduced matching launch is not in the original row set.
            // Same-target content is guarded by Core's target lifetime/CAS; only
            // cross-row metadata is ours to prove, never replay from this feed.
            if (change.entries.some((entry) => entry.message.type !== "compaction" && !deps.rows.has(entry.message.id) &&
                withholdingChangesAffect({ ...change, reset: false, entries: [entry] }, deps)))
                throw new Error("ICM withholding dependencies changed during recovery; retry from fresh evidence")
            return change
        }
    }
    const publicationFence: WithholdingPublicationFence = (id, basis, finished) => {
        const plan = finished.withholding
        if (!plan?.rawRetire?.length) return
        return publication(id, basis, plan.rawRetire)
    }
    return {
        publication, publicationFence,
        async run(facts: PreRenderFacts, supplied?: View, admitted?: IcmV2Application, valid?: () => void): Promise<View | undefined> {
            // S2: a consumer that read an unloaded leaf of an indexed basis re-runs once on a full read,
            // before any commit was dispatched; a miss-caused error never leaves this coordinator.
            const first: Attempt = {}
            const token = lifetimes.token(facts.sessionID)
            try { return await runOnce(facts, supplied, admitted, valid, { full: false, baseline: false }, first, token) } catch (error) {
                if (error instanceof IcmV2LiveWriteViolation) throw error
                // F5's physical-baseline fallback is the same single retry, on a FULL policy read: it has no
                // index read of its own that could miss, so no miss can leave this coordinator (recheck B1).
                if (error instanceof RecoveryNeedsBaseline) return runOnce(facts, supplied, admitted, valid, { full: true, baseline: true }, {}, token)
                // F2: every exit with a miss (thrown, recorded, or this coordinator's own check) re-runs once on a
                // full read; an error with no miss propagates unchanged.
                if (!first.read?.indexed || !(error instanceof RecoveryLateMiss || missedError(error) || first.read.lateMiss())) throw error
                options.rows?.disable(facts.sessionID, "withholding recovery consumer")
                return runOnce(facts, supplied, admitted, valid, { full: true, baseline: false }, {}, token)
            }
        },
        /** Cost fix D3 P2 (design section 12.3; recheck 74e59741 section 1): the floor's own accepted
         * withholding-only commit made the session's FIRST live withholding. Qualify this coordinator from the
         * management render's retained read (captured before its first source observation) instead of a fresh
         * policy read at the next preparation. Every condition is proved on durable facts, never on process
         * memory; anything unproved declines, and the ordinary recovery path then runs exactly as before.
         * Never throws: a declined optimization is never a failed floor outcome. */
        qualifyOwn(id: Session.ID, revision: number, receipt: View,
            own: { readonly created: ReadonlySet<string>; readonly retired: ReadonlySet<string>; readonly records: readonly CoreRecord[] },
            candidate: RecoveryCandidate, offer: { readonly assistantMessageID: string; readonly attempt: number }): boolean {
            const decline = (reason: string) => {
                logger.forSession(id).debug("ICM withholding recovery not qualified from the floor's own commit; the next preparation reads", { reason, revision })
                return false
            }
            if (ownQualificationOff) return false
            try {
                const slot = options.getSlot(id), basis = candidate.read.basis, earlier = basis.view
                if (slot !== candidate.slot) return decline("lifetime")
                // Recheck R3: the retained read must be the matched floor offer's own request (same assistant row,
                // same bound attempt). Another request's read, or one whose attempt was never bound, declines.
                if (candidate.origin.attempt === undefined || candidate.origin.assistantMessageID !== offer.assistantMessageID ||
                    candidate.origin.attempt !== offer.attempt) return decline("foreign request")
                if (qualified.has(id)) return decline("qualified") // an expected predecessor of none
                if (own.retired.size || !own.created.size) return decline("not a first withholding")
                if (candidate.read.lateMiss()) return decline("indexed miss")
                if (slot.accounting?.expectedRevision !== revision || slot.accounting.recordRevision !== revision) return decline("accounting")
                if (receipt.revision < revision || receipt.owner !== earlier.owner || receipt.enrolledSeq !== earlier.enrolledSeq ||
                    JSON.stringify(receipt.fork ?? null) !== JSON.stringify(earlier.fork ?? null)) return decline("view lifetime")
                // Every record change since the retained read is this commit's own (the receipt view carries every
                // record, retired ones included: Core's `since` filters commits only).
                if (receipt.records.some((entry) => entry.createdSeq > earlier.revision && !(own.created.has(entry.id) && entry.createdSeq === revision)) ||
                    receipt.records.some((entry) => entry.retired && entry.retired.rev > earlier.revision)) return decline("foreign record change")
                // The durable first-live census, in recovery's own handover scope. The receipt view carries no record
                // bodies, so only this commit's own records take their accepted bodies (same IDs, born at this
                // revision: the floor's receipt match). Every other unretired record's kind must be proved, and ANY
                // other unretired withholding declines, live or not (stricter than the live predicate). A restart,
                // fork or import keeps earlier entries in the durable records, so those decline too.
                if (basis.handoverBoundary === undefined) return decline("handover scope unknown")
                const bodies = new Map(own.records.map((record) => [record.id, record]))
                const scoped = scopeToHandover(receipt, basis.handoverBoundary)
                const records = scoped.records.map((entry) => own.created.has(entry.id) ? { ...entry, record: bodies.get(entry.id) ?? entry.record } : entry)
                for (const entry of records) {
                    if (entry.retired || entry.masked || own.created.has(entry.id)) continue
                    const kind = ((entry.meta ?? (entry.record as { meta?: unknown } | undefined)?.meta) as { kind?: unknown } | undefined)?.kind
                    if (kind === undefined) return decline("unproved record kind")
                    if (kind === "withholding") return decline("earlier live withholding")
                }
                const live = records.filter(liveWithholding)
                if (live.length !== own.created.size || live.some((entry) => !own.created.has(entry.id))) return decline("own withholding not live")
                const after: PolicyBasis = { ...basis, view: { ...earlier, records } }
                const deps = dependencies(after, id), links = new Set<string>()
                for (const message of basis.mapped.messages)
                    if (message.parts.some((part) => part.type === "tool" && asyncLaunchOf({ type: "tool", id: part.callID,
                        name: part.tool, state: part.state } as Parameters<typeof asyncLaunchOf>[0]))) links.add(message.info.id)
                const stamps = firstPullStamps(basis.mapped, new Set([...deps.rows, ...links]))
                if (!stamps) return decline("held unmapped row")
                const plan = planWithholdingRecovery(after, { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions }, slot.policy!, config, logger)
                if (plan.retire.length || plan.records.length) return decline("recovery owed")
                if (candidate.read.lateMiss()) return decline("indexed miss")
                qualified.set(id, lifetimes.token(id), { ...deps, cursor: candidate.captured, metadata: retainedMetadata(deps, stamps, false),
                    recordRevision: revision, model: modelKey(candidate) })
                logger.forSession(id).debug("ICM withholding recovery qualified from the floor's own commit", { revision, rows: deps.rows.size })
                return true
            } catch (error) {
                if (error instanceof IcmV2LiveWriteViolation) throw error
                return decline(missedError(error) ? "indexed miss" : `error: ${String(error)}`)
            }
        },
        /** Gap Phase 2 P5-b: the qualification an `execute` read's capture expects to find at installation. */
        predecessor(id: Session.ID): object | null { return qualified.get(id) ?? null },
        /** Gap Phase 2 P5-b (design c5605ef section 4.3; review 47ecc86e section 3): `execute` installed an accepted,
         * unnormalized batch that Core applied at its tool read's revision. Qualify recovery at the installed revision
         * from that full read, captured before its first source observation, instead of a fresh policy read and plan
         * at the next preparation. This is the WHOLE post-install live withholding set, earlier withholding included:
         * the batch touched no withholding record (so the set is the read's own live set) and the bridge's own plan
         * over that read and the accepted products retires and rebinds nothing. Never throws; a decline only means
         * the next preparation reads, exactly as before. Metadata only: IDs, digests and the cursor. */
        qualifyExecute(id: Session.ID, capture: ExecuteRecoveryCapture, transition: ExecuteRecoveryTransition): boolean {
            const decline = (reason: string) => {
                logger.forSession(id).debug("ICM withholding recovery not qualified from execute's installation; the next preparation reads", { reason, revision: transition.revision })
                return false
            }
            if (executeQualificationOff) return false
            try {
                const slot = options.getSlot(id), basis = transition.basis, earlier = basis.view
                if (slot !== capture.slot) return decline("lifetime")
                if (transition.normalized) return decline("normalized")
                // Core accepted the batch with base = the read's revision (its CAS), so the records at the installed
                // revision are exactly the read's plus this batch. Any later ICM write moves the slot's view revision.
                // (The accounting facts may lag here, behind earlier unobserved state-only writes; the next
                // preparation refreshes them from Core, and the quick path compares the record revision then.)
                if (transition.base !== earlier.revision || basis.revision !== earlier.revision) return decline("base")
                if (slot.latestViewRevision !== transition.revision) return decline("overtaken")
                if ((qualified.get(id) ?? null) !== capture.predecessor) return decline("predecessor")
                const served = slot.policy?.requestContext?.servingModel
                if (!served) return decline("no serving model")
                const kindOf = (entry: View["records"][number] | undefined) =>
                    ((entry?.meta ?? (entry?.record as { meta?: unknown } | undefined)?.meta) as { kind?: unknown } | undefined)?.kind
                // The census, on the read's complete record view: every surviving record's kind is proved.
                for (const entry of earlier.records)
                    if (!entry.retired && !entry.masked && kindOf(entry) === undefined) return decline("unproved record kind")
                // The batch must not touch withholding: no new withholding record, no retirement, supersession or
                // closure of one, and no retirement of a record that masks one (that would unmask it). Then the
                // installed live set is exactly the read's, which the plan below enumerated.
                if (transition.compiled.records.some((record) => (record.meta as { kind?: unknown } | undefined)?.kind === "withholding"))
                    return decline("new withholding")
                const byID = new Map(earlier.records.map((entry) => [entry.id, entry]))
                const touched = [...transition.compiled.retire ?? [], ...transition.closure ?? [],
                    ...transition.compiled.supersede.flatMap((edge) => edge.ids)]
                if (touched.some((ref) => { const entry = byID.get(ref)
                    return !entry || kindOf(entry) === "withholding" || entry.supersedes.some((masked) => kindOf(byID.get(masked)) === "withholding") }))
                    return decline("withholding touched")
                if (!transition.plan) return decline("no recovery plan")
                if (transition.plan.retire.length || transition.plan.records.length) return decline("recovery owed")
                const deps = dependencies(basis, id), links = new Set<string>()
                for (const message of basis.mapped.messages)
                    if (message.parts.some((part) => part.type === "tool" && asyncLaunchOf({ type: "tool", id: part.callID,
                        name: part.tool, state: part.state } as Parameters<typeof asyncLaunchOf>[0]))) links.add(message.info.id)
                const stamps = firstPullStamps(basis.mapped, new Set([...deps.rows, ...links]))
                if (!stamps) return decline("held unmapped row")
                qualified.set(id, lifetimes.token(id), { ...deps, cursor: capture.captured, metadata: retainedMetadata(deps, stamps, false),
                    recordRevision: transition.revision, model: JSON.stringify([served.providerID, served.modelID]) })
                logger.forSession(id).debug("ICM withholding recovery qualified from execute's installation", { revision: transition.revision, rows: deps.rows.size })
                return true
            } catch (error) {
                return decline(`error: ${String(error)}`)
            }
        },
        /** Gap Phase 2 P5-b: an accepted write made only of applied-call input or result replacements (D5's predicate, checked
         * by the caller) changes nothing recovery reads: those records are routed out of the product graph and are
         * not withholding. A qualification exactly at `base` stays current at `revision`; its raw cursor is unchanged,
         * so every row change since its capture is still redelivered. */
        advanceInput(id: Session.ID, base: number, revision: number): void {
            const known = qualified.get(id)
            if (known && known.recordRevision === base) qualified.set(id, lifetimes.token(id), { ...known, recordRevision: revision })
        },
        /** Test-only view of the qualification (D3 P2's oracle compares it with the ordinary path's). */
        qualification(id: string) {
            const known = qualified.get(id)
            return known && { rows: [...known.rows].sort(), children: [...known.children].sort(), recordRevision: known.recordRevision,
                model: known.model, metadata: [...known.metadata].sort(([a], [b]) => a.localeCompare(b)), cursor: known.cursor }
        },
        forget(id: string) { qualified.forget(id) },
        dispose() { qualified.clear() },
    }
    async function runOnce(facts: PreRenderFacts, supplied: View | undefined, admitted: IcmV2Application | undefined, valid: (() => void) | undefined,
        mode: { readonly full: boolean; readonly baseline: boolean }, attempt: Attempt, token: LifetimeToken): Promise<View | undefined> {
            const warm = options.getSlot(facts.sessionID)
            const scoped = supplied && scopeToHandover(supplied, await readHandoverBoundary(context, facts.sessionID, supplied))
            if (scoped ? !hasWithholding(scoped) : !warm?.accounting?.withholdingIDs?.size) {
                qualified.delete(facts.sessionID, token); return supplied
            }
            const subject = warm ?? {}
            const operation = admitted ?? beginIcmApplication(context, facts.sessionID, subject)
            const current = () => {
                operation.check(); valid?.()
                if (options.getSlot(facts.sessionID) !== warm) throw new Error("ICM withholding recovery lost its lifecycle entry")
            }
            try {
                const changes = options.changes
                if (!changes) throw new Error("ICM live withholding recovery requires the existing S14 session.changes capability")
                const recordRevision = supplied && supplied.revision !== warm?.accounting?.expectedRevision ? supplied.revision : warm?.accounting?.recordRevision
                const previous = qualified.get(facts.sessionID)
                const cursor = previous?.cursor // raw change currency is session-scoped, not a record/model clock
                // S2 (R-93 first-pull fold): with no cursor, capture S14's revision (no rows read) BEFORE the
                // policy read, instead of a whole-history baseline. Its stamps then come from that complete
                // read, and the captured cursor redelivers every insertion or update since the capture.
                const captured = !cursor && !!options.rows && !mode.baseline
                let change: Awaited<ReturnType<SessionChanges>> = captured ? { revision: await options.rows!.capture(facts.sessionID), reset: false, entries: [] }
                    : await changes({ sessionID: facts.sessionID, after: cursor })
                current()
                if (previous && previous.recordRevision === recordRevision &&
                    previous.model === modelKey(facts) && !withholdingChangesAffect(change, previous)) {
                    qualified.set(facts.sessionID, token, { ...previous, cursor: change.revision })
                    return supplied
                }
                // Capture the S14-time proof before a later raw read can change
                // its mutable operands. Scoping below removes history, not recaptures it.
                const observed = observedMetadata(change, cursor ? previous!.metadata : undefined)
                const observedLinks = new Set(previous?.rows)
                for (const { message } of change.entries)
                    if (message.type === "assistant" && (message.content ?? []).some((value) => value &&
                        typeof value === "object" && (value as { type?: unknown }).type === "tool" &&
                        asyncLaunchOf(value as Parameters<typeof asyncLaunchOf>[0]))) observedLinks.add(message.id)
                const slot = createIcmV2SessionState() as RecordsSession
                if (warm?.policy) {
                    slot.ownerState = warm.ownerState; slot.policy = cloneStateForValuation(warm.policy)
                } else {
                    if (!supplied) throw new Error("ICM cold withholding recovery has no admitted latest state")
                    const loaded = await loadIcmV2State(context, facts.sessionID, supplied, false, operation)
                    current()
                    if (loaded.normalizations.length) throw new Error("ICM withholding recovery must follow normalization")
                    slot.ownerState = loaded.state; slot.policy = restorePolicyHistory(loaded.state, facts.sessionID)
                }
                const read = await readPolicyView(context, facts.sessionID, slot, config, logger, facts.model, () => { current(); return true }, operation,
                    false, false, mode.full ? undefined : options.rows)
                attempt.read = read
                // F2: nothing this coordinator publishes (a qualification, a valuation, a commit) is built from a
                // read a consumer has missed.
                const unmissed = () => { if (read.lateMiss()) throw new RecoveryLateMiss() }
                current()
                const basis = read.basis, deps = dependencies(basis, facts.sessionID)
                if (captured) {
                    // Stamps for the UNION of the dependencies and every launch row (proof.rows), from the
                    // complete read after the capture. A row the read lacks is absent there; a row it
                    // read only as a skeleton is a recorded miss, never an absent stamp.
                    for (const message of basis.mapped.messages)
                        if (message.parts.some((part) => part.type === "tool" && asyncLaunchOf({ type: "tool", id: part.callID,
                            name: part.tool, state: part.state } as Parameters<typeof asyncLaunchOf>[0]))) observedLinks.add(message.info.id)
                    const stamps = firstPullStamps(basis.mapped, new Set([...deps.rows, ...observedLinks]))
                    if (!stamps) throw new RecoveryNeedsBaseline()
                    for (const [row, stamp] of stamps) observed.set(row, stamp)
                }
                // Keep the physical cursor/reset protocol, but qualify only this
                // basis's raw segment. The response was captured before the raw read.
                if (basis.handoverBoundary != null) for (const entry of change.entries)
                    if (entry.seq < basis.handoverBoundary) { observed.delete(entry.message.id); observedLinks.delete(entry.message.id) }
                change = scopeChanges(change, basis.handoverBoundary)
                const plan = planWithholdingRecovery(basis, { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions }, slot.policy!, config, logger)
                if (read.indexed) lateReadPoint("withholding", basis.mapped.messages)
                if (!plan.retire.length) {
                    unmissed()
                    qualified.set(facts.sessionID, token, { ...deps, cursor: change.revision,
                        metadata: retainedMetadata(deps, observed, change.reset),
                        recordRevision: basis.revision === warm?.accounting?.expectedRevision ? warm.accounting.recordRevision ?? basis.revision : basis.revision,
                        model: modelKey(facts) })
                    return supplied
                }
                unmissed()
                const proof = retainedMetadata(deps, observed, change.reset)
                const rawPublication = plan.rawRetire?.length ? publication(facts.sessionID, basis, plan.rawRetire,
                    { cursor: change.revision, rows: observedLinks, metadata: observed, strict: deps }) : undefined
                const valued = await options.value(facts, basis, slot.ownerState, plan, operation, warm)
                current()
                unmissed()
                // A raw/correlation edit need not move Core's record clock. Qualify
                // the exact dependencies again before emitting a removal decision.
                let fence = change
                const result = await commitFinishedGraph(context, facts.sessionID, slot, basis, {
                    graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: valued.state,
                    delta: valued.delta, withholding: plan, purpose: "withholding-recovery",
                }, { kind: "preparation" }, { operation,
                    beforeCommit: async () => {
                        unmissed()
                        fence = rawPublication ? await rawPublication() : scopeChanges(await changes({ sessionID: facts.sessionID, after: change.revision }), basis.handoverBoundary)
                        current()
                        if (!rawPublication && withholdingChangesAffect(fence, deps))
                            throw new Error("ICM withholding dependencies changed during recovery; retry from fresh evidence")
                    },
                    revalue: async () => { throw new Error("ICM withholding-only commit unexpectedly normalized an omission") },
                })
                current()
                if (!result.result.ok) {
                    if (result.result.rejected.length && result.result.rejected.every((item) => item.code === "floor-window" || item.code === "stale-base")) {
                        // Keep the prior qualification/cursor: this recovery is still owed.
                        // The next preparation re-derives it; never retry inside the window
                        // or turn an expected temporary refusal into a failed owner hook.
                        logger.forSession(facts.sessionID).debug("ICM withholding recovery deferred; retrying next preparation", { rejected: result.result.rejected })
                        return supplied
                    }
                    throw new Error(commitRefusalMessage(result.result))
                }
                const view = await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
                current()
                if (view.revision !== result.result.revision) throw new Error("ICM withholding recovery was overtaken before publication")
                const currentView = scopeToHandover(view, await readHandoverBoundary(context, facts.sessionID, view))
                const nextDependencies = dependencies({ mapped: basis.mapped, view: currentView }, facts.sessionID)
                qualified.set(facts.sessionID, token, { ...nextDependencies,
                    metadata: retainedMetadata(nextDependencies, observedMetadata(fence, proof), fence.reset),
                    cursor: fence.revision, recordRevision: view.revision, model: modelKey(facts) })
                if (warm) {
                    const draft = { accounting: warm.accounting, policy: warm.policy }
                    refreshAccountingFacts(draft, currentView)
                    draft.accounting!.reasoning = warm.accounting?.reasoning
                    draft.accounting!.template = warm.accounting?.template
                    await restoreRetirementFacts(draft.accounting!, currentView, enrollmentReading(view, facts.reading))
                    current()
                    const head = await context.view(facts.sessionID, { presented: false, boundary: "latest" })
                    current()
                    if (head.revision !== view.revision) throw new Error("ICM withholding publication was overtaken")
                    options.changed(facts.sessionID, view, valued, draft.accounting!)
                }
                logger.forSession(facts.sessionID).debug("ICM withholding recovery committed", { retired: plan.retire, rebound: plan.records.map((r) => r.id), revision: view.revision })
                return view
            } catch (error) {
                qualified.delete(facts.sessionID, token)
                if (!admitted && operation.dispatched && warm && options.getSlot(facts.sessionID) === warm) operation.suspend()
                throw error
            } finally {
                if (!admitted && operation.running) operation.finish()
            }
    }
}

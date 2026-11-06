import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { WithParts } from "../../state/types"
import { stepChronology } from "../../state/utils"
import { syncToolCache } from "../../state/tool-cache"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { applyManagement } from "../../messages/apply-management"
import { buildManagementActiveView } from "../../messages/target-classification"
import { growManageableIdMap } from "../../messages/inject"
import { asyncRegionKey, classifyAsyncCallbacks } from "../../messages/async-task-return"
import { loadIcmV2State, pendingIcmV2Normalizations, observeBlockHighWater } from "./loaded-state"
import { handoverBoundaryOf, scopeToHandover, scopeHandoverBodies, rejectHandedOver, captureHandoverRefusal } from "./handover"
import { decodeIcmV2State } from "./state"
import { buildToolIdList, generateStableId, stripIcmMessageIdTags } from "../../messages/utils"
import { formatMessageRef } from "../../ref-grammar"
import { isNativelyCompacted } from "../../shared-utils"
import { mapRows, rawFreezeActive, sealRawRows, type StoredRow } from "./evidence"
import {
    readRecordHistory,
    readPolicyRecordGraph,
    policyRecords,
    selectWithholdingHeads,
    type DecodedRecordHistory,
    type RecordGraph,
} from "./records/read"
import type { CoreView, RecordCore, CoreRecordView } from "./records/types"
import type { View } from "./owner-contract"
import type { IcmV2SessionState, IcmV2Boundary, IcmV2PreparedPopulation } from "./session-state"
import type { ShellResultSpan } from "./shell-rows"
import { CorePreInstallRefusal, CoreRecordReadRefusal } from "./records/errors"
import { loadContextRuntime } from "./capability"
import { applyPolicyHistory } from "./lifecycle"
import { isSummaryCompaction } from "./source"
import { assertIcmReady, IcmV2ReadinessDeclined, type IcmV2Application } from "./state-commit"
import { forkRegionCensus } from "./fork-regions"
import { attemptMissed, createMissLedger, unloadedLeaves, type MissLedger, type RowSource } from "./row-index"

const reportedReadRefusals = new Set<string>()

export interface PolicyBasis {
    readonly revision: number
    readonly boundary: IcmV2Boundary
    readonly view: CoreView
    /** Derived from the same raw read, never a stored field or another read. */
    readonly handoverBoundary?: number | null
    readonly mapped: ReturnType<typeof mapRows>
    readonly history: DecodedRecordHistory
    readonly policyGraph: RecordGraph
}
export type RecordsSession = IcmV2SessionState<PolicyBasis, ShellResultSpan>

/** One boundary precedence for policy reads and lifecycle queue membership. */
export function selectPolicyBoundary(
    current: IcmV2Boundary | null | undefined,
    newestAssistant: IcmV2Boundary | undefined,
    explicit?: IcmV2Boundary,
): IcmV2Boundary {
    return explicit ?? current ?? newestAssistant ?? "latest"
}

export function observePreparedPopulation(
    slot: IcmV2SessionState,
    input: IcmV2PreparedPopulation,
): void {
    slot.preparedPopulation = {
        assistantMessageID: input.assistantMessageID,
        boundary: input.boundary,
        population: { ...input.population, skipped: [...input.population.skipped] },
        intervals: input.intervals.map((interval) => ({ ...interval })),
    }
}

/** The same source-only echo cleaning as Core; products are applied after this pass.
 *
 * Copy-on-write (cost fix S1): returns a NEW array whose unchanged messages are the raw objects
 * themselves. A message is copied, with only its changed parts, when stripping changes a text or a
 * completed output - rare on v2, whose storage stripping removes echoed labels at `text.completed`.
 * Every consumer after this point leaves its input rows alone: `applyManagement` rebuilds the array
 * from its own copies (`apply-management.ts:249-257`), and `placeCoreCarriers`/`applyFrozen` write
 * only into those. The raw basis therefore stays the evidence every later reader of this read sees;
 * the test preload freezes it (`sealRawRows`) so an in-place writer fails. */
export function cleanSources(messages: readonly WithParts[], enabled: boolean): WithParts[] {
    if (!enabled) return [...messages]
    return messages.map((message) => {
        const row = message.host?.row
        const sourceText = row && row.type !== "location-switched" && !row.nativeWindow
        let parts: WithParts["parts"] | undefined
        message.parts.forEach((part, index) => {
            let next: typeof part | undefined
            // S2: an index skeleton's unloaded part belongs to a row the policy does not present;
            // its cleaned copy would be dropped, so it is left unread rather than counted a miss.
            if (unloadedLeaves(part)?.length) return
            if (part.type === "text" && sourceText) {
                const text = stripIcmMessageIdTags(part.text)
                if (text !== part.text) next = { ...part, text }
            } else if (
                part.type === "tool" &&
                part.metadata?.providerExecuted !== true &&
                part.state.status === "completed"
            ) {
                const output = stripIcmMessageIdTags(part.state.output)
                if (output !== part.state.output) next = { ...part, state: { ...part.state, output } }
            }
            if (next) (parts ??= [...message.parts])[index] = next
        })
        return parts ? { ...message, parts } : message
    })
}
export function applyFrozen(entries: readonly (Pick<CoreRecordView, "record"> & Partial<Pick<CoreRecordView, "masked" | "retired">>)[], messages: WithParts[]): void {
    const byID = new Map(messages.map((message) => [message.info.id, message]))
    for (const entry of entries) {
        if (entry.masked || entry.retired || entry.record?.kind !== "replace") continue
        const record = entry.record,
            message = byID.get(record.target.messageID)
        if (!message) continue
        if (record.field === "tool.input") {
            const part = message.parts.find(
                (part) => part.type === "tool" && part.callID === record.target.callID,
            )
            if (part?.type === "tool") part.state.input = structuredClone(record.value)
        } else if (record.field === "tool.output") {
            const part = message.parts.find(
                (part) => part.type === "tool" && part.callID === record.target.callID,
            )
            if (part?.type === "tool" && part.state.status === "completed")
                part.state.output = record.value
        } else {
            const partID =
                record.target.ordinal === undefined
                    ? message.host?.row.textPartID
                    : `${message.info.id}#${record.target.ordinal}`
            const part = message.parts.find((part) => part.type === "text" && part.id === partID)
            if (part?.type === "text") part.text = record.value
            const shell = message.parts.find(
                (part) =>
                    part.type === "tool" &&
                    part.state.status === "completed" &&
                    part.state.metadata?.icmCounted,
            )
            if (shell?.type === "tool" && shell.state.status === "completed") {
                const counted = shell.state.metadata.icmCounted as { head: string; tail: string }
                shell.state.output = record.value.slice(
                    counted.head.length,
                    record.value.length - counted.tail.length,
                )
            }
        }
    }
}

function blankSummaryFrame(source: WithParts): WithParts {
    const frame = structuredClone(source)
    for (const part of frame.parts) if (part.type === "text") part.text = ""
    return frame
}

/** Logical anchors prove presence; Core's frozen seq still owns presentation.
 * The policy reader may also restore its empty physical checkpoint frames. */
export function placeCoreCarriers(messages: WithParts[], view: CoreView,
    blocks: ReturnType<typeof deriveCurrentCompressionSnapshot>["view"]["activeBlocks"],
    carrierIDs: ReadonlyMap<number, string>, emptySummaries: readonly WithParts[] = []): void {
    if (!emptySummaries.length && !blocks.size) return
    const physical = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    const carriers = new Map(view.records.map((entry) => [entry.id, entry]))
    const aliases = new Set<string>()
    for (const block of blocks.values()) {
        const entry = carriers.get(carrierIDs.get(block.blockId) ?? "")
        if (entry?.anchorSeq !== undefined) {
            const product = generateStableId("msg_icm_summary", block.anchorMessageId)
            physical.set(product, entry.anchorSeq)
            if (entry.record?.kind === "carrier" && entry.record.anchor !== block.anchorMessageId)
                aliases.add(product)
        }
    }
    for (const source of emptySummaries) {
        const frame = blankSummaryFrame(source)
        const index = messages.findIndex((message) =>
            (physical.get(message.info.id) ?? Infinity) > physical.get(source.info.id)!)
        messages.splice(index < 0 ? messages.length : index, 0, frame)
    }
    if (!aliases.size) return
    const products = messages.filter((message) => aliases.has(message.info.id))
        .sort((a, b) => physical.get(a.info.id)! - physical.get(b.info.id)!)
    const ordered: WithParts[] = []
    let next = 0
    for (const message of messages) {
        if (aliases.has(message.info.id)) continue
        while (next < products.length && physical.get(products[next].info.id)! <=
            (physical.get(message.info.id) ?? Infinity)) ordered.push(products[next++])
        ordered.push(message)
    }
    ordered.push(...products.slice(next))
    messages.splice(0, messages.length, ...ordered)
}

/** The read's result. `lateMiss` reports whether a consumer of these rows has since read an
 * unloaded leaf (S2): such a consumer discards its outputs and re-runs on the full read. */
export interface PolicyRead {
    readonly basis: PolicyBasis
    readonly rawMessages: WithParts[]
    readonly messages: WithParts[]
    readonly active: ReturnType<typeof buildManagementActiveView>
    readonly snapshot: ReturnType<typeof deriveCurrentCompressionSnapshot>
    readonly chronology: ReturnType<typeof stepChronology>
    readonly classifications: ReturnType<typeof classifyAsyncCallbacks>
    readonly indexed: boolean
    readonly lateMiss: () => boolean
}
type Policy = NonNullable<RecordsSession["policy"]>
type SlotWrites = Partial<Pick<RecordsSession, "ownerState" | "forkRegionLaunches" | "latestViewRevision" | "population" |
    "boundary" | "shellResultSpans" | "queueBasis" | "lastPolicyReadMs">>

/** Cost fix S2 (design section 11.10): the policy containers a read writes. The detached working
 * state copies these, so an indexed attempt writes nothing live until its one synchronous
 * publication. A container missing here is caught in tests by the live fingerprint below. */
const DETACHED_CONTAINERS: ReadonlySet<PropertyKey> = new Set(["contextAwareness", "manage", "stats", "toolParameters",
    "manageableIdMap", "overflowBoundEffects", "unrenderableBlocksWarned", "pendingUnrenderableBlockIds", "countedProfileIds",
    "countedProjectionBasisIds", "requestContext", "ordinaryRequestObservations"])
function detachPolicy(live: Policy): Policy {
    // A new working state, created with its own awareness copy (as cloneStateForValuation's literal is):
    // the count/provenance pair is copied together, and publication merges it back into the live object.
    const { contextAwareness: awareness, ...descriptors } = Object.getOwnPropertyDescriptors(live)
    const working = Object.create(Object.getPrototypeOf(live), {
        ...descriptors, contextAwareness: { ...awareness, value: { ...live.contextAwareness } },
    }) as Policy
    working.manage = { ...live.manage }
    working.stats = structuredClone(live.stats)
    working.toolParameters = new Map([...live.toolParameters].map(([key, entry]) => [key, { ...entry }]))
    working.manageableIdMap = new Map(live.manageableIdMap)
    if (live.overflowBoundEffects)
        working.overflowBoundEffects = { ...live.overflowBoundEffects, transaction: live.overflowBoundEffects.transaction
            ? { ...live.overflowBoundEffects.transaction } : live.overflowBoundEffects.transaction }
    working.unrenderableBlocksWarned = new Set(live.unrenderableBlocksWarned)
    working.pendingUnrenderableBlockIds = [...live.pendingUnrenderableBlockIds]
    // The counting registries a valuation records into (cold-selection's read-model copies the same).
    working.countedProfileIds = new Set(live.countedProfileIds)
    working.countedProjectionBasisIds = new Set(live.countedProjectionBasisIds)
    working.requestContext = { ...live.requestContext }
    working.ordinaryRequestObservations = new Map(live.ordinaryRequestObservations)
    return working
}
function mergeInto(target: unknown, source: unknown): boolean {
    if (target instanceof Map && source instanceof Map) {
        target.clear()
        for (const [key, value] of source) target.set(key, value)
        return true
    }
    if (target instanceof Set && source instanceof Set) {
        target.clear()
        for (const value of source) target.add(value)
        return true
    }
    if (Array.isArray(target) && Array.isArray(source)) {
        target.splice(0, target.length, ...source)
        return true
    }
    if (target && source && typeof target === "object" && typeof source === "object") {
        for (const key of Object.keys(target)) if (!(key in source)) delete (target as Record<string, unknown>)[key]
        Object.assign(target, source)
        return true
    }
    return false
}
/** Replaced fields are assigned; copied containers are merged into the live ones, so any holder
 * keeps their identity. Runs synchronously after admission, with no await before it. */
function publishPolicy(live: Policy, working: Policy) {
    for (const key of Reflect.ownKeys(working)) {
        const next = (working as unknown as Record<PropertyKey, unknown>)[key]
        const previous = (live as unknown as Record<PropertyKey, unknown>)[key]
        if (next === previous) continue
        if (DETACHED_CONTAINERS.has(key) && previous !== undefined && next !== undefined && mergeInto(previous, next)) continue
        if ("value" in Object.getOwnPropertyDescriptor(working, key)!)
            (live as unknown as Record<PropertyKey, unknown>)[key] = next
    }
}
/** Test-only witness that a detached attempt wrote nothing live. Accessors are not invoked. */
function liveFingerprint(root: unknown): unknown {
    const seen = new Map<object, number>()
    const walk = (value: unknown): unknown => {
        if (typeof value === "function") return "[fn]"
        if (typeof value === "bigint") return `${value}n`
        if (value === null || typeof value !== "object") return value
        if (seen.has(value)) return `[ref ${seen.get(value)}]`
        seen.set(value, seen.size)
        if (value instanceof Map) return ["Map", [...value].map(([key, item]) => [walk(key), walk(item)])]
        if (value instanceof Set) return ["Set", [...value].map(walk)]
        if (Array.isArray(value)) return value.map(walk)
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)!
            out[key] = "value" in descriptor ? walk(descriptor.value) : "[accessor]"
        }
        return out
    }
    return walk(root)
}
/** The first path at which two fingerprints differ, for the test guard's message. */
function firstDifference(a: unknown, b: unknown, path = ""): string | undefined {
    if (JSON.stringify(a) === JSON.stringify(b)) return undefined
    if (a && b && typeof a === "object" && typeof b === "object") {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`)
            if (found) return found
        }
    }
    return path || "(root)"
}
function stagedBlockIds(policy: Policy): ReadonlySet<number> | undefined {
    if (!policy.stagedOps.length) return undefined
    const ids = new Set<number>()
    for (const op of policy.stagedOps) {
        if ("blocks" in op && Array.isArray(op.blocks)) for (const block of op.blocks) ids.add(block.blockId)
        if ("consumedBlockIds" in op && Array.isArray(op.consumedBlockIds)) for (const id of op.consumedBlockIds) ids.add(id)
    }
    return ids
}
const MISSED = Symbol("icm-row-index-miss")
/** observeBlockHighWater's own predicate: whether reading this view would raise the high-water. */
const raisesHighWater = (state: { readonly blockLabelHighWater: number }, view: Pick<CoreView, "records">) =>
    view.records.some((record) => {
        const meta = record.meta as { blockId?: unknown } | undefined
        return !!meta && typeof meta === "object" && typeof meta.blockId === "number" &&
            Number.isSafeInteger(meta.blockId) && meta.blockId > state.blockLabelHighWater
    })

/** One fresh pair of raw reads per action. No cross-request cache of history or eligibility.
 *
 * Cost fix S2: with `rows` (the session's stored-row index, `row-index.ts`), the read first runs as
 * one detached ATTEMPT that fetches only the bodies its policy can read. Nothing live is written
 * across an await; after the last await, admission, the computation on a detached working state,
 * the miss-ledger check and the publication run in one synchronous section. A miss, or an
 * `IcmV2UnloadedBody`, discards the attempt (there is nothing to restore) and the read runs again
 * on today's full read, which also serves every decline. */
export async function readPolicyView(
    core: RecordCore,
    sessionID: Session.ID,
    slot: RecordsSession,
    config: PluginConfig,
    logger: Logger,
    boundary?: IcmV2Boundary,
    current?: () => boolean,
    operation?: IcmV2Application,
    pricing = false,
    /** D3: a row capture or management tool reads past a SUSPENDED own application, as v1 staged and
     * transformed under a tombstoned lane; any writer still refuses until settle. */
    admitSuspended = false,
    rows?: RowSource,
): Promise<PolicyRead> {
    if (rows?.available(sessionID)) {
        const ledger = createMissLedger()
        let read: PolicyRead | typeof MISSED | undefined
        try {
            read = await readOnce(core, sessionID, slot, config, logger, boundary, current, operation, pricing, admitSuspended, { rows, ledger })
        } catch (error) {
            if (!attemptMissed(ledger, error)) throw error
            read = MISSED
            logger.debug("ICM row index attempt discarded", { attempt: "discarded", cause: String(error),
                misses: ledger.misses.slice(0, 4) })
        }
        if (read !== MISSED && read) return read
        if (read === MISSED) {
            const first = ledger.misses[0]
            rows.disable(sessionID, first ? `${first.rowID} ${first.field}` : "IcmV2UnloadedBody")
        }
    }
    return (await readOnce(core, sessionID, slot, config, logger, boundary, current, operation, pricing, admitSuspended)) as PolicyRead
}

async function readOnce(
    core: RecordCore,
    sessionID: Session.ID,
    slot: RecordsSession,
    config: PluginConfig,
    logger: Logger,
    boundary: IcmV2Boundary | undefined,
    current: (() => boolean) | undefined,
    operation: IcmV2Application | undefined,
    pricing: boolean,
    admitSuspended: boolean,
    index?: { readonly rows: RowSource; readonly ledger: MissLedger },
): Promise<PolicyRead | typeof MISSED | undefined> {
    const policy = slot.policy
    const ready = () => {
        if (operation) operation.check()
        else assertIcmReady(core, sessionID, slot, admitSuspended)
        if (slot.policy !== policy)
            throw new IcmV2ReadinessDeclined("ICM policy read authorization is no longer current; retry the action")
    }
    ready()
    if (!policy) throw new Error("ICM policy state must be initialized by the session owner")
    const refuse = captureHandoverRefusal(core, sessionID)
    const started = performance.now()
    let bodies: readonly StoredRow[]
    let unscoped: CoreView
    let selectedBoundary: IcmV2Boundary
    if (index) {
        const hydrated = await index.rows.hydrate({
            sessionID,
            view: async (selected) => (await core.view(sessionID, { presented: false, boundary: selected, bodies: true })) as unknown as View,
            select: (newest) => selectPolicyBoundary(slot.boundary, newest?.model as IcmV2Boundary | undefined, boundary),
            demand: { prepared: slot.preparedPopulation?.intervals, stagedBlockIds: stagedBlockIds(policy) },
            check: () => {
                ready()
                if (current && !current()) throw new Error("ICM policy preparation was superseded")
            },
        })
        if (!hydrated) return undefined
        bodies = hydrated.rows
        unscoped = hydrated.view as unknown as CoreView
        selectedBoundary = hydrated.boundary
    } else {
        const raw = await core.bodies(sessionID, undefined, { presented: false })
        bodies = raw as unknown as readonly StoredRow[]
        selectedBoundary = selectPolicyBoundary(slot.boundary,
            bodies.findLast((row) => row.type === "assistant")?.model as IcmV2Boundary | undefined, boundary)
        unscoped = await core.view(sessionID, {
            presented: false,
            boundary: selectedBoundary,
            bodies: true,
        })
    }
    const newestAssistant = bodies.findLast((row) => row.type === "assistant")
    const handover = handoverBoundaryOf(unscoped, bodies)
    rejectHandedOver(unscoped, handover, refuse)
    const view = scopeToHandover(unscoped, handover)
    if (!view.population) throw new Error("ICM Core view omitted its named population")
    // Keep inherited, memory-only normalization until the child's first write.
    // Thereafter use the stored value from this CAS read, not stale entry memory.
    const stored = unscoped.state ? decodeIcmV2State(unscoped.state) : null
    if (!operation && !pricing && stored && pendingIcmV2Normalizations(view, stored).length)
        throw new CorePreInstallRefusal("ICM normalization must settle before publishing a policy view")
    const ownerState =
        slot.ownerState.writerSessionID !== sessionID
            ? (
                  await loadIcmV2State(
                      core,
                      sessionID,
                      selectedBoundary === "latest"
                           ? unscoped
                          : await core.view(sessionID, { presented: false, boundary: "latest" }),
                  )
              ).state
            : stored?.writerSessionID === sessionID
              ? stored
              // S2/R3: a copy when the high-water below would raise it, so the live owner state is never
              // written across the runtime load's await; the copy is installed only at publication.
              : raisesHighWater(slot.ownerState, unscoped) ? { ...slot.ownerState } : slot.ownerState
    ready()
    observeBlockHighWater(ownerState, unscoped)
    const mapped = mapRows(sessionID, scopeHandoverBodies(unscoped, bodies, handover), view.rows,
        ownerState.importedCompanions.filter((seq) => handover === null || seq >= handover),
        { seal: false, ledger: index?.ledger })
    const model =
        typeof selectedBoundary === "object" ? selectedBoundary : (newestAssistant?.model as any)
    for (const message of mapped.messages) {
        if (message.host && model)
            message.host.request = {
                agent: policy.agentName ?? String(newestAssistant?.agent ?? ""),
                model,
            }
        if (message.info.role === "user" && model)
            Object.assign(message.info, {
                agent: policy.agentName ?? "build",
                model: { providerID: model.providerID, modelID: model.id },
            })
    }
    // Annotated; from here on this read's raw rows are shared evidence (test-only freeze).
    sealRawRows(mapped.messages)
    const projectedRecords = policyRecords(view, await loadContextRuntime())
    const forkRegions = forkRegionCensus(view, slot.forkRegionLaunches, mapped)
    // R-83's rejected retirement is still an enrolled, Core-visible foreign product.
    // Exclude only the proved orphan from ICM ownership, never from presentation.
    const readable = forkRegions.orphaned.size ? {
        ...view, records: view.records.filter((entry) => !forkRegions.orphaned.has(entry.id)),
    } : view
    // The runtime load (or the reads above it) may have yielded to a warm
    // writer. Do not install an older graph/K-8 or lower its observation revision.
    // A fresh action retries; transport-floor callers retain their withholding path.
    if ((slot.latestViewRevision ?? -1) > view.revision)
        throw new CorePreInstallRefusal(
            "ICM policy read was overtaken by a newer context change; retry the action",
        )
    if (current && !current()) throw new Error("ICM policy preparation was superseded")
    // From here to the return there is no await: admission, computation, the ledger check and the
    // publication form one synchronous section (S2/R3).
    let history: DecodedRecordHistory, policyGraph: RecordGraph
    try {
        history = readRecordHistory(readable, mapped, ownerState.blockLabelHighWater,
            projectedRecords.filter((entry) => !forkRegions.orphaned.has(entry.id)))
        policyGraph = readPolicyRecordGraph(
            readable,
            mapped,
            ownerState.blockLabelHighWater,
            projectedRecords.filter((entry) => !forkRegions.orphaned.has(entry.id)),
        )
    } catch (error) {
        if (error instanceof CoreRecordReadRefusal && !(index && attemptMissed(index.ledger, error))) {
            const key = `${sessionID}\0${error.recordID}`
            if (!reportedReadRefusals.has(key)) {
                reportedReadRefusals.add(key)
                logger.warn(
                    "ICM record read refused; management is unavailable and presentation is unchanged",
                    {
                        record: error.recordID,
                        kind: error.recordKind,
                        cause: error.detail,
                    },
                )
            }
        }
        throw error
    }
    const classifications = classifyAsyncCallbacks(mapped.messages)
    const withholding = selectWithholdingHeads(policyGraph.withholding)
    const withheldCalls = new Set<string>(),
        withheldRegions = new Set<string>()
    for (const entry of withholding) {
        if (entry.masked || entry.record?.kind !== "replace") continue
        const record = entry.record
        if (record.field === "tool.output") withheldCalls.add(record.target.callID)
        else if (record.field === "text") {
            const shell = mapped.shells.get(record.target.messageID)
            if (shell) withheldCalls.add(shell.callID)
            const callback = classifications.get(record.target.messageID)
            if (callback?.kind === "classified")
                withheldRegions.add(
                    asyncRegionKey({
                        kind: "async-task-return-region",
                        parentMessageId: record.target.messageID,
                        partId: callback.witness.partId,
                        region: callback.value.regionTag,
                    }),
                )
        }
    }
    if (current && !current()) throw new Error("ICM policy preparation was superseded")
    ready()
    // Admitted. An indexed attempt computes on a detached working state and a local record of the
    // slot fields; the full read keeps today's in-place writes.
    const live = policy
    const before = index && rawFreezeActive() ? liveFingerprint({ policy: live, slot }) : undefined
    const target = index ? detachPolicy(live) : live
    const writes: SlotWrites = {}
    applyPolicyHistory(target, ownerState, slot.ownerState)
    writes.ownerState = ownerState
    // Durable reconstruction must not reuse a label allocated by a warm writer
    // but not yet saved in K-8. Keep the live high-water when replacing the graph.
    policyGraph.graph.nextCompressBlockId = Math.max(
        policyGraph.graph.nextCompressBlockId,
        target.outputAuthority.nextCompressBlockId,
    )
    target.outputAuthority = policyGraph.graph
    target.manage.regionRevisions = policyGraph.regions
    target.manage.regionEvidence = policyGraph.evidence
    target.overflowWithheldCallIds = withheldCalls
    target.overflowWithheldRegionKeys = withheldRegions
    const seqs = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    target.icmPopulation = {
        boundary: view.population.boundary,
        skipped: new Set(view.population.skipped),
        seqByMessageId: seqs,
    }
    writes.forkRegionLaunches = forkRegions.launches
    writes.latestViewRevision = view.revision
    writes.population = view.population
    if (boundary !== undefined) writes.boundary = boundary
    writes.shellResultSpans = new Map(
        [...mapped.shells].map(([id, span]) => [id as SessionMessage.ID, span]),
    )
    target.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    for (const row of view.rows)
        if (row.ordinal !== undefined) {
            const ref = formatMessageRef(row.ordinal)
            target.messageRefs.byRawId.set(row.id, ref)
            target.messageRefs.byRef.set(ref, row.id)
            target.messageRefs.nextRef = Math.max(target.messageRefs.nextRef, row.ordinal + 1)
        }
    const snapshot = deriveCurrentCompressionSnapshot(target, mapped.messages)
    const prepared = slot.preparedPopulation
    const clockPopulation = prepared?.population ?? view.population
    const max = prepared ? Math.max(-1, ...prepared.intervals.map((interval) => interval.hi)) : -1
    const omitted = prepared
        ? new Set(
              view.rows
                  .filter(
                      (row) =>
                          row.seq <= max &&
                          !prepared.intervals.some(
                              (interval) => row.seq >= interval.lo && row.seq <= interval.hi,
                          ),
                  )
                  .map((row) => row.id),
          )
        : snapshot.view.omittedMessageIds
    const chronology = stepChronology(
        {
            ...target,
            icmPopulation: {
                boundary: clockPopulation.boundary,
                skipped: new Set(clockPopulation.skipped),
                seqByMessageId: seqs,
            },
        },
        mapped.messages,
        omitted,
        { includeToolParts: true },
    )
    target.currentStep = prepared
        ? (chronology.stepAtMessage.get(prepared.assistantMessageID) ?? chronology.total)
        : chronology.total
    const active = buildManagementActiveView(
        target,
        mapped.messages,
        snapshot.raw.orderedToolCallIds,
        undefined,
        snapshot,
    )
    syncToolCache(
        target,
        config,
        logger,
        mapped.messages,
        snapshot.view.omittedMessageIds,
        active,
        chronology,
    )
    buildToolIdList(target, mapped.messages, logger, snapshot.view.omittedMessageIds)
    if (target.contextAwareness.managementPhaseActive)
        growManageableIdMap(target, config, logger, mapped.messages, active)
    // S1: no whole-session clone. Only stripping copies, and only what it changes.
    const messages = cleanSources(mapped.messages, view.template !== null)
    const renderConfig = {
        ...config,
        tools: {
            ...config.tools,
            settings: { ...config.tools.settings, appliedCallPlaceholders: false },
        },
    }
    applyManagement(target, logger, renderConfig, messages, {
        preManagementClassifications: classifications,
    })
    // Q-AF omits As logically, never the physical checkpoint frame. Restore only its
    // empty body, at the frozen Core placement (R-68/R-73), not a second v1 marker.
    const emptySummaries = mapped.messages.filter(
        (message) =>
            isSummaryCompaction(message) &&
            snapshot.view.omittedMessageIds.has(message.info.id) &&
            !isNativelyCompacted(target, message),
    )
    placeCoreCarriers(messages, view, snapshot.view.activeBlocks, policyGraph.carriers, emptySummaries)
    const extra = [
        ...policyGraph.appliedInputs,
        ...withholding,
        ...view.records.filter(
            (entry) => !entry.retired && !entry.masked &&
                ((entry.meta as any)?.kind === "region" || forkRegions.orphaned.has(entry.id)),
        ),
    ].sort((a, b) => a.createdSeq - b.createdSeq)
    applyFrozen(extra, messages)
    const droppedParents = new Set(
        projectedRecords
            .filter((entry) => !entry.masked && entry.kind === "dropItem")
            .flatMap((entry) =>
                entry.record?.kind === "dropItem" ? [entry.record.target.messageID as string] : [],
            ),
    )
    const presented = messages.filter(
        (message) =>
            !isNativelyCompacted(target, message) &&
            !(
                view.template?.emit !== true &&
                droppedParents.has(message.info.id) &&
                message.parts.every(
                    (part) => part.type === "step-start" || part.type === "step-finish",
                )
            ),
    )
    const basis: PolicyBasis = {
        revision: view.revision,
        handoverBoundary: handover,
        boundary: selectedBoundary,
        view,
        mapped,
        history,
        policyGraph,
    }
    writes.queueBasis = target.stagedOps.length ? basis : null
    if (index) {
        if (before !== undefined) {
            const changed = firstDifference(before, liveFingerprint({ policy: live, slot }))
            if (changed) throw new Error(`ICM row index attempt wrote live policy state before publication (test guard): ${changed}`)
        }
        // The ledger check: an attempt that read any unloaded leaf publishes nothing.
        if (index.ledger.misses.length) return MISSED
        publishPolicy(live, target)
    }
    for (const seq of mapped.skippedCompanions)
        logger.warn("ICM imported companion skipped; its current row shape does not prove a pair", {
            seq,
        })
    for (const rowID of mapped.unparsedShells)
        logger.warn("ICM user shell result stays message-scale; its body span is not exact", {
            rowID,
        })
    writes.lastPolicyReadMs = performance.now() - started
    Object.assign(slot, writes)
    const ledger = index?.ledger
    return {
        basis,
        rawMessages: mapped.messages,
        messages: presented,
        active,
        snapshot,
        chronology,
        classifications,
        indexed: !!index,
        lateMiss: () => !!ledger?.misses.length,
    }
}

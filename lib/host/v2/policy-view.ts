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
import { mapRows, sealRawRows, type StoredRow } from "./evidence"
import {
    readRecordHistory,
    readPolicyRecordGraph,
    policyRecords,
    selectWithholdingHeads,
    type DecodedRecordHistory,
    type RecordGraph,
} from "./records/read"
import type { CoreView, RecordCore, CoreRecordView } from "./records/types"
import type { IcmV2SessionState, IcmV2Boundary, IcmV2PreparedPopulation } from "./session-state"
import type { ShellResultSpan } from "./shell-rows"
import { CorePreInstallRefusal, CoreRecordReadRefusal } from "./records/errors"
import { loadContextRuntime } from "./capability"
import { applyPolicyHistory } from "./lifecycle"
import { isSummaryCompaction } from "./source"
import { assertIcmReady, IcmV2ReadinessDeclined, type IcmV2Application } from "./state-commit"
import { forkRegionCensus } from "./fork-regions"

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

/** One fresh pair of raw reads per action. No cross-request cache of history or eligibility. */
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
) {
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
    const raw = await core.bodies(sessionID, undefined, { presented: false })
    const bodies = raw as unknown as readonly StoredRow[]
    const newestAssistant = bodies.findLast((row) => row.type === "assistant")
    const selectedBoundary = selectPolicyBoundary(slot.boundary,
        newestAssistant?.model as IcmV2Boundary | undefined, boundary)
    const unscoped = await core.view(sessionID, {
        presented: false,
        boundary: selectedBoundary,
        bodies: true,
    })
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
              : slot.ownerState
    ready()
    observeBlockHighWater(ownerState, unscoped)
    const mapped = mapRows(sessionID, scopeHandoverBodies(unscoped, bodies, handover), view.rows,
        ownerState.importedCompanions.filter((seq) => handover === null || seq >= handover), { seal: false })
    for (const seq of mapped.skippedCompanions)
        logger.warn("ICM imported companion skipped; its current row shape does not prove a pair", {
            seq,
        })
    for (const rowID of mapped.unparsedShells)
        logger.warn("ICM user shell result stays message-scale; its body span is not exact", {
            rowID,
        })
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
        if (error instanceof CoreRecordReadRefusal) {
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
    applyPolicyHistory(policy, ownerState, slot.ownerState)
    slot.ownerState = ownerState
    slot.forkRegionLaunches = forkRegions.launches
    // Durable reconstruction must not reuse a label allocated by a warm writer
    // but not yet saved in K-8. Keep the live high-water when replacing the graph.
    policyGraph.graph.nextCompressBlockId = Math.max(
        policyGraph.graph.nextCompressBlockId,
        policy.outputAuthority.nextCompressBlockId,
    )
    policy.outputAuthority = policyGraph.graph
    policy.manage.regionRevisions = policyGraph.regions
    policy.manage.regionEvidence = policyGraph.evidence
    policy.overflowWithheldCallIds = withheldCalls
    policy.overflowWithheldRegionKeys = withheldRegions
    const seqs = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    policy.icmPopulation = {
        boundary: view.population.boundary,
        skipped: new Set(view.population.skipped),
        seqByMessageId: seqs,
    }
    slot.latestViewRevision = view.revision
    slot.population = view.population
    if (boundary !== undefined) slot.boundary = boundary
    slot.shellResultSpans = new Map(
        [...mapped.shells].map(([id, span]) => [id as SessionMessage.ID, span]),
    )
    policy.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    for (const row of view.rows)
        if (row.ordinal !== undefined) {
            const ref = formatMessageRef(row.ordinal)
            policy.messageRefs.byRawId.set(row.id, ref)
            policy.messageRefs.byRef.set(ref, row.id)
            policy.messageRefs.nextRef = Math.max(policy.messageRefs.nextRef, row.ordinal + 1)
        }
    const snapshot = deriveCurrentCompressionSnapshot(policy, mapped.messages)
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
            ...policy,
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
    policy.currentStep = prepared
        ? (chronology.stepAtMessage.get(prepared.assistantMessageID) ?? chronology.total)
        : chronology.total
    const active = buildManagementActiveView(
        policy,
        mapped.messages,
        snapshot.raw.orderedToolCallIds,
        undefined,
        snapshot,
    )
    syncToolCache(
        policy,
        config,
        logger,
        mapped.messages,
        snapshot.view.omittedMessageIds,
        active,
        chronology,
    )
    buildToolIdList(policy, mapped.messages, logger, snapshot.view.omittedMessageIds)
    if (policy.contextAwareness.managementPhaseActive)
        growManageableIdMap(policy, config, logger, mapped.messages, active)
    // S1: no whole-session clone. Only stripping copies, and only what it changes.
    const messages = cleanSources(mapped.messages, view.template !== null)
    const renderConfig = {
        ...config,
        tools: {
            ...config.tools,
            settings: { ...config.tools.settings, appliedCallPlaceholders: false },
        },
    }
    applyManagement(policy, logger, renderConfig, messages, {
        preManagementClassifications: classifications,
    })
    // Q-AF omits As logically, never the physical checkpoint frame. Restore only its
    // empty body, at the frozen Core placement (R-68/R-73), not a second v1 marker.
    const emptySummaries = mapped.messages.filter(
        (message) =>
            isSummaryCompaction(message) &&
            snapshot.view.omittedMessageIds.has(message.info.id) &&
            !isNativelyCompacted(policy, message),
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
            !isNativelyCompacted(policy, message) &&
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
    slot.queueBasis = policy.stagedOps.length ? basis : null
    slot.lastPolicyReadMs = performance.now() - started
    return {
        basis,
        rawMessages: mapped.messages,
        messages: presented,
        active,
        snapshot,
        chronology,
        classifications,
    }
}

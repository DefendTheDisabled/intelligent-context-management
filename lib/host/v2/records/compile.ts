import type { Session } from "@opencode/schema/session"
import { randomUUID } from "node:crypto"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { AsyncRegionJournal } from "../../../messages/async-task-return"
import { asyncRegionKey, classifyAsyncCallbacks } from "../../../messages/async-task-return"
import {
    buildRawMessageIndex,
    materializeActiveOutput,
    resolveTargetIdentity,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../messages/active-representation"
import { stableCanonicalJson, computeOrderedPartIdsFingerprint } from "../../../state/fingerprints"
import type { OutputAuthorityCandidateGraph } from "../../../state/output-authority-candidate-graph"
import { validateOutputAuthorityCandidateGraph } from "../../../state/output-authority-candidate-graph"
import type { AuthoredMutationKey, ToolRevision, WithParts } from "../../../state/types"
import type { PolicyBasis, RecordsSession } from "../policy-view"
import { decodeIcmV2State, type IcmV2State } from "../state"
import { settleIcmV2Normalization, IcmV2NormalizationRefused, encodeIcmV2StateForSession, beginIcmApplication, type IcmV2Application } from "../state-commit"
import { spliceShellBody } from "../shell-rows"
import { isSummaryCompaction } from "../source"
import type { CoreAuthor, CoreCommit, CoreRecord, CoreResult, CoreView, RecordCore } from "./types"
import { ICM_RECORD_META_VERSION, type IcmRecordMeta } from "./meta"
import { CorePreInstallRefusal } from "./errors"
import type { AppliedCallPlan } from "../applied-calls"
import { finalizeAppliedCallPlan, ordinaryRecordCalls } from "../applied-call-display"
import {
    prepareAppliedCallRestore,
    acceptedAppliedCallRestore,
    type AppliedCallRestore,
    type AppliedCallRestoredInput,
} from "../applied-call-restorations"

export interface FinishedGraph {
    readonly graph: OutputAuthorityCandidateGraph
    readonly regions: AsyncRegionJournal
    readonly state: IcmV2State
    readonly delta?: unknown
    readonly withholding?: import("../withholding").WithholdingPlan
    readonly purpose?: "withholding-recovery"
}
export interface CompiledRecords {
    readonly records: readonly CoreRecord[]
    readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly units: readonly { readonly carrier: string; readonly records: readonly string[] }[]
    readonly retire?: readonly string[]
}
const identity = (value: unknown): string => stableCanonicalJson(value)
const authorIdentity = (key: AuthoredMutationKey | undefined): string =>
    key ? identity([key.messageId, key.partId, key.callId]) : ""

/** CP-097 v0.14: only new exact-unit effects link to their same-batch carrier. */
function linkUnit(
    record: Exclude<CoreRecord, { recoverable: true }>,
    unit: string | undefined,
): CoreRecord {
    return unit &&
        (record.kind === "omit" || record.kind === "replace" || record.kind === "dropItem")
        ? { ...record, unit }
        : record
}

/** The newest durable row an operator commit binds to (R-40): any non-assistant row, or a
 * completed assistant. `/icm sweep` selects only at or before it; a running step stays out. */
export function operatorBoundSeq(
    basis: PolicyBasis,
    messagesById: ReturnType<typeof buildRawMessageIndex>["messagesById"] = buildRawMessageIndex(
        basis.mapped.messages,
    ).messagesById,
): number {
    return (
        basis.view.rows.findLast((entry) => {
            const message = messagesById.get(entry.id)
            return (
                entry.type !== "assistant" ||
                (message?.info.role === "assistant" && message.info.time.completed !== undefined)
            )
        })?.seq ?? -1
    )
}

/** R-4: a completed, v1-validated G′−G, never an interpretation of staged operations. */
export function compileRecordChange(
    basis: PolicyBasis,
    finished: FinishedGraph,
    author: CoreAuthor,
    appliedCalls?: AppliedCallPlan,
): CompiledRecords {
    const raw = buildRawMessageIndex(basis.mapped.messages)
    validateOutputAuthorityCandidateGraph(finished.graph, raw)
    const records: CoreRecord[] = [],
        supersede: { by: string; ids: string[] }[] = [],
        units: { carrier: string; records: string[] }[] = []
    let next = 0
    // A child's CAS revision is relational, not an ID namespace for copied records.
    const batchID = randomUUID()
    // Same-commit, same-anchor carriers sort by ID in Core. Keep decimal order past 9.
    const newID = () => `icm_${batchID}_${String(++next).padStart(16, "0")}`
    const bodyKeys = (record: CoreRecord): string[] => {
        if (record.kind !== "replace" && record.kind !== "dropItem") return []
        const target = "callID" in record.target ? record.target.callID : record.target.ordinal
        return (record.kind === "dropItem" ? ["tool.input", "tool.output"] : [record.field]).map(
            (field) => identity([record.target.messageID, target ?? null, field]),
        )
    }
    const currentBodies = new Map<string, Set<string>>()
    const unitOmits = new Map<string, string[]>(),
        unitMembers = new Map<string, string[]>()
    const withholdingRetire = new Set(finished.withholding?.retire)
    for (const entry of basis.view.records)
        if (!entry.retired && !entry.masked && entry.record && !withholdingRetire.has(entry.id)) {
            // CP-ctx-090 C5 rule 5: an ordinary record never supersedes an applied-call record. The applied-call plan
            // retires those of a call this change writes (`ordinaryRecordCalls`), so nothing depends on them.
            if ((entry.meta as { kind?: unknown } | undefined)?.kind === "applied-call") continue
            for (const key of bodyKeys(entry.record))
                currentBodies.set(key, (currentBodies.get(key) ?? new Set()).add(entry.id))
            if (entry.kind === "omit" && entry.unit)
                unitOmits.set(entry.unit, [...(unitOmits.get(entry.unit) ?? []), entry.id])
        }
    const seq = (messageID: string): number => {
        const row = basis.mapped.rowByID.get(messageID)
        if (!row) throw new Error(`ICM compiler row does not resolve: ${messageID}`)
        return row.seq
    }
    const authored = (key: AuthoredMutationKey | undefined) => {
        if (!key) return undefined
        const message = raw.messagesById.get(key.messageId)
        const part = message?.parts[key.partIndex]
        if (!part || part.type !== "tool" || part.id !== key.partId || part.callID !== key.callId)
            throw new Error("ICM compiler staging identity changed")
        return { seq: seq(key.messageId), callId: key.callId }
    }
    const bound =
        author.kind === "tool-call" ? seq(author.messageID) : operatorBoundSeq(basis, raw.messagesById)
    const maxTarget = author.kind === "tool-call" ? bound - 1 : bound
    const ownerUnits = new Map<string, string>()
    let hasNewLegacy = false
    const carrierIDs = new Map(basis.history.carriers)
    const physicalAnchors = new Map(
        basis.view.records.flatMap((entry) =>
            !entry.retired && entry.record?.kind === "carrier"
                ? [[entry.id, entry.record.anchor] as const]
                : [],
        ),
    )
    const endedBlocks = new Set(
        finished.graph.records.flatMap((wrapper) => {
            const record = wrapper.kind === "recorded-v6-exact-compress" ? wrapper.record : wrapper
            return "consumedBlocks" in record
                ? (record.consumedBlocks ?? []).map((edge) => edge.blockId)
                : []
        }),
    )
    const summaries = new Set(
        basis.mapped.messages.filter(isSummaryCompaction).map((m) => m.info.id),
    )
    const previousBlocks = new Set(
        basis.policyGraph.graph.records.map((record) =>
            record.kind === "recorded-v6-exact-compress"
                ? record.record.createdBlockId
                : record.createdBlockId,
        ),
    )
    const append = (record: Exclude<CoreRecord, { recoverable: true }>, unit?: string) => {
        if (author.kind === "tool-call")
            record = { ...record, meta: { ...(record.meta as object), executor: author.callID } }
        records.push(linkUnit(record, unit))
        const keys = bodyKeys(record),
            predecessors = [
                ...new Set(
                    keys.flatMap((key) => [...(currentBodies.get(key) ?? [])]),
                ),
            ]
        if (predecessors.length) supersede.push({ by: record.id, ids: predecessors })
        for (const key of keys) currentBodies.set(key, new Set([record.id]))
        if (unit) {
            unitMembers.get(unit)!.push(record.id)
            if (record.kind === "omit")
                unitOmits.set(unit, [...(unitOmits.get(unit) ?? []), record.id])
        }
    }
    for (const wrapper of finished.graph.records) {
        if (
            previousBlocks.has(
                wrapper.kind === "recorded-v6-exact-compress"
                    ? wrapper.record.createdBlockId
                    : wrapper.createdBlockId,
            )
        )
            continue
        if (wrapper.kind === "recorded-v6-exact-compress")
            throw new Error("ICM compiler cannot create a recorded-v6 wrapper")
        const record = wrapper
        const stage = "authoredKey" in record ? authored(record.authoredKey) : undefined
        const edgeIDs = (record.consumedBlocks ?? []).map((edge) => {
            const found = carrierIDs.get(edge.blockId)
            if (!found) throw new Error(`ICM compiler consumed block missing: b${edge.blockId}`)
            return found
        })
        if (record.kind === "block-removal") {
            // Core has one target per hideCarrier; one v1 block-removal may hide several.
            for (const [edgeOrder, carrier] of edgeIDs.entries())
                append({
                    id: newID(),
                    kind: "hideCarrier",
                    carrier,
                    meta: {
                        v: ICM_RECORD_META_VERSION,
                        kind: "block-removal",
                        blockId: record.createdBlockId,
                        authored: stage,
                        edgeOrder,
                    } satisfies IcmRecordMeta,
                })
            continue
        }
        const carrier = newID()
        carrierIDs.set(record.createdBlockId, carrier)
        const members = [carrier]
        units.push({ carrier, records: members })
        unitMembers.set(carrier, members)
        const meta: IcmRecordMeta = {
            v: ICM_RECORD_META_VERSION,
            kind: record.kind,
            blockId: record.createdBlockId,
            ...(stage ? { authored: stage } : {}),
        }
        let anchor = record.anchorMessageId as SessionMessage.ID
        if (record.kind === "exact-compress") {
            meta.direct = []
            const directSeqs = new Set(record.removableMessageIds.map(seq))
            let run: [number, number] | undefined
            // Seq is an event address: absent integers are not rows and do not split a run.
            // An existing unselected row does, including a folded companion or control row.
            for (const row of basis.view.rows) {
                if (!directSeqs.has(row.seq)) {
                    run = undefined
                    continue
                }
                if (run) run[1] = row.seq
                else {
                    run = [row.seq, row.seq]
                    meta.direct.push(run)
                }
            }
            const hiddenSummaries = record.omittedMessageIds.filter((id) => summaries.has(id))
            const selected = [
                ...record.selectedSourceMessageIds,
                ...record.outputEffects.map((effect) => effect.parentMessageId),
                record.anchorMessageId,
            ].map(seq)
            meta.range = {
                // Q-AF reuses this existing slot for its logical start, independently of placement.
                startSeq: hiddenSummaries.length
                    ? seq(record.anchorMessageId)
                    : Math.min(...selected),
                endSeq: Math.max(...selected),
            }
            meta.preserve = record.preserveEvidence.map((item) => ({
                callId: item.callId,
                parentSeq: seq(item.parentMessageId),
                reason: item.reason,
            }))
            meta.effects = record.outputEffects.map((effect) => ({
                callId: effect.callId,
                parentSeq: seq(effect.parentMessageId),
                disposition: effect.disposition,
                ...(effect.disposition === "surviving-revision"
                    ? { parentBases: effect.parentBases }
                    : {}),
            }))
            ownerUnits.set(authorIdentity(record.authoredKey), carrier)
            for (const id of hiddenSummaries) {
                if (seq(id) > maxTarget || id === basis.view.rows.at(-1)?.id)
                    throw new Error("ICM compiler summary hide reaches its author or newest row")
                append(
                    {
                        id: newID(),
                        kind: "replace",
                        field: "text",
                        target: { messageID: id as SessionMessage.ID },
                        value: "",
                        meta: {
                            v: ICM_RECORD_META_VERSION,
                            kind: "exact-compress",
                        } satisfies IcmRecordMeta,
                    },
                    carrier,
                )
            }
            if (hiddenSummaries.includes(record.anchorMessageId)) {
                // The summary target fence above excludes the newest row, so this row exists.
                const following = basis.view.rows.find(
                    (row) => row.seq > seq(record.anchorMessageId),
                )!
                // R-73: G′ is the already-projected policy view after the whole queue replay.
                // Include earlier same-batch carriers, excluding final consumption and hides.
                const collision = finished.graph.records.some((wrapper) => {
                    const other =
                        wrapper.kind === "recorded-v6-exact-compress" ? wrapper.record : wrapper
                    return (
                        !endedBlocks.has(other.createdBlockId) &&
                        physicalAnchors.get(carrierIDs.get(other.createdBlockId) ?? "") ===
                            following.id
                    )
                })
                // R-74. The raw Core view establishes presence at this compile-time observation.
                // Carrier anchors have no newest/keep-only veto: only settlement and author bounds.
                const admissible =
                    following.seq <= maxTarget && !basis.mapped.unsettled.has(following.id)
                if (!collision && admissible) anchor = following.id as SessionMessage.ID
            }
            const omitted = new Set(
                record.omittedMessageIds
                    .filter((id) => !summaries.has(id))
                    .flatMap((id) => [
                        id,
                        ...(basis.mapped.companions.has(id)
                            ? [basis.mapped.companions.get(id)!]
                            : []),
                    ]),
            )
            const all = [...omitted].map(seq)
            if (all.length) {
                const lo = Math.min(...all),
                    hi = Math.max(...all)
                if (hi > maxTarget) throw new Error("ICM compiler omit reaches its author")
                if (omitted.has(basis.view.rows.at(-1)!.id))
                    throw new Error("ICM compiler ordinary omit reaches newest row")
                const keep = basis.view.rows
                    .filter(
                        (row) =>
                            row.seq >= lo &&
                            row.seq <= hi &&
                            (row.keepOnly || !omitted.has(row.id)),
                    )
                    .map((row) => row.id as SessionMessage.ID)
                const omitID = newID()
                append(
                    {
                        id: omitID,
                        kind: "omit",
                        intervals: [{ lo, hi }],
                        keep,
                        meta: {
                            v: ICM_RECORD_META_VERSION,
                            kind: "exact-compress",
                        } satisfies IcmRecordMeta,
                    },
                    carrier,
                )
                const predecessors = [...new Set(edgeIDs.flatMap((id) => unitOmits.get(id) ?? []))]
                if (predecessors.length) supersede.push({ by: omitID, ids: predecessors })
            }
        } else hasNewLegacy = true
        append({
            id: carrier,
            kind: "carrier",
            anchor,
            text: record.storedSummary,
            meta,
        })
        physicalAnchors.set(carrier, anchor)
        if (edgeIDs.length) supersede.push({ by: carrier, ids: edgeIDs })
    }
    const previousFloor = new Set(basis.policyGraph.graph.legacyCompressedMessageIds)
    const floor = finished.graph.legacyCompressedMessageIds.filter((id) => !previousFloor.has(id))
    if (floor.length) {
        const omitted = new Set(
            floor.flatMap((id) => [
                id,
                ...(basis.mapped.companions.has(id) ? [basis.mapped.companions.get(id)!] : []),
            ]),
        )
        const seqs = [...omitted].map(seq),
            lo = Math.min(...seqs),
            hi = Math.max(...seqs)
        if (hi > maxTarget || omitted.has(basis.view.rows.at(-1)!.id))
            throw new Error("ICM compiler floor omit reaches its author or newest row")
        append({
            id: newID(),
            kind: "omit",
            intervals: [{ lo, hi }],
            keep: basis.view.rows
                .filter(
                    (row) =>
                        row.seq >= lo && row.seq <= hi && (row.keepOnly || !omitted.has(row.id)),
                )
                .map((row) => row.id as SessionMessage.ID),
            meta: { v: ICM_RECORD_META_VERSION, kind: "floor" },
        })
    }
    for (const [callId, stream] of Object.entries(finished.graph.outputs.revisions)) {
        const before = basis.policyGraph.graph.outputs.revisions[callId]?.revisions ?? []
        const known = new Set(before.map(identity))
        for (const revision of stream.revisions) {
            if (known.has(identity(revision))) continue
            if (revision.source === "migration-barrier")
                throw new Error("ICM compiler does not author migration barriers")
            const resolved = resolveTargetIdentity(raw, callId)
            if (resolved.kind !== "present" || resolved.target.kind !== "terminal")
                throw new Error(`ICM compiler target is not terminal: ${callId}`)
            const target = resolved.target,
                unit =
                    revision.source === "compress-induced"
                        ? ownerUnits.get(authorIdentity(revision.authoredKey))
                        : undefined
            if (
                revision.source === "compress-induced" &&
                !unit &&
                !(revision.commit.kind === "legacy-unanchored" && hasNewLegacy)
            )
                throw new Error("ICM compiler induced revision has no new owner")
            const meta: IcmRecordMeta = {
                v: ICM_RECORD_META_VERSION,
                kind: "tool",
                source: revision.source ?? "prune",
                form:
                    revision.representation.kind === "legacy-opaque"
                        ? `legacy-${revision.representation.form}`
                        : revision.representation.kind,
                ...(authored(revision.authoredKey)
                    ? { authored: authored(revision.authoredKey) }
                    : {}),
            }
            const snapshot = {
                raw,
                compressionView: {
                    omittedMessageIds: new Set<string>(),
                    compressedParentCallIds: new Set<string>(),
                    activeBlocks: new Map(),
                },
                withholdingView: {
                    withheldCallIds: new Set<string>(),
                    storageOnlyCallIds: new Set<string>(),
                },
                nativeCompactionView: { compactedCallIds: new Set<string>() },
            }
            const active = materializeActiveOutput({
                identity: resolved,
                journal: [revision],
                snapshot,
                fingerprintOrderedPartIds: computeOrderedPartIdsFingerprint,
            })
            const toolTarget = {
                messageID: target.parentMessageId as SessionMessage.ID,
                callID: callId,
            }
            if (active.kind === "journal-part-removed") {
                append({ id: newID(), kind: "dropItem", target: toolTarget, meta }, unit)
                continue
            }
            if (!("canonicalPart" in active))
                throw new Error("ICM compiler revision has no canonical part")
            const part = active.canonicalPart
            const shell = basis.mapped.shells.get(target.parentMessageId)
            if (shell) {
                if (part.state.status !== "completed")
                    throw new Error("ICM shell result is not completed")
                const source = shell.head + (target.rawPart.state as any).output + shell.tail
                append(
                    {
                        id: newID(),
                        kind: "replace",
                        target: { messageID: toolTarget.messageID },
                        field: "text",
                        value: spliceShellBody(
                            source,
                            shell.bodyStart,
                            shell.bodyEnd,
                            part.state.output,
                        ),
                        meta: {
                            ...meta,
                            origin: "shell-result",
                            bodyStart: shell.bodyStart,
                            bodyEnd: shell.bodyEnd,
                        },
                    },
                    unit,
                )
            } else if (
                active.kind === "journal-prune" &&
                active.representation.kind !== "ordinary-stub"
            ) {
                append(
                    {
                        id: newID(),
                        kind: "replace",
                        target: toolTarget,
                        field: "tool.input",
                        value: structuredClone(part.state.input),
                        meta,
                    },
                    unit,
                )
            } else {
                if (part.state.status !== "completed")
                    throw new Error("ICM output replacement is not completed")
                append(
                    {
                        id: newID(),
                        kind: "replace",
                        target: toolTarget,
                        field: "tool.output",
                        value: part.state.output,
                        meta,
                    },
                    unit,
                )
            }
        }
    }
    const classifications = classifyAsyncCallbacks(basis.mapped.messages)
    const pendingRegions = new Map(
        Object.entries(finished.regions).flatMap(([key, revisions]) => {
            const known = new Set(
                (basis.policyGraph.regions[key as keyof AsyncRegionJournal] ?? []).map(identity),
            )
            const added = revisions.filter((revision) => !known.has(identity(revision)))
            return added.length ? [[key, added] as const] : []
        }),
    )
    for (const message of basis.mapped.messages) {
        const classification = classifications.get(message.info.id)
        if (classification?.kind !== "classified") continue
        const part = message.parts[0]
        if (part.type !== "text") continue
        const region = classification.value.regionTag
        const key = asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId: message.info.id,
            partId: part.id,
            region,
        })
        for (const revision of pendingRegions.get(key) ?? []) {
            const product =
                revision.representation.kind === "prune"
                    ? REMOVED_TOOL_OUTPUT_REPLACEMENT
                    : revision.representation.text
            append({
                id: newID(),
                kind: "replace",
                target: { messageID: message.info.id as SessionMessage.ID },
                field: "text",
                value:
                    part.text.slice(0, classification.value.bodyStart) +
                    product +
                    part.text.slice(classification.value.bodyEnd),
                meta: {
                    v: ICM_RECORD_META_VERSION,
                    kind: "region",
                    authored: authored(revision.authoredKey),
                    source: revision.source,
                    form: revision.representation.kind,
                    region: { seq: seq(message.info.id), tag: region,
                        launchSeq: seq(raw.toolsByCallId.get(classification.value.sourceTaskCallId)!.parentMessageId) },
                    bodyStart: classification.value.bodyStart,
                    bodyEnd: classification.value.bodyEnd,
                } satisfies IcmRecordMeta,
            })
        }
        pendingRegions.delete(key)
    }
    if (pendingRegions.size)
        throw new Error(
            `ICM compiler region target does not classify: ${pendingRegions.keys().next().value}`,
        )
    // CP-ctx-090 C5 rule 8: a no-op when the caller planned with `takenOver`; otherwise it keeps the commit valid.
    if (appliedCalls)
        appliedCalls = finalizeAppliedCallPlan(appliedCalls, basis.view,
            ordinaryRecordCalls([...records, ...finished.withholding?.records ?? []]))
    if (appliedCalls) {
        records.push(...appliedCalls.records)
        supersede.push(
            ...appliedCalls.supersede.map((edge) => ({ by: edge.by, ids: [...edge.ids] })),
        )
    }
    records.push(...finished.withholding?.records ?? [])
    const retire = [...new Set([...appliedCalls?.retire ?? [], ...withholdingRetire])]
    return {
        records,
        supersede,
        units,
        ...(retire.length ? { retire } : {}),
    }
}

export async function commitFinishedGraph(...args: Parameters<typeof writeFinishedGraph>) {
    const [core, sessionID, slot, basis, finished, author, options] = args
    const operation = options.operation ?? beginIcmApplication(core, sessionID, slot)
    let settled = false
    try {
        const result = await writeFinishedGraph(core, sessionID, slot, basis, finished, author, { ...options, operation })
        settled = !result.result.ok || !result.result.normalized?.length || result.correctionRevision !== undefined
        return result
    } finally {
        if (!options.operation) {
            if (settled || !operation.dispatched) operation.finish()
            else { try { operation.suspend() } catch { operation.finish() } }
        }
    }
}

async function writeFinishedGraph(
    core: RecordCore,
    sessionID: Session.ID,
    slot: RecordsSession,
    basis: PolicyBasis,
    finished: FinishedGraph,
    author: CoreAuthor,
    options: {
        operation?: IcmV2Application
        /** Last evidence await, after AP restoration operands and before dispatch. */
        beforeCommit?: () => Promise<unknown>
        revalue: (view: CoreView, revision: number) => Promise<{ state: IcmV2State; delta: unknown; effects?: import("../../../state/types").AppliedEffectsRecord }>
        /** C-17: the plan already included in this application's whole-view price. */
        appliedCalls?: {
            plan: AppliedCallPlan
            accepted: (revision: number, restoration?: AppliedCallRestore) => void
        }
    },
): Promise<{
    result: CoreResult
    correction?: CoreResult
    correctionRevision?: number
    effects?: import("../../../state/types").AppliedEffectsRecord
    normalizationError?: unknown
    notificationError?: unknown
    restoration?: AppliedCallRestore
    compiled: CompiledRecords
}> {
    const operation = options.operation!
    let compiled: CompiledRecords
    let batch: CoreCommit
    let restoredInputs: readonly AppliedCallRestoredInput[]
    try {
        compiled = compileRecordChange(basis, finished, author, options.appliedCalls?.plan)
        batch = {
            base: basis.revision,
            author,
            records: compiled.records,
            supersede: compiled.supersede,
            ...(compiled.retire?.length ? { retire: compiled.retire } : {}),
            state: encodeIcmV2StateForSession(sessionID, finished.state),
            ...(finished.delta === undefined ? {} : { delta: finished.delta }),
        }
        restoredInputs = await prepareAppliedCallRestore(core, sessionID, basis.view, batch)
        if (finished.withholding?.rawRetire?.length && !options.beforeCommit)
            throw new Error("ICM raw-dependent withholding retirement lacks its publication fence")
    } catch (error) {
        throw new CorePreInstallRefusal(`ICM record compilation: ${String(error)}`)
    }
    operation.check()
    await options.beforeCommit?.()
    operation.check()
    operation.dispatched = true
    const result = await core.commit(sessionID, batch)
    operation.check()
    if (!result.ok) { operation.dispatched = false; return { result, compiled } } // Neither queue nor policy state is touched.
    slot.ownerState = decodeIcmV2State(batch.state)
    slot.latestViewRevision = result.revision
    slot.queueBasis = null
    const restoration = acceptedAppliedCallRestore(result.revision, restoredInputs, batch)
    const notify = () => {
        try { options.appliedCalls?.accepted(result.revision, restoration); return {} }
        catch (notificationError) { return { notificationError } }
    }
    const accepted = {
        result,
        compiled,
        ...(restoration ? { restoration } : {}),
    }
    if (!result.normalized?.length) return { ...accepted, ...notify() }
    try {
        const view = await core.view(sessionID, {
            presented: false,
            bodies: true,
            boundary: basis.boundary,
        })
        const settled = await settleIcmV2Normalization(core, sessionID, {
            view, revision: result.revision, author, operation, revalue: options.revalue,
        })
        operation.check()
        slot.ownerState = decodeIcmV2State(encodeIcmV2StateForSession(sessionID, settled.value.state))
        slot.latestViewRevision = settled.head
        return { ...accepted, correction: settled.receipt, correctionRevision: settled.revision,
            effects: settled.value.effects, ...notify() }
    } catch (normalizationError) {
        // The first commit has applied. A later failure cannot become a pre-install refusal.
        if (normalizationError instanceof IcmV2NormalizationRefused)
            return { ...accepted, correction: normalizationError.result }
        return { ...accepted, normalizationError }
    }
}

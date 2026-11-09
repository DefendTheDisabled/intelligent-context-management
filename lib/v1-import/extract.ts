// Author: Partner-Opus 2026-11-08T19:08-06:00
// Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00 - historical v6 exact records convert to the current exact form instead of refusing
/**
 * CP-ctx-074 §2.15 (M3d): the v1-domain half of the converter. Pure apart from the caller's
 * supplied bytes: it decodes a v1 sidecar with v1's own loader chain (never publishing a
 * historical upgrade back to disk), installs it with v1's restore rules, applies v1's compaction
 * check and region resume reconciliation, and keeps only what v1 itself would still present.
 * Everything v2-specific (rows, sequences, part identities, Core records) belongs to the importer.
 */
import type { Logger } from "../logger"
import { decodeSessionStateBytes } from "../state/persistence"
import { PersistedStateError } from "../state/migration"
import { createSessionState, restoreFromEnvelope } from "../state/state"
import { resetOnCompaction } from "../state/utils"
import { findLatestCompletedCompaction, findLastCompactionTimestamp } from "../state/compaction-timestamp"
import { createOrdinaryCounterRegistry } from "../accounting/registry"
import { LEGACY_BODY_COUNTER } from "../accounting/legacy-body-counter"
import type { OrdinaryCounterRegistry } from "../accounting/ordinary-body-counter"
import { buildRawMessageIndex, commitSurvives } from "../messages/active-representation"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { classifyAsyncCallbacks, reconcileRestoredRegionEvidence } from "../messages/async-task-return"
import { bindingMatchesMessage } from "../state/reading-provenance"
import {
    candidateCompressionProjection,
    validateOutputAuthorityCandidateGraph,
    type CandidateCompressionRecord,
    type OutputAuthorityCandidateGraph,
} from "../state/output-authority-candidate-graph"
import { computeCandidateRecordIntegrity } from "../state/fingerprints"
import { validateExactCompressCommitRecordCandidateTopology } from "../state/output-authority-candidate-validators"
import type {
    CommitBoundary,
    ExactCompressCommitRecordCandidate,
    SessionState,
    ToolRevision,
    WithParts,
} from "../state/types"
import { isV1IgnoredOnly, v1FilterCompacted, v1RawFromRows, type V1SessionRows } from "./raw"
import {
    V1_IMPORT_PACKET_SCHEMA,
    type V1CarriedState,
    type V1ImportPacket,
    type V1ImportResidual,
} from "./packet"

export interface V1ImportSource {
    readonly sessionID: string
    readonly rows: V1SessionRows
    /** The sidecar's exact bytes and the path they came from; null when none exists. */
    readonly sidecar: { readonly bytes: Uint8Array; readonly path: string } | null
    readonly icmVersion: string
}

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger
/** The sidecar format every ICM build in the supported window wrote (tests/fixtures/v1-import/CENSUS.md:
 *  d2d3d133, 54e39f4 and 92e6c4f all persist v7). An older file still converts, through v1's own
 *  loader, but best-effort and labelled so (CP-ctx-074 2.15). */
export const V1_IMPORT_WINDOW_SIDECAR_VERSION = 7

/** The production counter registry, so a modern epoch validates as v1's restore validates it. */
export const createV1ImportCounterRegistry = (logger: Logger = silent): Promise<OrdinaryCounterRegistry> =>
    createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger: logger as any })

export async function extractV1Session(
    source: V1ImportSource,
    options: { readonly logger?: Logger; readonly registry?: OrdinaryCounterRegistry } = {},
): Promise<V1ImportPacket> {
    const logger = options.logger ?? silent
    const full = v1RawFromRows(source.rows)
    if (full.some((message) => message.info.sessionID !== source.sessionID))
        throw new Error("v1 import rows belong to another session")
    // What v1's transform received, and so what v1 restored against and numbered on restart.
    const view = v1FilterCompacted(full)
    const residuals: V1ImportResidual[] = []
    const note = (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => {
        if (count > 0) residuals.push({ code, kind, count, detail })
    }
    // v1 numbers every message from msg0000 in this order on restart (message-ids.ts
    // assignMessageRefs over a fresh map). Receipts were numbered but never tagged.
    const labels = view.flatMap((message, ordinal) =>
        isV1IgnoredOnly(message) ? [] : [{ messageID: message.info.id, ordinal }],
    )
    note("receipt-labels", "by-design", view.length - labels.length,
        "receipt rows v1 numbered but never tagged keep no v2 label; their numbers stay unused")
    const latest = findLatestCompletedCompaction(view)
    const summary = latest && view.find((message) => message.info.id === latest.messageId)
    const compactionOf = (processed: boolean): V1ImportPacket["compaction"] =>
        latest && summary
            ? { userMessageID: (summary.info as any).parentID, summaryMessageID: latest.messageId, processed }
            : null
    const packet = (fields: Partial<V1ImportPacket>): V1ImportPacket => ({
        schema: V1_IMPORT_PACKET_SCHEMA,
        sessionID: source.sessionID,
        source: { icmVersion: source.icmVersion, sidecarVersion: null },
        labels,
        compaction: compactionOf(latest !== null),
        graph: null,
        regions: { revisions: {}, evidence: {} },
        state: null,
        residuals,
        refusal: null,
        ...fields,
    })
    if (!source.sidecar) return packet({})

    let envelope
    try {
        envelope = decodeSessionStateBytes(source.sidecar.bytes, view, source.sessionID, source.sidecar.path)
    } catch (error) {
        // v1 refused this load and ran no management while it stood. Importing labels alone would
        // make that refusal permanent: refuse, keeping the sidecar for its own recovery path.
        if (!(error instanceof PersistedStateError)) throw error
        return packet({
            refusal: { code: "sidecar-refused", detail: `v1's loader refuses this sidecar: ${error.detail ?? error.message}` },
        })
    }
    // Provenance is the version the file was WRITTEN in, not the v7 shape the loader normalizes it to.
    const written = JSON.parse(Buffer.from(source.sidecar.bytes).toString("utf8"))?.persistedVersion
    const sidecarVersion = Number.isInteger(written) ? (written as number) : 0
    note("best-effort-older-sidecar", "by-design", sidecarVersion < V1_IMPORT_WINDOW_SIDECAR_VERSION ? 1 : 0,
        `BEST EFFORT: this sidecar is v${sidecarVersion}, older than the supported window (v${V1_IMPORT_WINDOW_SIDECAR_VERSION}); ` +
        "v1's own loader upgraded it in memory, and only the recent window is promised and tested")
    const registry = options.registry ?? (await createV1ImportCounterRegistry(logger))
    const state = createSessionState(registry)
    state.sessionId = source.sessionID
    await restoreFromEnvelope(state, source.sessionID, logger, view, envelope)
    note("binding-not-current", "by-design",
        (envelope.session as any).acceptedReadingBinding && !state.acceptedReadingBinding ? 1 : 0,
        "the saved reading binding does not validate under this build's counters; v1 itself restarts its counter epoch here")
    // v1's checkSession: a completed compaction newer than the saved one resets, as on restart.
    const compactedAt = findLastCompactionTimestamp(view)
    if (compactedAt > state.lastCompaction) {
        state.lastCompaction = compactedAt
        resetOnCompaction(state, logger)
        note("compaction-reset", "by-design", 1,
            "the sidecar predates the latest completed native compaction; v1's restart reset applies")
    }
    const raw = buildRawMessageIndex(view)
    const survives = (commit: CommitBoundary) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint)

    // v1's resume reconciliation: a region whose callback no longer corroborates is dropped.
    const reconciled = reconcileRestoredRegionEvidence(
        state.manage.regionEvidence,
        state.manage.regionRevisions,
        classifyAsyncCallbacks(view),
    )
    note("regions-uncorroborated", "by-design", reconciled.dropped.length + reconciled.quarantined.length,
        "callback regions v1's resume reconciliation drops (callback gone, unfinalized or changed); they render raw")
    const regionRevisions: Record<string, unknown[]> = {}
    let deadRegionRevisions = 0
    for (const [key, list] of Object.entries(reconciled.revisions)) {
        const kept = list.filter((revision) => survives(revision.commit))
        deadRegionRevisions += list.length - kept.length
        if (kept.length) regionRevisions[key] = kept
    }
    const regionEvidence = Object.fromEntries(
        Object.entries(reconciled.evidence).filter(([key]) => regionRevisions[key]),
    )
    note("dead-region-revisions", "by-design", deadRegionRevisions,
        "region revisions whose authoring call was undone; v1 no longer presents them")

    const filtered = survivingGraph(state.outputAuthority, view, raw, survives, note)
    if ("refusal" in filtered)
        return packet({ source: { icmVersion: source.icmVersion, sidecarVersion },
            refusal: filtered.refusal })
    // The filtered graph must still be one v1 accepts, in v1's own domain, before it travels.
    try {
        validateOutputAuthorityCandidateGraph(filtered.graph, raw)
    } catch (error) {
        return packet({ source: { icmVersion: source.icmVersion, sidecarVersion },
            refusal: { code: "graph-not-certified", detail: `v1's validator refuses the surviving graph: ${String(error)}` } })
    }

    note("withholding-recomputed", "by-design",
        state.overflowWithheldCallIds.size + state.overflowWithheldRegionKeys.size,
        "overflow withholding is transport state; v2 recomputes it from the request, raw outputs stay in storage")
    note("baseline-recomputed", "by-design", state.contextAwareness.postManagementBaseline?.active ? 1 : 0,
        "v1's post-management sticky baseline is not carried; v2 counts the full view until its first in-enrollment reading (R-88)")
    note("inherited-reading-cutoff", "by-design",
        state.contextAwareness.inheritedReadingCutoff !== undefined ? 1 : 0,
        "subsumed by R-88: no imported reading is credited, so the first v2 projection counts the full view")
    return packet({
        source: { icmVersion: source.icmVersion, sidecarVersion },
        compaction: compactionOf(latest !== null && compactedAt <= state.lastCompaction),
        graph: filtered.graph,
        regions: { revisions: regionRevisions, evidence: regionEvidence },
        state: carriedState(state, view, note),
    })
}

function carriedState(state: SessionState, view: readonly WithParts[], note: Note): V1CarriedState {
    const record = state.initControlRecord
    // R-92 (2552): a binding travels only when it still identifies its v1 reading (the message,
    // its creation time, its last step-finish part, provider and model). Apply then translates a
    // PROVEN identity to the v2 row; it never turns a stale stamp into a matching one.
    const saved = state.acceptedReadingBinding
    const source = saved ? view.find((message) => message.info.id === saved.reading.messageId) : undefined
    const corroborated = saved !== null && source !== undefined && bindingMatchesMessage(saved, source)
    note("reading-binding-not-carried", "loss", saved && state.ordinaryCounterEpoch && !corroborated ? 1 : 0,
        "v1's saved reading binding does not match its reading message in v1's own history (a stale or " +
        "changed stamp); the session restarts its counter epoch and checkpoint accumulation instead of continuing them")
    return {
        activated: state.contextAwareness.activated === true,
        checkpointEpoch: state.checkpointEpoch,
        managementCycleCount: state.contextAwareness.managementCycleCount ?? 0,
        capacityManagementOccurred: state.capacityManagementOccurred,
        resetCount: state.resetCount,
        initManagementUsedThisEpoch: state.initManagementUsedThisEpoch,
        resetNoticeShown: state.resetNoticeShown,
        stats: {
            manageTokenCounter: state.stats.manageTokenCounter,
            totalManageTokens: state.stats.totalManageTokens,
            ...(state.stats.counterEpoch ? { counterEpoch: state.stats.counterEpoch } : {}),
            ...(state.stats.epochTotals ? { epochTotals: structuredClone(state.stats.epochTotals) } : {}),
        },
        initControl: record
            ? {
                  messageID: record.invoker.messageId,
                  callID: record.invoker.callId,
                  epoch: record.checkpointEpoch,
                  used: record.preCommandInitManagementUsedThisEpoch,
              }
            : null,
        accumulationAnchor: state.accumulationAnchor ?? null,
        readingBinding:
            state.acceptedReadingBinding && state.ordinaryCounterEpoch && corroborated
                ? { epoch: state.ordinaryCounterEpoch, binding: structuredClone(state.acceptedReadingBinding) as any }
                : null,
    }
}

type Note = (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => void

/** v1's graph minus what v1 no longer presents: records and revisions whose authoring commit is
 *  undone, the pre-cutover prefix of migrated streams, revisions on natively cleared outputs
 *  and floor rows outside this history. A live consumer of a dropped block is not something
 *  v1 can hold, so it refuses rather than guessing a lineage. */
function survivingGraph(
    graph: OutputAuthorityCandidateGraph,
    view: readonly WithParts[],
    raw: ReturnType<typeof buildRawMessageIndex>,
    survives: (commit: CommitBoundary) => boolean,
    note: Note,
): { graph: OutputAuthorityCandidateGraph } | { refusal: { code: string; detail: string } } {
    const blockOf = (record: OutputAuthorityCandidateGraph["records"][number]) =>
        record.kind === "recorded-v6-exact-compress" ? record.record.createdBlockId : record.createdBlockId
    const records = graph.records.filter((record) =>
        survives(record.kind === "recorded-v6-exact-compress" ? (record.record.commit as CommitBoundary) : record.commit),
    )
    note("dead-records", "by-design", graph.records.length - records.length,
        "compress records whose authoring call was undone; v1 no longer presents them")
    // A surviving v6 exact record travels in the current exact form (currentFormOfV6Record).
    let converted = 0, configuredEvidence = 0, inducedOutputs = 0
    for (const [index, record] of records.entries()) {
        if (record.kind !== "recorded-v6-exact-compress") continue
        const result = currentFormOfV6Record(record, raw)
        if ("refusal" in result) return result
        records[index] = result.record
        converted++
        configuredEvidence += result.configuredEvidence
        inducedOutputs += result.inducedOutputs
    }
    note("historical-v6-converted", "by-design", converted,
        "historical v6 exact compress records travel in the current exact form with the same D, O, retained set, block, " +
        "summary and consumed blocks; v1 presents them by that message topology")
    note("v6-induced-outputs", "by-design", inducedOutputs,
        "outputs a v6 record pruned in a retained parent; v1 renders them from the migration-barrier revision, which " +
        "travels as an unanchored revision, so the converted record does not own them (as v1's barrier does not)")
    note("v6-configured-protection-evidence", "by-design", configuredEvidence,
        "v6 preserve evidence with reason configured-protection; the current record form has no such reason, so the " +
        "entry is not carried. Its parent stays retained and its output raw, exactly as v1 shows it")
    const kept = new Set(records.map(blockOf))
    for (const record of records)
        for (const edge of "consumedBlocks" in record ? record.consumedBlocks ?? [] : [])
            if (!kept.has(edge.blockId))
                return {
                    refusal: {
                        code: "lineage-broken",
                        detail: `block b${blockOf(record)} consumes b${edge.blockId}, whose authoring call was undone`,
                    },
                }
    const compacted = new Set<string>()
    for (const message of view)
        for (const part of message.parts as any[])
            if (part.type === "tool" && part.state?.time?.compacted !== undefined) compacted.add(part.callID)
    const revisions: OutputAuthorityCandidateGraph["outputs"]["revisions"] = {}
    let prefix = 0, dead = 0, cleared = 0, absent = 0
    for (const [callId, stream] of Object.entries(graph.outputs.revisions)) {
        if (!raw.toolsByCallId.has(callId)) {
            absent += stream.revisions.length
            continue
        }
        prefix += stream.renderFrom
        const out: ToolRevision[] = []
        for (const revision of stream.revisions.slice(stream.renderFrom)) {
            if (!survives(revision.commit)) {
                dead++
                continue
            }
            if (revision.source === "migration-barrier") {
                // The barrier's own representation is what v1 presents from the cutover; raw is raw. It keeps its
                // own boundary: v1's migration anchors a barrier at `legacy-message` when one coarse origin proves
                // it (output-authority-migration-candidate.ts:481-500) and stops presenting it once that row is
                // gone, so a revert or fork past the author restores the output; unanchored stays unanchored.
                if (revision.representation.kind === "raw-baseline") prefix++
                else out.push({ representation: revision.representation, commit: revision.commit })
                continue
            }
            // v1 renders a natively cleared output as cleared whatever its representation. A
            // compress-induced revision belongs to its record and travels with it.
            if (compacted.has(callId) && revision.source !== "compress-induced") {
                cleared++
                continue
            }
            out.push(revision)
        }
        if (out.length) revisions[callId] = { revisions: out, renderFrom: 0 }
    }
    note("pre-cutover-revisions", "by-design", prefix, "migrated revisions below v1's render floor; v1 never presents them")
    note("dead-revisions", "by-design", dead, "output revisions whose authoring call was undone")
    note("cleared-output-revisions", "by-design", cleared, "revisions on outputs OpenCode cleared natively; v1 shows the cleared marker")
    note("absent-target-revisions", "by-design", absent, "revisions whose tool call is outside the restored history")
    const floor = graph.legacyCompressedMessageIds.filter((id) => raw.messagesById.has(id))
    note("floor-outside-history", "by-design", graph.legacyCompressedMessageIds.length - floor.length,
        "legacy floor rows outside the restored history")
    note("quarantined-baselines", "by-design", graph.outputs.unresolvedLegacyOutputBaselines.length,
        "unresolved legacy output baselines; v1 quarantines them and never presents them")
    const { historicalOutputPrefix: _prefix, ...rest } = graph
    return {
        graph: {
            ...structuredClone(rest),
            records: structuredClone(records),
            outputs: {
                outputRepresentationAuthority: graph.outputs.outputRepresentationAuthority,
                revisions: structuredClone(revisions),
                unresolvedLegacyOutputBaselines: [],
            },
            legacyCompressedMessageIds: floor,
        },
    }
}

/**
 * A historical v6 exact record (CP-ctx-054: kept in its frozen v6 form inside a v7 graph) in the
 * current exact form, so the importer can compile it like any exact record.
 *
 * What v1 presents from such a record is its message topology only: `compression-projection.ts`
 * decodes the wrapper to the inner record and replay reads selected/removable/omitted/retained,
 * the block, anchor, summary and consumed edges; nothing reads `inducedOutputIds`. Those fields
 * travel unchanged, and D is the record's own `removableMessageIds`, never derived from O
 * (2605 item 7, R-78). The two v6-only fields are re-encoded:
 *  - `inducedOutputIds` → `outputEffects: []`. A v6 induced output lies in a RETAINED parent and
 *    its induced revision sits below the migration floor; v1 renders it from the barrier
 *    revision, which the extractor carries as an unanchored revision. A surviving-revision effect
 *    would need an exact compress-induced revision (the graph's bijection) and would make undo
 *    restore what v1 keeps pruned; a subsumed effect would assert a claim the v6 record never made
 *    and no presenter reads.
 *  - `preserveEvidence`: "authored-preserve" entries travel; "configured-protection" entries (a
 *    reason the current form retired, DD-1B) do not. Their parent stays in `retainedMessageIds`,
 *    so it is never omitted, and its held output has no revision, so it stays raw, as in v1.
 * The inner record is taken through the decode v1's own presenter uses (the message-scale
 * projection, which re-verifies the frozen v6 grammar and digest; the codec itself stays closed to
 * new importers). A record that fails it, or whose current form fails v1's current exact-record
 * validator, is refused rather than guessed at.
 */
export function currentFormOfV6Record(
    wrapper: Extract<CandidateCompressionRecord, { kind: "recorded-v6-exact-compress" }>,
    raw: ReturnType<typeof buildRawMessageIndex>,
):
    | { record: ExactCompressCommitRecordCandidate; configuredEvidence: number; inducedOutputs: number }
    | { refusal: { code: string; detail: string } } {
    let record
    try {
        const [inner] = candidateCompressionProjection([wrapper])
        if (inner?.kind !== "exact-compress") throw new Error("the v6 projection is not an exact record")
        record = inner
    } catch (error) {
        // The codec's own error class (output-authority-historical-v6.ts HistoricalV6RecordError).
        if (!(error instanceof Error) || error.name !== "HistoricalV6RecordError") throw error
        return {
            refusal: {
                code: "historical-v6-record",
                detail: `a historical v6 compress record does not verify under its frozen v6 grammar and digest (${error.message}); it cannot be shown equal to what v1 presents`,
            },
        }
    }
    const {
        inducedOutputIds,
        preserveEvidence,
        recordIntegrityFingerprint: _digest,
        ...topology
    } = record
    const authored = preserveEvidence.filter((entry) => entry.reason === "authored-preserve")
    const current: ExactCompressCommitRecordCandidate = {
        ...topology,
        commit: topology.commit as CommitBoundary,
        outputEffects: [],
        preserveEvidence: authored.map((entry) => ({ ...entry, reason: "authored-preserve" as const })),
        recordIntegrityFingerprint: "",
    }
    current.recordIntegrityFingerprint = computeCandidateRecordIntegrity(current)
    try {
        validateExactCompressCommitRecordCandidateTopology(current, raw, "historical")
    } catch (error) {
        return {
            refusal: {
                code: "historical-v6-record",
                detail: `historical v6 block b${record.createdBlockId} does not validate in the current exact form: ${String(error)}`,
            },
        }
    }
    return {
        record: current,
        configuredEvidence: preserveEvidence.length - authored.length,
        inducedOutputs: inducedOutputIds.length,
    }
}

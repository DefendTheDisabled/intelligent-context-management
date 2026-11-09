// Author: Partner-Opus 2026-11-08T19:08-06:00
// Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00 - a frozen v6 record in a packet refuses as not produced by this extractor
/**
 * CP-ctx-074 §2.15 (M3d): the v2 half of the v1 converter. It turns one v1 import packet into
 * Core records, frozen v1 labels and ICM's K-8 owner state, and commits them through Core's
 * import API atomically with enrollment (CP-ocp-097 v0.30 R1–R3). Always dry-run first;
 * `apply` commits only after Core accepts the same batch as a dry run.
 *
 * The record vocabulary is the ordinary compiler's (`compileRecordChange`), never a second
 * emitter: the packet's v1 graph is rebound to the v2 rows the host importer wrote, certified by
 * v1's own validator, compiled over an empty basis, then regrouped by each record's historical
 * v1 author. Exact D travels as the compiler's `direct` runs from v1's removableMessageIds; it is
 * never inferred from omission (2605 item 7, R-78/R-80).
 */
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import { normalizeDisabledAgentNames } from "../../enrollment"
import { icmOwnsSession } from "./owner"
import type { OrdinaryCounterRegistry } from "../../accounting/ordinary-body-counter"
import { createSessionState } from "../../state/state"
import { bindingMatchesMessage, restoreAcceptedReadingBinding } from "../../state/reading-provenance"
import {
    candidateRecordIntegrityHasher,
    computeOrderedPartIdsFingerprint,
    computeOriginMigrationFingerprint,
} from "../../state/fingerprints"
import { recomputeRecordIntegrity, validateRegionGraphShape } from "../../state/migration"
import {
    validateOutputAuthorityCandidateGraph,
    type OutputAuthorityCandidateGraph,
} from "../../state/output-authority-candidate-graph"
import { buildRawMessageIndex } from "../../messages/active-representation"
import type { AuthoredMutationKey, CommitBoundary, ToolRevision, WithParts } from "../../state/types"
import {
    asyncRegionKey,
    classifyAsyncCallbacks,
    type AsyncRegionJournal,
    type AsyncRegionRevision,
    type AsyncRegionTargetEvidence,
} from "../../messages/async-task-return"
import { mapRows, type StoredRow } from "./evidence"
import { compileRecordChange } from "./records/compile"
import type { CoreRecord, CoreView } from "./records/types"
import type { IcmRecordMeta } from "./records/meta"
import { createIcmV2State, decodeIcmV2State, type IcmV2State } from "./state"
import { encodeIcmV2StateForSession } from "./state-commit"
import { icmLabelTemplate, labelTemplateHash } from "./labels"
import type { ContextDomain } from "./owner-contract"
import type { PolicyBasis } from "./policy-view"
import type { RecordGraph } from "./records/read"
import { parseV1ImportPacket, type V1ImportPacket, type V1ImportResidual } from "../../v1-import/packet"

export interface IcmImportFacts {
    /** The session's agent and parent, as Core's `owns` sees them (`ctx.session.get`). */
    readonly agent: string | undefined
    readonly parentID: string | undefined
}
export interface IcmImportInput {
    readonly core: Pick<ContextDomain, "view" | "bodies" | "commit">
    readonly sessionID: Session.ID
    readonly packet: unknown
    readonly config: PluginConfig
    readonly facts: IcmImportFacts
    readonly registry: OrdinaryCounterRegistry
    readonly apply: boolean
}
export interface IcmImportSummary {
    readonly records: number
    readonly groups: number
    readonly blocks: number
    readonly toolRevisions: number
    readonly regions: number
    readonly floorRows: number
    readonly labels: number
    readonly companions: number
    readonly readingBinding: boolean
}
export type IcmImportReport =
    | { readonly status: "refused"; readonly code: string; readonly detail: string; readonly residuals: readonly V1ImportResidual[] }
    | {
          readonly status: "dry-run" | "applied"
          readonly summary: IcmImportSummary
          readonly residuals: readonly V1ImportResidual[]
          readonly revision?: number
          readonly normalized: number
      }

class ImportRefusal extends Error {
    constructor(readonly code: string, readonly detail: string) {
        super(detail)
    }
}
const refuse = (code: string, detail: string): never => {
    throw new ImportRefusal(code, detail)
}

/** A7 delta F2/F3: admit the packet's ORIGINAL v1 content with v1's own validators before any
 *  identity is rebound or proof replaced, so a record changed after extraction is refused rather
 *  than re-fingerprinted (rebindGraph mints new proofs from what it is given). The graph check is
 *  v1's certifier in its historical, raw-free form: every record's own integrity fingerprint,
 *  grammar, edges, output revisions and ownership. The extractor already ran its raw topology
 *  checks against the v1 rows, and the converted history is certified again on the v2 rows
 *  (compileRecordChange). The regions use v1's loader gate for the same journal. An input-boundary
 *  check only: it authenticates nothing against someone who recomputes every fingerprint. */
function admitSource(packet: V1ImportPacket): void {
    try {
        if (packet.graph !== null)
            validateOutputAuthorityCandidateGraph(packet.graph as OutputAuthorityCandidateGraph,
                buildRawMessageIndex([]), { rawMode: "historical" })
        validateRegionGraphShape(packet.regions.evidence, packet.regions.revisions)
    } catch (error) {
        refuse("packet-invalid",
            `the packet's v1 content does not validate as v1 extracted it (${String(error)}); it may have been changed ` +
            "or damaged since extraction. Extract it again")
    }
}

/** A7 delta F3: the converter's own transforms run before Core sees a batch; a fault in them is a
 *  named refusal with nothing written, never an untyped exception. Core reads and the commits stay
 *  outside: their failures do not prove that nothing was written. */
function transform<T>(what: string, run: () => T): T {
    try {
        return run()
    } catch (error) {
        if (error instanceof ImportRefusal) throw error
        return refuse("not-certified", `the converter cannot ${what}: ${String(error)}`)
    }
}

/** The owner predicate ICM registers (owner.ts `icmOwnsSession`), evaluated on the session's own facts;
 * `enabled: false` registers an owner that declines every session. */
export function icmWouldOwn(config: PluginConfig, facts: IcmImportFacts): boolean {
    if (!config.enabled) return false
    const disabled = normalizeDisabledAgentNames(config.contextAwareness.disabledAgents)
    return icmOwnsSession(disabled, facts.agent, facts.parentID)
}

export async function importV1Session(input: IcmImportInput): Promise<IcmImportReport> {
    let residuals: V1ImportResidual[] = []
    try {
        let packet: V1ImportPacket
        try {
            packet = parseV1ImportPacket(input.packet)
        } catch (error) {
            return refuse("packet-invalid", `the import packet does not parse: ${String(error)}`)
        }
        residuals = [...packet.residuals]
        if (packet.sessionID !== input.sessionID)
            refuse("session-mismatch", `the packet is for ${packet.sessionID}, not this session`)
        if (packet.refusal) refuse(packet.refusal.code, packet.refusal.detail)
        // 2605 item 2: a session ICM would decline is never imported.
        if (!icmWouldOwn(input.config, input.facts))
            refuse("declined", "ICM does not manage this session (disabled, or an excluded subagent); nothing is imported")
        admitSource(packet)
        return await convert(input, packet, residuals)
    } catch (error) {
        if (error instanceof ImportRefusal)
            return { status: "refused", code: error.code, detail: error.detail, residuals }
        throw error
    }
}

async function convert(
    input: IcmImportInput,
    packet: V1ImportPacket,
    residuals: V1ImportResidual[],
): Promise<IcmImportReport> {
    const { core, sessionID } = input
    const note = (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => {
        if (count > 0) residuals.push({ code, kind, count, detail })
    }
    const view = (await core.view(sessionID, { presented: false, bodies: true, boundary: "latest" })) as unknown as CoreView
    // R-43 (CP-ctx-074 2.15): import provenance with no surviving import commit is a session already
    // imported whose import commit is gone (an undo past the import anchor, a fork taken before it;
    // the list is not exhaustive). Imported records authored at earlier rows can outlive that commit.
    // Never import it again; this is checked first so its diagnostic names the real condition.
    let provenance: IcmV2State["importProvenance"]
    if (view.state !== undefined)
        try {
            provenance = decodeIcmV2State(view.state).importProvenance
        } catch {
            provenance = undefined
        }
    if (provenance && !view.commits.some((commit) => commit.authorKind === "import"))
        refuse("provenance-without-import",
            `this session records an earlier v1 import (${provenance.icmVersion}, sidecar v${provenance.sidecarVersion}) but ` +
            "no import commit survives, for example after an undo past the import or a fork taken before it. Importing " +
            "again could duplicate or contradict that history, so nothing is imported; resume this work in a fresh session instead")
    // 2605 item 3: before ICM's first write, never after; erasing or replaying is not a remedy. Owner
    // state without commits is an earlier write too (its commits undone).
    if (view.commits.length > 0 || view.records.some((entry) => !entry.retired) || view.state !== undefined)
        refuse("not-empty",
            "this session already holds context-management state, so v1 history cannot be imported into it. " +
            "Import runs before ICM's first write; resume this work in a fresh session instead")
    // Q-AT (M3e): the host importer writes each v1 receipt (an ignored-only user message) as a
    // user-only note. A note is never a model row: ICM's own policy view drops it with its body
    // (handover.ts scopeToHandover/scopeHandoverBodies), so the converter maps, certifies and
    // compiles over the same note-free rows a native preparation would.
    const notes = new Set(view.rows.filter((row) => row.userOnly === true).map((row) => String(row.id)))
    const rows = view.rows.filter((row) => !String(row.id).startsWith("ctx_") && row.userOnly !== true)
    if (!rows.length) refuse("no-rows", "the host import has not written this session's v1 rows")
    const bodies = ((await core.bodies(sessionID, undefined, { presented: false })) as unknown as StoredRow[])
        .filter((body) => !notes.has(String(body.id)))
    const companions = provenCompanions(rows, bodies, packet)
    // Imported rows are numbered only by the label map; a companion has no ordinal of its own.
    const metadata = rows.map(({ ordinal: _ordinal, ...row }) => row)
    const mapped = mapRows(sessionID, bodies, metadata, companions, { seal: false })
    const messages = new Map(mapped.messages.map((message) => [message.info.id, message]))
    // The host importer projects a completed native compaction as ONE row under the v1 user
    // message's ID; v1's summary assistant has no row of its own.
    const alias = new Map<string, string>()
    if (packet.compaction) alias.set(packet.compaction.summaryMessageID, packet.compaction.userMessageID)
    const idOf = (v1: string): string => {
        const id = alias.get(v1) ?? v1
        if (notes.has(id))
            refuse("receipt-anchor",
                `a v1 record is anchored at ${v1}, a receipt that imports as a user-only note; a note cannot hold ` +
                "a block or an output, so this session cannot be converted")
        if (!messages.has(id))
            refuse("row-absent", `v1 message ${v1} has no v2 row; the host import dropped it`)
        return id
    }
    const receipts = new Set<string>()
    const refs: ImportRefs = {
        idOf,
        // A selection or floor naming a receipt loses only that ID: a note is never model input.
        ids: (list) => unique(list.flatMap((v1) => {
            const id = alias.get(v1) ?? v1
            if (!notes.has(id)) return [idOf(v1)]
            receipts.add(id)
            return []
        })),
        // A commit boundary at a receipt binds where Core binds an author over the history before it:
        // the newest earlier non-note row that is not an unfinished assistant (R-40, operatorBoundSeq).
        at: (v1) => {
            const id = alias.get(v1) ?? v1
            if (!notes.has(id)) return idOf(v1)
            receipts.add(id)
            const seq = view.rows.find((row) => String(row.id) === id)!.seq
            const before = rows.findLast((row) => {
                if (row.seq >= seq) return false
                const message = messages.get(String(row.id))
                return row.type !== "assistant" || (message?.info.role === "assistant" && message.info.time.completed !== undefined)
            })
            if (!before) refuse("receipt-anchor", `a v1 commit boundary at receipt ${v1} has no earlier model row`)
            return String(before!.id)
        },
    }
    const rebind = rebinder(messages, refs, mapped.rowByID)

    const graph = packet.graph
        ? transform("rebind the v1 graph to the v2 rows", () => rebindGraph(packet.graph as OutputAuthorityCandidateGraph, rebind, refs))
        : emptyGraph(0)
    note("receipt-notes", "by-design", notes.size,
        "v1 receipts are user-only notes in v2: shown in chat with their original text, never model input, unnumbered")
    note("receipt-references", "by-design", receipts.size,
        "v1 records named these receipts inside a selection, floor or commit position; a note is never a record " +
        "target, so the names are dropped and a commit position moves to the newest earlier model row, where Core binds")
    const regions = transform("rebind the callback regions", () => rebindRegions(packet, mapped.messages, rebind, idOf, note))
    // A legacy floor member Core keeps shown (the compaction checkpoint a v1 summary maps to) cannot
    // be hidden by a carrier-less omit; a summary hide needs a unit-bearing form (2.15). Report it.
    const keepOnly = new Set(rows.filter((row) => row.keepOnly).map((row) => String(row.id)))
    note("floor-summary-shown", "loss", graph.legacyCompressedMessageIds.filter((id) => keepOnly.has(id)).length,
        "v1's legacy floor hides the native compaction summary; Core keeps that checkpoint row shown and a " +
        "carrier-less floor record cannot hide it, so after import the summary is shown again")
    const state = ownerState(packet, sessionID, mapped, messages, rows, companions, graph, input, note)
    // R-92 (2552): only a binding v1's own restore accepts, against this build's counter, travels;
    // its anchor travels with it or not at all, exactly as v1's restore gates it.
    if (state.readingBinding && !(await validatedBinding(state.readingBinding, sessionID, input.registry)))
        state.readingBinding = null
    // The translated identity must still describe its reading on the v2 row (provider, model, role, session).
    const reading = state.readingBinding && messages.get(state.readingBinding.binding.reading.messageId)
    if (state.readingBinding && !(reading && bindingMatchesMessage(state.readingBinding.binding as any, reading)))
        state.readingBinding = null
    if (packet.state?.readingBinding && !state.readingBinding)
        note("reading-binding-not-carried", "loss", 1,
            "v1's accepted reading binding does not validate against the v2 rows; the session restarts its " +
            "counter epoch and checkpoint accumulation instead of continuing them")
    state.accumulationAnchor = state.readingBinding ? packet.state?.accumulationAnchor ?? null : null
    const template = icmLabelTemplate(input.config)
    state.labelTemplateBase = view.revision
    state.labelTemplateHash = labelTemplateHash(template)

    const basis = {
        revision: view.revision,
        boundary: "latest",
        view: { ...view, rows: metadata, records: [], commits: [] },
        mapped,
        history: emptyHistory(),
        policyGraph: { ...emptyHistory(), graph: emptyGraph(0) },
    } as unknown as PolicyBasis
    let compiled
    try {
        compiled = compileRecordChange(basis, { graph, regions: regions.journal, state }, { kind: "operator" })
    } catch (error) {
        return refuse("not-certified", `v1's validator or the record compiler refuses the converted history: ${String(error)}`)
    }
    const grouped = transform("group the records by their v1 application",
        () => regroup(compiled.records, compiled.units, graph, regions.order, rows))
    const labelMap = transform("map the v1 labels", () => labelsFor(packet, rows, note))
    const batch = {
        base: view.revision,
        author: { kind: "import" as const, anchor: rows.at(-1)!.id as SessionMessage.ID },
        records: grouped.records,
        ...(compiled.supersede.length ? { supersede: compiled.supersede } : {}),
        state: encodeIcmV2StateForSession(sessionID, state),
        labels: template,
        groups: grouped.groups,
        labelMap,
    }
    const dry = await core.commit(sessionID, { ...batch, dryRun: true } as any)
    if (!dry.ok)
        refuse("core-rejected", `Core refuses the import: ${dry.rejected.map((item) =>
            [item.code, item.record, item.detail].filter(Boolean).join(" ")).join("; ")}`)
    const summary: IcmImportSummary = {
        records: grouped.records.length,
        groups: grouped.groups.length,
        blocks: graph.records.filter((record) => record.kind !== "block-removal").length,
        toolRevisions: Object.values(graph.outputs.revisions).reduce((sum, stream) => sum + stream.revisions.length, 0),
        regions: regions.order.length,
        floorRows: grouped.floorRows,
        labels: labelMap.length,
        companions: companions.length,
        readingBinding: state.readingBinding !== null,
    }
    if (!input.apply)
        return { status: "dry-run", summary, residuals, normalized: dry.ok ? dry.normalized?.length ?? 0 : 0 }
    const result = await core.commit(sessionID, batch as any)
    if (!result.ok)
        refuse("core-rejected", `Core refused the import after its dry run accepted it: ${result.rejected.map((item) =>
            [item.code, item.record, item.detail].filter(Boolean).join(" ")).join("; ")}`)
    return {
        status: "applied",
        summary,
        residuals,
        revision: result.ok ? result.revision : undefined,
        normalized: result.ok ? result.normalized?.length ?? 0 : 0,
    }
}

const emptyGraph = (high: number): OutputAuthorityCandidateGraph => ({
    records: [],
    outputs: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
    legacyCompressedMessageIds: [],
    nextCompressBlockId: high + 1,
})
const emptyHistory = (): Omit<RecordGraph, "graph"> & { graph: OutputAuthorityCandidateGraph } => ({
    graph: emptyGraph(0),
    regions: {},
    evidence: {},
    carriers: new Map(),
    appliedInputs: [],
    withholding: [],
})

/** A host-importer companion (`<userID>_<n>`, synthetic, same time, directly after its user
 *  row) is folded into its v1 message only when every one of those facts holds. */
function provenCompanions(rows: readonly CoreView["rows"][number][], bodies: readonly StoredRow[], packet: V1ImportPacket): number[] {
    const byID = new Map(bodies.map((body) => [body.id, body]))
    const labelled = new Set(packet.labels.map((label) => label.messageID))
    const seqs: number[] = []
    for (const [index, row] of rows.entries()) {
        const previous = rows[index - 1]
        if (!previous || row.type !== "synthetic" || previous.type !== "user" || row.seq !== previous.seq + 1) continue
        const match = /^(.+)_([1-9][0-9]*)$/.exec(String(row.id))
        if (!match || match[1] !== previous.id || labelled.has(row.id)) continue
        const own = byID.get(row.id), parent = byID.get(previous.id)
        if (!own || !parent || created(own) !== created(parent)) continue
        seqs.push(row.seq)
    }
    return seqs
}
const created = (body: StoredRow): number | undefined => {
    const value = body.time?.created as any
    return typeof value === "number" ? value : value?.epochMilliseconds
}

/** How a v1 message ID resolves on the note-free v2 rows: strictly, in a list, or as a commit position. */
interface ImportRefs {
    readonly idOf: (id: string) => string
    readonly ids: (list: readonly string[]) => string[]
    readonly at: (id: string) => string
}
interface Rebinder {
    readonly key: (key: AuthoredMutationKey) => AuthoredMutationKey
    readonly commit: (commit: CommitBoundary) => CommitBoundary
}
/** v1 part identities do not survive the host importer; message and call IDs do. Every
 *  part-level field is re-derived from the mapped v2 message, then v1's validator judges it. */
function rebinder(
    messages: ReadonlyMap<string, WithParts>,
    refs: ImportRefs,
    rowByID: ReadonlyMap<string, { readonly seq: number }>,
): Rebinder {
    const { idOf } = refs
    const tool = (messageId: string, callId: string) => {
        const id = idOf(messageId)
        const message = messages.get(id)!
        const partIndex = message.parts.findIndex((part: any) => part.type === "tool" && part.callID === callId)
        if (partIndex < 0) refuse("call-absent", `v1 call ${callId} is not in v2 message ${id}`)
        return { id, message, partIndex, part: message.parts[partIndex] }
    }
    return {
        key: (key) => {
            const found = tool(key.messageId, key.callId)
            return {
                messageOrdinal: rowByID.get(found.id)!.seq,
                messageCreatedAt: found.message.info.time.created,
                messageId: found.id,
                partIndex: found.partIndex,
                partId: found.part.id,
                callId: key.callId,
            }
        },
        commit: (commit) => {
            switch (commit.kind) {
                case "legacy-unanchored":
                    return commit
                case "legacy-message":
                    return { kind: "legacy-message", messageId: refs.at(commit.messageId) }
                case "tool-call": {
                    const found = tool(commit.messageId, commit.callId)
                    return { kind: "tool-call", messageId: found.id, partId: found.part.id, callId: commit.callId }
                }
                case "after-part":
                case "request-tail": {
                    const id = refs.at(commit.messageId)
                    const parts = messages.get(id)!.parts
                    if (!parts.length) return { kind: "legacy-message", messageId: id }
                    if (commit.kind === "after-part") return { kind: "after-part", messageId: id, partId: parts.at(-1)!.id }
                    return {
                        kind: "request-tail",
                        messageId: id,
                        messageCreatedAt: messages.get(id)!.info.time.created,
                        tailPartId: parts.at(-1)!.id,
                        tailPartIndex: parts.length - 1,
                        orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(parts.map((part) => part.id)),
                    }
                }
            }
        },
    }
}

const unique = (ids: readonly string[]) => [...new Set(ids)]

function rebindGraph(source: OutputAuthorityCandidateGraph, rebind: Rebinder, refs: ImportRefs): OutputAuthorityCandidateGraph {
    const { idOf } = refs
    const graph = structuredClone(source)
    const edges = (list: readonly any[] | undefined) =>
        (list ?? []).map((edge) => ({ ...edge, anchorMessageId: idOf(edge.anchorMessageId) }))
    graph.records = graph.records.map((record): any => {
        // The extractor converts every surviving v6 record to the current exact form in v1's own
        // domain (v1-import/extract.ts currentFormOfV6Record); a packet still carrying the frozen
        // wrapper was not produced by that extractor, and its exact selection is not proven here.
        if (record.kind === "recorded-v6-exact-compress")
            return refuse("historical-v6-record",
                "the packet carries a historical v6 compress record in its frozen form, which this build's extractor " +
                "converts before the packet is written; extract the session again with this build")
        if (record.kind === "legacy-compress") {
            const value: any = {
                ...record,
                anchorMessageId: idOf(record.anchorMessageId),
                ...(record.consumedBlocks ? { consumedBlocks: edges(record.consumedBlocks) } : {}),
                forkLineage: [],
            }
            // read.ts's legacy readback proof: Core carries no migration evidence.
            value.originProof = {
                kind: "legacy-migration",
                originMigrationFingerprint: computeOriginMigrationFingerprint({
                    legacyBlockId: value.createdBlockId,
                    anchorMessageId: value.anchorMessageId,
                    storedSummary: value.storedSummary,
                    legacyFloorEvidence: [],
                }),
            }
            value.recordIntegrityFingerprint = recomputeRecordIntegrity(value)
            return value
        }
        if (record.kind === "block-removal") {
            const value: any = {
                ...record,
                authoredKey: rebind.key(record.authoredKey),
                commit: rebind.commit(record.commit),
                consumedBlocks: edges(record.consumedBlocks),
                forkLineage: [],
                originProof: { kind: "bound-candidate", originBoundFingerprint: "core-record-readback" },
            }
            value.recordIntegrityFingerprint = recomputeRecordIntegrity(value)
            return value
        }
        const ids = refs.ids
        const exact: any = {
            ...record,
            authoredKey: rebind.key(record.authoredKey),
            commit: rebind.commit(record.commit),
            anchorMessageId: idOf(record.anchorMessageId),
            selectedSourceMessageIds: ids(record.selectedSourceMessageIds),
            removableMessageIds: ids(record.removableMessageIds),
            omittedMessageIds: ids(record.omittedMessageIds),
            retainedMessageIds: ids(record.retainedMessageIds),
            marginallyNewlyOmittedMessageIds: ids(record.marginallyNewlyOmittedMessageIds),
            consumedBlocks: edges(record.consumedBlocks),
            outputEffects: record.outputEffects.map((effect) => ({ ...effect, parentMessageId: idOf(effect.parentMessageId) })),
            preserveEvidence: record.preserveEvidence.map((item) => ({ ...item, parentMessageId: idOf(item.parentMessageId) })),
            forkLineage: [],
        }
        // read.ts's exact readback proof, from one serialization of the rebound record.
        const integrity = candidateRecordIntegrityHasher(exact)
        exact.originProof = { kind: "bound-candidate", originBoundFingerprint: integrity(exact.originProof) }
        exact.recordIntegrityFingerprint = integrity(exact.originProof)
        return exact
    })
    for (const stream of Object.values(graph.outputs.revisions))
        stream.revisions = stream.revisions.map((revision) => {
            const value = revision as ToolRevision
            return {
                ...value,
                commit: rebind.commit(value.commit),
                ...(value.authoredKey ? { authoredKey: rebind.key(value.authoredKey) } : {}),
            }
        })
    graph.legacyCompressedMessageIds = refs.ids(graph.legacyCompressedMessageIds)
    return graph
}

/** v1 keys a region by its callback part's v1 ID. A region travels only when its v2 callback
 *  still classifies with the same child, launch call and bytes (v1's own corroboration rule),
 *  and its launch row exists; otherwise it is a numbered loss, never re-paired here. */
function rebindRegions(
    packet: V1ImportPacket,
    messages: readonly WithParts[],
    rebind: Rebinder,
    idOf: (id: string) => string,
    note: (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => void,
): { journal: AsyncRegionJournal; order: AsyncRegionRevision[] } {
    const classifications = classifyAsyncCallbacks(messages)
    const toolCalls = new Set(messages.flatMap((message) =>
        message.parts.flatMap((part: any) => (part.type === "tool" ? [part.callID] : []))))
    const journal: AsyncRegionJournal = {}
    let lost = 0
    for (const [key, list] of Object.entries(packet.regions.revisions)) {
        const evidence = packet.regions.evidence[key] as AsyncRegionTargetEvidence | undefined
        const revisions = list as AsyncRegionRevision[]
        const id = evidence && idOf(evidence.target.parentMessageId)
        const message = id ? messages.find((item) => item.info.id === id) : undefined
        const outcome = id ? classifications.get(id) : undefined
        const part = message?.parts[0]
        if (
            !evidence || !message || !part || outcome?.kind !== "classified" ||
            outcome.value.regionTag !== evidence.target.region ||
            outcome.witness.partId !== part.id ||
            outcome.witness.childSessionId !== evidence.witness.childSessionId ||
            outcome.witness.sourceTaskCallId !== evidence.witness.sourceTaskCallId ||
            outcome.witness.canonicalTextSha256 !== evidence.witness.canonicalTextSha256 ||
            !toolCalls.has(outcome.witness.sourceTaskCallId)
        ) {
            lost += revisions.length
            continue
        }
        const v2Key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: id!, partId: part.id, region: evidence.target.region })
        journal[v2Key] = revisions.map((revision) => ({
            ...revision,
            commit: rebind.commit(revision.commit),
            authoredKey: rebind.key(revision.authoredKey),
        }))
    }
    note("regions-not-placeable", "loss", lost,
        "callback-region revisions whose v2 callback does not classify with v1's child, launch and bytes; " +
        "they would render raw in v2")
    // The compiler's own emission order (records/compile.ts): mapped message order, then revisions.
    const order: AsyncRegionRevision[] = []
    for (const message of messages) {
        const outcome = classifications.get(message.info.id)
        const part = message.parts[0]
        if (outcome?.kind !== "classified" || part?.type !== "text") continue
        const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: message.info.id, partId: part.id, region: outcome.value.regionTag })
        order.push(...(journal[key] ?? []))
    }
    return { journal, order }
}

function ownerState(
    packet: V1ImportPacket,
    sessionID: Session.ID,
    mapped: ReturnType<typeof mapRows>,
    messages: ReadonlyMap<string, WithParts>,
    rows: readonly CoreView["rows"][number][],
    companions: readonly number[],
    graph: OutputAuthorityCandidateGraph,
    input: IcmImportInput,
    note: (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => void,
): IcmV2State {
    const state = createIcmV2State()
    state.writerSessionID = sessionID
    state.importedCompanions = [...companions]
    state.importProvenance = {
        icmVersion: packet.source.icmVersion,
        sidecarVersion: packet.source.sidecarVersion ?? 0,
    }
    state.blockLabelHighWater = Math.max(0, graph.nextCompressBlockId - 1)
    const compactionRow = packet.compaction && rows.find((row) => row.id === packet.compaction!.userMessageID)
    state.compactionProcessedSeq = packet.compaction?.processed && compactionRow ? compactionRow.seq : null
    const carried = packet.state
    if (!carried) return state
    Object.assign(state, {
        activated: carried.activated,
        checkpointEpoch: carried.checkpointEpoch,
        managementCycleCount: carried.managementCycleCount,
        capacityManagementOccurred: carried.capacityManagementOccurred,
        resetCount: carried.resetCount,
        initManagementUsedThisEpoch: carried.initManagementUsedThisEpoch,
        resetNoticeShown: carried.resetNoticeShown,
        stats: structuredClone(carried.stats),
    })
    const record = carried.initControl
    const invoker = record && messages.get(record.messageID)
    const invokerRow = record && rows.find((row) => row.id === record.messageID)
    if (record && invoker && invokerRow && invoker.parts.some((part: any) => part.type === "tool" && part.callID === record.callID))
        state.initControlRecord = {
            source: "tool",
            messageID: record.messageID,
            seq: invokerRow.seq,
            callID: record.callID,
            epoch: record.epoch,
            used: record.used,
        }
    else if (record) {
        // v1's invoker-gone repair: the latch returns to its pre-command value.
        state.initManagementUsedThisEpoch = record.used
        note("init-invoker-absent", "by-design", 1, "the init-management invoker is not in v2 history; v1 returns the latch")
    }
    state.readingBinding = carried.readingBinding && translateBinding(carried.readingBinding, sessionID, messages)
    // R-92 (2552): only a binding v1's own restore accepts against this build's counter travels.
    return state
}

/** v1 identifies a reading by its message, creation time and last step-finish part. The v2
 *  mapped message keeps the first two and names its step-finish `${id}#step-finish`. */
function translateBinding(
    saved: NonNullable<NonNullable<V1ImportPacket["state"]>["readingBinding"]>,
    sessionID: string,
    messages: ReadonlyMap<string, WithParts>,
): IcmV2State["readingBinding"] {
    const binding = saved.binding as any
    const message = binding?.reading?.messageId && messages.get(binding.reading.messageId)
    if (!message) return null
    const finish = message.parts.findLast((part: any) => part.type === "step-finish")
    return {
        epoch: saved.epoch,
        binding: {
            ...structuredClone(binding),
            reading: {
                messageId: message.info.id,
                timeCreated: message.info.time.created,
                ...(finish ? { stepFinishPartId: finish.id } : {}),
            },
        },
    }
}

/** Validate the translated binding exactly as the first cold restore will (R-92); a binding
 *  that would not restore is not persisted as though it might. */
export async function validatedBinding(
    binding: IcmV2State["readingBinding"],
    sessionID: string,
    registry: OrdinaryCounterRegistry,
): Promise<boolean> {
    if (!binding) return false
    const probe = createSessionState(registry)
    probe.sessionId = sessionID
    return restoreAcceptedReadingBinding(probe, binding.binding as any, binding.epoch, sessionID)
}

/** Regroup the compiler's records by their v1 application (Core's import groups). */
function regroup(
    records: readonly CoreRecord[],
    units: readonly { readonly carrier: string; readonly records: readonly string[] }[],
    graph: OutputAuthorityCandidateGraph,
    regionOrder: readonly AsyncRegionRevision[],
    rows: readonly CoreView["rows"][number][],
): { records: CoreRecord[]; groups: { author: any; records: string[] }[]; floorRows: number } {
    const groups = new Map<string, { author: any; records: string[] }>()
    const groupFor = (commit: CommitBoundary, ownCarrier?: string) => {
        const author =
            commit.kind === "tool-call"
                ? { messageID: commit.messageId, callID: commit.callId }
                : commit.kind === "legacy-unanchored"
                  ? { legacy: "own-row" as const }
                  : { messageID: commit.messageId }
        // Core's legacy own-row group may hold one carrier anchor; give each legacy carrier its own.
        const key = JSON.stringify(author) + (ownCarrier && "legacy" in author ? `#${ownCarrier}` : "")
        let group = groups.get(key)
        if (!group) groups.set(key, (group = { author, records: [] }))
        return group
    }
    const blockCommit = new Map<number, CommitBoundary>()
    for (const record of graph.records)
        if (record.kind !== "recorded-v6-exact-compress") blockCommit.set(record.createdBlockId, record.commit)
    const tools = Object.values(graph.outputs.revisions).flatMap((stream) => stream.revisions as ToolRevision[])
    const unitOf = new Map(units.flatMap((unit) => unit.records.map((id) => [id, unit.carrier] as const)))
    const carrierGroup = new Map<string, { author: any; records: string[] }>()
    const out: CoreRecord[] = []
    let tool = 0, region = 0, floorRows = 0
    const seqToID = new Map(rows.map((row) => [row.seq, row.id as SessionMessage.ID]))
    for (const record of records) {
        const meta = record.meta as IcmRecordMeta
        if (record.kind === "carrier") {
            const group = groupFor(blockCommit.get(meta.blockId!)!, record.id)
            carrierGroup.set(record.id, group)
            group.records.push(record.id)
            out.push(record)
            continue
        }
        // Keep the place in the compiler's emission order for every tool and region record.
        const zipped = meta.kind === "tool" ? tools[tool++] : meta.kind === "region" ? regionOrder[region++] : undefined
        const unit = unitOf.get(record.id)
        if (unit && unit !== record.id) {
            // A unit shares its carrier's import group; members precede the carrier in emission.
            out.push(record)
            continue
        }
        if (meta.kind === "floor" && record.kind === "omit") {
            // Core's carrier-less legacy omission names one row; a kept row stays shown anyway.
            const keep = new Set(record.keep ?? [])
            for (const { lo, hi } of record.intervals)
                for (let seq = lo; seq <= hi; seq++) {
                    const id = seqToID.get(seq)
                    if (!id || keep.has(id)) continue
                    const single: CoreRecord = {
                        id: `${record.id}_${seq}`,
                        kind: "omit",
                        intervals: [{ lo: seq, hi: seq }],
                        meta: record.meta,
                    }
                    groupFor({ kind: "legacy-unanchored" }).records.push(single.id)
                    out.push(single)
                    floorRows++
                }
            continue
        }
        if (meta.kind === "block-removal") {
            groupFor(blockCommit.get(meta.blockId!)!).records.push(record.id)
        } else if (zipped) {
            groupFor(zipped.commit).records.push(record.id)
        } else throw new Error(`ICM import cannot group a ${meta.kind} record`)
        out.push(record)
    }
    if (tool !== tools.length || region !== regionOrder.length)
        throw new Error("ICM import regrouping lost its place in the compiler's emission order")
    for (const record of out) {
        const unit = unitOf.get(record.id)
        if (unit && unit !== record.id) carrierGroup.get(unit)!.records.push(record.id)
    }
    // A call-authored group keeps its exact execute call (as a native tool-call commit's records
    // do): one row may hold several executes, and readback must not collapse them (records/read.ts
    // boundaryAt). Unit members carry their carrier group's call.
    const executor = new Map<string, string>()
    for (const group of groups.values())
        if ("callID" in group.author) for (const id of group.records) executor.set(id, group.author.callID)
    const stamped = out.map((record) =>
        executor.has(record.id)
            ? ({ ...record, meta: { ...(record.meta as object), executor: executor.get(record.id)! } } as CoreRecord)
            : record,
    )
    return { records: stamped, groups: [...groups.values()], floorRows }
}

/** v1's restart numbering, kept on the rows that exist in v2; ordinals stay frozen inside the
 *  import cut and Core continues after their maximum. R-68: a v1 compaction pair is one v2 row,
 *  addressed by the SUMMARY's v1 number; the marker's number stays unused. */
function labelsFor(
    packet: V1ImportPacket,
    rows: readonly CoreView["rows"][number][],
    note: (code: string, kind: V1ImportResidual["kind"], count: number, detail: string) => void,
): { messageID: SessionMessage.ID; ordinal: number }[] {
    const present = new Set(rows.map((row) => String(row.id)))
    const pair = packet.compaction
    const summary = pair && packet.labels.find((label) => label.messageID === pair.summaryMessageID)
    const labels = summary && present.has(pair.userMessageID)
        ? packet.labels.flatMap((label) =>
              label.messageID === pair.userMessageID ? []
              : label.messageID === pair.summaryMessageID ? [{ messageID: pair.userMessageID, ordinal: label.ordinal }]
              : [label])
        : packet.labels
    note("compaction-marker-number-unused", "by-design", packet.labels.length - labels.length,
        "the native compaction's marker and summary are one v2 row addressed by the summary's v1 number; the marker's number stays unused")
    const kept = labels.filter((label) => present.has(label.messageID))
    note("labels-without-row", "by-design", labels.length - kept.length,
        "v1 labels whose message has no v2 row; their numbers stay unused")
    return kept.map((label) => ({ messageID: label.messageID as SessionMessage.ID, ordinal: label.ordinal }))
}

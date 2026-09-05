/** CP-ctx-054 H1: frozen v6 exact RECORD codec, not graph admission or installation.
 * No live importer. The inert H2 graph gate validates the graph and recorded partners.
 * The schema and digest below are version-owned: do not alias evolving current types or
 * computeCandidateRecordIntegrity/recomputeRecordIntegrity. Fork lineage names the inner
 * historical digest. Wrapping changes neither that digest nor the immutable origin proof.
 */
import { createHash } from "node:crypto"

export interface V6AuthoredKey {
    messageOrdinal: number
    messageCreatedAt: number
    messageId: string
    partIndex: number
    partId: string
    callId: string
}

export type V6ExactBoundary =
    | { kind: "tool-call"; messageId: string; partId: string; callId: string }
    | {
          kind: "request-tail"
          messageId: string
          messageCreatedAt: number
          tailPartId: string
          tailPartIndex: number
          orderedPartIdsFingerprint: string
      }

export interface V6ForkHop {
    sourceSessionId: string
    targetSessionId: string
    sourceRecordIntegrityFingerprint: string
    sourceForkBoundary: {
        lastCopiedMessageId: string
        lastCopiedPartId?: string
        mappingFingerprint: string
    }
}

export interface V6ExactCompressCommitRecord {
    kind: "exact-compress"
    authoredKey: V6AuthoredKey
    selectedSourceMessageIds: string[]
    removableMessageIds: string[]
    omittedMessageIds: string[]
    retainedMessageIds: string[]
    marginallyNewlyOmittedMessageIds: string[]
    inducedOutputIds: string[]
    createdBlockId: number
    anchorMessageId: string
    storedSummary: string
    consumedBlocks: Array<{
        blockId: number
        producerKind: "exact-compress" | "legacy-compress"
        anchorMessageId: string
        storedSummaryFingerprint: string
    }>
    preserveEvidence: Array<{
        callId: string
        parentMessageId: string
        reason: "configured-protection" | "authored-preserve"
    }>
    commit: V6ExactBoundary
    originProof: { kind: "bound-candidate"; originBoundFingerprint: string }
    forkLineage: V6ForkHop[]
    recordIntegrityFingerprint: string
}

export interface RecordedV6ExactCompress {
    kind: "recorded-v6-exact-compress"
    record: V6ExactCompressCommitRecord
}

export class HistoricalV6RecordError extends Error {
    constructor(reason: string) {
        // Do not expose quarantined CallIDs/addresses through decoder diagnostics.
        super(`Historical v6 compression record: ${reason}`)
        this.name = "HistoricalV6RecordError"
    }
}

function fail(reason: string): never {
    throw new HistoricalV6RecordError(reason)
}

/** JSON data only. Own enumerable data fields, no getters/prototypes/symbol escape hatch. */
function object(
    value: unknown,
    required: readonly string[],
    optional: readonly string[] = [],
): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("expected object")
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) fail("non-JSON object")
    const allowed = new Set([...required, ...optional])
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || !allowed.has(key)) fail("unexpected field")
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!
        if (!("value" in descriptor) || !descriptor.enumerable) fail("non-JSON field")
    }
    for (const key of required) if (!Object.hasOwn(value, key)) fail("missing field")
    return value as Record<string, unknown>
}

function text(value: unknown, empty = false): void {
    if (typeof value !== "string" || (!empty && value.length === 0)) fail("invalid string")
}

function integer(value: unknown, minimum = 0): void {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
        fail("invalid integer")
}

function finite(value: unknown): void {
    if (typeof value !== "number" || !Number.isFinite(value)) fail("invalid number")
}

/** Frozen old exact-induced row grammar. This proves a recorded shape, not ownership or
 * historical origin; the graph additionally requires a migration prefix/quarantine location. */
export function validateHistoricalV6InducedRevision(value: unknown): void {
    const row = object(value, ["representation", "commit", "authoredKey", "source"])
    if (row.source !== "compress-induced") fail("not a recorded induced revision")
    const representation = object(row.representation, ["kind"])
    if (representation.kind !== "prune") fail("recorded induced revision is not prune")
    validateFrozenAuthoredKey(row.authoredKey)
    validateFrozenExactBoundary(row.commit)
}

function validateFrozenAuthoredKey(value: unknown): void {
    const key = object(value, [
        "messageOrdinal",
        "messageCreatedAt",
        "messageId",
        "partIndex",
        "partId",
        "callId",
    ])
    integer(key.messageOrdinal)
    finite(key.messageCreatedAt)
    integer(key.partIndex)
    for (const field of ["messageId", "partId", "callId"]) text(key[field])
}

function validateFrozenExactBoundary(value: unknown): void {
    const boundary = object(
        value,
        ["kind"],
        [
            "messageId",
            "partId",
            "callId",
            "messageCreatedAt",
            "tailPartId",
            "tailPartIndex",
            "orderedPartIdsFingerprint",
        ],
    )
    if (boundary.kind === "tool-call") {
        object(boundary, ["kind", "messageId", "partId", "callId"])
        for (const field of ["messageId", "partId", "callId"]) text(boundary[field])
    } else if (boundary.kind === "request-tail") {
        object(boundary, [
            "kind",
            "messageId",
            "messageCreatedAt",
            "tailPartId",
            "tailPartIndex",
            "orderedPartIdsFingerprint",
        ])
        for (const field of ["messageId", "tailPartId", "orderedPartIdsFingerprint"])
            text(boundary[field])
        finite(boundary.messageCreatedAt)
        integer(boundary.tailPartIndex)
    } else fail("exact record has non-exact boundary")
}

function array(value: unknown, visit: (entry: unknown) => void): void {
    if (!Array.isArray(value)) fail("expected array")
    if (Reflect.ownKeys(value).length !== value.length + 1) fail("non-JSON array")
    for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i))
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
            fail("non-JSON array entry")
        visit(descriptor.value)
    }
}

const fields = [
    "kind",
    "authoredKey",
    "selectedSourceMessageIds",
    "removableMessageIds",
    "omittedMessageIds",
    "retainedMessageIds",
    "marginallyNewlyOmittedMessageIds",
    "inducedOutputIds",
    "createdBlockId",
    "anchorMessageId",
    "storedSummary",
    "consumedBlocks",
    "preserveEvidence",
    "commit",
    "originProof",
    "forkLineage",
    "recordIntegrityFingerprint",
] as const

/** Grammar only. Graph algebra, raw corroboration and pair ownership belong to H2. */
function grammar(value: unknown): asserts value is V6ExactCompressCommitRecord {
    const r = object(value, fields)
    if (r.kind !== "exact-compress") fail("not an old exact record")
    const key = object(r.authoredKey, [
        "messageOrdinal",
        "messageCreatedAt",
        "messageId",
        "partIndex",
        "partId",
        "callId",
    ])
    integer(key.messageOrdinal)
    finite(key.messageCreatedAt)
    integer(key.partIndex)
    for (const field of ["messageId", "partId", "callId"]) text(key[field])
    for (const field of [
        "selectedSourceMessageIds",
        "removableMessageIds",
        "omittedMessageIds",
        "retainedMessageIds",
        "marginallyNewlyOmittedMessageIds",
        "inducedOutputIds",
    ]) {
        array(r[field], (entry) => text(entry))
    }
    integer(r.createdBlockId, 1)
    text(r.anchorMessageId)
    text(r.storedSummary, true)
    text(r.recordIntegrityFingerprint, true) // resealing accepts a placeholder; decode compares it
    const proof = object(r.originProof, ["kind", "originBoundFingerprint"])
    if (proof.kind !== "bound-candidate") fail("exact record has no bound origin")
    text(proof.originBoundFingerprint)
    const boundary = object(
        r.commit,
        ["kind"],
        [
            "messageId",
            "partId",
            "callId",
            "messageCreatedAt",
            "tailPartId",
            "tailPartIndex",
            "orderedPartIdsFingerprint",
        ],
    )
    if (boundary.kind === "tool-call") {
        object(boundary, ["kind", "messageId", "partId", "callId"])
        for (const field of ["messageId", "partId", "callId"]) text(boundary[field])
    } else if (boundary.kind === "request-tail") {
        object(boundary, [
            "kind",
            "messageId",
            "messageCreatedAt",
            "tailPartId",
            "tailPartIndex",
            "orderedPartIdsFingerprint",
        ])
        for (const field of ["messageId", "tailPartId", "orderedPartIdsFingerprint"])
            text(boundary[field])
        finite(boundary.messageCreatedAt)
        integer(boundary.tailPartIndex)
    } else fail("exact record has non-exact boundary")
    array(r.consumedBlocks, (entry) => {
        const edge = object(entry, [
            "blockId",
            "producerKind",
            "anchorMessageId",
            "storedSummaryFingerprint",
        ])
        integer(edge.blockId, 1)
        if (edge.producerKind !== "exact-compress" && edge.producerKind !== "legacy-compress")
            fail("invalid consumed kind")
        text(edge.anchorMessageId)
        text(edge.storedSummaryFingerprint)
    })
    array(r.preserveEvidence, (entry) => {
        const evidence = object(entry, ["callId", "parentMessageId", "reason"])
        text(evidence.callId)
        text(evidence.parentMessageId)
        if (evidence.reason !== "authored-preserve" && evidence.reason !== "configured-protection")
            fail("invalid preserve reason")
    })
    array(r.forkLineage, (entry) => {
        const hop = object(entry, [
            "sourceSessionId",
            "targetSessionId",
            "sourceRecordIntegrityFingerprint",
            "sourceForkBoundary",
        ])
        for (const field of [
            "sourceSessionId",
            "targetSessionId",
            "sourceRecordIntegrityFingerprint",
        ])
            text(hop[field])
        const fork = object(
            hop.sourceForkBoundary,
            ["lastCopiedMessageId", "mappingFingerprint"],
            ["lastCopiedPartId"],
        )
        text(fork.lastCopiedMessageId)
        text(fork.mappingFingerprint)
        if (Object.hasOwn(fork, "lastCopiedPartId")) text(fork.lastCopiedPartId)
    })
}

/** Frozen JSON encoding over the closed, validated v6 grammar: sorted object keys, ordered
 * arrays, JSON scalar encoding, no omission/coercion. Do not route through a future codec. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>
        return `{${Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
            .join(",")}}`
    }
    return JSON.stringify(value) as string
}

/** Exact v6 formula pinned at 4f8ed7a, fingerprints.ts:201-203,348-354 and migration.ts:170-179.
 * Fork may reseal only an admitted historical payload after mapping/lineage validation.
 * This function validates grammar, not graph correctness or origin authenticity. */
export function computeHistoricalV6RecordIntegrity(value: V6ExactCompressCommitRecord): string {
    grammar(value)
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } =
        value
    void recordIntegrityFingerprint
    return createHash("sha256")
        .update(
            `icm-cp038-record-v1\0${canonical({
                originProof,
                currentTopology,
                currentCommit: commit,
                forkLineage,
            })}`,
            "utf8",
        )
        .digest("hex")
}

export interface DecodedHistoricalV6Record {
    historical: RecordedV6ExactCompress
    validation: "record-schema-and-digest-only"
    installable: false
}

/** Legacy migration entry; never accepts a new record or a wrapper as fallback. */
export function decodeHistoricalV6ExactRecord(value: unknown): DecodedHistoricalV6Record {
    grammar(value)
    if (computeHistoricalV6RecordIntegrity(value) !== value.recordIntegrityFingerprint)
        fail("integrity mismatch")
    return {
        historical: { kind: "recorded-v6-exact-compress", record: structuredClone(value) },
        validation: "record-schema-and-digest-only",
        installable: false,
    }
}

/** New-version record-level decode, still NOT a graph/load/install capability. */
export function decodeRecordedV6ExactWrapper(value: unknown): DecodedHistoricalV6Record {
    const wrapper = object(value, ["kind", "record"])
    if (wrapper.kind !== "recorded-v6-exact-compress") fail("unknown historical wrapper")
    return decodeHistoricalV6ExactRecord(wrapper.record)
}

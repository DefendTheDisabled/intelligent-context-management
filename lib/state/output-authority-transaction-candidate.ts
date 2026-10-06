/** CP054: sidecar transaction used by current startup, save and fork publication.
 * No default paths or I/O: the caller supplies storage for ONE sidecar. The per-session
 * persistence lane covers backup, last byte check, publication and a private single-pointer
 * install. External writers must be excluded by the owner; read+rename is not filesystem CAS.
 * Atomic rename is process/crash visibility, not a promise of power-loss durability/fsync.
 */
import { createHash } from "node:crypto"
import { buildRawMessageIndex } from "../messages/active-representation"
import {
    assignLegacyBlockIds,
    composeLegacyCompressionJournal,
    convertUnmarkedFloor,
} from "./compress-journal"
import {
    validatePersistedV4,
    recomputeRecordIntegrity,
    migratePersistedStateToV4,
    isNonNegativeSafeInteger,
    type LegacyV3MigrationState,
} from "./migration"
import { findLastCompactionTimestamp } from "./compaction-timestamp"
import { Logger } from "../logger"
import {
    normalizeLegacyPersisted,
    decodeLegacySessionBytes,
    withSessionPersistenceQueue,
    fenceV6WritesAfterCandidatePublication,
    type PersistedSessionState,
    type LegacyPersistedSessionState,
} from "./persistence"
// CP-ctx-053 owns its currency grammar; this codec validates the two additive stats members
// through those validators rather than restating their rules. Leaf import — `ordinary-counter-epoch`
// reaches only types/accounting/registrations, so no cycle back into the persistence lane.
import {
    assertValidOrdinaryEpochTotals,
    isValidOrdinaryCounterEpoch,
    LEGACY_STATS_EPOCH,
} from "./ordinary-counter-epoch"
import { buildHistoricalV6AuthorityMigrationCandidate } from "./output-authority-historical-migration-candidate"
import {
    validateOutputAuthorityCandidateGraph,
    type OutputAuthorityCandidateGraph,
} from "./output-authority-candidate-graph"
import type { WithParts } from "./types"
import { GUARDED_STRUCTURE_REVISION } from "../accounting/removal-guard"

export interface CandidateV7Envelope {
    persistedVersion: 7
    outputRepresentationAuthority: "journal"
    graph: OutputAuthorityCandidateGraph
    /** Non-output state only; no flat or duplicate compression authority. */
    session: Record<string, unknown>
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Expected JSON object")
    return value as Record<string, unknown>
}
function closed(value: Record<string, unknown>, keys: readonly string[]): void {
    if (Object.keys(value).some((key) => !keys.includes(key)))
        throw new Error("Unknown or mixed authority field")
}
function freeze<T>(value: T): T {
    if (value && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child)
        Object.freeze(value)
    }
    return value
}
function assertJson(value: unknown, seen = new Set<object>()): void {
    if (value === null || typeof value === "string" || typeof value === "boolean") return
    if (typeof value === "number" && Number.isFinite(value)) return
    if (!value || typeof value !== "object" || seen.has(value))
        throw new Error("Non-JSON candidate")
    if (
        !Array.isArray(value) &&
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
    )
        throw new Error("Non-plain candidate")
    seen.add(value)
    for (const key of Reflect.ownKeys(value)) {
        if (Array.isArray(value) && key === "length") continue
        const d = Object.getOwnPropertyDescriptor(value, key)!
        if (typeof key !== "string" || !d.enumerable || !("value" in d))
            throw new Error("Non-JSON candidate field")
        assertJson(d.value, seen)
    }
    if (Array.isArray(value) && Object.keys(value).length !== value.length)
        throw new Error("Sparse candidate array")
    seen.delete(value)
}
const sessionKeys = [
    "sessionName",
    "isSubAgent",
    "agentName",
    "stats",
    "contextAwareness",
    "checkpointEpoch",
    "resetCount",
    "accumulationAnchor",
    "capacityManagementOccurred",
    "initManagementUsedThisEpoch",
    "initControlRecord",
    "resetNoticeShown",
    "lastUpdated",
    "overflowWithheldCallIds",
    "overflowWithheldOutputs",
    "overflowWithheldRegionKeys",
    "overflowWithheldRegions",
    // CP-ctx-053 durable accounting identity, admitted into CP-ctx-054's closed non-output
    // metadata (handoff §5.1 persistence row: "v7 transaction/graph, extended with CP-ctx-053
    // durable metadata"). Both are presence-guarded by `snapshotPersistedSessionState`
    // (`persistence.ts:547-552`); the per-epoch totals ride inside `stats`, already listed above,
    // and the process-only counterpart is deliberately never persisted.
    //
    // MERGE DEFECT, fixed here: omitting these broke the combined build two ways. `closed(session,
    // sessionKeys)` (decode) rejected every CP-ctx-053-written sidecar with "Unknown or mixed
    // authority field", and — quieter and worse — `retainedSession` projects an old sidecar's
    // metadata through this same list, so a conversion would have silently DROPPED the accepted
    // reading binding and its epoch, losing the accounting identity with no error at all.
    "ordinaryCounterEpoch",
    "acceptedReadingBinding",
    "manage",
]
const oldKeys = [
    ...sessionKeys,
    "persistedVersion",
    "compressionOmissionAuthority",
    "compressSummaries",
    "compressJournal",
    "nextCompressBlockId",
    "legacyCompressedMessageIds",
    "extractDistillReplacements",
]

/** Unlike the tolerant incumbent restore, malformed PRESENT known leaves are never defaulted.
 * Structural journals/regions/control records are checked by the incumbent validator below. */
function validateMetadata(s: Record<string, unknown>): void {
    for (const key of ["sessionName", "agentName", "lastUpdated"]) {
        if (Object.hasOwn(s, key) && typeof s[key] !== "string") throw new Error(`Malformed ${key}`)
    }
    for (const key of [
        "isSubAgent",
        "capacityManagementOccurred",
        "initManagementUsedThisEpoch",
        "resetNoticeShown",
    ]) {
        if (Object.hasOwn(s, key) && typeof s[key] !== "boolean")
            throw new Error(`Malformed ${key}`)
    }
    // CP-ctx-056 §4.5 (R-7) — `checkpointEpoch` leaves this loop because it is not a statistic.
    // It is the SCOPE of `initControlRecord`: `reconcileInitControlRecord` compares the record's
    // epoch against the live one and clears the record when they differ (`init-control.ts:78-86`),
    // so the value is a branch control. Its nested twin has always required an integer
    // (`migration.ts`'s `validateInitControlRecordShape`), so admitting a fractional value here
    // meant ONE key with TWO admission domains depending on which copy a reader reached — the
    // incoherence this repair removes. Both now go through the same predicate.
    //
    // `resetCount` and `accumulationAnchor` keep their existing finite-non-negative rule: R-7
    // repairs the epoch's admission, and `resetCount` keeps its own meaning as a MIXED,
    // non-authorizing diagnostic. The diagnostic string is unchanged and discloses no value.
    if (Object.hasOwn(s, "checkpointEpoch") && !isNonNegativeSafeInteger(s.checkpointEpoch))
        throw new Error("Malformed checkpointEpoch")
    for (const key of ["resetCount", "accumulationAnchor"]) {
        if (
            Object.hasOwn(s, key) &&
            (typeof s[key] !== "number" || !Number.isFinite(s[key]) || s[key] < 0)
        )
            throw new Error(`Malformed ${key}`)
    }
    // MERGE DEFECT, fixed here: the incumbent rule was "every `stats` value is a finite number",
    // which both validated the numeric leaves AND implicitly closed the shape. CP-ctx-053 adds two
    // non-numeric members (`counterEpoch`, and the additive per-epoch `epochTotals` map), so that
    // loop rejected every CP-ctx-053-written sidecar with "Malformed stats". This keeps the numeric
    // strictness, keeps the shape closed, and delegates the two new members to CP-ctx-053's OWN
    // validators rather than restating their rules here — accounting owns its currency grammar.
    const stats = record(s.stats)
    closed(stats, ["manageTokenCounter", "totalManageTokens", "counterEpoch", "epochTotals"])
    for (const key of ["manageTokenCounter", "totalManageTokens"]) {
        const value = stats[key]
        if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Malformed stats")
    }
    if (Object.hasOwn(stats, "counterEpoch")) {
        const epoch = stats.counterEpoch
        // Mirrors `loadAllSessionStats`: the legacy sentinel is admissible, anything else must be
        // canonical. A non-canonical currency label is never silently carried.
        if (
            typeof epoch !== "string" ||
            (epoch !== LEGACY_STATS_EPOCH && !isValidOrdinaryCounterEpoch(epoch))
        ) {
            throw new Error("Malformed stats")
        }
    }
    if (Object.hasOwn(stats, "epochTotals")) assertValidOrdinaryEpochTotals(stats.epochTotals)
    if (Object.hasOwn(s, "contextAwareness")) {
        const ca = record(s.contextAwareness)
        closed(ca, [
            "usableCapacity",
            "activated",
            "criticalActive",
            "managementPhaseActive",
            "managementCycleCount",
            "lastManagementTimestamp",
            "postManagementBaseline",
            "inheritedReadingCutoff",
        ])
        for (const [key, value] of Object.entries(ca)) {
            if (["activated", "criticalActive", "managementPhaseActive"].includes(key)) {
                if (typeof value !== "boolean") throw new Error(`Malformed ${key}`)
            } else if (key === "postManagementBaseline") {
                const baseline = record(value)
                closed(baseline, [
                    "active",
                    "baselineCount",
                    "baselineUsagePct",
                    "anchorMessageId",
                    "anchorCreatedAt",
                    "overflowReasoningCarry",
                    "removalGuard",
                ])
                for (const [name, leaf] of Object.entries(baseline)) {
                    if (name === "removalGuard") {
                        const guard = record(leaf)
                        closed(guard, ["degraded", "structureRevision"])
                        if (
                            typeof guard.degraded !== "boolean" ||
                            guard.structureRevision !== GUARDED_STRUCTURE_REVISION
                        )
                            throw new Error("Malformed removal guard")
                        continue
                    }
                    const valid =
                        name === "active"
                            ? typeof leaf === "boolean"
                            : name === "anchorMessageId"
                              ? typeof leaf === "string"
                              : typeof leaf === "number" && Number.isFinite(leaf)
                    if (!valid) throw new Error("Malformed baseline")
                }
            } else if (
                value !== null ||
                !["usableCapacity", "lastManagementTimestamp"].includes(key)
            ) {
                if (typeof value !== "number" || !Number.isFinite(value))
                    throw new Error(`Malformed ${key}`)
            }
        }
    }
    if (
        Object.hasOwn(s, "overflowWithheldCallIds") &&
        (!Array.isArray(s.overflowWithheldCallIds) ||
            s.overflowWithheldCallIds.some((id) => typeof id !== "string"))
    )
        throw new Error("Malformed withholding IDs")
    if (Object.hasOwn(s, "overflowWithheldOutputs")) {
        for (const entry of Object.values(record(s.overflowWithheldOutputs))) {
            const e = record(entry)
            closed(e, ["tool", "tier", "estimatedTokens"])
            if (
                typeof e.tool !== "string" ||
                !["rerun-safe", "caution", "storage-only"].includes(String(e.tier)) ||
                typeof e.estimatedTokens !== "number" ||
                !Number.isFinite(e.estimatedTokens) ||
                e.estimatedTokens < 0
            )
                throw new Error("Malformed withholding entry")
        }
    }
}

/** Bytes are the boundary: parsing creates an independent plain-JSON tree. Defaults follow
 * loadSessionState + restoreFromPersistence, including summary bridge and high-water recovery.
 * No general old-version migration: this entry accepts v6 only. */
export function normalizeCandidateV6Bytes(
    bytes: Uint8Array,
    originBytes: Uint8Array = bytes,
): PersistedSessionState {
    const text = Buffer.from(bytes).toString("utf8")
    if (!Buffer.from(text, "utf8").equals(Buffer.from(bytes)))
        throw new Error("Invalid UTF-8 sidecar")
    const parsed = record(JSON.parse(text))
    if (parsed.persistedVersion !== 6) throw new Error("Expected incumbent v6 sidecar")
    closed(parsed, oldKeys)
    const s = record(normalizeLegacyPersisted(parsed))
    validateMetadata(s)
    if (Object.hasOwn(s, "extractDistillReplacements")) record(s.extractDistillReplacements)
    const manage = record(s.manage)
    closed(manage, [
        "toolIds",
        "origins",
        "revisions",
        "regionRevisions",
        "regionEvidence",
        "messageIds",
    ])
    for (const key of ["origins", "revisions", "regionRevisions", "regionEvidence"]) {
        if (Object.hasOwn(manage, key)) record(manage[key])
    }
    if (
        Object.hasOwn(manage, "messageIds") &&
        (!Array.isArray(manage.messageIds) ||
            manage.messageIds.some((id) => typeof id !== "string"))
    )
        throw new Error("Malformed old message IDs")
    if (!Array.isArray(manage.toolIds) || manage.toolIds.some((id) => typeof id !== "string"))
        throw new Error("Malformed toolIds")
    // The real loader tolerates absent summaries, but P4 refuses malformed present entries
    // instead of invoking its filtering behavior and losing evidence.
    if (Object.hasOwn(s, "compressSummaries")) {
        if (
            !Array.isArray(s.compressSummaries) ||
            (s.compressSummaries as unknown[]).some((entry) => {
                const summary = record(entry)
                return (
                    typeof summary.anchorMessageId !== "string" ||
                    typeof summary.summary !== "string" ||
                    (Object.hasOwn(summary, "blockId") &&
                        (typeof summary.blockId !== "number" ||
                            !Number.isSafeInteger(summary.blockId) ||
                            summary.blockId <= 0))
                )
            })
        )
            throw new Error("Malformed summaries")
    } else s.compressSummaries = []
    validatePersistedV4(s, 6, "candidate", "injected-sidecar")
    let normalized = s as unknown as PersistedSessionState
    const assigned = assignLegacyBlockIds(normalized.compressSummaries)
    if (assigned.duplicateBlockIds.length) throw new Error("Duplicate summary block IDs")
    if (!Object.hasOwn(s, "compressionOmissionAuthority"))
        normalized = convertUnmarkedFloor(normalized as unknown as LegacyPersistedSessionState)
            .state as PersistedSessionState
    // composeCompressionJournal is the incumbent replay bridge for unjournaled summaries.
    const originalRecords = new Set(normalized.compressJournal ?? [])
    normalized.compressJournal = composeLegacyCompressionJournal({
        compressJournal: normalized.compressJournal ?? [],
        compressSummaries: normalized.compressSummaries,
    })
    // The incumbent bridge is in-memory and unsealed. Only its newly bridged legacy rows
    // need a persistence proof: bind them to the actual source bytes, never invent exactness
    // or rewrite an existing historical fingerprint/origin. This is migration, not restore.
    for (const entry of normalized.compressJournal) {
        if (!originalRecords.has(entry) && entry.kind === "legacy-compress") {
            entry.originProof = {
                kind: "legacy-migration",
                originMigrationFingerprint: createHash("sha256").update(originBytes).digest("hex"),
            }
            entry.recordIntegrityFingerprint = recomputeRecordIntegrity(entry)
        }
    }
    normalized.legacyCompressedMessageIds ??= []
    normalized.nextCompressBlockId = Math.max(
        1,
        normalized.nextCompressBlockId ?? 0,
        ...normalized.compressSummaries.map((summary) => summary.blockId + 1),
        ...normalized.compressJournal.map((entry) =>
            entry.kind === "block-removal" ? 1 : entry.createdBlockId + 1,
        ),
    )
    return freeze(normalized)
}

/** Compose the incumbent pre-v4 conversion and v4/v5 loader semantics in memory.
 * The transaction retains the ORIGINAL bytes separately for backup and publication checks;
 * this normalized v6 value is never written to the canonical sidecar. */
export class DuplicateHistoricalBlockIdsError extends Error {
    constructor(readonly blockIds: number[]) {
        super(
            `duplicate block IDs in historical summaries: ${blockIds.join(", ")}; canonical graph requires unique identity`,
        )
    }
}

export function normalizeHistoricalSidecarBytes(
    bytes: Uint8Array,
    raw: readonly WithParts[],
): PersistedSessionState {
    const text = Buffer.from(bytes).toString("utf8")
    if (!Buffer.from(text, "utf8").equals(Buffer.from(bytes)))
        throw new Error("Invalid UTF-8 sidecar")
    const parsed = record(JSON.parse(text))
    const version = Object.hasOwn(parsed, "persistedVersion") ? parsed.persistedVersion : 0
    if (!Number.isSafeInteger(version) || typeof version !== "number" || version < 0 || version > 6)
        throw new Error("Unsupported historical sidecar version")
    if (version === 6) return normalizeCandidateV6Bytes(bytes)
    if (
        ["outputRepresentationAuthority", "graph", "session"].some((key) =>
            Object.hasOwn(parsed, key),
        )
    )
        throw new Error("Mixed historical/current authority")
    const logger = new Logger(false)
    const old = decodeLegacySessionBytes(bytes, "historical-upgrade", logger, "original-sidecar")
    const seenBlocks = new Set<number>()
    const duplicateBlocks = new Set<number>()
    for (const summary of old.compressSummaries) {
        if (seenBlocks.has(summary.blockId)) duplicateBlocks.add(summary.blockId)
        seenBlocks.add(summary.blockId)
    }
    if (duplicateBlocks.size) throw new DuplicateHistoricalBlockIdsError([...duplicateBlocks])
    const normalized = { ...old, manage: { ...old.manage } }
    if (version < 4) {
        const legacy = old as LegacyPersistedSessionState
        const carrier: LegacyV3MigrationState = {
            manage: { toolIds: new Set(old.manage.toolIds), revisions: {} },
            extractDistillReplacements: new Map(
                Object.entries(old.extractDistillReplacements ?? {}),
            ),
            overflowWithheldCallIds: new Set(old.overflowWithheldCallIds ?? []),
            lastCompaction: findLastCompactionTimestamp([...raw]),
            pendingLegacyManageMessageIds: legacy.manage.messageIds ?? [],
            legacyPersistedMigrationPending: true,
            compressSummaries: old.compressSummaries,
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: old.nextCompressBlockId ?? 1,
        }
        migratePersistedStateToV4(carrier, raw, logger)
        normalized.manage.revisions = carrier.manage.revisions
        normalized.compressJournal = carrier.compressJournal
        normalized.legacyCompressedMessageIds = carrier.legacyCompressedMessageIds
        normalized.nextCompressBlockId = carrier.nextCompressBlockId
        normalized.compressionOmissionAuthority = "journal"
        delete (normalized.manage as LegacyPersistedSessionState["manage"]).messageIds
    }
    // Version-specific restore semantics are resolved BEFORE stamping v6; provenance must
    // not be inferred from the destination version on the later current-state restore.
    if (version < 5) {
        normalized.capacityManagementOccurred = false
        normalized.resetNoticeShown = false
    }
    normalized.manage.regionRevisions = {}
    normalized.manage.regionEvidence = {}
    normalized.persistedVersion = 6
    // The incumbent restore ignored retired top-level fields (for example messageRefs and
    // accumulationCounter). Retain only its serialized projection, not arbitrary old baggage.
    const projected = Object.fromEntries(
        Object.entries(normalized).filter(([key]) => oldKeys.includes(key)),
    )
    return normalizeCandidateV6Bytes(Buffer.from(JSON.stringify(projected), "utf8"), bytes)
}

function retainedSession(old: PersistedSessionState): Record<string, unknown> {
    const source = old as unknown as Record<string, unknown>
    return Object.fromEntries(
        sessionKeys
            .filter((key) => Object.hasOwn(source, key))
            .map((key) => [
                key,
                key === "manage"
                    ? {
                          regionRevisions: old.manage.regionRevisions,
                          regionEvidence: old.manage.regionEvidence,
                      }
                    : source[key],
            ]),
    )
}

/** Strict new-version route. Never falls back to old migration, even for an empty graph. */
export function decodeCandidateV7(
    bytes: Uint8Array,
    raw: readonly WithParts[],
): CandidateV7Envelope {
    const value = record(JSON.parse(Buffer.from(bytes).toString("utf8")))
    closed(value, ["persistedVersion", "outputRepresentationAuthority", "graph", "session"])
    if (value.persistedVersion !== 7 || value.outputRepresentationAuthority !== "journal")
        throw new Error("Invalid candidate version/authority")
    const session = record(value.session)
    closed(session, sessionKeys)
    closed(record(session.manage), ["regionRevisions", "regionEvidence"])
    validateMetadata(session)
    // Existing region, control and withholding validators without feeding v7 output records
    // into the historical digest path. This shell is validation-only, never installed/saved.
    validatePersistedV4(
        { ...session, persistedVersion: 6, manage: { ...record(session.manage), toolIds: [] } },
        6,
        "candidate",
        "injected-sidecar",
    )
    const graph = record(value.graph)
    closed(graph, [
        "records",
        "outputs",
        "legacyCompressedMessageIds",
        "nextCompressBlockId",
        "historicalOutputPrefix",
    ])
    validateOutputAuthorityCandidateGraph(
        graph as unknown as OutputAuthorityCandidateGraph,
        buildRawMessageIndex(raw),
        { rawMode: "historical" },
    )
    return freeze(value as unknown as CandidateV7Envelope)
}

export function serializeCandidateV7(
    value: CandidateV7Envelope,
    raw: readonly WithParts[],
): Uint8Array {
    assertJson(value)
    const bytes = Buffer.from(JSON.stringify(value, null, 2), "utf8")
    decodeCandidateV7(bytes, raw)
    return bytes
}

export interface CandidateSidecarStorage {
    readCanonical(): Promise<Uint8Array>
    /** Exclusive create, never clobber a prior backup/temp. Handles are opaque storage-owned IDs. */
    writeExclusive(kind: "backup" | "temp", bytes: Uint8Array): Promise<string>
    read(handle: string): Promise<Uint8Array>
    /** Same-filesystem atomic rename onto this storage's ONE canonical file. */
    publish(temp: string): Promise<void>
}

export type CandidateTransactionResult =
    | { status: "published" | "published-after-error"; backup: string; installable: false }
    | { status: "refused"; stage: string; backup?: string; installable: false }
    | { status: "publication-indeterminate"; backup: string; installable: false }

/** Candidate-only memory holder: private fields and no user install callback. All allocation,
 * validation, decoding and freezing precede disk commit; the install is one private assignment.
 * Returned snapshots are clones, so no caller can edit prepared installation data. */
export class CandidateSidecarTransaction {
    #original: Buffer
    #raw: WithParts[]
    #old: PersistedSessionState | undefined
    #prepared: CandidateV7Envelope
    #bytes: Buffer
    #memory: { envelope: CandidateV7Envelope; persistencePending: boolean } | undefined
    #install: { envelope: CandidateV7Envelope; persistencePending: boolean }
    #started = false
    #fullReplacement: boolean

    constructor(
        original: Uint8Array,
        raw: readonly WithParts[],
        completeNew?: CandidateV7Envelope,
        mode: "derived" | "fork-full-replacement" = "derived",
    ) {
        this.#original = Buffer.from(original)
        this.#raw = freeze(structuredClone(raw)) as WithParts[]
        this.#fullReplacement = mode === "fork-full-replacement"
        if (mode === "fork-full-replacement") {
            if (!completeNew) throw new Error("Full replacement requires a complete graph")
            // Old target bytes are opaque backup/compare evidence, not an input to this graph.
            this.#prepared = completeNew
        } else {
            const version = record(JSON.parse(this.#original.toString("utf8"))).persistedVersion
            if (version === 7) this.#prepared = decodeCandidateV7(this.#original, this.#raw)
            else {
                this.#old = normalizeHistoricalSidecarBytes(this.#original, this.#raw)
                const migrated = buildHistoricalV6AuthorityMigrationCandidate(this.#old, this.#raw)
                this.#prepared = {
                    persistedVersion: 7,
                    outputRepresentationAuthority: "journal",
                    graph: migrated.graph,
                    session: retainedSession(this.#old),
                }
            }
        }
        // Derived operations still admit the source; only explicit full fork replacement
        // treats it as opaque backup evidence. Both validate the complete destination.
        if (completeNew)
            this.#prepared = decodeCandidateV7(
                serializeCandidateV7(completeNew, this.#raw),
                this.#raw,
            )
        this.#bytes = Buffer.from(serializeCandidateV7(this.#prepared, this.#raw))
        this.#prepared = decodeCandidateV7(this.#bytes, this.#raw)
        this.#install = { envelope: this.#prepared, persistencePending: false }
    }
    snapshot() {
        return {
            original: Buffer.from(this.#original),
            old: structuredClone(this.#old),
            raw: structuredClone(this.#raw),
            candidate: structuredClone(this.#prepared),
            memory: structuredClone(this.#memory),
            installable: false as const,
        }
    }
    publish(
        sessionId: string,
        storage: CandidateSidecarStorage,
    ): Promise<CandidateTransactionResult> {
        if (this.#started)
            return Promise.resolve({
                status: "refused",
                stage: "already-started",
                installable: false,
            })
        this.#started = true
        return withSessionPersistenceQueue(sessionId, async () => {
            let stage = "backup-write"
            let backup: string | undefined
            const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
            try {
                backup = await storage.writeExclusive("backup", Buffer.from(this.#original))
                stage = "backup-verify"
                const saved = await storage.read(backup)
                if (
                    digest(saved) !== digest(this.#original) ||
                    !Buffer.from(saved).equals(this.#original)
                )
                    throw new Error("Backup mismatch")
                stage = "temp-write"
                const temp = await storage.writeExclusive("temp", Buffer.from(this.#bytes))
                stage = "temp-verify"
                if (!Buffer.from(await storage.read(temp)).equals(this.#bytes))
                    throw new Error("Temp mismatch")
                stage = "source-check"
                if (!Buffer.from(await storage.readCanonical()).equals(this.#original))
                    throw new Error("Source changed")
                stage = "publish"
                try {
                    await storage.publish(temp)
                } catch {
                    // An injected/OS adapter can throw after rename. Resolve by exact bytes,
                    // never claim old disk survived merely because an I/O promise rejected.
                    let disk: Uint8Array
                    try {
                        disk = await storage.readCanonical()
                    } catch {
                        fenceV6WritesAfterCandidatePublication(sessionId)
                        return { status: "publication-indeterminate", backup, installable: false }
                    }
                    if (!Buffer.from(disk).equals(this.#bytes)) {
                        if (Buffer.from(disk).equals(this.#original))
                            return { status: "refused", stage, backup, installable: false }
                        fenceV6WritesAfterCandidatePublication(sessionId)
                        return { status: "publication-indeterminate", backup, installable: false }
                    }
                    fenceV6WritesAfterCandidatePublication(sessionId)
                    this.#memory = this.#install
                    return { status: "published-after-error", backup, installable: false }
                }
                fenceV6WritesAfterCandidatePublication(sessionId)
                this.#memory = this.#install
                return { status: "published", backup, installable: false }
            } catch {
                return { status: "refused", stage, backup, installable: false }
            }
        })
    }

    /** Sync overflow EXCEPTION, candidate proof only: no asynchronous I/O in preflight.
     * One local swap carries graph AND persistence-pending. Crash before a later flush loses
     * that swap; failure must remain pending. Migration/first-v7 publication cannot use it. */
    installOverflowCandidate(): void {
        if (
            this.#fullReplacement ||
            record(JSON.parse(this.#original.toString("utf8"))).persistedVersion !== 7 ||
            this.#started
        )
            throw new Error("Overflow requires already-published v7 authority")
        const pending = { envelope: this.#prepared, persistencePending: true }
        this.#started = true
        this.#memory = pending
    }
}

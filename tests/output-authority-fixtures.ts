/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 2 — the test-only Fixture Authority Split (Addendum §6.5).
 *
 * `seedCurrentOutputRepresentation` is the only helper ordinary behavior tests use to
 * establish a CURRENT managed-output form on a live `SessionState`. It emits validated
 * journal streams only. Historical flat appearances belong in the serialized legacy entrance,
 * not in a second live-state authority (Addendum §6.5 item 1).
 *
 * `makePreCutoverOutputSidecar` is the only helper allowed to spell non-empty legacy
 * `manage.toolIds` / `prune.toolIds`, `origins`, or a top-level `extractDistillReplacements`
 * object as SERIALIZED bytes (plain JSON-shaped values, never a live `SessionState`). It is
 * used by schema-rename, old-reader, migration, and fork tests that construct a raw
 * pre-cutover payload rather than a live session (Addendum §6.5 item 2).
 *
 * Neither helper is imported by any production module (`lib/**`) — both are test-only, and a
 * static scan (Addendum U-T22) is expected to confirm that no other test file spells a
 * non-empty legacy value outside these two entrances. Pure expected bytes for a differential
 * old-vs-new comparison stay external to both helpers (Addendum §6.5 item 3) — callers pass
 * the fixture values explicitly rather than reading them back out of this module.
 */
import type { ManageOrigin, SessionState } from "../lib/state/types.js"
import type { LegacyCompressRecord, CompressSummary } from "../lib/state/types.js"
import { computeOriginMigrationFingerprint } from "../lib/state/fingerprints.js"
import { recomputeRecordIntegrity } from "../lib/state/migration.js"
import type { PersistedSessionState } from "../lib/state/persistence.js"
import type { LegacyV3MigrationState } from "../lib/state/migration.js"
import { buildDirectCB3RevisionCandidate, appendToolRevisionCandidate } from "../lib/state/output-authority-graded-revisions.js"

// ----------------------------------------------------------------
// seedCurrentOutputRepresentation — live SessionState, current journal authority
// ----------------------------------------------------------------

export interface CurrentOutputSeed {
    callId: string
    /** Provide only for an extract-distill replacement; omit for an ordinary managed/pruned stub. */
    replacement?: string
    /**
     * Transitional caller annotation only; it does not create a separate managed mark.
     * Current authority follows the representation. Historical missing-flat-mark tests must
     * use makePreCutoverOutputSidecar rather than infer current eligibility from this flag.
     */
    managed?: boolean
    /** Optional coarse direct-operation evidence. The graded producer checks source match;
     * a last-user sweep origin cannot invent an after-part boundary. */
    origin?: ManageOrigin
}

/**
 * Appends one or more validated graded revisions. This establishes a representation for
 * consumer tests; real exact-producer tests must execute the real tool/binder pipeline.
 */
export function seedCurrentOutputRepresentation(
    state: SessionState,
    seeds: CurrentOutputSeed | readonly CurrentOutputSeed[],
): void {
    const list = Array.isArray(seeds) ? seeds : [seeds]
    for (const seed of list) {
        const tool = seed.replacement === undefined ? "prune" : "extract-distill"
        const revision = buildDirectCB3RevisionCandidate({
            callId: seed.callId, tool, origin: seed.origin,
            representation: seed.replacement === undefined ? { kind: "prune" } : { kind: "extract-distill", text: seed.replacement },
        })
        state.outputAuthority.outputs.revisions[seed.callId] = appendToolRevisionCandidate(
            state.outputAuthority.outputs.revisions[seed.callId], revision,
        )
    }
}

// ----------------------------------------------------------------
// makePreCutoverOutputSidecar — serialized (non-live) legacy payload fragments
// ----------------------------------------------------------------

/** Current graded block fixture, not a summary-cache write or an invented exact history.
 * Consumer tests use this for an already-migrated, unanchored block. Migration tests must
 * instead pass actual old serialized bytes through their historical decoder entrance. */
export function seedCurrentLegacyBlocks(
    state: SessionState,
    summaries: readonly CompressSummary[],
    floor: readonly string[] = [],
): void {
    state.outputAuthority.legacyCompressedMessageIds = [...floor]
    state.outputAuthority.records = summaries.map((summary): LegacyCompressRecord => {
        const record: LegacyCompressRecord = {
            kind: "legacy-compress", createdBlockId: summary.blockId,
            anchorMessageId: summary.anchorMessageId, storedSummary: summary.summary,
            commit: { kind: "legacy-unanchored" }, forkLineage: [],
            originProof: { kind: "legacy-migration", originMigrationFingerprint:
                computeOriginMigrationFingerprint({ legacyBlockId: summary.blockId,
                    anchorMessageId: summary.anchorMessageId, storedSummary: summary.summary,
                    legacyFloorEvidence: [...floor].sort() }) },
            recordIntegrityFingerprint: "",
        }
        record.recordIntegrityFingerprint = recomputeRecordIntegrity(record)
        return record
    })
    state.outputAuthority.nextCompressBlockId = Math.max(1, ...summaries.map((s) => s.blockId + 1))
    state.compressSummaries = summaries.map((s) => ({ ...s }))
}

export interface PreCutoverOutputSidecarFixture {
    toolIds?: string[]
    messageIds?: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
    extractDistillReplacements?: Record<string, string>
    /**
     * Outer container key for the toolIds/messageIds/origins fragment. Defaults to `"manage"`;
     * pass `"prune"` to build a pre-rename (v3-era) legacy-keyed fixture (DD-4's
     * `normalizeLegacyPersisted` shim tests).
     */
    containerKey?: "manage" | "prune"
}

export interface PreCutoverOutputSidecarFragment {
    toolIds: string[]
    messageIds?: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
}

export interface PreCutoverOutputSidecar {
    manage?: PreCutoverOutputSidecarFragment
    prune?: PreCutoverOutputSidecarFragment
    extractDistillReplacements?: Record<string, string>
}

/**
 * Builds a serialized (JSON-shaped, never live) fragment carrying non-empty legacy
 * `toolIds`/`messageIds`/`origins` under `containerKey` (default `"manage"`, or `"prune"` for
 * a pre-rename fixture), plus an optional top-level `extractDistillReplacements`. Callers
 * splice the result into a larger raw fixture object with
 * `{ ...bigFixture, ...makePreCutoverOutputSidecar({...}) }`, or read `.manage`/`.prune`
 * directly when only the inner fragment (e.g. for a property assignment) is needed. Never
 * mutates a live `SessionState` — every field here is a plain array/object, matching the
 * on-disk `PersistedManage` shape, not `Manage`'s live `Set`/`Map`. Requires the caller to
 * omit any new-authority marker (there is no parameter for one): this fixture can only ever
 * describe a pre-cutover payload, by construction.
 */
export function makePreCutoverOutputSidecar(fixture: PreCutoverOutputSidecarFixture): PreCutoverOutputSidecar {
    const fragment: PreCutoverOutputSidecarFragment = { toolIds: fixture.toolIds ?? [] }
    if (fixture.messageIds !== undefined) fragment.messageIds = fixture.messageIds
    if (fixture.origins !== undefined) fragment.origins = fixture.origins

    const result: PreCutoverOutputSidecar = {}
    result[fixture.containerKey ?? "manage"] = fragment
    if (fixture.extractDistillReplacements !== undefined) {
        result.extractDistillReplacements = fixture.extractDistillReplacements
    }
    return result
}

/** Frozen v6 serialized shell from a69608d: no current serializer or SessionState API.
 * This is decoder input, not proof that today's public producer still emits v6. */
export function historicalV6Snapshot(seed?: PersistedSessionState): PersistedSessionState {
    return structuredClone(seed ?? {
        persistedVersion: 6,
        compressionOmissionAuthority: "journal",
        manage: { toolIds: [], origins: {}, revisions: {}, regionRevisions: {}, regionEvidence: {} },
        compressJournal: [], compressSummaries: [], nextCompressBlockId: 1,
        legacyCompressedMessageIds: [], extractDistillReplacements: {},
        overflowWithheldCallIds: [], overflowWithheldOutputs: {},
        overflowWithheldRegionKeys: [], overflowWithheldRegions: {},
        stats: { manageTokenCounter: 0, totalManageTokens: 0 },
        contextAwareness: { usableCapacity: null, activated: false, criticalActive: false,
            managementPhaseActive: false, managementCycleCount: 0, lastManagementTimestamp: null },
        checkpointEpoch: 0, resetCount: 0, accumulationAnchor: 0,
        capacityManagementOccurred: false, initManagementUsedThisEpoch: false, resetNoticeShown: false,
        lastUpdated: "2026-09-04T00:00:00.000Z",
    })
}

/** Actual v3 migration input shape, kept separate from the current constructor. */
export function legacyV3MigrationState(input: { marked?: readonly string[]; replaced?: readonly (readonly [string, string])[] } = {}): LegacyV3MigrationState {
    // Independent old stores: a replacement never implicitly marks its call as managed.
    return { manage: { toolIds: new Set(input.marked ?? []), revisions: {} }, extractDistillReplacements: new Map(input.replaced ?? []),
        overflowWithheldCallIds: new Set(), lastCompaction: 0,
        pendingLegacyManageMessageIds: [], legacyPersistedMigrationPending: true,
        compressSummaries: [], compressJournal: [], legacyCompressedMessageIds: [], nextCompressBlockId: 1 }
}

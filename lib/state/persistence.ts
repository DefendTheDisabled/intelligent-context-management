/**
 * State persistence module for ICM plugin.
 * Persists managed tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/icm/{sessionId}.json
 * Migration: falls back to legacy dcp/ directory for existing sessions.
 */

import { validateOutputAuthorityCandidateGraph } from "./output-authority-candidate-graph"
import { deriveCurrentCompressionSnapshot } from "./current-compression"
import {
    activeManagedCallIds,
    materializeCandidateActiveTable,
} from "./output-authority-candidate-render"
import { buildRawMessageIndex } from "../messages/active-representation"
import { computeOrderedPartIdsFingerprint } from "./fingerprints"
import { findLastCompactionTimestamp } from "./compaction-timestamp"
import { DuplicateHistoricalBlockIdsError } from "./output-authority-transaction-candidate"
import * as fs from "fs/promises"
import { existsSync } from "fs"
import { randomUUID } from "crypto"
import { homedir } from "os"
import { dirname, join } from "path"
import type {
    SessionState,
    SessionStats,
    CompressSummary,
    CompressJournal,
    InitControlRecord,
    OverflowWithheldEntry,
    OverflowWithheldRegionEntry,
    ToolRevisionJournal,
} from "./types"
import type {
    AsyncRegionJournal,
    AsyncRegionTargetEvidenceStore,
} from "../messages/async-task-return"
import type { Logger } from "../logger"
import {
    assignLegacyBlockIds,
    COMPRESSION_OMISSION_AUTHORITY,
    convertUnmarkedFloor,
} from "./compress-journal"
import { PersistedStateError, V4_CONVERSION_VERSION, validatePersistedV4 } from "./migration"
import {
    CandidateSidecarTransaction,
    decodeCandidateV7,
    serializeCandidateV7,
    type CandidateV7Envelope,
    type CandidateSidecarStorage,
} from "./output-authority-transaction-candidate"
import type { WithParts } from "./types"
import {
    assertValidOrdinaryEpochTotals,
    LEGACY_STATS_EPOCH,
    hasLegacyOrdinaryArithmetic,
    isValidOrdinaryCounterEpoch,
} from "./ordinary-counter-epoch"

/**
 * Manage state as stored on disk (arrays for JSON compatibility).
 *
 * STORE-vs-DERIVED note (audit F6): `manage.*` holds two classes of mutation.
 *   - Agent-directed tool ops (tools/prune-shared, tools/distill, tools/compress, commands/sweep)
 *     are durable DECISIONS — persisted; each tool handler calls saveSessionState.
 *   - Origin reconciliation (messages/sync) is DERIVED: it recomputes its manage.* mutations from
 *     the CURRENT message set on every transform (the hook runs it each step before applyManagement), so it
 *     re-derives on resume and is intentionally NOT flagged with markPersistPending. It was never
 *     persisted incrementally pre-CP either; the save-cadence covers durable maturity/decision
 *     state, not these idempotent recomputations.
 *   (The DCP-inherited automatic strategies were a third DERIVED writer here until removed by
 *    CP-ICM-remove-automatic-strategies.)
 */
export interface PersistedManage {
    toolIds: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
    /** v4 (§4.12): the append-only per-callID output revision journal. Absent in v0–v3;
     *  seeded form-aware by the §16 migration. A valid v4 file's store is authority even
     *  when empty — it is never re-derived from `toolIds`/`extractDistillReplacements`. */
    revisions?: ToolRevisionJournal
    /**
     * v6 (CP-040 §5.1/§5.2, lane B4): the sibling async-region stores, durable from this
     * version forward. Absent in v0–v5 and decoded there as the exact empty form.
     *
     * REQUIRED, NOT OPTIONAL, AND THE REQUIREDNESS IS THE POINT. `PersistedSessionState` has
     * exactly two closed-literal constructors — `snapshotPersistedSessionState` here and
     * `remapForkedState` in `fork.ts` — and §5.5 states the hazard directly: "an omitted
     * optional field is a migration defect". Optional, a fork that forgets to carry the
     * journal compiles, ships, and silently resurrects a body the agent removed in the
     * parent. Required, that omission is a type error at both sites and cannot be written.
     * This is the same instrument lane B1 used on `materializeActiveAsyncRegion`: when a
     * comment would be the only guard, narrow the type instead.
     *
     * The DECODE side is deliberately tolerant of absence (a v5 file has neither key) and
     * strict at v6 and above; that asymmetry is `REGION_STATE_VERSION`'s job, not this
     * type's. Absence and emptiness are the same fact for a v5 file, and different facts
     * for a v6 one.
     */
    regionRevisions: AsyncRegionJournal
    regionEvidence: AsyncRegionTargetEvidenceStore
}

/** CP-ctx-051 §7.2 — unmarked decode input; flat omission IDs are optional and conversion-only. */
export type LegacyPersistedManage = PersistedManage & {
    messageIds?: string[]
}

/** CP-ctx-051 §7.2 — marked/current write shape after the authority switch in lane A2. */
export type JournalAuthorityPersistedManage = PersistedManage

/** Current non-output metadata. Historical output authorities are excluded structurally. */
export type CurrentSessionMetadata = Omit<
    PersistedSessionState,
    | "manage"
    | "compressSummaries"
    | "compressJournal"
    | "legacyCompressedMessageIds"
    | "compressionOmissionAuthority"
    | "nextCompressBlockId"
    | "extractDistillReplacements"
    | "persistedVersion"
> & { manage: Pick<PersistedManage, "regionRevisions" | "regionEvidence"> }

/**
 * The v3 (and earlier) on-disk baseline record: a flat, message-only anchor.
 *
 * CP-038 §2.8 replaces this as the PERSISTED form with the discriminated
 * `PersistedPostManagementBaseline` union in `state/types.ts`, whose `legacy-message`
 * variant exists precisely so a record of this shape survives migration WITHOUT
 * fabricating a `stepFinishPartId` and without a sentinel string (F-46). This interface
 * is therefore retained under an explicit version-scoped name as the §16 migration
 * INPUT — it is not superseded prose, it is the shape still on disk.
 */
export interface PersistedPostManagementBaselineV3 {
    removalGuard?: import("../accounting/removal-guard").RemovalGuardHold
    active: boolean
    baselineCount: number
    baselineUsagePct: number
    anchorMessageId: string
    anchorCreatedAt: number
    /** CP-ICM-reasoning-token-overflow-accounting (§2.3): persisted R_prev provenance. OPTIONAL —
     *  ABSENCE at restore is the legacy (PERSISTED_VERSION <= 2) signal that triggers the fail-safe
     *  baseline discard (state.ts restore), NOT a `?? 0` default. */
    overflowReasoningCarry?: number
}

export interface PersistedContextAwareness {
    usableCapacity: number | null
    activated: boolean
    criticalActive: boolean
    managementPhaseActive: boolean
    managementCycleCount?: number
    lastManagementTimestamp?: number | null
    /** CP-ICM-sticky-baseline-accounting: persisted only when an active baseline exists
     *  (presence-guarded, like accumulationAnchor). staleRefDebug is telemetry - not persisted. */
    postManagementBaseline?: PersistedPostManagementBaselineV3
    /**
     * §9.4 F2-FIRST-PROJECTION — the cutoff instant separating readings this session INHERITED
     * from one it earned against its own view.
     *
     * MUST persist: the only writer is the reduced-carry fork, which writes a sidecar the
     * TARGET session later loads. A live-only value would be dropped by that very write, so
     * the property would hold in the writer's memory and nowhere the reader can see it.
     *
     * An ORDER rather than an identity or a flag. A flag records only that something happened;
     * an identity records only that the newest reading is a different message, which host
     * revert cleanup can satisfy by exposing an OLDER one. A cutoff is the weakest fact that
     * actually implies forward progress. Presence-guarded and optional, so a file without it
     * reads as "nothing inherited" — true of every pre-existing file — and `PERSISTED_VERSION`
     * stays 4.
     */
    inheritedReadingCutoff?: number
}

export interface PersistedSessionState {
    sessionName?: string
    manage: PersistedManage
    /** CP-ctx-051 §7 — current omission authority. Exactly one marker; no second grade flag. */
    compressionOmissionAuthority: typeof COMPRESSION_OMISSION_AUTHORITY
    compressSummaries: CompressSummary[]
    /** v4 (§2.15 CJ-1): the append-only compression journal — authority for the active block
     *  set and for what each record omits. Absent in v0–v3, where `compressSummaries` was the
     *  only record and replay reached it through the in-memory `legacyRecordsFromV3` bridge. */
    compressJournal?: CompressJournal
    /** v4 (CJ-2): block-ID high-water for the session lineage. Restored as a FLOOR, never as
     *  the sole source — see the restart bridge in `restoreFromPersistence`. */
    nextCompressBlockId?: number
    /** v4 (CJ-8): the legacy omit floor, seeded ONCE from v3 `manage.messageIds` by the §16
     *  migration and never re-seeded from stale flat fields. */
    legacyCompressedMessageIds?: string[]
    /** Extract-distill replacement text (callID -> distillation). Homologous to
     *  compressSummaries (DD-2/B1) — persisted so a restart re-applies the distillation
     *  instead of downgrading the item to the bare removal stub (the §1.2 data loss).
     *  Reconstruction state re-applied each transform, NOT a retrieval store. */
    extractDistillReplacements?: Record<string, string>
    /** Overflow withholding metadata (callID -> metadata). Raw output stays in OpenCode storage. */
    overflowWithheldCallIds?: string[]
    overflowWithheldOutputs?: Record<string, OverflowWithheldEntry>
    /**
     * CP-040 §4.7 (lane B7b) — the async-region sibling of the two fields above, keyed by
     * `AsyncRegionKey`. Same contract: metadata only. The raw callback body stays in OpenCode
     * session storage exactly as a withheld tool output's raw output does, and the entry carries
     * the recovery locator (parent session + MessageID + PartID) plus the notice's own fields, so
     * the notice can be rebuilt byte-identically after a restart.
     *
     * NOT "without re-classifying": an earlier revision of this note said so and it was false.
     * `collectRegionReapplyOperations` classifies the fresh callback FIRST on every step — it has
     * to, because the surviving envelope bytes and the body offsets are read off that parse rather
     * than reconstructed. What the entry saves is the *recovery narrative* (child session,
     * withheld size, completed-vs-failed wording), and its locator is now CHECKED against that
     * fresh classification rather than trusted (§5.2; the gate in `overflow-protection.ts`).
     *
     * NO VERSION BUMP: these are additive optional fields inside the v6 schema lane B4 already
     * established. An older sidecar simply omits them and restores to empty, which is the honest
     * state — a resumed session with no record of having withheld a region has not withheld one.
     * Optional does not mean unchecked: present fields are validated as a pair, and each entry's
     * key must recompute from its own locator (`migration.ts#validateRegionWithholdingShape`).
     */
    overflowWithheldRegionKeys?: string[]
    overflowWithheldRegions?: Record<string, OverflowWithheldRegionEntry>
    stats: SessionStats
    /** CP-ctx-053 Phase A: ordinary accounting currency; absent in old-v6 sidecars. */
    ordinaryCounterEpoch?: string
    acceptedReadingBinding?: import("./types").AcceptedReadingBinding
    contextAwareness?: PersistedContextAwareness
    // messageRefs is NOT persisted (DD-5/B6) — rebuilt by assignMessageRefs from the
    // current messages each transform; nothing persisted references the msgNNNN labels.
    /** Whether this session is a subagent session (has parentID) */
    isSubAgent?: boolean
    /** Cached agent name for enablement checks on compaction-restart recovery */
    agentName?: string
    // === ICM v2.0 persisted fields ===
    /** Monotonic checkpoint counter (session lifetime, survives compaction) */
    checkpointEpoch?: number
    /**
     * Session-lifetime reset counter (survives compaction) — a MIXED, non-authorizing
     * diagnostic; see its declaration in `types.ts`. A restored value may predate CP-036's
     * capacity qualification, so nothing may be inferred from it (§8.1 forbids inferring
     * evidence or latch state from `resetCount`).
     */
    resetCount?: number
    /** CP-ctx-068 R2 - the EFFECTIVE accumulation anchor: `max(0, lastTokenCount -
     *  accumulationCounter)` at the save (the restored anchor unchanged while a rebuild is still
     *  pending), in the units of the count it was saved against, so the resume rebuild
     *  max(0, count - accumulationAnchor) reproduces the live counter plus the change since the
     *  save. accumulationCounter itself is never persisted (DD-1/B5). Saved on every currency
     *  route; restored only when the binding, epoch and a resolvable counter agree. */
    accumulationAnchor?: number
    /** CP-036: true once at least one NONEMPTY management queue has successfully applied under
     *  capacity conditions. Recorded at the APPLY boundary, mode-independent, and includes the
     *  overflow path. The former description - "first capacity-triggered management in
     *  mode-optimize" - predates the repair on all three counts. */
    capacityManagementOccurred?: boolean
    /** One-shot gate (DD-3/B2): limits init-management to once per accumulation interval.
     *  Restored only when its scope key checkpointEpoch is present. */
    initManagementUsedThisEpoch?: boolean
    /** v4 (§4.12 QF-3/B5): the ONE persisted branch control — the invoker boundary of the
     *  outstanding `init-management` plus the latch value it replaced, so QF-4 can restore
     *  that latch exactly if cleanup removes the command. Absent when none is outstanding;
     *  restored only alongside its `checkpointEpoch` scope key. Added within v4 rather than
     *  behind a version bump: it is presence-guarded on both sides, so a v4 file written
     *  before it reads as "no record outstanding", which is the truth about such a file. */
    initControlRecord?: InitControlRecord | null
    /** One-shot gate (DD-3/B2): true after the E.12 reset notice injected. Restored only
     *  when the restored capacityManagementOccurred is TRUE - value is the test, not presence -
     *  and otherwise normalized to false. Suppresses E.12 re-injection after resume. CP-036
     *  changed both halves of the former description: restore was presence-gated, and this
     *  latch no longer gates `icm-cmd reset` re-eligibility at all. That is the shared
     *  predicate's job, and it never reads this field (DD-2: presentation, not authority). */
    resetNoticeShown?: boolean
    /** Schema version (DD-4/B3). Written as PERSISTED_VERSION; absent in a pre-CP file is
     *  treated as 0 (legacy). Migration is otherwise presence-guarded per field. Coordinate
     *  semantics with CP-ICM-schema-coherence's read-shim. */
    persistedVersion?: number
    lastUpdated: string
}

/**
 * CP-ctx-051 §7.2 — closed decode-era shapes.
 *
 * Lane A1 adds these without switching the incumbent writer: until lane A2 moves every
 * consumer, `PersistedSessionState` above remains the unmarked internal bridge with its required
 * flat member. These types keep optionality on the untrusted legacy input and make the eventual
 * marked constructor incapable of emitting flat authority.
 */
export type LegacyPersistedSessionState = Omit<
    PersistedSessionState,
    "manage" | "compressionOmissionAuthority"
> & {
    manage: LegacyPersistedManage
    compressionOmissionAuthority?: undefined
}

export type JournalAuthorityPersistedSessionState = PersistedSessionState

export type DecodedPersistedSessionState =
    | LegacyPersistedSessionState
    | JournalAuthorityPersistedSessionState

/** Current on-disk schema version (DD-4/B3). Bump when the persisted shape changes
 *  in a way that needs migration logic beyond per-field presence guards.
 *  v3 (CP-ICM-reasoning-token-overflow-accounting): adds
 *  postManagementBaseline.overflowReasoningCarry; its ABSENCE in a v2 file drives the §2.3
 *  fail-safe baseline discard on restore.
 *  v4 (CP-038 §15 step 8): adds the compression journal, the per-callID output revision
 *  journal, the CJ-2 block-ID high-water and the CJ-8 legacy omit floor. Unlike every
 *  earlier bump this one is NOT presence-guard-only: §4.12 makes a valid v4 field
 *  authoritative even when empty, so a v0–v3 file must be CONVERTED (§16) — never merely
 *  stamped. `snapshotPersistedSessionState` refuses to write this number while a
 *  conversion is still pending.
 *  v5 (CP-036 §8.1): reset's repaired field semantics — see `RESET_SEMANTICS_VERSION`.
 *  v6 (CP-040 §5.2, lane B4): adds the sibling async-region stores `manage.regionRevisions`
 *  and `manage.regionEvidence`. Like v4 and unlike v3, a valid v6 field is AUTHORITATIVE
 *  even when empty; unlike v4 it needs no conversion, because the class has no legacy
 *  baseline to convert FROM — every region revision that can exist is authored post-v6
 *  (`AsyncRegionRevision`'s own note). A v5 file therefore decodes to the exact empty form,
 *  which is the truth about it, rather than being converted. */
export const PERSISTED_VERSION = 7

/**
 * CP-036 §8.1 — the version at which reset's REPAIRED field semantics begin.
 *
 * Below this, `capacityManagementOccurred` and `resetNoticeShown` carry the pre-repair
 * exit-time meaning (R-3/R-15) and must never become repaired authority: they initialize
 * false rather than restoring. `V4_CONVERSION_VERSION` (in `migration.ts`) is the separate,
 * independent question of which structural conversion a file still needs.
 *
 * CP-040 lane B4 — **THE CONSTANTS HAVE NOW SEPARATED.** This value stayed at 5 while
 * `PERSISTED_VERSION` went to 6, which is the whole reason CP-036 minted it. Two facts
 * follow, and both are load-bearing:
 *
 *   - `state.ts`'s `persistedVersion >= RESET_SEMANTICS_VERSION` finally MEANS something
 *     different from `>= PERSISTED_VERSION`. Substituting the latter — the exact defect
 *     CP-036 §8.1 named — would refuse reset fields to every v5 sidecar already on disk,
 *     which is every session written before this bump. While both were 5 that substitution
 *     failed NOTHING (measured at CP-040 4e: 1917 pass, 0 fail); it is now pinned
 *     two-sided by `v4-migration.test.ts`'s SEAM 3.
 *   - Raising this constant to 6 would be the same loss by the other route. It must move
 *     only when reset's field SEMANTICS are repaired again — never to track currency.
 */
export const RESET_SEMANTICS_VERSION = 5

// `REGION_STATE_VERSION` is homed in `migration.ts` beside `V4_CONVERSION_VERSION`, for the
// reason that constant's own docblock records: this module imports that one for the loader's
// fail-closed, so the reverse import would close a cycle.

/**
 * RESOLVED PER CALL, NOT AT MODULE EVAL — and the difference is a correctness property of the
 * test suite rather than a style preference.
 *
 * These three were `const`s computed when this module first evaluated. Production never notices:
 * `XDG_DATA_HOME` is fixed by the launcher before the process starts and never changes. A TEST
 * notices sharply. ES imports hoist, so a test file that statically imports anything reaching
 * this module has already frozen the base by the time its `before()` hook can set
 * `process.env.XDG_DATA_HOME` — and every write then lands in the operator's REAL deployed
 * corpus at `<XDG_DATA_HOME>/opencode/storage/plugin/icm`.
 *
 * That is not hypothetical. `context-accounting-bootstrap.test.ts` wrote `ses_bootstrap.json`
 * into the live 3,244-file corpus on every suite run, and the v6 bump made the consequence worse
 * in kind: the file it leaves is stamped at a version the DEPLOYED v3 build hard-refuses. The
 * four test files that dodged it did so only because their paths happen not to reach a write, so
 * they were one added assertion away from the same behaviour.
 *
 * FOUR EXISTING TEST FILES ALREADY CARRY A COMMENT ABOUT THE HOISTING HAZARD and pay for it with
 * dynamic `await import()` in `before()`. That workaround is what this removes: with the base
 * resolved at call time, setting the env var in `before()` is sufficient however the module was
 * imported. Fixing the coupling is strictly better than five more files repeating the workaround
 * — it also covers the test nobody has written yet.
 *
 * Cost is one `join()` per persistence call, on a path that touches the filesystem anyway.
 *
 * ⚠ A TEST THAT SETS THIS ENV MUST NOT RESTORE IT, and the reason is structural rather than
 * stylistic — "restore what you changed" is the reflex, and here it re-opens the corpus.
 * `saveSessionState` awaits `ensureStorageDir()` and only THEN resolves `getSessionFilePath()`
 * (see both call sites below), and saves are fire-and-forget through the DD-6 write queue. So a
 * test that restores the env in an `after()` hook hands the live path back precisely during that
 * await: the temp tree gets created, the yield lets the hook run, and the write lands in the
 * operator's real corpus anyway. Measured, not theorised — the first form of this fix restored
 * the env and `ses_bootstrap.json` still appeared live, with the temp dir created and empty.
 * Each test file runs in its own child process under `node --test`, so there is nothing for a
 * restore to protect.
 */
const storageBase = (): string =>
    join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "opencode",
        "storage",
        "plugin",
    )
const storageDir = (): string => join(storageBase(), "icm")
// Migration fallback: legacy DCP storage directory for existing sessions
const legacyStorageDir = (): string => join(storageBase(), "dcp")

async function ensureStorageDir(): Promise<void> {
    const dir = storageDir()
    if (!existsSync(dir)) {
        await fs.mkdir(dir, { recursive: true })
    }
}

export function getSessionFilePath(sessionId: string): string {
    return join(storageDir(), `${sessionId}.json`)
}

function getLegacySessionFilePath(sessionId: string): string {
    return join(legacyStorageDir(), `${sessionId}.json`)
}

// Per-session write queue (DD-6): chains each session's saves so an older
// fire-and-forget write can never land after — and overwrite — a newer one (the
// stale-snapshot rollback that intermittently reproduces ISSUE-6). Settled tails
// retire only if no later operation has replaced them.
const saveQueues = new Map<string, Promise<void>>()

/** Shared serial lane, including candidate publication. Register synchronously, before I/O.
 * This is process-local exclusion, not a lock against external processes. */
export function withSessionPersistenceQueue<T>(
    sessionId: string,
    work: () => Promise<T>,
): Promise<T> {
    const previous = saveQueues.get(sessionId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(work)
    const tail = result.then(
        () => undefined,
        () => undefined,
    )
    saveQueues.set(sessionId, tail)
    void tail.then(() => {
        if (saveQueues.get(sessionId) === tail) saveQueues.delete(sessionId)
    })
    return result
}

// Inert until a candidate transaction publishes. Old serialized saves queued during that
// transaction must not overwrite it. Lane 6 replaces these writers, never removes the fence
// to let old snapshots through. No production caller currently publishes a candidate.
const candidatePublishedSessions = new Set<string>()
export function fenceV6WritesAfterCandidatePublication(sessionId: string): void {
    candidatePublishedSessions.add(sessionId)
}
function assertV6WriteAllowed(sessionId: string): void {
    if (candidatePublishedSessions.has(sessionId)) {
        throw new Error("Output-authority publication is unresolved; current saves are fenced")
    }
}

// Process-local handoff from the decode boundary to live restore. Conversion is pure and the
// returned object is fresh, so identity records exactly which restore owes the coalesced marker
// write without adding a persisted field or weakening the decode union.
const compressionAuthorityConvertedOnLoad = new WeakSet<object>()
export function consumeCompressionAuthorityConversion(
    state: DecodedPersistedSessionState,
): boolean {
    const converted = compressionAuthorityConvertedOnLoad.has(state)
    if (converted) compressionAuthorityConvertedOnLoad.delete(state)
    return converted
}

// Physical temp-write+rename, extracted as an overridable seam so tests can deterministically
// delay or fail the write to exercise the DD-6 per-session-queue ordering and atomic-rename
// guarantees (audit F4). Production always uses the default; NOT public API.
type PhysicalWriteFn = (tmpPath: string, filePath: string, content: string) => Promise<void>
const defaultPhysicalWrite: PhysicalWriteFn = async (tmpPath, filePath, content) => {
    await fs.writeFile(tmpPath, content, "utf-8")
    await fs.rename(tmpPath, filePath)
}
let physicalWrite: PhysicalWriteFn = defaultPhysicalWrite
/** Test-only seam (audit F4): install a wrapper around the physical temp-write+rename; null restores the default. */
export function __setPhysicalWriteForTests(fn: PhysicalWriteFn | null): void {
    physicalWrite = fn ?? defaultPhysicalWrite
}

/**
 * Atomic single write (DD-6): serialize to a UNIQUE temp path then rename. The unique
 * suffix (pid + uuid) prevents two writers clobbering each other's temp; rename is
 * atomic on the same filesystem, so a concurrent reader never sees a half-written JSON
 * (a torn file → JSON.parse → null → the ISSUE-6 triple-zero).
 */
async function writeStateFile(
    sessionId: string,
    content: string,
    logger: Logger,
    byteLength: number,
    extractDistillEntries: number,
): Promise<void> {
    if (JSON.parse(content).persistedVersion !== PERSISTED_VERSION) {
        throw new Error("Current writer refuses non-v7 snapshots")
    }
    assertV6WriteAllowed(sessionId)
    await ensureStorageDir()
    const filePath = getSessionFilePath(sessionId)
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    await physicalWrite(tmpPath, filePath, content)
    // Sidecar signals (DD-6 / DD-2 GC residual): watch persisted-state growth and the
    // extractDistillReplacements entry count empirically — informs the deferred-GC decision
    // without adding per-step GC.
    logger.info("Saved session state to disk", {
        sessionId,
        bytes: byteLength,
        extractDistillEntries,
    })
}

/**
 * CP-ctx-068 R2 - the accumulation anchor a save writes.
 *
 *  - While a resume rebuild is pending (`accumulationNeedsDerive`), the restored anchor unchanged:
 *    nothing has been rebuilt against it yet.
 *  - Otherwise, while the in-process anchor is defined - including the re-anchor-pending state
 *    after a reset or compaction, which keeps the old anchor with a zeroed counter -
 *    `max(0, lastTokenCount - accumulationCounter)` when a count is known, and the in-process
 *    anchor when it is not. The floor is logged (`Accumulation anchor clamped at save`).
 *  - Omitted while the in-process anchor is undefined: accounting deliberately grants that state
 *    no anchor yet, and saving the count there would give a held count withheld currency.
 *
 * Save side only. The in-process anchor is read solely by the resume rebuild, its presence checks
 * and this function, so the saved value changes no in-process decision.
 */
export function effectiveAccumulationAnchor(
    sessionState: SessionState,
    logger?: Pick<Logger, "debug">,
): number | undefined {
    const anchor = sessionState.accumulationAnchor
    if (anchor === undefined) return undefined
    if (sessionState.accumulationNeedsDerive) return anchor
    const count = sessionState.contextAwareness.lastTokenCount
    if (count === null) return anchor
    const effective = count - sessionState.accumulationCounter
    if (effective < 0) {
        logger?.debug("Accumulation anchor clamped at save", {
            lastTokenCount: count,
            accumulationCounter: sessionState.accumulationCounter,
        })
        return 0
    }
    return effective
}

export function snapshotPersistedSessionState(
    sessionState: SessionState,
    sessionName?: string,
    logger?: Pick<Logger, "debug">,
): CandidateV7Envelope {
    // A refused restore is not an empty session. This also fences snapshots after a
    // process restart, where the process-local publication fence no longer exists.
    if (sessionState.persistedStateUnreadable) {
        throw new PersistedStateError(
            sessionState.persistedStateUnreadable,
            sessionState.sessionId ?? "unknown",
            getSessionFilePath(sessionState.sessionId ?? "unknown"),
        )
    }
    // Startup normalization/publication is atomic before live install. Current snapshots
    // carry v7 only; the unreadable-state guard above prevents a refused restore becoming
    // an empty overwrite. Historical conversion input never enters SessionState.
    const currentManage = {
        regionRevisions: sessionState.manage.regionRevisions,
        regionEvidence: sessionState.manage.regionEvidence,
    }
    // `modernArithmetic` now only hides modern totals from `stats` (CP-ctx-068 R2 retired its
    // anchor and hold gates).
    const modernArithmetic =
        sessionState.ordinaryCounterEpoch !== null &&
        !hasLegacyOrdinaryArithmetic(sessionState.ordinaryCounterEpoch)
    const effectiveAnchor = effectiveAccumulationAnchor(sessionState, logger)
    const epochTotals = { ...sessionState.stats.epochTotals }
    if (
        sessionState.stats.counterEpoch &&
        isValidOrdinaryCounterEpoch(sessionState.stats.counterEpoch) &&
        !hasLegacyOrdinaryArithmetic(sessionState.stats.counterEpoch)
    ) {
        epochTotals[sessionState.stats.counterEpoch] = {
            manageTokenCounter: sessionState.stats.manageTokenCounter,
            totalManageTokens: sessionState.stats.totalManageTokens,
        }
    }
    const persistedStats = modernArithmetic
        ? {
              manageTokenCounter: 0,
              totalManageTokens: 0,
              counterEpoch: sessionState.ordinaryCounterEpoch!,
              ...(Object.keys(epochTotals).length > 0 ? { epochTotals } : {}),
          }
        : {
              ...sessionState.stats,
              ...(Object.keys(epochTotals).length > 0 ? { epochTotals } : {}),
          }
    const common = {
        sessionName: sessionName,
        isSubAgent: sessionState.isSubAgent,
        agentName: sessionState.agentName,
        // DD-2/B1: serialize the callID->distillation Map. Travels in the SAME snapshot
        // as manage.toolIds (S38 atomicity) so resume cannot downgrade a distilled item.
        // CP-ICM-overflow-protection: persist only call IDs + metadata needed to re-apply
        // byte-stable in-place notices. Raw outputs remain in OpenCode session storage.
        overflowWithheldCallIds: [...sessionState.overflowWithheldCallIds],
        overflowWithheldOutputs: Object.fromEntries(sessionState.overflowWithheldOutputs),
        // CP-040 §4.7 — the region sibling travels in the SAME snapshot, which is the point.
        // Split across two writes, a restart could restore keys whose entries were not yet
        // durable, and the reapply walk would then find a withheld key it cannot build a notice
        // for: the region would silently revert to raw with no record that it had been withheld.
        overflowWithheldRegionKeys: [...sessionState.overflowWithheldRegionKeys],
        overflowWithheldRegions: Object.fromEntries(sessionState.overflowWithheldRegions),
        stats: persistedStats,
        ...(sessionState.ordinaryCounterEpoch !== null
            ? { ordinaryCounterEpoch: sessionState.ordinaryCounterEpoch }
            : {}),
        ...(sessionState.acceptedReadingBinding !== null
            ? { acceptedReadingBinding: structuredClone(sessionState.acceptedReadingBinding) }
            : {}),
        contextAwareness: {
            usableCapacity: sessionState.contextAwareness.usableCapacity,
            activated: sessionState.contextAwareness.activated,
            criticalActive: sessionState.contextAwareness.criticalActive,
            // S83-A: this persisted managementPhaseActive is DIAGNOSTIC — never PHASE AUTHORITY.
            // restoreFromPersistence (state.ts) never restores a phase from it, and the on-disk
            // value can CONTRADICT live runtime state; readers and tools MUST treat live runtime
            // state as authoritative and must not infer phase from this field. Its one consumer
            // is CP-ctx-068 R4, which reads it beside a current-epoch init-control record as
            // EVIDENCE FOR THE INIT LATCH: a `true` saved by `init-management` before it opened
            // its phase means that phase was open at the last save.
            managementPhaseActive: sessionState.contextAwareness.managementPhaseActive,
            managementCycleCount: sessionState.contextAwareness.managementCycleCount,
            lastManagementTimestamp: sessionState.contextAwareness.lastManagementTimestamp,
            // §9.4 F2-FIRST-PROJECTION — persisted-literal constructor 1 of 2 carries the
            // inherited-reading cutoff. Presence-guarded: written only while armed, so an
            // ordinary session's bytes are unchanged and an absent key means "none inherited".
            ...(sessionState.contextAwareness.inheritedReadingCutoff !== undefined
                ? { inheritedReadingCutoff: sessionState.contextAwareness.inheritedReadingCutoff }
                : {}),
            // CP-ctx-068 R2 - the hold is saved on every currency route. CP-ctx-053 7.6 withheld it
            // (and the anchor) under modern arithmetic for the pre-C reader, which refuses every
            // version-7 file; each later reader ignores both when the epoch is modern.
            ...(sessionState.contextAwareness.postManagementBaseline?.active
                ? {
                      postManagementBaseline: {
                          active: true,
                          ...(sessionState.contextAwareness.postManagementBaseline.removalGuard
                              ? {
                                    removalGuard:
                                        sessionState.contextAwareness.postManagementBaseline
                                            .removalGuard,
                                }
                              : {}),
                          baselineCount:
                              sessionState.contextAwareness.postManagementBaseline.baselineCount,
                          baselineUsagePct:
                              sessionState.contextAwareness.postManagementBaseline.baselineUsagePct,
                          anchorMessageId:
                              sessionState.contextAwareness.postManagementBaseline.anchorMessageId,
                          anchorCreatedAt:
                              sessionState.contextAwareness.postManagementBaseline.anchorCreatedAt,
                          // CP-ICM-reasoning-token-overflow-accounting (§2.3): persist R_prev with
                          // the baseline (v3). A round-trip rehydrates it; its absence in a v2 file
                          // is the legacy signal for the restore fail-safe.
                          overflowReasoningCarry:
                              sessionState.contextAwareness.postManagementBaseline
                                  .overflowReasoningCarry,
                      },
                  }
                : {}),
        },
        // messageRefs NOT persisted — re-derived by assignMessageRefs.
        checkpointEpoch: sessionState.checkpointEpoch,
        resetCount: sessionState.resetCount,
        // accumulationCounter is DERIVED on resume — persist the anchor, not the counter.
        // CP-ctx-068 R2: the EFFECTIVE anchor, on every currency route; omitted while the
        // in-process anchor is undefined (a currency established without a clean reading).
        ...(effectiveAnchor !== undefined ? { accumulationAnchor: effectiveAnchor } : {}),
        capacityManagementOccurred: sessionState.capacityManagementOccurred,
        // One-shot gates travel with their partner latch (restore is paired).
        initManagementUsedThisEpoch: sessionState.initManagementUsedThisEpoch,
        // §4.12 QF-3 — persisted-literal constructor 1 of 2 (the other is `remapForkedState`).
        // The count was 3 while `migratePersistedStateToV4` was named as the third; it is not
        // one — it MUTATES live state field by field rather than constructing a literal, so it
        // cannot omit a field by forgetting to write it, which is the whole hazard this pair
        // enumeration exists to fence. Miscounting it invited the reader to audit a site that
        // is structurally safe while implying the enumeration was longer than it is.
        // Omitted rather than written as `null` when there is no outstanding command, so an
        // absent key and "no record" are the same fact.
        ...(sessionState.initControlRecord
            ? { initControlRecord: sessionState.initControlRecord }
            : {}),
        resetNoticeShown: sessionState.resetNoticeShown,
        // Stamp the current shape. Loading an older file then re-saving rewrites it in the
        // current schema (legacy keys dropped, overflow metadata normalized) — EXCEPT while
        // the §16 conversion is pending, when the file keeps its pre-v4 stamp so the next
        // start converts it instead of reading unconverted emptiness as authority.
        // CP-036 §8.1 — the pending-conversion stamp is pinned to the CONVERSION version, not
        // to "one below current". It formerly read `PERSISTED_VERSION - 1`, which was correct
        // only while current was 4. At 5 that expression yields 4 — a file still awaiting the
        // v3→v4 conversion would claim to have COMPLETED it, and the next load would read its
        // empty journal and empty floor as authoritative. That is the exact trap §16 names:
        // "never merely stamped". Anchored here, the claim stays truthful across every future
        // bump. (Caught by `state-persistence.test.ts`'s forward-migration fixture.)
        lastUpdated: new Date().toISOString(),
    }
    const current: CandidateV7Envelope = {
        persistedVersion: PERSISTED_VERSION,
        outputRepresentationAuthority: "journal",
        graph: structuredClone(sessionState.outputAuthority),
        // Optional metadata is omitted, not represented as non-JSON undefined. The graph
        // itself is never JSON-normalized: its strict serializer rejects malformed fields.
        session: JSON.parse(JSON.stringify({ ...common, manage: currentManage })),
    }
    return current
}

export async function savePersistedSessionState(
    sessionId: string,
    state: CandidateV7Envelope,
    logger: Logger,
    // Fork's independently constructed full replacement may preserve an unreadable old
    // target as opaque backup bytes. Absence/false retains derived-source admission.
    options: { backupExisting?: boolean; raw: readonly WithParts[] },
): Promise<boolean> {
    try {
        assertV6WriteAllowed(sessionId)
        const bytes = serializeCandidateV7(state, options.raw)
        const content = Buffer.from(bytes).toString("utf8")
        const owned = decodeCandidateV7(bytes, options.raw)
        await ensureStorageDir()
        const filePath = getSessionFilePath(sessionId)
        let original: Buffer | undefined
        try {
            original = await fs.readFile(filePath)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        if (original) {
            // Reuse the validated backup/publication transaction. Never rename the old
            // canonical file away before knowing the replacement can publish.
            const transaction = new CandidateSidecarTransaction(
                original,
                options.raw,
                owned,
                options.backupExisting === true ? "fork-full-replacement" : "derived",
            )
            const result = await transaction.publish(sessionId, sidecarStorage(filePath))
            if (result.status !== "published" && result.status !== "published-after-error") {
                logger.error("Fork authority publication refused", {
                    sessionId,
                    status: result.status,
                    backup: result.backup,
                })
                return false
            }
            candidatePublishedSessions.delete(sessionId)
            return true
        }
        await withSessionPersistenceQueue(sessionId, () =>
            writeStateFile(sessionId, content, logger, Buffer.byteLength(content, "utf8"), 0),
        )
        return true
    } catch (error) {
        logger.error("Failed to save persisted session state", {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
        })
        return false
    }
}

/**
 * CP-008 §14 (session-deletion cleanup): remove a session's persisted sidecar(s) when
 * OpenCode deletes the session (plugin `event` hook, event type "session.deleted"). Best-effort —
 * `force: true` makes an already-absent file a clean no-op, and no path throws to the caller.
 *
 * Removes BOTH the current `icm/{id}.json` and the legacy `dcp/{id}.json` sidecar (independently,
 * so one failing does not skip the other) to clean pre-rename orphans in the same pass.
 *
 * Robustness for a destructive op:
 *   - Path confinement: refuses any sessionId whose sidecar would resolve outside its storage dir
 *     (real OpenCode `ses_...` ids never do; this blocks path separators / `..` before any unlink).
 *   - Joins the same persistence lane as writes/publication. Publication fences retire only
 *     after BOTH sidecars were deleted successfully. An ordinary in-memory reset does not
 *     retire a fence: it has not removed the higher-version disk authority. The existing
 *     inactive-session/exclusive-writer precondition remains; a later submitted save is not
 *     cancelled by deletion.
 */
export async function deleteSessionState(sessionId: string, logger: Logger): Promise<boolean> {
    const primaryPath = getSessionFilePath(sessionId)
    const legacyPath = getLegacySessionFilePath(sessionId)
    if (dirname(primaryPath) !== storageDir() || dirname(legacyPath) !== legacyStorageDir()) {
        logger.warn("Refusing to delete ICM state for a non-path-safe session ID", { sessionId })
        return false
    }

    return withSessionPersistenceQueue(sessionId, async () => {
        const existed = existsSync(primaryPath) || existsSync(legacyPath)
        const results = await Promise.allSettled([
            fs.rm(primaryPath, { force: true }),
            fs.rm(legacyPath, { force: true }),
        ])
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
        if (failures.length > 0) {
            logger.error("Failed to delete persisted session state", {
                sessionId,
                errors: failures.map((f) => f.reason?.message ?? String(f.reason)),
            })
            return false
        }
        candidatePublishedSessions.delete(sessionId)
        if (existed) {
            logger.info("Deleted ICM session state after session deletion", { sessionId })
        }
        return true
    })
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    raw: readonly WithParts[],
    sessionName?: string,
): Promise<boolean> {
    if (!sessionState.sessionId) {
        return false
    }
    const sessionId = sessionState.sessionId

    // Snapshot the persisted shape SYNCHRONOUSLY at call time (DD-6 ordering): capture
    // state-as-of-now BEFORE queuing, so the newest call writes the newest content and
    // the per-session queue preserves submission order.
    let content: string
    let byteLength: number
    let extractDistillEntries: number
    try {
        const state = snapshotPersistedSessionState(sessionState, sessionName, logger)
        content = Buffer.from(serializeCandidateV7(state, raw)).toString("utf8")
        byteLength = Buffer.byteLength(content, "utf-8")
        extractDistillEntries = 0
    } catch (error: any) {
        logger.error("Failed to serialize session state", {
            sessionId,
            error: error?.message,
        })
        return false
    }

    return enqueueSerializedWrite(sessionId, content, byteLength, extractDistillEntries, logger)
}

/**
 * Queue an ALREADY-SERIALIZED snapshot for writing (DD-6 ordering), returning whether it
 * landed.
 *
 * Extracted so a caller with an explicit CANDIDATE literal — §4.12's persist-before-live-swap
 * for `init-management` — writes through the SAME per-session queue as the ordinary snapshot
 * path. All saved-state writes, including `savePersistedSessionState`, now share that lane.
 * Candidate v7 publication also fences subsequent incumbent v6 snapshots: serialization
 * alone cannot prevent a pre-install snapshot queued later from overwriting new authority.
 *
 * Chains synchronously (no `await` before touching `saveQueues`), preserving the
 * snapshot-then-queue submission ordering the caller above documents.
 */
function enqueueSerializedWrite(
    sessionId: string,
    content: string,
    byteLength: number,
    extractDistillEntries: number,
    logger: Logger,
): Promise<boolean> {
    // Tolerate a prior write's failure so the chain never deadlocks, but always run THIS
    // write after the previous one (submission order).
    const thisWrite = withSessionPersistenceQueue(sessionId, () =>
        writeStateFile(sessionId, content, logger, byteLength, extractDistillEntries),
    )

    return thisWrite.then(
        () => true,
        (error: any) => {
            logger.error("Failed to save session state", {
                sessionId,
                error: error?.message,
            })
            return false
        },
    )
}

/**
 * §4.12 — write an explicit persisted CANDIDATE through the ordinary per-session queue.
 *
 * The one caller is `init-management`, whose candidate is "current state, plus the latch and
 * the `InitControlRecord` this command is about to install". Persisting it before the live
 * swap is what makes "did not persist ⇒ did not apply" true by construction (ML-3's
 * ordering) for the one branch control ICM keeps on disk.
 */
export async function saveCandidateSessionState(
    sessionId: string,
    candidate: CandidateV7Envelope,
    logger: Logger,
    raw: readonly WithParts[],
): Promise<boolean> {
    let content: string
    let byteLength: number
    try {
        content = Buffer.from(serializeCandidateV7(candidate, raw)).toString("utf8")
        byteLength = Buffer.byteLength(content, "utf-8")
    } catch (error: any) {
        logger.error("Failed to serialize candidate session state", {
            sessionId,
            error: error?.message,
        })
        return false
    }
    const extractDistillEntries = 0
    return enqueueSerializedWrite(sessionId, content, byteLength, extractDistillEntries, logger)
}

/**
 * Mark session state dirty so the coalesced end-of-step flush (CP A1) persists it.
 * `reason` documents the triggering set-site for auditability/grep — every
 * persisted-field mutation routes through here so a future set-site cannot silently
 * miss the flag.
 */
export function markPersistPending(state: SessionState, reason: string): void {
    state.persistPending = true
    state.persistPendingReason = reason // surfaced in the flush debug log (audit F8)
}

/**
 * Coalesced end-of-step persistence flush (CP A1). Called fire-and-forget at the end of the
 * message-transform handler when persistPending is set.
 *
 * Optimistic clear (audit F1): clear persistPending SYNCHRONOUSLY before the await, then re-arm
 * only on write failure. saveSessionState captures its snapshot synchronously (before its first
 * await), so clearing the transient flag first cannot drop persisted content. This eliminates the
 * race where a set-site firing during an in-flight flush re-marks the flag and the older flush's
 * success then clears that just-set mark — which could otherwise silently drop a lifecycle save
 * (e.g. activated=true) and reproduce ISSUE-6 on a restart.
 */
export async function flushPendingPersistence(
    state: SessionState,
    logger: Logger,
    raw: readonly WithParts[],
): Promise<void> {
    if (!state.persistPending || !state.sessionId) {
        return
    }
    // Observability (audit F8): record which set-site armed this flush in the per-session log.
    logger.debug("Flushing pending persistence", { reason: state.persistPendingReason })
    state.persistPending = false
    const ok = await saveSessionState(state, logger, raw)
    if (!ok) {
        state.persistPending = true
    }
    // Persistence HEALTH, which the re-arm above cannot express on its own: `persistPending`
    // is equally true for ordinary dirtiness, and `persistPendingReason` still carries the
    // original set-site string because the re-arm never rewrites it. The overflow preflight
    // reads this synchronously to decide whether auto-applying a queue it cannot persist-first
    // is safe (§9 rule 7). Cleared on the first success, so health recovers by itself.
    state.persistFailedOutstanding = !ok
}

/**
 * CP-ICM-schema-coherence: normalize a legacy `prune`-keyed snapshot to the current `manage`
 * schema on load. The prune→manage rename changed the serialized container key and the two stats
 * keys; a pre-rename session file (written by an earlier ICM/DCP build) still carries
 * `prune`/`pruneTokenCounter`/`totalPruneTokens`. Map them forward so the typed load paths
 * (validation, restore, aggregation) see only `manage`. Presence-guarded — the new key is filled
 * ONLY when absent, so a current-schema file is untouched. Runs on the raw parsed object BEFORE
 * any typed access (it is intentionally NOT typed as PersistedSessionState). Behavioral: the
 * container shim keeps previously-removed content suppressed across the rename (else a legacy
 * session's removed set fails to load and the content reappears → context bloat + cache
 * invalidation); the stats shim preserves cumulative display totals.
 */
export function normalizeLegacyPersisted(parsed: any): any {
    if (!parsed || typeof parsed !== "object") {
        return parsed
    }
    // Container key: legacy `prune` → `manage` (the prune tool is now one of four management writers)
    if (parsed.prune && !parsed.manage) {
        parsed.manage = parsed.prune
        delete parsed.prune
    }
    // Stats keys: legacy pruneTokenCounter/totalPruneTokens → manageTokenCounter/totalManageTokens
    const stats = parsed.stats
    if (stats && typeof stats === "object") {
        if (stats.pruneTokenCounter !== undefined && stats.manageTokenCounter === undefined) {
            stats.manageTokenCounter = stats.pruneTokenCounter
        }
        if (stats.totalPruneTokens !== undefined && stats.totalManageTokens === undefined) {
            stats.totalManageTokens = stats.totalPruneTokens
        }
        // The aliases are an input grammar, not a second in-memory schema. CP-ctx-054's
        // historical transaction closes the normalized stats object before publishing v7;
        // retaining these keys there makes an otherwise valid pre-rename sidecar unreadable.
        delete stats.pruneTokenCounter
        delete stats.totalPruneTokens
    }
    return parsed
}

const pendingLoadedMigrations = new WeakMap<
    CandidateV7Envelope,
    {
        transaction: CandidateSidecarTransaction
        storage: CandidateSidecarStorage
        path: string
    }
>()

function sidecarStorage(path: string): CandidateSidecarStorage {
    return {
        readCanonical: () => fs.readFile(path),
        writeExclusive: async (kind, content) => {
            const handle = `${path}.${randomUUID()}.${kind === "backup" ? "bak" : "tmp"}`
            await fs.writeFile(handle, content, { flag: "wx" })
            return handle
        },
        read: (handle) => fs.readFile(handle),
        publish: (handle) => fs.rename(handle, path),
    }
}

/** Decode/preparation only. Restore owns publication AFTER every install allocation.
 * Version 7 never visits the legacy decoder, including a valid empty graph. */
export async function loadSessionState(
    sessionId: string,
    logger: Logger,
    raw: readonly WithParts[],
): Promise<CandidateV7Envelope | null> {
    let path = getSessionFilePath(sessionId)
    try {
        let bytes: Buffer
        try {
            bytes = await fs.readFile(path)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            path = getLegacySessionFilePath(sessionId)
            try {
                bytes = await fs.readFile(path)
            } catch (legacyError) {
                if ((legacyError as NodeJS.ErrnoException).code === "ENOENT") return null
                throw legacyError
            }
        }
        const version = JSON.parse(bytes.toString("utf8"))?.persistedVersion
        if (version === 7) return structuredClone(decodeCandidateV7(bytes, raw))
        if (raw === undefined) {
            throw new PersistedStateError(
                "historical migration requires fresh raw evidence",
                sessionId,
                path,
            )
        }
        const transaction = new CandidateSidecarTransaction(bytes, raw)
        const envelope = transaction.snapshot().candidate
        // All handles are owned by this one captured sidecar. Existing single-writer XDG
        // ownership is required; read+rename does not exclude another process.
        const storage = sidecarStorage(path)
        pendingLoadedMigrations.set(envelope, { transaction, storage, path })
        return envelope
    } catch (error) {
        logger.error("Refused canonical saved state", { sessionId })
        if (error instanceof PersistedStateError) {
            // BIND THE REAL SIDECAR PATH, because the refusal's recovery sentence is the user's
            // whole route back. `PersistedStateError` bakes its `filePath` argument into that
            // sentence at construction ("restore the verified backup of ${filePath}"), and the
            // candidate module's inner validators hold no path of their own, so they pass a
            // LABEL there (`output-authority-transaction-candidate.ts:307,362,443`). A refusal
            // raised through them therefore told the user to restore `injected-sidecar` - a file
            // that does not exist. These validators trade availability for integrity, so a
            // recovery instruction naming a nonexistent file is the worst moment to be wrong.
            //
            // Bound HERE because this is the first frame holding the real path, and DELIBERATELY
            // NARROW: only a recognized synthetic label is rebound, so an error already carrying
            // a genuine path (every `persistence.ts` construction site) is rethrown untouched and
            // no other error handling changes. `detail` is preserved exactly; the session id is
            // taken from this frame because the inner sites pass a synthetic one too ("candidate",
            // "historical-upgrade") and carrying that forward would preserve a second falsehood.
            const syntheticPath =
                error.filePath === "injected-sidecar" || error.filePath === "original-sidecar"
            throw syntheticPath ? new PersistedStateError(error.detail, sessionId, path) : error
        }
        if (error instanceof DuplicateHistoricalBlockIdsError) {
            logger.warn("Refused duplicate block IDs in historical saved state", {
                sessionId,
                duplicateBlockIds: error.blockIds,
            })
            throw new PersistedStateError(error.message, sessionId, path)
        }
        throw new PersistedStateError(
            "invalid or unreadable canonical saved state",
            sessionId,
            path,
        )
    }
}

/** Called only after restore has prepared the owned installation object. No caller hook
 * runs after publication; the caller performs only its prepared plain-field swap. */
export async function completeLoadedStatePublication(
    sessionId: string,
    envelope: CandidateV7Envelope,
): Promise<void> {
    const pending = pendingLoadedMigrations.get(envelope)
    if (!pending) return
    const result = await pending.transaction.publish(sessionId, pending.storage)
    if (result.status !== "published" && result.status !== "published-after-error") {
        throw new PersistedStateError(
            `authority publication ${result.status}; verified backup: ${result.backup ?? "not established"}`,
            sessionId,
            pending.path,
        )
    }
    pendingLoadedMigrations.delete(envelope)
    // Positive publication retires the in-flight fence; indeterminate publication does not.
    // Non-v7 snapshots remain independently refused by the current writer.
    candidatePublishedSessions.delete(sessionId)
}

/** Named legacy decoder; never the current startup/serializer route. */
export async function loadLegacySessionState(
    sessionId: string,
    logger: Logger,
): Promise<DecodedPersistedSessionState | null> {
    let filePath = getSessionFilePath(sessionId)
    try {
        // Only ENOENT proves absence. existsSync also returns false for some access
        // failures, which must not become permission to initialize/overwrite empty.
        let content: string
        try {
            content = await fs.readFile(filePath, "utf-8")
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            filePath = getLegacySessionFilePath(sessionId)
            try {
                content = await fs.readFile(filePath, "utf-8")
            } catch (legacyError) {
                if ((legacyError as NodeJS.ErrnoException).code === "ENOENT") return null
                throw legacyError
            }
        }
        return decodeLegacySessionBytes(Buffer.from(content, "utf8"), sessionId, logger, filePath)
    } catch (error) {
        if (error instanceof PersistedStateError) throw error
        throw new PersistedStateError("saved-state read failed", sessionId, filePath)
    }
}

/** Incumbent historical decoder shared by reads and the original-byte-bound transaction. */
export function decodeLegacySessionBytes(
    bytes: Uint8Array,
    sessionId: string,
    logger: Logger,
    filePath: string,
): DecodedPersistedSessionState {
    try {
        const content = Buffer.from(bytes).toString("utf8")
        // CP-ICM-schema-coherence: forward-migrate a legacy `prune`-keyed file before the typed read.
        const parsed = normalizeLegacyPersisted(JSON.parse(content))
        // §4.12 row 4 — BEFORE any typed access or repair. A malformed or future v4 file is
        // refused outright: this throws past the catch below (which would otherwise return
        // null and hand the caller a silent empty initialization) and past the block-ID
        // assignment (which would otherwise renumber a graph it must not touch).
        validatePersistedV4(parsed, 6, sessionId, filePath)
        let state = parsed as DecodedPersistedSessionState

        if (!state || !state.manage || !Array.isArray(state.manage.toolIds) || !state.stats) {
            throw new PersistedStateError("invalid saved-state envelope", sessionId, filePath)
        }

        // CP-ctx-056 §4.3 (R-3) — VALIDATE THE PRE-v6 SUMMARY INPUT BEFORE THE FILTER BELOW.
        //
        // The filter is lossy and silent by construction: it drops entries whose anchor or body
        // is not a string, and replaces a present non-array collection with `[]`. Once that has
        // run, no later validator can know a summary was discarded — every downstream gate sees a
        // well-formed shorter list. The loss is not recoverable from the surviving bytes either:
        // migration keeps the omission floor whole (`migrateLegacyFloor`), and
        // `legacyRecordsFromV3` has no per-summary omission set, so a pre-v4 envelope carrying one
        // malformed summary and a non-empty legacy omission floor yields a v7 candidate that omits
        // messages with no summary record standing for them. Neither deleting "its" floor entries
        // nor inventing a summary is possible from these bytes, so refusal is the only honest
        // outcome — the file keeps its exact original bytes for a separately authorized recovery.
        //
        // SCOPED TO VERSIONS 0-5 BY THE ENVELOPE'S OWN VERSION, not by call site. Version 6 has
        // its own strict entrance (`normalizeCandidateV6Bytes`, which rejects malformed PRESENT
        // summaries before bridging and high-water recovery), and that entrance is an absorbed
        // boundary and a preservation control — not a surface this repair tightens. Gating on the
        // version rather than on the caller is what keeps the separate legacy-v6 projection
        // (`loadLegacySessionState`, which has no current `lib/` caller) unaffected even though
        // this helper's filter is not itself version-limited.
        //
        // ABSENT stays absent: a missing collection keeps its historical empty default below.
        // Empty summary TEXT stays legal — renderability and suppression govern it, and adding a
        // text-nonemptiness policy here would be a new rule smuggled in as a shape check.
        if ((state.persistedVersion ?? 0) <= 5 && Object.hasOwn(state, "compressSummaries")) {
            const summaries = state.compressSummaries as unknown
            if (!Array.isArray(summaries)) {
                throw new PersistedStateError(
                    "compressSummaries is present but is not an array",
                    sessionId,
                    filePath,
                )
            }
            summaries.forEach((entry: unknown, index: number) => {
                // Field path and index plus a type/shape reason — never the summary value, which
                // is agent-authored content and has no place in an error string.
                const at = `compressSummaries[${index}]`
                if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
                    throw new PersistedStateError(`${at} is not an object`, sessionId, filePath)
                }
                const summary = entry as Record<string, unknown>
                if (typeof summary.anchorMessageId !== "string") {
                    throw new PersistedStateError(
                        `${at}.anchorMessageId is not a string`,
                        sessionId,
                        filePath,
                    )
                }
                if (summary.anchorMessageId.length === 0) {
                    throw new PersistedStateError(
                        `${at}.anchorMessageId is empty`,
                        sessionId,
                        filePath,
                    )
                }
                if (typeof summary.summary !== "string") {
                    throw new PersistedStateError(
                        `${at}.summary is not a string`,
                        sessionId,
                        filePath,
                    )
                }
            })
        }

        if (Array.isArray(state.compressSummaries)) {
            const validSummaries = state.compressSummaries.filter(
                (s): s is CompressSummary =>
                    s !== null &&
                    typeof s === "object" &&
                    typeof s.anchorMessageId === "string" &&
                    typeof s.summary === "string",
            )
            if (validSummaries.length !== state.compressSummaries.length) {
                logger.warn("Filtered out malformed compressSummaries entries", {
                    sessionId: sessionId,
                    original: state.compressSummaries.length,
                    valid: validSummaries.length,
                })
            }
            state.compressSummaries = validSummaries
        } else {
            state.compressSummaries = []
        }

        // Backward-compat: assign block IDs to legacy summaries — EX-3, TWO PASSES
        // (reserve every explicit ID, then fill the gaps), never a running maximum. The one
        // definition lives in `compress-journal.ts` and is shared with §16's migration-side
        // half, because two copies of an assignment rule that must agree is the defect.
        //
        // Explicit duplicates already on disk are surfaced, not repaired: renumbering a
        // record whose ID other persisted state may reference would trade a visible
        // collision for a silent mis-binding.
        const { duplicateBlockIds } = assignLegacyBlockIds(state.compressSummaries)
        if (duplicateBlockIds.length > 0) {
            logger.warn("Restored compressSummaries carry duplicate block IDs", {
                sessionId: sessionId,
                duplicateBlockIds,
            })
        }

        // CP-ctx-051 §7.3/§7.5 — current unmarked files (v4-v6) are converted exactly once at
        // the read boundary. Pre-v4 remains raw-dependent and travels to the existing transient;
        // marked files are already authoritative and never re-enter conversion.
        const persistedVersion = state.persistedVersion ?? 0
        if (
            persistedVersion >= V4_CONVERSION_VERSION &&
            state.compressionOmissionAuthority === undefined
        ) {
            const conversion = convertUnmarkedFloor(state as LegacyPersistedSessionState)
            state = conversion.state as PersistedSessionState
            compressionAuthorityConvertedOnLoad.add(state)
            logger.info("Converted unmarked compression omission authority", conversion.summary)
        }

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
            persistedVersion: state.persistedVersion ?? 0,
        })

        return state
    } catch (error: any) {
        // §4.12 row 4 must not be swallowed by the tolerant path below. Returning null here
        // is "no state on disk", which the caller answers by initializing empty — the exact
        // silent outcome a refused file forbids.
        if (error instanceof PersistedStateError) throw error
        // Once an existing sidecar was selected, parse/read failure is unknown or
        // corrupt authority, not evidence of absence. Only the no-file branch above
        // may authorize fresh initialization. Keep the original bytes for recovery.
        throw new PersistedStateError(
            error instanceof SyntaxError ? "invalid saved-state JSON" : "saved-state read failed",
            sessionId,
            filePath,
        )
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
    /** CP-ctx-054: sidecars scanned but not certifiable. With `sessionCount` this partitions
     *  every scanned file, which is why no activity filter sits in front of the counter. */
    unavailableSessionCount?: number
    /** CP-ctx-053: the currency the NUMERIC totals are scoped to. The evidenced current
     *  counts (`totalTools`, `totalMessages`) stay all-era by design. */
    selectedEpoch: string
    omittedEpochSidecars: number
}

/** CP-ctx-051 §7.6 — the era-aware, retained-history message population for one sidecar. */
export function countDistinctManagedMessages(state: any): number {
    const ids = new Set<string>()
    const add = (values: unknown, field: string): void => {
        if (values === undefined) return
        if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
            throw new Error(`${field} is not a string array`)
        }

        for (const value of values) ids.add(value)
    }

    const marker = state?.compressionOmissionAuthority
    if (marker !== undefined && marker !== COMPRESSION_OMISSION_AUTHORITY) {
        throw new Error("invalid compression omission authority")
    }
    add(state?.legacyCompressedMessageIds, "legacyCompressedMessageIds")
    if (marker === undefined) add(state?.manage?.messageIds, "manage.messageIds")
    if (state?.compressJournal !== undefined && !Array.isArray(state.compressJournal)) {
        throw new Error("compressJournal is not an array")
    }
    for (const record of state?.compressJournal ?? []) {
        if (record?.kind === "exact-compress") {
            add(record.omittedMessageIds, "exact-compress.omittedMessageIds")
        }
    }
    return ids.size
}

export async function loadAllSessionStats(
    logger: Logger,
    readRaw: (sessionId: string) => Promise<WithParts[]>,
    selectedEpoch = LEGACY_STATS_EPOCH,
): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
        selectedEpoch,
        omittedEpochSidecars: 0,
    }

    // Scan both ICM and legacy DCP storage directories
    const dirsToScan = [storageDir(), legacyStorageDir()]
    const seenFiles = new Set<string>()

    try {
        for (const dir of dirsToScan) {
            if (!existsSync(dir)) {
                continue
            }

            const files = await fs.readdir(dir)
            const jsonFiles = files.filter((f) => f.endsWith(".json"))

            for (const file of jsonFiles) {
                if (seenFiles.has(file)) continue // Avoid double-counting migrated sessions
                seenFiles.add(file)

                try {
                    const filePath = join(dir, file)
                    const content = await fs.readFile(filePath, "utf-8")
                    const messages = await readRaw(file.slice(0, -5))
                    const bytes = Buffer.from(content, "utf8")
                    const value: unknown = JSON.parse(content)
                    const version =
                        value && typeof value === "object" && "persistedVersion" in value
                            ? value.persistedVersion
                            : undefined
                    // Historical decoding is pure here: a stats read never publishes a migration.
                    const envelope =
                        version === 7
                            ? decodeCandidateV7(bytes, messages)
                            : new CandidateSidecarTransaction(bytes, messages).snapshot().candidate
                    const raw = buildRawMessageIndex(messages)
                    // Admission remains strict and independent. Its unsuppressed structural
                    // replay is not the model's current population after F17 certification.
                    validateOutputAuthorityCandidateGraph(envelope.graph, raw)
                    const compression = deriveCurrentCompressionSnapshot(
                        { outputAuthority: envelope.graph },
                        raw,
                    )
                    const metadata = envelope.session as CurrentSessionMetadata
                    const cutoff = findLastCompactionTimestamp(messages)
                    const compactedCallIds = new Set(
                        raw.orderedToolCallIds.filter((id) => {
                            const parent = raw.toolsByCallId.get(id)!.parentMessageId
                            return raw.messagesById.get(parent)!.info.time.created < cutoff
                        }),
                    )
                    const table = materializeCandidateActiveTable(
                        {
                            state: envelope.graph.outputs,
                            raw,
                            targetCallIds: raw.orderedToolCallIds,
                            compressionView: compression.view,
                            withholdingView: {
                                withheldCallIds: new Set(metadata.overflowWithheldCallIds ?? []),
                                storageOnlyCallIds: new Set(),
                            },
                            nativeCompactionView: { compactedCallIds },
                        },
                        computeOrderedPartIdsFingerprint,
                        compression.commitSurvives,
                    )
                    // CP-ctx-053: the NUMERIC totals carry a currency, so they are read through
                    // the epoch that produced them rather than summed blind. `stats` is not an
                    // output-authority field, so this is the same `stats` record CP-ctx-053 read
                    // off the flat sidecar — only the accessor moved onto the certified envelope.
                    // A non-canonical epoch or malformed tagged map throws into the catch below,
                    // where it is reported as evidence unavailable/invalid rather than silently
                    // contributing a value of unknown currency.
                    const tokens = Number(metadata.stats.totalManageTokens) || 0
                    const pendingTokens = Number(metadata.stats.manageTokenCounter) || 0
                    const epoch = metadata.stats.counterEpoch ?? LEGACY_STATS_EPOCH
                    if (epoch !== LEGACY_STATS_EPOCH && !isValidOrdinaryCounterEpoch(epoch)) {
                        throw new Error("stats.counterEpoch is not canonical")
                    }
                    if (metadata.stats.epochTotals !== undefined) {
                        assertValidOrdinaryEpochTotals(metadata.stats.epochTotals)
                    }
                    const epochTotals = metadata.stats.epochTotals ?? {}
                    const selectedTagged = epochTotals[selectedEpoch]
                    const selectedTokens = selectedTagged
                        ? Number(selectedTagged.totalManageTokens) || 0
                        : epoch === selectedEpoch
                          ? tokens
                          : 0
                    result.totalTokens += selectedTokens
                    // The evidenced counts stay all-era and come from the certified graph, never
                    // from a retired flat store (`manage.toolIds`) or a graph-cardinality proxy.
                    result.totalTools += activeManagedCallIds(table).size
                    result.totalMessages += [...compression.view.omittedMessageIds].filter((id) =>
                        raw.messagesById.has(id),
                    ).length
                    result.sessionCount++
                    const hasOtherEpochActivity =
                        (epoch !== selectedEpoch && (tokens !== 0 || pendingTokens !== 0)) ||
                        Object.entries(epochTotals).some(
                            ([key, totals]) =>
                                key !== selectedEpoch &&
                                ((Number(totals?.totalManageTokens) || 0) !== 0 ||
                                    (Number(totals?.manageTokenCounter) || 0) !== 0),
                        )
                    if (hasOtherEpochActivity) result.omittedEpochSidecars++
                } catch (error) {
                    result.unavailableSessionCount = (result.unavailableSessionCount ?? 0) + 1
                    logger.warn(
                        "Session excluded from replayed statistics: evidence unavailable or invalid",
                        { file, error: error instanceof Error ? error.message : String(error) },
                    )
                }
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}

/**
 * The DURABLE-COUNTER all-time aggregate: `totalManageTokens` is written at application time, so
 * summing it needs no host round-trip and no certified replay.
 *
 * WHY THIS EXISTS BESIDE `loadAllSessionStats` RATHER THAN REPLACING IT. In that function the
 * expensive half — `readRaw` (`:1185`), `buildRawMessageIndex`, graph certification,
 * `deriveCurrentCompressionSnapshot` and `materializeCandidateActiveTable` — exists solely to
 * produce `totalTools` (`:1235`) and `totalMessages` (`:1236`). The token arithmetic below is
 * already counter-only there. `decodeCandidateV7`'s `raw` argument is likewise used at
 * `output-authority-transaction-candidate.ts:440-444` ONLY to certify the graph; the session
 * metadata path (`:420-431`) never consults it. So the counters are readable without messages,
 * with no envelope, migration or graph change.
 *
 * The certified function stays exactly as it was: it remains the only producer of the evidenced
 * `totalTools`/`totalMessages`, and six suites pin that behaviour — including live-versus-dead
 * executor discrimination (`output-authority-live-integration.test.ts:208-214`) and the legacy
 * shim deltas (`schema-migration.test.ts:211-270`).
 *
 * THE EPOCH ARITHMETIC IS COPIED IN SUBSTANCE, DELIBERATELY, from `:1216-1246`: same tagged
 * `epochTotals` lookup, same fallback to the untagged total only when the sidecar's own epoch IS
 * the selected one, same canonicality rejection, same other-epoch-activity rule. This is not a
 * second opinion about what a session managed; it is the same rule with the replay removed.
 *
 * WHAT IS APPROXIMATE, STATED PLAINLY. Inclusion here is gated on readable, epoch-canonical
 * METADATA, not on a certifiable graph. A sidecar whose graph would fail certification but whose
 * counters parse is therefore INCLUDED here and EXCLUDED by the certified path, so this total can
 * exceed it. That is the sanctioned trade — per-session stays exact, all-time is an aggregate —
 * but it means the two counts are not interchangeable and the surface must not imply they are.
 *
 * `dirsToScan` is injectable so a measurement run can point at a read-only corpus copy; it
 * defaults to the same production pair the certified path scans.
 */
export interface CounterAggregatedStats {
    totalTokens: number
    sessionCount: number
    unavailableSessionCount: number
    selectedEpoch: string
    omittedEpochSidecars: number
}

/**
 * The ONE strict reading of a durable flat counter, shared by every counter the aggregate reads.
 *
 * `Number(value) || 0` was wrong in four distinct directions and the aggregate inherited all of
 * them: it accepted numeric STRINGS, passed NEGATIVES straight through (`|| 0` only rescues the
 * falsy `0`/`NaN`), admitted `Infinity`, accepted non-integers, and — worst — converted a MISSING
 * or malformed counter into a silent `0` while still incrementing `sessionCount`. A sidecar whose
 * counter cannot be read is not a session that managed nothing; it is a session whose contribution
 * is unknown, and reporting it as included overstates the coverage of the total.
 *
 * `Number.isSafeInteger` is deliberately the same predicate CP053 already uses for epoch totals
 * (`assertValidOrdinaryEpochTotals`, `ordinary-counter-epoch.ts:150-159`) rather than a parallel
 * rule: it rejects strings, `undefined`, `null`, `NaN`, both infinities, fractions and anything
 * beyond 2^53-1 in one test, and the explicit `< 0` adds the sign.
 *
 * VERSION-AWARENESS is positional, not per-era branching: this runs AFTER the v7-vs-flat split and
 * AFTER `normalizeLegacyPersisted`, so a v2/v3 sidecar's `pruneTokenCounter`/`totalPruneTokens`
 * have already become `manageTokenCounter`/`totalManageTokens` and meet the identical rule. One
 * rule, one vocabulary, every era.
 *
 * Throwing is the point: the caller's catch is what moves the session to
 * `unavailableSessionCount`, so an unreadable counter can never be silently counted as zero.
 */
function readDurableCounter(stats: any, field: "totalManageTokens" | "manageTokenCounter"): number {
    const value = stats?.[field]
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(
            `stats.${field} is not a nonnegative safe integer (${JSON.stringify(value)})`,
        )
    }
    return value as number
}

export async function loadAllSessionStatsFromCounters(
    logger: Logger,
    selectedEpoch = LEGACY_STATS_EPOCH,
    dirsToScan: readonly string[] = [storageDir(), legacyStorageDir()],
): Promise<CounterAggregatedStats> {
    const result: CounterAggregatedStats = {
        totalTokens: 0,
        sessionCount: 0,
        unavailableSessionCount: 0,
        selectedEpoch,
        omittedEpochSidecars: 0,
    }
    const seenFiles = new Set<string>()

    try {
        for (const dir of dirsToScan) {
            if (!existsSync(dir)) continue
            const files = await fs.readdir(dir)
            for (const file of files.filter((f) => f.endsWith(".json"))) {
                // Same de-duplication rule as the certified path: a migrated session present in
                // both directories is one session, counted once.
                if (seenFiles.has(file)) continue
                seenFiles.add(file)

                try {
                    const content = await fs.readFile(join(dir, file), "utf-8")
                    const parsed: any = JSON.parse(content)
                    // v7 carries its metadata under `session`; every earlier era is flat, and
                    // `normalizeLegacyPersisted` is what makes a pre-rename sidecar's
                    // `pruneTokenCounter`/`totalPruneTokens` readable under the current names.
                    const metadata =
                        parsed?.persistedVersion === 7
                            ? parsed.session
                            : normalizeLegacyPersisted(parsed)
                    const stats = metadata?.stats
                    if (!stats || typeof stats !== "object") throw new Error("stats missing")

                    // Both flat counters are REQUIRED and strictly typed. `createSessionState`
                    // initializes each to 0 (`state.ts:91-92`), so a well-formed sidecar of any
                    // era carries both; absence is corruption, not a legitimately idle session.
                    const tokens = readDurableCounter(stats, "totalManageTokens")
                    const pendingTokens = readDurableCounter(stats, "manageTokenCounter")
                    const epoch = stats.counterEpoch ?? LEGACY_STATS_EPOCH
                    if (epoch !== LEGACY_STATS_EPOCH && !isValidOrdinaryCounterEpoch(epoch)) {
                        throw new Error("stats.counterEpoch is not canonical")
                    }
                    // CP053's own validator is the authority for the tagged map — canonical modern
                    // keys plus nonnegative safe-integer pairs. Reused rather than re-checked, so
                    // the leaves below are already proven and need no second coercion.
                    if (stats.epochTotals !== undefined)
                        assertValidOrdinaryEpochTotals(stats.epochTotals)
                    const epochTotals = stats.epochTotals ?? {}
                    const selectedTagged = epochTotals[selectedEpoch]
                    result.totalTokens += selectedTagged
                        ? selectedTagged.totalManageTokens
                        : epoch === selectedEpoch
                          ? tokens
                          : 0
                    result.sessionCount++

                    const hasOtherEpochActivity =
                        (epoch !== selectedEpoch && (tokens !== 0 || pendingTokens !== 0)) ||
                        Object.entries(epochTotals).some(
                            ([key, totals]: [string, any]) =>
                                key !== selectedEpoch &&
                                (totals.totalManageTokens !== 0 || totals.manageTokenCounter !== 0),
                        )
                    if (hasOtherEpochActivity) result.omittedEpochSidecars++
                } catch (error) {
                    result.unavailableSessionCount++
                    logger.warn(
                        "Session excluded from counter statistics: counter metadata unreadable or invalid",
                        {
                            file,
                            error: error instanceof Error ? error.message : String(error),
                        },
                    )
                }
            }
        }
        logger.debug("Loaded all-time stats from durable counters", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time counter stats", { error: error?.message })
    }

    return result
}

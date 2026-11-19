import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ARCHIVE_READER_FILES } from "./log-maintenance/_codegen/reader.generated"
import { currentLogRoot, logMaintenanceUnavailableMessage } from "./log-root"
import type { Logger } from "./logger"

export {
    archiveDetachedGeneration,
    buildDetachedManifest,
    checkExistingArchiveFrameNames,
    computeManifestSha256,
} from "./log-maintenance/archive-writer"
export {
    decodeSnapshotArchive,
    manifestsEqual,
    readArchiveHeaderIndex,
    SnapshotArchiveError,
    verifySnapshotArchive,
    verifySnapshotArchiveAgainstDetachedOriginals,
} from "./log-maintenance/archive-verifier"
export {
    createGenerationStagingDirectory,
    detachFrozenSelection,
    findPostScanDaySplits,
    frozenIdentityMatches,
    scanSnapshotSession,
    selectSnapshotGeneration,
    SESSION_CAP_TARGET_FRACTION,
} from "./log-maintenance/selection"
export type {
    ArchiveDetachedOptions,
    ArchiveDetachedResult,
    ExistingArchiveCheck,
    InteriorFrameCollision,
} from "./log-maintenance/archive-writer"
export type { ArchiveHeaderReadResult } from "./log-maintenance/archive-verifier"
export type {
    DetachHooks,
    DetachResult,
    FrozenGenerationSelection,
    FrozenSnapshotIdentity,
    ScanSessionOptions,
    SelectionTrigger,
    SessionScanRecord,
} from "./log-maintenance/selection"
export type {
    ArchiveManifest,
    ArchiveManifestFile,
    ArchiveVerifierOptions,
    DecodedArchiveFrame,
    MaintenanceLogger,
    PromotionProvenance,
} from "./log-maintenance/types"
export {
    activityDateOf,
    foldActiveDates,
    resolveActivityAge,
    utcDateOf,
    validateActivityBlock,
} from "./log-maintenance/activity-clock"
export type {
    ActivityBlock,
    ActivityBlockState,
    ActivityCheckpoint,
    ActivityAgeResolution,
} from "./log-maintenance/activity-clock"
export {
    ACTIVITY_LOG_MARGIN_DAYS,
    BACKPRESSURE_UNRESOLVED_SWEEPS,
    HEARTBEAT_SECONDS,
    MALFORMED_LOCK_GRACE_SECONDS,
    RESIDUAL_REVERSAL_SHARE,
    RESIDUAL_REVERSAL_SWEEPS,
    STALE_LOCK_MINUTES,
    STALE_STAGING_TEMP_MINUTES,
} from "./log-maintenance/constants"
export { detectKeyAnomalies, findDuplicateInteriorKeys } from "./log-maintenance/detectors"
export type { CorpusAnomaly, DuplicateInteriorKey } from "./log-maintenance/detectors"
export { acquireSweepLock, readSweepLockOwner, sweepLockPath } from "./log-maintenance/lock"
export type {
    AcquireResult,
    HeldLock,
    LockOwnerRecord,
    SweepLockObservation,
    SweepPhase,
} from "./log-maintenance/lock"
export { QuarantineRegistry } from "./log-maintenance/quarantine"
export type { QuarantineEntry, QuarantineReasonCode } from "./log-maintenance/quarantine"
export {
    classifyGeneration,
    gatherGenerations,
    indexContextArtifacts,
    reconcileCorpus,
} from "./log-maintenance/reconcile"
export type {
    ContextIndexHooks,
    DispositionRow,
    GenerationArtifacts,
    GenerationOutcome,
    ReconcileResult,
} from "./log-maintenance/reconcile"
export {
    parseStagingDirectoryName,
    parseStagingTempName,
    performGuardedRemoval,
    readIdentity,
} from "./log-maintenance/removal"
export {
    identityFromStats,
    sameIncarnation,
    mayBeSameObject,
} from "./log-maintenance/object-identity"
export type { ObjectIdentity } from "./log-maintenance/object-identity"
export type { ExpiryAuthorization, RemovalOutcome, RemovalRequest } from "./log-maintenance/removal"
export {
    activityAgeOf,
    classifyDailyName,
    compressDailyLog,
    compressedNameFor,
    DAILY_DIRNAME,
    emptyDailyLogSummary,
    maintainDailyLogs,
} from "./log-maintenance/daily-logs"
export type {
    CompressOutcome,
    CompressTarget,
    DailyHooks,
    DailyLogRetentionPolicy,
    DailyLogSummary,
    DailyMaintenanceOptions,
} from "./log-maintenance/daily-logs"
export { runMaintenanceSweep } from "./log-maintenance/sweeper"
export type {
    SnapshotRetentionPolicy,
    SweepHooks,
    SweepOptions,
    SweepSummary,
} from "./log-maintenance/sweeper"
export {
    loadSweepState,
    quarantinePath,
    saveSweepState,
    sweepStatePath,
} from "./log-maintenance/sweep-state"
export type {
    ResidualBlock,
    StagingBlock,
    SweepResultCounts,
    SweepStateFile,
    UnresolvedStagingRecord,
} from "./log-maintenance/sweep-state"

/**
 * ICM log maintenance.
 *
 * This module is the root of the sweeper subsystem (CP-044 C-12). It carries
 * the archive-reader installer (C-21) and re-exports the subsystem's surface:
 * step 7's non-destructive select/detach/write/verify/publish primitives, and
 * step 8's lock, activity clock, quarantine registry, class-directed removal
 * gate, staging reconciliation, REAP, and EXPIRY.
 *
 * Decomposition into files is the implementer's choice; two constraints bind and
 * both survive any decomposition — the import-direction invariant below, and the
 * pure-plugin dependency constraint (no runtime dependency is added here).
 *
 * Import direction is an invariant: `logger.ts` must stay free of ICM-internal
 * imports, because `logger.ts` -> `log-maintenance.ts` -> `logger.ts` is a real
 * cycle. That is why C-21's call site is `index.ts`, which already imports
 * `Logger`, making `index.ts -> log-maintenance.ts -> logger.ts` acyclic.
 */

/** Sibling of `context/` and `daily/`, so a glob of the log tree finds it. */
export const ARCHIVE_READER_DIRNAME = "archive-reader"

/** ACF's shared installer result type (SAMS, ISC). */
export type InstallAction = "installed" | "updated" | "skipped" | "failed"

export interface ArchiveReaderInstallResult {
    directory: string
    actions: Record<string, InstallAction>
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    )
}

/**
 * ACF's established `syncFile` pattern with an empty preservation set (ISC's
 * shape): absent -> install; byte-identical -> skip with no write at all;
 * different -> overwrite.
 *
 * Note for a future revision: SAMS compares content a second time *after*
 * preservation, so a legitimately customized file is a true no-op on later
 * starts. With an empty preservation set that comparison is degenerate, so the
 * first comparison already provides the property. Anyone adding a preservation
 * field here must restore the second comparison, or reintroduce the
 * endless-rewrite bug SAMS already solved (§5.5).
 */
export async function syncFile(path: string, content: string): Promise<InstallAction> {
    const desired = Buffer.from(content, "utf8")
    let current: Buffer | null = null
    try {
        current = await readFile(path)
    } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error
    }

    if (current === null) {
        await writeFile(path, desired)
        return "installed"
    }
    if (current.equals(desired)) {
        return "skipped"
    }
    await writeFile(path, desired)
    return "updated"
}

/**
 * Sync every shipped archive-reader file into `directory`, and nothing else.
 * A sibling `NOTES.md` is never read, written, or deleted — the manifest is the
 * complete set of paths this touches.
 */
export async function syncArchiveReaderFiles(
    directory: string,
): Promise<Record<string, InstallAction>> {
    await mkdir(directory, { recursive: true })
    const actions: Record<string, InstallAction> = {}
    for (const file of ARCHIVE_READER_FILES) {
        actions[file.name] = await syncFile(join(directory, file.name), file.content)
    }
    return actions
}

let installation: Promise<ArchiveReaderInstallResult> | null = null

/**
 * Install the co-located archive reader once per process (C-21, D-U4).
 *
 * Runs when maintenance runs, before the sweeper starts. It is **not** gated
 * on `snapshots` alone: on v2 it follows CP-ctx-085's maintenance gate, so it
 * is installed when a diagnostic stream is on or a reader-needing corpus
 * exists (or cannot be shown absent), and by an explicit `icm-cmd log-sweep`.
 * Failure is non-fatal and logged once — the reader is a convenience; the
 * archives are the artifact.
 */
export function installArchiveReader(
    logger: Pick<Logger, "info" | "error">,
): Promise<ArchiveReaderInstallResult> {
    installation ??= runArchiveReaderInstall(logger)
    return installation
}

async function runArchiveReaderInstall(
    logger: Pick<Logger, "info" | "error">,
): Promise<ArchiveReaderInstallResult> {
    let directory = ""
    try {
        // CP-ctx-072 D2: the process's one root. Initialization does not install
        // the reader when that root is unavailable (D3); any other caller is told why.
        const root = currentLogRoot()
        if (!root.available) throw new Error(logMaintenanceUnavailableMessage(root.reason))
        directory = join(root.path, ARCHIVE_READER_DIRNAME)
        const actions = await syncArchiveReaderFiles(directory)
        if (Object.values(actions).some((action) => action !== "skipped")) {
            logger.info("ICM archive reader installed", { directory, ...actions })
        }
        return { directory, actions }
    } catch (error) {
        const actions: Record<string, InstallAction> = {}
        for (const file of ARCHIVE_READER_FILES) actions[file.name] = "failed"
        logger.error("ICM archive reader install failed — archives are unaffected", {
            directory,
            error: error instanceof Error ? error.message : String(error),
        })
        return { directory, actions }
    }
}

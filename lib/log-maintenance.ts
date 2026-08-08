import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ARCHIVE_READER_FILES } from "./log-maintenance/_codegen/reader.generated"
import { resolveIcmLogRoot } from "./log-paths"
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

/**
 * ICM log maintenance.
 *
 * This module is the root of the sweeper subsystem (CP-044 C-12). It carries
 * the archive-reader installer (C-21) and exports step 7's non-destructive
 * select/detach/write/verify/publish primitives. Step 8 adds the invoking
 * sweeper, reconciliation, REAP, and EXPIRY.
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
 * Runs at plugin initialization, before the sweeper starts, and is **not**
 * gated on `snapshots`: the trigger is the existence of a reader-needing
 * corpus, not the decision to keep writing to it. Failure is non-fatal and
 * logged once — the reader is a convenience; the archives are the artifact.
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
        directory = join(resolveIcmLogRoot(), ARCHIVE_READER_DIRNAME)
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

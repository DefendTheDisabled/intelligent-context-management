import { createHash, randomUUID } from "node:crypto"
import { identityFromStats, sameIncarnation } from "./object-identity"
import { createReadStream, createWriteStream } from "node:fs"
import { link, lstat, open, readdir, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { constants as zlibConstants, createBrotliCompress } from "node:zlib"
import {
    ARCHIVE_SUFFIX,
    formatArchiveName,
    formatRecoveryName,
    parseArchiveName,
    parseSnapshotName,
} from "../log-paths"
import { manifestsEqual, readArchiveHeaderIndex, verifySnapshotArchive } from "./archive-verifier"
import {
    assertExistingPathConfined,
    assertLexicallyInside,
    assertSafePathSegment,
    isErrno,
    isIoFailure,
} from "./path-confinement"
import { performGuardedRemoval } from "./removal"
import {
    ARCHIVE_MAGIC,
    ARCHIVE_VERSION,
    BROTLI_LGWIN,
    BROTLI_QUALITY,
    CONTAINER_PREFIX_BYTES,
    PAYLOAD_MARKER,
    type ArchiveManifest,
    type ArchiveManifestFile,
    type ArchiveVerifierOptions,
    type MaintenanceLogger,
    type PromotionProvenance,
} from "./types"

export interface InteriorFrameCollision {
    archiveName: string
    frameNames: string[]
}

export type ExistingArchiveCheck =
    | { status: "clear" }
    | { status: "duplicate"; collisions: InteriorFrameCollision[] }
    | { status: "unreadable"; archiveName: string; error: string; ioFailure?: boolean }

export type ArchiveDetachedResult =
    | {
          status: "published" | "already-published"
          archiveName: string
          finalPath: string
          recoveryPath: string
          tempPath: string
          manifest: ArchiveManifest
          promotion: PromotionProvenance
      }
    | {
          status: "failed"
          reason:
              | "empty-generation"
              | "stage-failed"
              | "verification-failed"
              | "duplicate-frame-name"
              | "existing-archive-unreadable"
              | "promotion-collision"
              | "promotion-failed"
              | "publication-collision"
              | "publication-failed"
          error: string
          ioFailure?: boolean
          archiveName?: string
          finalPath?: string
          recoveryPath?: string
          tempPath?: string
          manifest?: ArchiveManifest
          promotion: PromotionProvenance
      }

export interface ArchiveDetachedOptions {
    logRoot: string
    contextDirectory: string
    stagingDirectory: string
    sessionId: string
    logger: MaintenanceLogger
    verifier?: ArchiveVerifierOptions
}

function safeNumber(value: bigint, label: string): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`${label} is outside the JSON safe-integer range: ${value}`)
    }
    return Number(value)
}

/**
 * Exported so reconciliation's recovery-join check hashes a staging object with
 * the *same* primitive that built the manifest it is compared against. Deriving
 * a second digest routine would be exactly the drift C-22 single-homes against:
 * two implementations that agree until they do not, on a comparison whose false
 * negative deletes data.
 */
export async function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
    const hash = createHash("sha256")
    let bytes = 0n
    for await (const rawChunk of createReadStream(path)) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        hash.update(chunk)
        bytes += BigInt(chunk.length)
    }
    return {
        bytes: safeNumber(bytes, `Snapshot ${basename(path)} size`),
        sha256: hash.digest("hex"),
    }
}

/**
 * Writer-side implementation of the reader-pinned byte contract. Each record
 * is UTF-8 `${name}\t${bytes}\t${sha256}\n`, in manifest order.
 */
export function computeManifestSha256(files: readonly ArchiveManifestFile[]): string {
    const hash = createHash("sha256")
    for (const file of files) {
        hash.update(`${file.name}\t${file.bytes}\t${file.sha256}\n`, "utf8")
    }
    return hash.digest("hex")
}

export async function buildDetachedManifest(
    logRoot: string,
    stagingDirectory: string,
    sessionId: string,
): Promise<ArchiveManifest> {
    await assertExistingPathConfined(logRoot, stagingDirectory)
    const directoryEntries = await readdir(stagingDirectory, { withFileTypes: true })
    const names: string[] = []
    for (const entry of directoryEntries) {
        if (!entry.isFile() || parseSnapshotName(entry.name) === null) {
            throw new Error(`Fresh staging contains a non-snapshot entry: ${entry.name}`)
        }
        names.push(entry.name)
    }
    names.sort()
    if (names.length === 0) throw new Error("Cannot archive an empty detached generation")

    const files: ArchiveManifestFile[] = []
    let rawBytes = 0
    for (const name of names) {
        const path = join(stagingDirectory, name)
        assertLexicallyInside(logRoot, path)
        await assertExistingPathConfined(logRoot, path)
        const hashed = await hashFile(path)
        files.push({ name, ...hashed })
        rawBytes += hashed.bytes
        if (!Number.isSafeInteger(rawBytes)) {
            throw new Error("Detached generation exceeds the JSON safe-integer range")
        }
    }

    const firstKey = parseSnapshotName(files[0].name)
    const lastKey = parseSnapshotName(files.at(-1)?.name ?? "")
    if (firstKey === null || lastKey === null) {
        throw new Error("Detached generation contains an invalid endpoint")
    }
    return {
        sessionId,
        count: files.length,
        firstKey,
        lastKey,
        rawBytes,
        manifestSha256: computeManifestSha256(files),
        files,
    }
}

function serializeContainerPrefix(manifest: ArchiveManifest): Buffer {
    const header = Buffer.from(JSON.stringify(manifest), "utf8")
    if (header.length > 0xffffffff) {
        throw new Error(`Archive header exceeds uint32 length: ${header.length}`)
    }
    const prefix = Buffer.alloc(CONTAINER_PREFIX_BYTES)
    prefix.write(ARCHIVE_MAGIC, 0, "latin1")
    prefix.writeUInt8(ARCHIVE_VERSION, 4)
    prefix.writeUInt32BE(header.length, 5)
    return Buffer.concat([prefix, header, PAYLOAD_MARKER])
}

async function* framedSnapshotBytes(
    stagingDirectory: string,
    manifest: ArchiveManifest,
): AsyncGenerator<Buffer> {
    for (const file of manifest.files) {
        yield Buffer.from(
            `\n===ICM-SNAPSHOT ${file.name} ${file.bytes} ${file.sha256}===\n`,
            "latin1",
        )
        for await (const rawChunk of createReadStream(join(stagingDirectory, file.name))) {
            yield Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        }
    }
}

async function writeArchiveTemp(
    logRoot: string,
    stagingDirectory: string,
    tempPath: string,
    manifest: ArchiveManifest,
): Promise<void> {
    assertLexicallyInside(logRoot, tempPath)
    await assertExistingPathConfined(logRoot, stagingDirectory)
    const prefix = serializeContainerPrefix(manifest)
    const initialHandle = await open(tempPath, "wx")
    try {
        await initialHandle.writeFile(prefix)
    } finally {
        await initialHandle.close()
    }

    const compressor = createBrotliCompress({
        params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlibConstants.BROTLI_PARAM_LGWIN]: BROTLI_LGWIN,
        },
    })
    await pipeline(
        Readable.from(framedSnapshotBytes(stagingDirectory, manifest)),
        compressor,
        createWriteStream(tempPath, { flags: "a" }),
    )

    // The append stream has closed before this point. Re-open asynchronously,
    // fsync the complete staged container, and only then close the handle.
    const syncHandle = await open(tempPath, "r+")
    try {
        await syncHandle.sync()
    } finally {
        await syncHandle.close()
    }
}

async function removeOwnUnverifiedTemp(
    logRoot: string,
    tempPath: string,
    logger: MaintenanceLogger,
): Promise<void> {
    try {
        await assertExistingPathConfined(logRoot, tempPath)
        await unlink(tempPath)
    } catch (error) {
        if (isErrno(error, "ENOENT")) return
        logger.error("ICM snapshot archive temp cleanup failed", {
            tempPath,
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

function archiveNameMatchesHeader(name: string, manifest: ArchiveManifest): boolean {
    const parsed = parseArchiveName(name)
    return (
        parsed !== null &&
        parsed.sessionId === manifest.sessionId &&
        parsed.firstKey === manifest.firstKey &&
        parsed.lastKey === manifest.lastKey
    )
}

/**
 * C-36 pre-publication check. It reads only uncompressed header indexes and
 * deliberately never opens a brotli decoder.
 */
export async function checkExistingArchiveFrameNames(
    logRoot: string,
    contextDirectory: string,
    archiveName: string,
    manifest: ArchiveManifest,
): Promise<ExistingArchiveCheck> {
    await assertExistingPathConfined(logRoot, contextDirectory)
    const wanted = new Set(manifest.files.map((file) => file.name))
    const collisions: InteriorFrameCollision[] = []
    const entries = await readdir(contextDirectory, { withFileTypes: true })
    for (const entry of entries) {
        const parsed = parseArchiveName(entry.name)
        if (parsed === null || parsed.sessionId !== manifest.sessionId) continue
        if (entry.name === archiveName) continue
        const path = join(contextDirectory, entry.name)
        assertLexicallyInside(logRoot, path)
        const stats = await lstat(path, { bigint: true })
        if (stats.isSymbolicLink() || !stats.isFile()) {
            return {
                status: "unreadable",
                archiveName: entry.name,
                error: "Archive name is occupied by a non-regular or linked entry",
            }
        }
        await assertExistingPathConfined(logRoot, path)
        let existing: ArchiveManifest
        try {
            existing = (await readArchiveHeaderIndex(path)).manifest
        } catch (error) {
            return {
                status: "unreadable",
                archiveName: entry.name,
                error: error instanceof Error ? error.message : String(error),
                ioFailure: isIoFailure(error),
            }
        }
        if (!archiveNameMatchesHeader(entry.name, existing)) {
            return {
                status: "unreadable",
                archiveName: entry.name,
                error: "Archive filename bounds disagree with its uncompressed header index",
            }
        }
        const duplicates = existing.files
            .map((file) => file.name)
            .filter((name) => wanted.has(name))
        if (duplicates.length > 0) {
            collisions.push({ archiveName: entry.name, frameNames: duplicates })
        }
    }
    return collisions.length === 0 ? { status: "clear" } : { status: "duplicate", collisions }
}

async function verifyExistingCandidate(
    logRoot: string,
    path: string,
    manifest: ArchiveManifest,
    verifier: ArchiveVerifierOptions,
): Promise<boolean | { ioError: unknown }> {
    try {
        await assertExistingPathConfined(logRoot, path)
        const existing = (await readArchiveHeaderIndex(path)).manifest
        if (!manifestsEqual(existing, manifest)) return false
        await verifySnapshotArchive(path, manifest, verifier)
        return true
    } catch (error) {
        return isIoFailure(error) ? { ioError: error } : false
    }
}

async function detachedOriginalsSurvive(
    logRoot: string,
    stagingDirectory: string,
    manifest: ArchiveManifest,
): Promise<boolean> {
    for (const file of manifest.files) {
        const path = join(stagingDirectory, file.name)
        try {
            await assertExistingPathConfined(logRoot, path)
            const stats = await lstat(path, { bigint: true })
            if (stats.isSymbolicLink() || !stats.isFile()) return false
        } catch {
            return false
        }
    }
    return true
}

/**
 * Step 3f's quarantining branch — the **attempt-owned prepublication name**,
 * one of the three occupants of the `<gen>.verified` pathname (D-15's
 * recovery-name taxonomy). It is routed through the shared class-directed gate
 * rather than unlinking here, so the mechanical check stays *"every
 * recovery-name unlink is one of three, at its own site."*
 *
 * The two guards live in the gate: this attempt must have created the name at
 * (e) **in this run** — compared by the `bigint` identity captured then, never a
 * Boolean a peer's interleaving would falsify — and this generation's detached
 * originals must survive, so the removal discards reproducible work rather than
 * the last representation. After a crash, provenance is not reconstructible, so
 * the cleanup is simply not available: a recovering sweep never takes it.
 */
async function cleanupAttemptOwnedRecovery(
    logRoot: string,
    contextDirectory: string,
    generation: string,
    recoveryPath: string,
    provenance: PromotionProvenance,
    stagingDirectory: string,
    manifest: ArchiveManifest,
    logger: MaintenanceLogger,
): Promise<void> {
    if (provenance.kind !== "createdByThisAttempt") return
    const outcome = await performGuardedRemoval({
        class: "attempt-owned-prepublication",
        logRoot,
        contextDirectory,
        generation,
        provenance,
        detachedOriginalsSurvive: await detachedOriginalsSurvive(
            logRoot,
            stagingDirectory,
            manifest,
        ),
    })
    if (outcome.status === "refused") {
        // A stranded recovery name is a reconciliation input; a wrongly removed
        // one is unrecoverable. Leave it in place and report.
        logger.error("ICM left the attempt-owned recovery name in place", {
            recoveryPath,
            reason: outcome.reason,
        })
    }
}

async function syncPublishedDirectory(contextDirectory: string): Promise<void> {
    if (process.platform === "win32") return
    const handle = await open(contextDirectory, "r")
    try {
        await handle.sync()
    } finally {
        await handle.close()
    }
}

function fail(
    logger: MaintenanceLogger,
    result: Extract<ArchiveDetachedResult, { status: "failed" }>,
): ArchiveDetachedResult {
    logger.error("ICM snapshot archive attempt failed", {
        reason: result.reason,
        ioFailure: result.ioFailure === true,
        archiveName: result.archiveName,
        error: result.error,
    })
    return result
}

function comparablePath(path: string): string {
    const normalized = resolve(path)
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

async function assertAttemptPaths(options: ArchiveDetachedOptions): Promise<void> {
    assertSafePathSegment(options.sessionId, "session ID")
    const expectedContext = resolve(options.logRoot, "context")
    if (comparablePath(options.contextDirectory) !== comparablePath(expectedContext)) {
        throw new Error("Archive publication directory is not the C-22 context root")
    }
    const expectedStagingParent = resolve(options.logRoot, "staging")
    if (
        comparablePath(dirname(options.stagingDirectory)) !==
            comparablePath(expectedStagingParent) ||
        !basename(options.stagingDirectory).startsWith(`${options.sessionId}.`)
    ) {
        throw new Error("Detached generation directory is not a session-owned C-22 staging child")
    }
    await assertExistingPathConfined(options.logRoot, options.contextDirectory)
    await assertExistingPathConfined(options.logRoot, options.stagingDirectory)
}

/**
 * C-12/C-26 step-7 pipeline: stage → fsync → verify → promote → publish.
 * It never reaps detached originals. A successful promotion removes only the
 * redundant temp pathname after its recovery hardlink exists.
 */
export async function archiveDetachedGeneration(
    options: ArchiveDetachedOptions,
): Promise<ArchiveDetachedResult> {
    try {
        await assertAttemptPaths(options)
    } catch (error) {
        return fail(options.logger, {
            status: "failed",
            reason: "stage-failed",
            error: error instanceof Error ? error.message : String(error),
            ioFailure: isIoFailure(error),
            promotion: { kind: "failed" },
        })
    }

    let manifest: ArchiveManifest
    try {
        manifest = await buildDetachedManifest(
            options.logRoot,
            options.stagingDirectory,
            options.sessionId,
        )
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return fail(options.logger, {
            status: "failed",
            reason: message.includes("empty detached") ? "empty-generation" : "stage-failed",
            error: message,
            ioFailure: isIoFailure(error),
            promotion: { kind: "failed" },
        })
    }

    const archiveName = formatArchiveName({
        sessionId: manifest.sessionId,
        firstKey: manifest.firstKey,
        lastKey: manifest.lastKey,
    })
    const generation = archiveName.slice(0, -ARCHIVE_SUFFIX.length)
    const tempPath = join(
        options.stagingDirectory,
        `${generation}.${process.pid}.${randomUUID()}.tmp`,
    )
    const recoveryPath = join(options.contextDirectory, formatRecoveryName(archiveName))
    const finalPath = join(options.contextDirectory, archiveName)
    const common = { archiveName, finalPath, recoveryPath, tempPath, manifest }
    const verifier = options.verifier ?? {}

    try {
        await writeArchiveTemp(options.logRoot, options.stagingDirectory, tempPath, manifest)
    } catch (error) {
        await removeOwnUnverifiedTemp(options.logRoot, tempPath, options.logger)
        return fail(options.logger, {
            status: "failed",
            reason: "stage-failed",
            error: error instanceof Error ? error.message : String(error),
            ioFailure: isIoFailure(error),
            ...common,
            promotion: { kind: "failed" },
        })
    }

    try {
        await verifySnapshotArchive(tempPath, manifest, verifier)
    } catch (error) {
        await removeOwnUnverifiedTemp(options.logRoot, tempPath, options.logger)
        return fail(options.logger, {
            status: "failed",
            reason: "verification-failed",
            error: error instanceof Error ? error.message : String(error),
            ioFailure: isIoFailure(error),
            ...common,
            promotion: { kind: "failed" },
        })
    }

    let existingFrames: ExistingArchiveCheck
    try {
        existingFrames = await checkExistingArchiveFrameNames(
            options.logRoot,
            options.contextDirectory,
            archiveName,
            manifest,
        )
    } catch (error) {
        return fail(options.logger, {
            status: "failed",
            reason: "existing-archive-unreadable",
            error: error instanceof Error ? error.message : String(error),
            ioFailure: isIoFailure(error),
            ...common,
            promotion: { kind: "failed" },
        })
    }
    if (existingFrames.status === "duplicate") {
        return fail(options.logger, {
            status: "failed",
            reason: "duplicate-frame-name",
            error: JSON.stringify(existingFrames.collisions),
            ...common,
            promotion: { kind: "failed" },
        })
    }
    if (existingFrames.status === "unreadable") {
        return fail(options.logger, {
            status: "failed",
            reason: "existing-archive-unreadable",
            error: `${existingFrames.archiveName}: ${existingFrames.error}`,
            ioFailure: existingFrames.ioFailure,
            ...common,
            promotion: { kind: "failed" },
        })
    }

    let promotion: PromotionProvenance
    try {
        assertLexicallyInside(options.logRoot, recoveryPath)
        await assertExistingPathConfined(options.logRoot, options.contextDirectory)
        const sourceIdentity = identityFromStats(await lstat(tempPath, { bigint: true }))
        if (sourceIdentity === null) {
            throw new Error("Verified temp has no readable incarnation identity")
        }
        await link(tempPath, recoveryPath)
        promotion = {
            kind: "createdByThisAttempt",
            ...sourceIdentity,
        }
    } catch (error) {
        if (isErrno(error, "EEXIST")) {
            const existing = await verifyExistingCandidate(
                options.logRoot,
                recoveryPath,
                manifest,
                verifier,
            )
            if (existing === true) {
                promotion = { kind: "preexisting" }
            } else {
                return fail(options.logger, {
                    status: "failed",
                    reason: "promotion-collision",
                    error: "Existing recovery copy is unreadable or has a different manifest",
                    ioFailure: typeof existing === "object",
                    ...common,
                    promotion: { kind: "preexisting" },
                })
            }
        } else {
            return fail(options.logger, {
                status: "failed",
                reason: "promotion-failed",
                error: error instanceof Error ? error.message : String(error),
                ioFailure: isIoFailure(error),
                ...common,
                promotion: { kind: "failed" },
            })
        }
    }

    if (promotion.kind === "createdByThisAttempt") {
        try {
            await assertExistingPathConfined(options.logRoot, tempPath)
            const currentTemp = identityFromStats(await lstat(tempPath, { bigint: true }))
            if (!sameIncarnation(promotion, currentTemp)) {
                throw new Error("Promoted temp identity changed before pathname cleanup")
            }
            await unlink(tempPath)
        } catch (error) {
            return fail(options.logger, {
                status: "failed",
                reason: "promotion-failed",
                error: `Recovery copy exists but promoted temp cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
                ioFailure: isIoFailure(error),
                ...common,
                promotion,
            })
        }
    }

    try {
        assertLexicallyInside(options.logRoot, finalPath)
        await assertExistingPathConfined(options.logRoot, options.contextDirectory)
        await link(recoveryPath, finalPath)
    } catch (error) {
        if (isErrno(error, "EEXIST")) {
            const existing = await verifyExistingCandidate(
                options.logRoot,
                finalPath,
                manifest,
                verifier,
            )
            if (existing === true) {
                return { status: "already-published", ...common, promotion }
            }
            await cleanupAttemptOwnedRecovery(
                options.logRoot,
                options.contextDirectory,
                generation,
                recoveryPath,
                promotion,
                options.stagingDirectory,
                manifest,
                options.logger,
            )
            return fail(options.logger, {
                status: "failed",
                reason: "publication-collision",
                error: "Existing final archive is unreadable or has a different manifest",
                ioFailure: typeof existing === "object",
                ...common,
                promotion,
            })
        }
        await cleanupAttemptOwnedRecovery(
            options.logRoot,
            options.contextDirectory,
            generation,
            recoveryPath,
            promotion,
            options.stagingDirectory,
            manifest,
            options.logger,
        )
        return fail(options.logger, {
            status: "failed",
            reason: "publication-failed",
            error: error instanceof Error ? error.message : String(error),
            ioFailure: isIoFailure(error),
            ...common,
            promotion,
        })
    }

    try {
        await syncPublishedDirectory(options.contextDirectory)
        return { status: "published", ...common, promotion }
    } catch (error) {
        // The final link already exists. It and its recovery hardlink are now a
        // published-generation pair, so the attempt-owned cleanup is no longer
        // licensed even though the POSIX directory durability fence failed.
        return fail(options.logger, {
            status: "failed",
            reason: "publication-failed",
            error: `Final archive linked but parent fsync failed: ${error instanceof Error ? error.message : String(error)}`,
            ioFailure: isIoFailure(error),
            ...common,
            promotion,
        })
    }
}

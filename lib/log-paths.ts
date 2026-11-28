import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const SNAPSHOT_KEY_LENGTH = 24
export const ARCHIVE_SUFFIX = ".icmsnap"
export const RECOVERY_SUFFIX = ".verified"

const SNAPSHOT_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const SNAPSHOT_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/

function isErrorCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    )
}

function comparablePath(path: string): string {
    const normalized = resolve(path).replace(/[\\/]+$/, "")
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

/**
 * Where ICM's log folder is configured to be, before any link is resolved: a folder inside
 * OpenCode's own log folder, `<data>/opencode/log` (CP-ctx-100). The data folder is found as
 * the host finds it, `XDG_DATA_HOME` or else `~/.local/share`; plugins get no path API.
 * With neither, there is no folder to use: throw, and `currentLogRoot()` reports it unavailable.
 */
export function configuredIcmLogFolder(): string {
    const home = homedir()
    const dataHome = process.env.XDG_DATA_HOME || (home ? join(home, ".local", "share") : "")
    if (!dataHome) throw new Error("no data folder: XDG_DATA_HOME is unset and there is no home directory")
    // Joined first, as the host joins (`global-roots.ts`), then made absolute: on Windows `resolve("C:", ...)`
    // would read a bare drive as that drive's working folder, where the host's `join` reads it as its root.
    return resolve(join(dataHome, "opencode", "log", "icm"))
}

/**
 * Resolve the ICM log root (CP-ctx-072 D1). The synchronous shape is
 * intentional: the root is resolved during plugin initialization, before the
 * base Logger is constructed.
 *
 * Links above ICM's own folder are followed: `<dataHome>/opencode/log` is
 * created if absent and canonicalized, so a linked home, data folder, `opencode`
 * folder or `log` folder relocates the whole root (the stow, home-manager and
 * ostree `/home` layouts). The host creates the same `log` folder at start. ICM's own folder, `icm`, must be a real directory: created here
 * non-recursively when absent, and refused when it is a link or reparse point.
 * Links below it are refused by log maintenance when it meets them (CP-044).
 *
 * Production reads the root through `currentLogRoot()` (`log-root.ts`), which
 * resolves once per process and never throws; this function throws on refusal.
 */
export function resolveIcmLogRoot(): string {
    const logsDirectory = dirname(configuredIcmLogFolder())
    mkdirSync(logsDirectory, { recursive: true })
    const candidate = join(realpathSync.native(logsDirectory), "icm")

    // CP-ctx-072 F1: ICM writes whole conversations here, so its folder is created
    // owner-only (the umask can only narrow it). The parent keeps its default mode, and
    // an existing folder is left as it is (F2: no chmod). Windows ignores the mode.
    try {
        mkdirSync(candidate, { mode: 0o700 })
    } catch (error) {
        if (!isErrorCode(error, "EEXIST")) throw error
    }

    const stats = lstatSync(candidate)
    if (stats.isSymbolicLink()) {
        throw new Error(`ICM log root refuses a linked folder: ${candidate}`)
    }
    if (!stats.isDirectory()) {
        throw new Error(`ICM log root is not a directory: ${candidate}`)
    }
    // Junctions and other directory reparse points can resolve elsewhere even
    // when a runtime does not classify them as symbolic links.
    const canonical = realpathSync.native(candidate)
    if (comparablePath(canonical) !== comparablePath(candidate)) {
        throw new Error(`ICM log root refuses a reparse-point folder: ${candidate}`)
    }
    return canonical
}

export interface SnapshotPublicationNames {
    key: string
    finalName: string
    partName: string
}

export interface ParsedArchiveName {
    sessionId: string
    firstKey: string
    lastKey: string
}

export interface ArchiveGenerationBounds extends ParsedArchiveName {}

/** Format the existing filesystem-safe, fixed-width ISO-millisecond key. */
export function formatSnapshotKey(date: Date): string {
    return date.toISOString().replace(/[:.]/g, "-")
}

/**
 * Create the final and non-selectable temporary names for one publication.
 * The random token distinguishes temporary writers only; it never allocates a
 * final name.
 */
export function createSnapshotPublicationNames(date: Date = new Date()): SnapshotPublicationNames {
    const key = formatSnapshotKey(date)
    return {
        key,
        finalName: `${key}.json`,
        partName: `${key}.${randomUUID()}.part`,
    }
}

/** Accept the single snapshot-name form and return its lexical ordering key. */
export function parseSnapshotName(name: string): string | null {
    return SNAPSHOT_NAME_PATTERN.exec(name)?.[1] ?? null
}

/**
 * Convert a fixed-width key to its instant. Single-homed here with the rest of
 * the grammar (C-30) so selection, expiry, and reporting cannot drift on the
 * one transformation that turns a filename into an age.
 */
export function snapshotKeyToInstantMs(key: string): number {
    const iso = key.replace(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
        "$1T$2:$3:$4.$5Z",
    )
    const time = Date.parse(iso)
    if (!Number.isFinite(time)) throw new Error(`Snapshot key is not a valid instant: ${key}`)
    return time
}

/**
 * Parse the single archive-name form from the right. Recovery copies ending in
 * `.verified` and every other suffix are rejected.
 */
export function parseArchiveName(name: string): ParsedArchiveName | null {
    if (!name.endsWith(ARCHIVE_SUFFIX)) return null

    const generation = name.slice(0, -ARCHIVE_SUFFIX.length)
    const boundsLength = SNAPSHOT_KEY_LENGTH * 2 + 2
    const boundsStart = generation.length - boundsLength
    if (boundsStart <= 1 || generation[boundsStart - 1] !== ".") return null

    const sessionId = generation.slice(0, boundsStart - 1)
    const firstKey = generation.slice(boundsStart, boundsStart + SNAPSHOT_KEY_LENGTH)
    const separator = generation.slice(
        boundsStart + SNAPSHOT_KEY_LENGTH,
        boundsStart + SNAPSHOT_KEY_LENGTH + 2,
    )
    const lastKey = generation.slice(boundsStart + SNAPSHOT_KEY_LENGTH + 2)

    if (
        sessionId.length === 0 ||
        separator !== "__" ||
        !SNAPSHOT_KEY_PATTERN.test(firstKey) ||
        !SNAPSHOT_KEY_PATTERN.test(lastKey)
    ) {
        return null
    }

    return { sessionId, firstKey, lastKey }
}

/**
 * Format the one archive-name form owned by this module. Formatting validates
 * through the same parser every consumer uses, so no writer-side grammar can
 * drift from selection and enumeration.
 */
export function formatArchiveName(bounds: ArchiveGenerationBounds): string {
    const name = `${bounds.sessionId}.${bounds.firstKey}__${bounds.lastKey}${ARCHIVE_SUFFIX}`
    const parsed = parseArchiveName(name)
    if (
        parsed === null ||
        parsed.sessionId !== bounds.sessionId ||
        parsed.firstKey !== bounds.firstKey ||
        parsed.lastKey !== bounds.lastKey
    ) {
        throw new Error("Cannot format an archive name from invalid generation bounds")
    }
    return name
}

/** Format the internal recovery name corresponding to one accepted archive. */
export function formatRecoveryName(archiveName: string): string {
    if (parseArchiveName(archiveName) === null) {
        throw new Error(`Cannot format a recovery name from invalid archive name: ${archiveName}`)
    }
    return `${archiveName.slice(0, -ARCHIVE_SUFFIX.length)}${RECOVERY_SUFFIX}`
}

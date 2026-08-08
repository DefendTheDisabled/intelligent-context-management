import { randomUUID } from "node:crypto"

export const SNAPSHOT_KEY_LENGTH = 24

const SNAPSHOT_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const SNAPSHOT_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/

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
 * Parse the single archive-name form from the right. Recovery copies ending in
 * `.verified` and every other suffix are rejected.
 */
export function parseArchiveName(name: string): ParsedArchiveName | null {
    const suffix = ".icmsnap"
    if (!name.endsWith(suffix)) return null

    const generation = name.slice(0, -suffix.length)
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

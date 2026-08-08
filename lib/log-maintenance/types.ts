import type { Transform } from "node:stream"

export const ARCHIVE_MAGIC = "ICMS"
export const ARCHIVE_VERSION = 1
export const CONTAINER_PREFIX_BYTES = 9
export const PAYLOAD_MARKER = Buffer.from("\n#ICMPAY\n", "latin1")
export const BROTLI_QUALITY = 5
export const BROTLI_LGWIN = 24

export interface ArchiveManifestFile {
    name: string
    bytes: number
    sha256: string
}

export interface ArchiveManifest {
    sessionId: string
    count: number
    firstKey: string
    lastKey: string
    rawBytes: number
    manifestSha256: string
    files: ArchiveManifestFile[]
}

export interface DecodedArchiveFrame extends ArchiveManifestFile {
    content: Buffer
}

export interface ArchiveVerifierOptions {
    /** Test seam for T-7. Production omits it and uses the real brotli decoder. */
    createDecompressor?: () => Transform
    /**
     * CP-044's implementation-time oracle, also required by the step-7 owner
     * brief: compare decoded bytes with the detached source while both exist.
     */
    detachedDirectory?: string
}

export interface MaintenanceLogger {
    info(message: string, data?: unknown): void
    error(message: string, data?: unknown): void
}

export type PromotionProvenance =
    | { kind: "createdByThisAttempt"; dev: bigint; ino: bigint }
    | { kind: "preexisting" }
    | { kind: "failed" }

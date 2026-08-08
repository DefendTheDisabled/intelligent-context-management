import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { open } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { join } from "node:path"
import { createBrotliDecompress } from "node:zlib"
import type { BigIntStats } from "node:fs"
import { parseSnapshotName } from "../log-paths"
import { assertExistingPathConfined, assertLexicallyInside } from "./path-confinement"
import type { Identity } from "./removal"
import {
    ARCHIVE_MAGIC,
    ARCHIVE_VERSION,
    CONTAINER_PREFIX_BYTES,
    PAYLOAD_MARKER,
    type ArchiveManifest,
    type ArchiveManifestFile,
    type ArchiveVerifierOptions,
    type DecodedArchiveFrame,
} from "./types"

const FRAME_PREFIX = "===ICM-SNAPSHOT "
const FRAME_SUFFIX = "==="
const MAX_FRAME_HEADER_BYTES = 8192
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export class SnapshotArchiveError extends Error {}

export interface ArchiveHeaderReadResult {
    manifest: ArchiveManifest
    payloadOffset: number
    /**
     * The object this manifest was **read out of**, taken from the same open
     * handle — never from a second resolution of the pathname.
     *
     * A caller that reads the header at a pathname and then `lstat`s that
     * pathname performs *two* independent resolutions, and a replacement
     * between them yields a pair that is internally false before any consumer
     * sees it: a manifest describing object X beside an identity naming
     * object Y. Every downstream identity check then faithfully confirms the
     * wrong object. Deriving both from one handle removes the interleaving
     * point rather than narrowing it — unlike deletion, for which §5.3.4
     * establishes no portable handle-relative primitive exists, this closure
     * *is* portable.
     *
     * `null` carries `readIdentity`'s fail-closed semantics: not a regular
     * file, or a zero inode, establishes no object.
     */
    identity: Identity | null
}

/**
 * `fstat` on the open handle, so the answer is about the object the caller is
 * holding rather than whatever now occupies the name it opened.
 */
function handleIdentity(stats: BigIntStats): Identity | null {
    if (!stats.isFile()) return null
    if (stats.ino === 0n) return null
    return { dev: stats.dev, ino: stats.ino }
}

async function readExact(
    handle: FileHandle,
    length: number,
    position: number,
    label: string,
): Promise<Buffer> {
    const output = Buffer.alloc(length)
    let read = 0
    while (read < length) {
        const result = await handle.read(output, read, length - read, position + read)
        if (result.bytesRead === 0) {
            throw new SnapshotArchiveError(`Archive ended while reading ${label}`)
        }
        read += result.bytesRead
    }
    return output
}

function assertManifestFile(value: unknown, index: number): asserts value is ArchiveManifestFile {
    if (
        typeof value !== "object" ||
        value === null ||
        !("name" in value) ||
        !("bytes" in value) ||
        !("sha256" in value) ||
        typeof value.name !== "string" ||
        parseSnapshotName(value.name) === null ||
        typeof value.bytes !== "number" ||
        !Number.isSafeInteger(value.bytes) ||
        value.bytes < 0 ||
        typeof value.sha256 !== "string" ||
        !SHA256_PATTERN.test(value.sha256)
    ) {
        throw new SnapshotArchiveError(`Archive header has an invalid files[${index}] entry`)
    }
}

function parseManifest(value: unknown): ArchiveManifest {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new SnapshotArchiveError("Archive header is not a JSON object")
    }
    const header = value as Record<string, unknown>
    if (
        typeof header.sessionId !== "string" ||
        typeof header.count !== "number" ||
        !Number.isSafeInteger(header.count) ||
        typeof header.firstKey !== "string" ||
        typeof header.lastKey !== "string" ||
        typeof header.rawBytes !== "number" ||
        !Number.isSafeInteger(header.rawBytes) ||
        typeof header.manifestSha256 !== "string" ||
        !SHA256_PATTERN.test(header.manifestSha256) ||
        !Array.isArray(header.files)
    ) {
        throw new SnapshotArchiveError("Archive header is missing required manifest fields")
    }
    header.files.forEach(assertManifestFile)
    const manifest: ArchiveManifest = {
        sessionId: header.sessionId,
        count: header.count,
        firstKey: header.firstKey,
        lastKey: header.lastKey,
        rawBytes: header.rawBytes,
        manifestSha256: header.manifestSha256,
        files: header.files,
    }
    const firstKey = parseSnapshotName(manifest.files[0]?.name ?? "")
    const lastKey = parseSnapshotName(manifest.files.at(-1)?.name ?? "")
    const rawBytes = manifest.files.reduce((total, file) => total + file.bytes, 0)
    if (
        manifest.files.length === 0 ||
        manifest.count !== manifest.files.length ||
        manifest.firstKey !== firstKey ||
        manifest.lastKey !== lastKey ||
        manifest.rawBytes !== rawBytes ||
        manifest.manifestSha256 !== recomputeManifestSha256(manifest.files)
    ) {
        throw new SnapshotArchiveError("Archive header index is internally inconsistent")
    }
    return manifest
}

/** Read only the uncompressed index. No payload stream is opened or decompressed. */
export async function readArchiveHeaderIndex(path: string): Promise<ArchiveHeaderReadResult> {
    const handle = await open(path, "r")
    try {
        const prefix = await readExact(handle, CONTAINER_PREFIX_BYTES, 0, "container prefix")
        if (prefix.subarray(0, 4).toString("latin1") !== ARCHIVE_MAGIC) {
            throw new SnapshotArchiveError("Archive has invalid ICMS magic")
        }
        if (prefix[4] !== ARCHIVE_VERSION) {
            throw new SnapshotArchiveError(
                `Archive version ${prefix[4]} is not supported (expected ${ARCHIVE_VERSION})`,
            )
        }
        const headerLength = prefix.readUInt32BE(5)
        // `bigint: true` for the same reason `readIdentity` uses it: a 64-bit
        // inode is not exactly representable as a Number, and a false equality
        // is precisely the hazard the identity check exists to close.
        const stats = await handle.stat({ bigint: true })
        const markerOffset = CONTAINER_PREFIX_BYTES + headerLength
        if (BigInt(markerOffset + PAYLOAD_MARKER.length) > stats.size) {
            throw new SnapshotArchiveError("Archive header length overruns the file")
        }
        const headerBytes = await readExact(
            handle,
            headerLength,
            CONTAINER_PREFIX_BYTES,
            "header index",
        )
        const marker = await readExact(
            handle,
            PAYLOAD_MARKER.length,
            markerOffset,
            "payload marker",
        )
        if (!marker.equals(PAYLOAD_MARKER)) {
            throw new SnapshotArchiveError("Archive payload marker is missing")
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(headerBytes.toString("utf8"))
        } catch (error) {
            throw new SnapshotArchiveError(
                `Archive header JSON is unreadable: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        return {
            manifest: parseManifest(parsed),
            payloadOffset: markerOffset + PAYLOAD_MARKER.length,
            identity: handleIdentity(stats),
        }
    } finally {
        await handle.close()
    }
}

interface PendingFrame {
    name: string
    bytes: number
    sha256: string
    received: number
    chunks: Buffer[]
}

function parseFrameHeader(
    buffer: Buffer,
): { name: string; bytes: number; sha256: string; consumed: number } | null {
    if (buffer.length === 0) return null
    if (buffer[0] !== 0x0a) {
        throw new SnapshotArchiveError(
            `Expected a frame boundary, found byte 0x${buffer[0].toString(16).padStart(2, "0")}`,
        )
    }
    const newline = buffer.indexOf(0x0a, 1)
    if (newline === -1) {
        if (buffer.length > MAX_FRAME_HEADER_BYTES) {
            throw new SnapshotArchiveError("Frame header exceeds the bounded line length")
        }
        return null
    }
    const line = buffer.subarray(1, newline).toString("latin1")
    if (!line.startsWith(FRAME_PREFIX) || !line.endsWith(FRAME_SUFFIX)) {
        throw new SnapshotArchiveError(`Malformed frame header: ${JSON.stringify(line)}`)
    }
    const inner = line.slice(FRAME_PREFIX.length, -FRAME_SUFFIX.length)
    const lastSpace = inner.lastIndexOf(" ")
    const priorSpace = lastSpace === -1 ? -1 : inner.lastIndexOf(" ", lastSpace - 1)
    if (priorSpace === -1 || lastSpace === -1) {
        throw new SnapshotArchiveError(`Malformed frame fields: ${JSON.stringify(line)}`)
    }
    const name = inner.slice(0, priorSpace)
    const bytesToken = inner.slice(priorSpace + 1, lastSpace)
    const sha256 = inner.slice(lastSpace + 1)
    if (parseSnapshotName(name) === null) {
        throw new SnapshotArchiveError(`Frame name is not an accepted snapshot: ${name}`)
    }
    if (!/^(0|[1-9]\d*)$/.test(bytesToken)) {
        throw new SnapshotArchiveError(`Frame byte count is malformed: ${bytesToken}`)
    }
    const bytes = Number(bytesToken)
    if (!Number.isSafeInteger(bytes)) {
        throw new SnapshotArchiveError(`Frame byte count is outside the safe range: ${bytesToken}`)
    }
    if (!SHA256_PATTERN.test(sha256)) {
        throw new SnapshotArchiveError(`Frame sha256 is malformed: ${sha256}`)
    }
    return { name, bytes, sha256, consumed: newline + 1 }
}

/**
 * Independently decode every frame through brotli. The declared byte length,
 * never delimiter search, determines where a frame ends.
 */
export async function* decodeSnapshotArchive(
    archivePath: string,
    options: ArchiveVerifierOptions = {},
): AsyncGenerator<DecodedArchiveFrame> {
    const { payloadOffset } = await readArchiveHeaderIndex(archivePath)
    const source = createReadStream(archivePath, { start: payloadOffset })
    const decompressor = options.createDecompressor?.() ?? createBrotliDecompress()
    source.on("error", (error) => decompressor.destroy(error))
    source.pipe(decompressor)

    let buffer = Buffer.alloc(0)
    let pending: PendingFrame | null = null
    const seen = new Set<string>()
    try {
        for await (const rawChunk of decompressor) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
            buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
            for (;;) {
                if (pending !== null) {
                    const needed = pending.bytes - pending.received
                    if (buffer.length < needed) {
                        pending.chunks.push(buffer)
                        pending.received += buffer.length
                        buffer = Buffer.alloc(0)
                        break
                    }
                    pending.chunks.push(buffer.subarray(0, needed))
                    buffer = buffer.subarray(needed)
                    yield {
                        name: pending.name,
                        bytes: pending.bytes,
                        sha256: pending.sha256,
                        content: Buffer.concat(pending.chunks),
                    }
                    pending = null
                    continue
                }

                const parsed = parseFrameHeader(buffer)
                if (parsed === null) break
                if (seen.has(parsed.name)) {
                    throw new SnapshotArchiveError(`Duplicate frame name: ${parsed.name}`)
                }
                seen.add(parsed.name)
                buffer = buffer.subarray(parsed.consumed)
                pending = { ...parsed, received: 0, chunks: [] }
            }
        }
        if (pending !== null) {
            throw new SnapshotArchiveError(
                `Frame ${pending.name} declares ${pending.bytes} bytes but the stream ended at ${pending.received}`,
            )
        }
        if (buffer.length !== 0) {
            throw new SnapshotArchiveError(
                `${buffer.length} trailing byte(s) after the final frame`,
            )
        }
    } catch (error) {
        if (error instanceof SnapshotArchiveError) throw error
        throw new SnapshotArchiveError(
            `Archive payload could not be decompressed: ${error instanceof Error ? error.message : String(error)}`,
        )
    } finally {
        decompressor.destroy()
        source.destroy()
    }
}

/** Independent copy of the reader-pinned canonical manifest byte contract. */
function recomputeManifestSha256(files: readonly ArchiveManifestFile[]): string {
    const hash = createHash("sha256")
    for (const file of files) {
        hash.update(`${file.name}\t${file.bytes}\t${file.sha256}\n`, "utf8")
    }
    return hash.digest("hex")
}

async function compareFrameToDetachedOriginal(
    root: string,
    frame: DecodedArchiveFrame,
): Promise<void> {
    const sourcePath = join(root, frame.name)
    assertLexicallyInside(root, sourcePath)
    await assertExistingPathConfined(root, sourcePath)
    let offset = 0
    for await (const rawChunk of createReadStream(sourcePath)) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        const expected = frame.content.subarray(offset, offset + chunk.length)
        if (expected.length !== chunk.length || !expected.equals(chunk)) {
            throw new SnapshotArchiveError(
                `Decoded frame ${frame.name} differs from its detached original at byte ${offset}`,
            )
        }
        offset += chunk.length
    }
    if (offset !== frame.content.length) {
        throw new SnapshotArchiveError(
            `Decoded frame ${frame.name} has ${frame.content.length} bytes; detached original has ${offset}`,
        )
    }
}

function compareManifestFields(actual: ArchiveManifest, expected: ArchiveManifest): void {
    for (const field of [
        "sessionId",
        "count",
        "firstKey",
        "lastKey",
        "rawBytes",
        "manifestSha256",
    ] as const) {
        if (actual[field] !== expected[field]) {
            throw new SnapshotArchiveError(
                `Archive header ${field}=${String(actual[field])} does not match manifest ${String(expected[field])}`,
            )
        }
    }
    if (actual.files.length !== expected.files.length) {
        throw new SnapshotArchiveError(
            `Archive header has ${actual.files.length} files; manifest has ${expected.files.length}`,
        )
    }
    for (let index = 0; index < expected.files.length; index += 1) {
        const left = actual.files[index]
        const right = expected.files[index]
        if (
            left.name !== right.name ||
            left.bytes !== right.bytes ||
            left.sha256 !== right.sha256
        ) {
            throw new SnapshotArchiveError(
                `Archive header file[${index}] differs from the manifest`,
            )
        }
    }
}

/**
 * Production verification gate. It decodes the complete archive through the
 * real decoder and verifies every frame plus the ordered manifest digest. The
 * runtime sweeper deliberately does not re-read detached originals here.
 */
export async function verifySnapshotArchive(
    archivePath: string,
    expected: ArchiveManifest,
    options: ArchiveVerifierOptions = {},
): Promise<void> {
    const { manifest: stored } = await readArchiveHeaderIndex(archivePath)
    compareManifestFields(stored, expected)

    const decoded: ArchiveManifestFile[] = []
    let rawBytes = 0
    let index = 0
    for await (const frame of decodeSnapshotArchive(archivePath, options)) {
        const wanted = expected.files[index]
        if (wanted === undefined) {
            throw new SnapshotArchiveError(`Archive contains unexpected frame ${frame.name}`)
        }
        const digest = createHash("sha256").update(frame.content).digest("hex")
        if (frame.content.length !== frame.bytes || digest !== frame.sha256) {
            throw new SnapshotArchiveError(
                `Frame ${frame.name} fails its declared length or sha256`,
            )
        }
        if (
            frame.name !== wanted.name ||
            frame.bytes !== wanted.bytes ||
            frame.sha256 !== wanted.sha256
        ) {
            throw new SnapshotArchiveError(
                `Decoded frame[${index}] differs from the frozen manifest`,
            )
        }
        decoded.push({ name: frame.name, bytes: frame.bytes, sha256: frame.sha256 })
        rawBytes += frame.bytes
        index += 1
    }
    if (index !== expected.files.length) {
        throw new SnapshotArchiveError(
            `Archive decoded ${index} frames; manifest requires ${expected.files.length}`,
        )
    }
    if (rawBytes !== expected.rawBytes) {
        throw new SnapshotArchiveError(
            `Archive decoded ${rawBytes} raw bytes; manifest requires ${expected.rawBytes}`,
        )
    }
    const digest = recomputeManifestSha256(decoded)
    if (digest !== expected.manifestSha256) {
        throw new SnapshotArchiveError(
            `Decoded manifest sha256 ${digest} does not match ${expected.manifestSha256}`,
        )
    }
}

/**
 * Implementation-time source-association oracle for T-4, T-21, and C-38's
 * isolated-corpus dry run. This is intentionally separate from the production
 * VERIFY path: it pays the additional detached-source read only at validation
 * gates that can catch a correlated name-to-frame association defect.
 */
export async function verifySnapshotArchiveAgainstDetachedOriginals(
    archivePath: string,
    expected: ArchiveManifest,
    detachedDirectory: string,
    options: ArchiveVerifierOptions = {},
): Promise<void> {
    await verifySnapshotArchive(archivePath, expected, options)

    let index = 0
    for await (const frame of decodeSnapshotArchive(archivePath, options)) {
        const wanted = expected.files[index]
        if (wanted === undefined || frame.name !== wanted.name) {
            throw new SnapshotArchiveError(
                `Source-association oracle found unexpected frame[${index}] ${frame.name}`,
            )
        }
        await compareFrameToDetachedOriginal(detachedDirectory, frame)
        index += 1
    }
    if (index !== expected.files.length) {
        throw new SnapshotArchiveError(
            `Source-association oracle decoded ${index} frames; manifest requires ${expected.files.length}`,
        )
    }
}

export function manifestsEqual(left: ArchiveManifest, right: ArchiveManifest): boolean {
    try {
        compareManifestFields(left, right)
        return true
    } catch {
        return false
    }
}

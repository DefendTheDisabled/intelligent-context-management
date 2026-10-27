#!/usr/bin/env node
/**
 * ICM archive reader — standalone and dependency-free.
 *
 * Reads `.icmsnap` archives written by ICM's snapshot maintenance sweep.
 * Runs under `node` or `bun` with no installed packages: it imports only
 * Node built-ins.
 *
 * ICM installs this file (and its README.md) into
 *   <XDG_CONFIG_HOME>/opencode/logs/icm/archive-reader/
 * beside the `context/` directory that holds the archives. ICM owns both
 * files and overwrites them when they change; put local notes in a sibling
 * NOTES.md, which ICM never reads, writes, or deletes.
 *
 * Commands: search | sessions | list | cat | extract | verify
 * Exit codes: 0 success · 1 failure or integrity problem · 2 usage error
 */

import { createReadStream } from "node:fs"
import { mkdir, open, readdir, readFile, writeFile } from "node:fs/promises"
import { createBrotliDecompress } from "node:zlib"
import { createHash } from "node:crypto"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

// ---------------------------------------------------------------------------
// Format contract
// ---------------------------------------------------------------------------

/** Container magic, 4 bytes. */
const MAGIC = "ICMS"

/**
 * Container format version this reader understands. A newer archive is
 * refused with a message naming the mismatch rather than mis-parsed.
 */
const SUPPORTED_CONTAINER_VERSION = 1

/** Fixed 9-byte marker separating the uncompressed header from the payload. */
const PAYLOAD_MARKER = Buffer.from("\n#ICMPAY\n", "latin1")

/** `<magic:4><version:1><headerLength:4 BE>` */
const CONTAINER_PREFIX_BYTES = 9

/** Per-frame header line: `\n===ICM-SNAPSHOT <name> <bytes> <sha256>===\n` */
const FRAME_PREFIX = "===ICM-SNAPSHOT "
const FRAME_SUFFIX = "==="

/** A frame header line is ~130 bytes; anything past this is malformed. */
const MAX_FRAME_HEADER_BYTES = 8192

/**
 * The one snapshot-name form: `<ISO-ms>.json`, whose stem is a fixed-width
 * 24-character key, so plain lexical comparison is chronological order.
 * Every temporary form (`.part`, `.tmp`, …) is rejected.
 */
const SNAPSHOT_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/
const KEY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const KEY_LENGTH = 24

/** The one archive-name form: `<sessionId>.<firstKey>__<lastKey>.icmsnap`. */
const ARCHIVE_SUFFIX = ".icmsnap"
const BOUNDS_SEPARATOR = "__"

/**
 * Canonical serialization hashed into the header's `manifestSha256`:
 * for each file in manifest order, `<name>\t<bytes>\t<sha256>\n`, UTF-8,
 * concatenated, then SHA-256. This covers the ordered (name, bytes, sha256)
 * list, so reordering, omission, and duplication are all detectable.
 */
function computeManifestSha256(files) {
    const hash = createHash("sha256")
    for (const file of files) {
        hash.update(`${file.name}\t${file.bytes}\t${file.sha256}\n`, "utf8")
    }
    return hash.digest("hex")
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A per-archive rejection. Never aborts a multi-archive command. */
class ArchiveError extends Error {}

/** A command-line problem. */
class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Name grammar — shared with ICM's producer and sweeper, pinned by
// tests/fixtures/snapshot-name-grammar.json
// ---------------------------------------------------------------------------

/** @returns the 24-character key for an accepted snapshot name, else null. */
function snapshotKey(name) {
    const match = SNAPSHOT_NAME_PATTERN.exec(name)
    return match ? match[1] : null
}

/**
 * Parses `<sessionId>.<firstKey>__<lastKey>.icmsnap` by splitting on `.` from
 * the right. The sessionId may itself contain dots. Returns null for anything
 * that is not exactly this form — including `<gen>.verified`, which is a second
 * name for the very same inode as its archive and must never be enumerated as
 * an archive in its own right.
 */
function parseArchiveName(name) {
    if (!name.endsWith(ARCHIVE_SUFFIX)) return null
    const stem = name.slice(0, -ARCHIVE_SUFFIX.length)
    const split = stem.lastIndexOf(".")
    if (split <= 0) return null
    const sessionId = stem.slice(0, split)
    const bounds = stem.slice(split + 1)
    // Fixed-width keys make the split independently recoverable by offset.
    if (bounds.length !== KEY_LENGTH * 2 + BOUNDS_SEPARATOR.length) return null
    const firstKey = bounds.slice(0, KEY_LENGTH)
    const separator = bounds.slice(KEY_LENGTH, KEY_LENGTH + BOUNDS_SEPARATOR.length)
    const lastKey = bounds.slice(KEY_LENGTH + BOUNDS_SEPARATOR.length)
    if (separator !== BOUNDS_SEPARATOR) return null
    if (!KEY_PATTERN.test(firstKey) || !KEY_PATTERN.test(lastKey)) return null
    return { sessionId, firstKey, lastKey, generation: stem }
}

/**
 * Frame names are extraction targets, so they are confined before use.
 * Rejects an empty name, a path separator, a `.`/`..` segment, and any
 * absolute form.
 */
function assertSafeFrameName(name) {
    if (name.length === 0) throw new ArchiveError("frame name is empty")
    if (name.includes("/") || name.includes("\\")) {
        throw new ArchiveError(`frame name contains a path separator: ${JSON.stringify(name)}`)
    }
    if (name === "." || name === "..") {
        throw new ArchiveError(`frame name is a path segment: ${JSON.stringify(name)}`)
    }
    if (isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
        throw new ArchiveError(`frame name is an absolute path: ${JSON.stringify(name)}`)
    }
    if (name.includes("\0")) {
        throw new ArchiveError(`frame name contains a NUL byte: ${JSON.stringify(name)}`)
    }
}

// ---------------------------------------------------------------------------
// Shared primitive 1 — readHeader(path): magic / version / length / JSON,
// no decompression at all.
// ---------------------------------------------------------------------------

/**
 * @returns {{
 *   version: number,
 *   header: object|null,
 *   payloadOffset: number,
 *   fileBytes: number,
 *   repairs: string[],
 * }}
 */
async function readHeader(archivePath) {
    const handle = await open(archivePath, "r")
    try {
        const { size: fileBytes } = await handle.stat()
        const prefix = Buffer.alloc(CONTAINER_PREFIX_BYTES)
        const { bytesRead } = await handle.read(prefix, 0, CONTAINER_PREFIX_BYTES, 0)
        if (bytesRead < CONTAINER_PREFIX_BYTES) {
            throw new ArchiveError("file is too short to be an ICM archive")
        }

        // Magic and version corruption fail closed — the reader refuses rather
        // than guessing a layout.
        const magic = prefix.subarray(0, 4).toString("latin1")
        if (magic !== MAGIC) {
            throw new ArchiveError(
                `bad container magic ${JSON.stringify(magic)} (expected ${JSON.stringify(MAGIC)}) — refusing to guess a layout`,
            )
        }
        const version = prefix[4]
        if (version > SUPPORTED_CONTAINER_VERSION) {
            throw new ArchiveError(
                `container format version mismatch: archive is version ${version}, this reader supports version ${SUPPORTED_CONTAINER_VERSION}. ` +
                    `Start OpenCode once with ICM enabled to refresh this reader, then retry.`,
            )
        }
        if (version < 1) {
            throw new ArchiveError(
                `invalid container format version byte ${version} — refusing to guess a layout`,
            )
        }

        const repairs = []
        const declaredHeaderLength = prefix.readUInt32BE(5)
        let headerLength = declaredHeaderLength
        let markerOffset = CONTAINER_PREFIX_BYTES + declaredHeaderLength

        // Fast path: trust headerLength only when the payload marker is
        // actually where it says. Otherwise fall back to scanning for the
        // marker — the whole reason a fixed marker exists.
        const fastPathValid =
            markerOffset + PAYLOAD_MARKER.length <= fileBytes &&
            (await matchesAt(handle, markerOffset, PAYLOAD_MARKER))
        if (!fastPathValid) {
            const scanned = await scanForMarker(handle, fileBytes, CONTAINER_PREFIX_BYTES)
            if (scanned !== -1) {
                markerOffset = scanned
                headerLength = markerOffset - CONTAINER_PREFIX_BYTES
                repairs.push(
                    `headerLength was ${declaredHeaderLength} but the payload marker sits at offset ${markerOffset}; located by scan and repaired to ${headerLength}`,
                )
            } else if (markerOffset + PAYLOAD_MARKER.length <= fileBytes) {
                // The marker itself is damaged. headerLength is still within
                // the file, so try it — a wrong offset fails loudly at
                // decompression rather than yielding a plausible misread.
                repairs.push(
                    `the payload marker is missing or damaged; falling back to headerLength ${declaredHeaderLength}, which places the payload at offset ${markerOffset + PAYLOAD_MARKER.length}`,
                )
            } else {
                throw new ArchiveError(
                    `headerLength (${declaredHeaderLength}) overruns the file (${fileBytes} bytes) and no payload marker was found by scan — archive is unreadable`,
                )
            }
        }

        let header = null
        if (headerLength > 0) {
            const headerBytes = Buffer.alloc(headerLength)
            await handle.read(headerBytes, 0, headerLength, CONTAINER_PREFIX_BYTES)
            try {
                header = JSON.parse(headerBytes.toString("utf8"))
                if (header === null || typeof header !== "object" || Array.isArray(header)) {
                    throw new Error("header is not a JSON object")
                }
            } catch (error) {
                header = null
                repairs.push(
                    `header JSON is unreadable (${error.message}); the index will be regenerated from the payload frames`,
                )
            }
        } else {
            repairs.push("header is empty; the index will be regenerated from the payload frames")
        }

        return {
            version,
            header,
            payloadOffset: markerOffset + PAYLOAD_MARKER.length,
            fileBytes,
            repairs,
        }
    } finally {
        await handle.close()
    }
}

async function matchesAt(handle, offset, expected) {
    const probe = Buffer.alloc(expected.length)
    const { bytesRead } = await handle.read(probe, 0, expected.length, offset)
    return bytesRead === expected.length && probe.equals(expected)
}

/** Bounded forward scan for the payload marker; returns its offset or -1. */
async function scanForMarker(handle, fileBytes, from) {
    const window = 64 * 1024
    const overlap = PAYLOAD_MARKER.length - 1
    let position = from
    let carry = Buffer.alloc(0)
    while (position < fileBytes) {
        const chunk = Buffer.alloc(Math.min(window, fileBytes - position))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
        if (bytesRead <= 0) break
        const searchable = Buffer.concat([carry, chunk.subarray(0, bytesRead)])
        const found = searchable.indexOf(PAYLOAD_MARKER)
        if (found !== -1) return position - carry.length + found
        carry = searchable.subarray(Math.max(0, searchable.length - overlap))
        position += bytesRead
    }
    return -1
}

// ---------------------------------------------------------------------------
// Shared primitive 2 — iterateFrames(path): a streaming iterator over the
// decompressed payload. All framing is parsed as BYTES, never as decoded
// text, and the declared byte count is consumed exactly — so a snapshot whose
// content contains the literal `===ICM-SNAPSHOT` still extracts correctly and
// non-UTF-8 bytes round-trip unharmed.
// ---------------------------------------------------------------------------

async function* iterateFrames(archivePath, payloadOffset) {
    const source = createReadStream(archivePath, { start: payloadOffset })
    const decompressor = createBrotliDecompress()
    source.on("error", (error) => decompressor.destroy(error))
    source.pipe(decompressor)

    let buffer = Buffer.alloc(0)
    let pending = null
    const seen = new Set()

    try {
        let chunks
        try {
            chunks = decompressor[Symbol.asyncIterator]()
        } catch (error) {
            throw new ArchiveError(`payload stream is unreadable: ${error.message}`)
        }
        for (;;) {
            let step
            try {
                step = await chunks.next()
            } catch (error) {
                // A brotli failure is archive damage, not a reader crash.
                throw new ArchiveError(`payload stream is corrupt: ${error.message}`)
            }
            if (step.done) break
            const chunk = step.value
            buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
            for (;;) {
                if (pending !== null) {
                    const need = pending.bytes - pending.received
                    if (buffer.length < need) {
                        pending.chunks.push(buffer)
                        pending.received += buffer.length
                        buffer = Buffer.alloc(0)
                        break
                    }
                    pending.chunks.push(buffer.subarray(0, need))
                    buffer = buffer.subarray(need)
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
                    throw new ArchiveError(`duplicate frame name: ${JSON.stringify(parsed.name)}`)
                }
                seen.add(parsed.name)
                buffer = buffer.subarray(parsed.consumed)
                pending = { ...parsed, received: 0, chunks: [] }
            }
        }

        if (pending !== null) {
            throw new ArchiveError(
                `frame ${JSON.stringify(pending.name)} declares ${pending.bytes} bytes but only ${pending.received} remain — declared length exceeds the payload, or the stream is truncated`,
            )
        }
        if (buffer.length > 0) {
            throw new ArchiveError(`${buffer.length} trailing byte(s) after the final frame`)
        }
    } finally {
        // Release the handle when a consumer stops early (`cat` on a hit,
        // `search` reaching --max).
        decompressor.destroy()
        source.destroy()
    }
}

/**
 * @returns `{ name, bytes, sha256, consumed }` once a full frame header line is
 * buffered, or null when more input is needed.
 */
function parseFrameHeader(buffer) {
    if (buffer.length === 0) return null
    if (buffer[0] !== 0x0a) {
        throw new ArchiveError(
            `expected a frame boundary but found byte 0x${buffer[0].toString(16).padStart(2, "0")} — ` +
                `trailing bytes after the final frame, or a corrupt payload`,
        )
    }
    const newline = buffer.indexOf(0x0a, 1)
    if (newline === -1) {
        if (buffer.length > MAX_FRAME_HEADER_BYTES) {
            throw new ArchiveError("malformed frame header: no line terminator within bounds")
        }
        return null
    }
    // Read the header line as ASCII — never as decoded UTF-8 text.
    const line = buffer.subarray(1, newline).toString("latin1")
    if (!line.startsWith(FRAME_PREFIX) || !line.endsWith(FRAME_SUFFIX)) {
        throw new ArchiveError(`malformed frame header: ${JSON.stringify(line)}`)
    }
    const inner = line.slice(FRAME_PREFIX.length, line.length - FRAME_SUFFIX.length)

    // Split from the right: the last two tokens are the byte count and the
    // digest, and neither can contain a space, so a name with spaces still
    // parses unambiguously.
    const lastSpace = inner.lastIndexOf(" ")
    const priorSpace = lastSpace === -1 ? -1 : inner.lastIndexOf(" ", lastSpace - 1)
    if (lastSpace === -1 || priorSpace === -1) {
        throw new ArchiveError(`malformed frame header fields: ${JSON.stringify(line)}`)
    }
    const name = inner.slice(0, priorSpace)
    const bytesToken = inner.slice(priorSpace + 1, lastSpace)
    const sha256 = inner.slice(lastSpace + 1)

    assertSafeFrameName(name)
    if (!/^(0|[1-9]\d*)$/.test(bytesToken)) {
        throw new ArchiveError(
            `frame ${JSON.stringify(name)} has a malformed byte count ${JSON.stringify(bytesToken)}`,
        )
    }
    if (!SHA256_PATTERN.test(sha256)) {
        throw new ArchiveError(
            `frame ${JSON.stringify(name)} has a malformed sha256 ${JSON.stringify(sha256)}`,
        )
    }
    return {
        name,
        bytes: Number(bytesToken),
        sha256,
        consumed: newline + 1,
    }
}

// ---------------------------------------------------------------------------
// Archive enumeration
// ---------------------------------------------------------------------------

/**
 * Enumerates archives by the `.icmsnap` suffix and the single archive-name
 * form. `<gen>.verified` is ICM's internal recovery name — the SAME inode as
 * its archive — so a content-based or loose-glob enumeration would report
 * every archived session twice. It is skipped here by construction.
 */
async function listArchives(root) {
    let entries
    try {
        entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new UsageError(`archive root not found: ${root}`)
        }
        throw error
    }
    const archives = []
    for (const entry of entries) {
        if (entry.isDirectory()) continue
        const parsed = parseArchiveName(entry.name)
        if (parsed === null) continue
        archives.push({ ...parsed, path: join(root, entry.name), name: entry.name })
    }
    archives.sort((a, b) => (a.firstKey < b.firstKey ? -1 : a.firstKey > b.firstKey ? 1 : 0))
    return archives
}

/**
 * Range filtering uses the header index — or, when the header is unavailable,
 * the archive filename, which carries the same bounds. Either way an
 * out-of-range archive's payload is never decompressed.
 */
function withinRange(firstKey, lastKey, since, until) {
    if (since !== null && lastKey.slice(0, since.length) < since) return false
    if (until !== null && firstKey.slice(0, until.length) > until) return false
    return true
}

// ---------------------------------------------------------------------------
// Index regeneration — the header is a regenerable index, not authority.
// ---------------------------------------------------------------------------

function regenerateIndex(frames) {
    const files = frames.map((frame) => ({
        name: frame.name,
        bytes: frame.bytes,
        sha256: frame.sha256,
    }))
    const keys = frames.map((frame) => snapshotKey(frame.name)).filter((key) => key !== null)
    const sorted = [...keys].sort()
    return {
        count: files.length,
        firstKey: sorted.length > 0 ? sorted[0] : null,
        lastKey: sorted.length > 0 ? sorted[sorted.length - 1] : null,
        rawBytes: files.reduce((total, file) => total + file.bytes, 0),
        manifestSha256: computeManifestSha256(files),
        files,
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function commandVerify(argv) {
    const { positional } = parseFlags(argv, {})
    if (positional.length !== 1) throw new UsageError("usage: verify <archive>")
    const archivePath = resolve(positional[0])
    const problems = []
    const notes = []

    const { version, header, payloadOffset, repairs } = await readHeader(archivePath)
    notes.push(`container: magic OK, version ${version} (supported)`)

    const frames = []
    const digestFailures = []
    for await (const frame of iterateFrames(archivePath, payloadOffset)) {
        if (frame.content.length !== frame.bytes) {
            problems.push(
                `frame ${frame.name}: declared ${frame.bytes} bytes, read ${frame.content.length}`,
            )
        }
        const actual = createHash("sha256").update(frame.content).digest("hex")
        if (actual !== frame.sha256) {
            digestFailures.push(`frame ${frame.name}: sha256 ${actual} != recorded ${frame.sha256}`)
        }
        if (snapshotKey(frame.name) === null) {
            problems.push(`frame ${frame.name}: not the single snapshot-name form <ISO-ms>.json`)
        }
        frames.push(frame)
    }
    notes.push(`framing: structurally well-formed, ${frames.length} frame(s)`)

    if (digestFailures.length === 0) {
        notes.push(`frame digests: ${frames.length}/${frames.length} match the recorded sha256`)
    } else {
        problems.push(...digestFailures)
    }

    const keys = frames.map((frame) => snapshotKey(frame.name))
    for (let index = 1; index < keys.length; index += 1) {
        if (keys[index - 1] !== null && keys[index] !== null && keys[index - 1] > keys[index]) {
            problems.push(
                `frame order: ${frames[index].name} precedes ${frames[index - 1].name} in filename order`,
            )
            break
        }
    }

    const regenerated = regenerateIndex(frames)
    const archiveName = parseArchiveName(basename(archivePath))
    if (archiveName === null) {
        problems.push(
            `archive name ${basename(archivePath)} is not the single form <sessionId>.<firstKey>__<lastKey>.icmsnap`,
        )
    } else {
        if (regenerated.firstKey !== null && archiveName.firstKey !== regenerated.firstKey) {
            problems.push(
                `archive name firstKey ${archiveName.firstKey} != regenerated ${regenerated.firstKey}`,
            )
        }
        if (regenerated.lastKey !== null && archiveName.lastKey !== regenerated.lastKey) {
            problems.push(
                `archive name lastKey ${archiveName.lastKey} != regenerated ${regenerated.lastKey}`,
            )
        }
    }

    if (header === null) {
        notes.push("stored header: unavailable; index regenerated from the payload")
        notes.push(`regenerated index: ${describeIndex(regenerated)}`)
    } else {
        const mismatches = compareIndex(header, regenerated, archiveName)
        if (mismatches.length === 0) {
            notes.push("stored header: matches the index regenerated from the payload")
        } else {
            problems.push(...mismatches)
            notes.push(`regenerated index: ${describeIndex(regenerated)}`)
        }
    }

    for (const note of notes) process.stdout.write(`ok    ${note}\n`)
    for (const damage of repairs) process.stdout.write(`DAMAGE  ${damage}\n`)
    for (const problem of problems) process.stdout.write(`FAIL  ${problem}\n`)

    if (problems.length === 0 && repairs.length === 0) {
        process.stdout.write(
            `\nverify: PASS — every frame's bytes hash to the digest recorded while the originals still existed, ` +
                `the frame set matches the manifest digest, and the framing is structurally well-formed.\n` +
                `Not proven: that those digests were correct at capture (that comes from ICM's verify-before-publish).\n`,
        )
        return 0
    }
    if (problems.length === 0) {
        // The header is a regenerable index, not authority: the snapshots are
        // intact and fully recoverable, but the archive as stored is damaged.
        process.stdout.write(
            `\nverify: DAMAGED — the stored header index is damaged, but the payload is intact: ` +
                `every frame's bytes hash to the digest recorded while the originals still existed, and the framing is well-formed.\n` +
                `\`extract\`, \`cat\`, and \`search\` work normally on this archive. Re-archive it from an extraction to restore a clean header.\n`,
        )
        return 1
    }
    process.stdout.write(`\nverify: FAIL — ${problems.length} problem(s) above.\n`)
    return 1
}

function describeIndex(index) {
    return `count=${index.count} firstKey=${index.firstKey} lastKey=${index.lastKey} rawBytes=${index.rawBytes} manifestSha256=${index.manifestSha256}`
}

function compareIndex(header, regenerated, archiveName) {
    const mismatches = []
    const check = (field, stored, actual) => {
        if (stored === undefined) {
            mismatches.push(`stored header is missing "${field}"`)
        } else if (stored !== actual) {
            mismatches.push(`stored header ${field}=${stored} != regenerated ${actual}`)
        }
    }
    check("count", header.count, regenerated.count)
    check("firstKey", header.firstKey, regenerated.firstKey)
    check("lastKey", header.lastKey, regenerated.lastKey)
    check("rawBytes", header.rawBytes, regenerated.rawBytes)
    check("manifestSha256", header.manifestSha256, regenerated.manifestSha256)

    if (archiveName !== null && header.sessionId !== undefined) {
        if (header.sessionId !== archiveName.sessionId) {
            mismatches.push(
                `stored header sessionId=${header.sessionId} != archive name ${archiveName.sessionId}`,
            )
        }
    }

    const storedFiles = Array.isArray(header.files) ? header.files : null
    if (storedFiles === null) {
        mismatches.push('stored header "files" is missing or not an array')
        return mismatches
    }
    if (storedFiles.length !== regenerated.files.length) {
        mismatches.push(
            `stored header lists ${storedFiles.length} file(s), payload holds ${regenerated.files.length}`,
        )
    }
    const limit = Math.min(storedFiles.length, regenerated.files.length)
    for (let index = 0; index < limit; index += 1) {
        const stored = storedFiles[index]
        const actual = regenerated.files[index]
        if (
            stored?.name !== actual.name ||
            stored?.bytes !== actual.bytes ||
            stored?.sha256 !== actual.sha256
        ) {
            mismatches.push(
                `stored header file[${index}] ${JSON.stringify(stored)} != regenerated ${JSON.stringify(actual)}`,
            )
        }
    }
    return mismatches
}

async function commandList(argv) {
    const { positional } = parseFlags(argv, {})
    if (positional.length !== 1) throw new UsageError("usage: list <archive>")
    const archivePath = resolve(positional[0])
    const { header, payloadOffset, repairs } = await readHeader(archivePath)
    for (const repair of repairs) process.stderr.write(`note: ${repair}\n`)

    let files = Array.isArray(header?.files) ? header.files : null
    if (files === null) {
        // Header-only is the fast path, but the header is an index rather than
        // authority, so a damaged one falls back to the payload.
        const frames = []
        for await (const frame of iterateFrames(archivePath, payloadOffset)) frames.push(frame)
        files = regenerateIndex(frames).files
        process.stderr.write("note: file list regenerated from the payload\n")
    }

    const sessionId = header?.sessionId ?? parseArchiveName(basename(archivePath))?.sessionId ?? "?"
    process.stdout.write(`# ${basename(archivePath)}\n`)
    process.stdout.write(`# session ${sessionId}, ${files.length} snapshot(s)\n`)
    let total = 0
    for (const file of files) {
        const key = snapshotKey(file.name) ?? "?".padEnd(KEY_LENGTH, " ")
        total += typeof file.bytes === "number" ? file.bytes : 0
        process.stdout.write(`${key}  ${String(file.bytes).padStart(10)}  ${file.name}\n`)
    }
    process.stdout.write(`# ${formatBytes(total)} of raw snapshot bytes\n`)
    return 0
}

async function commandCat(argv) {
    const { positional } = parseFlags(argv, {})
    if (positional.length !== 2) throw new UsageError("usage: cat <archive> <snapshot>")
    const archivePath = resolve(positional[0])
    const wanted = positional[1]
    const { payloadOffset, repairs } = await readHeader(archivePath)
    for (const repair of repairs) process.stderr.write(`note: ${repair}\n`)

    for await (const frame of iterateFrames(archivePath, payloadOffset)) {
        if (frame.name === wanted) {
            process.stdout.write(frame.content)
            return 0
        }
    }
    process.stderr.write(`cat: ${wanted} is not in ${basename(archivePath)}\n`)
    return 1
}

async function commandExtract(argv) {
    const { positional } = parseFlags(argv, {})
    if (positional.length < 1 || positional.length > 2) {
        throw new UsageError("usage: extract <archive> [outDir]")
    }
    const archivePath = resolve(positional[0])
    const parsedName = parseArchiveName(basename(archivePath))
    const defaultDir = parsedName?.generation ?? basename(archivePath, ARCHIVE_SUFFIX)
    const outDir = resolve(positional[1] ?? defaultDir)
    const { payloadOffset, repairs } = await readHeader(archivePath)
    for (const repair of repairs) process.stderr.write(`note: ${repair}\n`)

    await mkdir(outDir, { recursive: true })
    const outRoot = resolve(outDir)
    let written = 0
    let bytes = 0
    for await (const frame of iterateFrames(archivePath, payloadOffset)) {
        const target = resolve(join(outRoot, frame.name))
        const inside = relative(outRoot, target)
        if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
            throw new ArchiveError(
                `refusing to extract ${JSON.stringify(frame.name)}: it resolves outside ${outRoot}`,
            )
        }
        if (dirname(target) !== outRoot) {
            throw new ArchiveError(
                `refusing to extract ${JSON.stringify(frame.name)}: it names a subdirectory`,
            )
        }
        await writeFile(target, frame.content)
        written += 1
        bytes += frame.content.length
    }
    process.stdout.write(
        `extracted ${written} file(s), ${formatBytes(bytes)} to ${outRoot}${sep}\n`,
    )
    return 0
}

async function commandSessions(argv) {
    const { flags } = parseFlags(argv, {
        root: "value",
        since: "value",
        until: "value",
    })
    const root = resolveArchiveRoot(flags.root)
    const since = flags.since === undefined ? null : normalizeBound(flags.since, "since")
    const until = flags.until === undefined ? null : normalizeBound(flags.until, "until")

    const archives = await listArchives(root)
    const sessions = new Map()
    let rejected = 0
    for (const archive of archives) {
        let header = null
        try {
            header = (await readHeader(archive.path)).header
        } catch (error) {
            rejected += 1
            process.stderr.write(`reject ${archive.name}: ${error.message}\n`)
        }
        const firstKey = header?.firstKey ?? archive.firstKey
        const lastKey = header?.lastKey ?? archive.lastKey
        if (!withinRange(firstKey, lastKey, since, until)) continue

        const entry = sessions.get(archive.sessionId) ?? {
            archives: 0,
            snapshots: 0,
            rawBytes: 0,
            archiveBytes: 0,
            firstKey,
            lastKey,
        }
        entry.archives += 1
        entry.snapshots += typeof header?.count === "number" ? header.count : 0
        entry.rawBytes += typeof header?.rawBytes === "number" ? header.rawBytes : 0
        entry.archiveBytes += await fileSize(archive.path)
        if (firstKey < entry.firstKey) entry.firstKey = firstKey
        if (lastKey > entry.lastKey) entry.lastKey = lastKey
        sessions.set(archive.sessionId, entry)
    }

    process.stdout.write(`# ${sessions.size} archived session(s) in ${root}\n`)
    process.stdout.write("# session  archives  snapshots  raw  archived  first  last\n")
    const ordered = [...sessions.entries()].sort((a, b) =>
        a[1].firstKey < b[1].firstKey ? -1 : a[1].firstKey > b[1].firstKey ? 1 : 0,
    )
    for (const [sessionId, entry] of ordered) {
        process.stdout.write(
            `${sessionId}  ${entry.archives}  ${entry.snapshots}  ${formatBytes(entry.rawBytes)}  ` +
                `${formatBytes(entry.archiveBytes)}  ${entry.firstKey}  ${entry.lastKey}\n`,
        )
    }

    const quarantined = await readQuarantine(root)
    if (quarantined.length > 0) {
        process.stdout.write(`\n# WARNING: ${quarantined.length} quarantined generation(s)\n`)
        process.stdout.write(
            "# Recorded quarantine observations follow; they do not by themselves establish current raw-file presence or absence of an archive. sessions does not verify archive payloads.\n",
        )
        for (const record of quarantined) process.stdout.write(`${record}\n`)
    }
    return rejected > 0 ? 1 : 0
}

async function commandSearch(argv) {
    const { flags, positional } = parseFlags(argv, {
        root: "value",
        since: "value",
        until: "value",
        session: "value",
        max: "value",
        context: "value",
    })
    if (positional.length !== 1) {
        throw new UsageError(
            "usage: search <pattern> [--since D] [--until D] [--session <glob>] [--max N] [--context N] [--root <dir>]",
        )
    }
    const root = resolveArchiveRoot(flags.root)
    const since = flags.since === undefined ? null : normalizeBound(flags.since, "since")
    const until = flags.until === undefined ? null : normalizeBound(flags.until, "until")
    const sessionFilter = flags.session === undefined ? null : globToRegExp(flags.session)
    const max = flags.max === undefined ? Infinity : parseCount(flags.max, "max")
    const contextLines = flags.context === undefined ? 0 : parseCount(flags.context, "context")

    let pattern
    try {
        pattern = new RegExp(positional[0])
    } catch (error) {
        throw new UsageError(`<pattern> is a JavaScript regular expression: ${error.message}`)
    }

    const archives = await listArchives(root)
    let matches = 0
    let scanned = 0
    let rejected = 0
    let truncated = false

    for (const archive of archives) {
        if (matches >= max) {
            truncated = true
            break
        }
        if (sessionFilter !== null && !sessionFilter.test(archive.sessionId)) continue

        let payloadOffset
        let firstKey = archive.firstKey
        let lastKey = archive.lastKey
        try {
            const head = await readHeader(archive.path)
            payloadOffset = head.payloadOffset
            firstKey = head.header?.firstKey ?? firstKey
            lastKey = head.header?.lastKey ?? lastKey
        } catch (error) {
            rejected += 1
            process.stderr.write(`reject ${archive.name}: ${error.message}\n`)
            continue
        }
        // Skip out-of-range archives WITHOUT decompressing their payload —
        // the header index's whole justification.
        if (!withinRange(firstKey, lastKey, since, until)) continue

        scanned += 1
        try {
            for await (const frame of iterateFrames(archive.path, payloadOffset)) {
                const hits = scanFrame(frame.content, pattern, contextLines, max - matches)
                for (const hit of hits) {
                    process.stdout.write(`${archive.sessionId}  ${frame.name}  ${hit.text}\n`)
                    if (hit.kind === "match") matches += 1
                }
                if (matches >= max) {
                    truncated = true
                    break
                }
            }
        } catch (error) {
            // Rejection is per-archive and never aborts a multi-archive search.
            rejected += 1
            process.stderr.write(`reject ${archive.name}: ${error.message}\n`)
        }
    }

    process.stderr.write(
        `# scanned ${scanned} of ${archives.length} archive(s); ${matches} match(es)` +
            (truncated ? ` (stopped at --max ${max})` : "") +
            (rejected > 0 ? `; ${rejected} archive(s) rejected` : "") +
            "\n",
    )
    return rejected > 0 ? 1 : 0
}

const MAX_REPORTED_LINE = 400

/**
 * Scans one frame's bytes line-wise.
 * @returns `{ kind: "match" | "context", text }[]` in grep's `N:`/`N-` shape.
 */
function scanFrame(content, pattern, contextLines, budget) {
    if (budget <= 0) return []
    const lines = content.toString("utf8").split("\n")
    const results = []
    let found = 0
    for (let index = 0; index < lines.length; index += 1) {
        pattern.lastIndex = 0
        const match = pattern.exec(lines[index])
        if (match === null) continue
        for (let before = Math.max(0, index - contextLines); before < index; before += 1) {
            results.push({ kind: "context", text: `${before + 1}- ${clip(lines[before], 0)}` })
        }
        results.push({ kind: "match", text: `${index + 1}: ${clip(lines[index], match.index)}` })
        const after = Math.min(lines.length - 1, index + contextLines)
        for (let tail = index + 1; tail <= after; tail += 1) {
            results.push({ kind: "context", text: `${tail + 1}- ${clip(lines[tail], 0)}` })
        }
        found += 1
        if (found >= budget) break
    }
    return results
}

/** Snapshots can be a single very long JSON line; report a window around it. */
function clip(line, around) {
    if (line.length <= MAX_REPORTED_LINE) return line
    const start = Math.max(0, around - Math.floor(MAX_REPORTED_LINE / 2))
    const end = Math.min(line.length, start + MAX_REPORTED_LINE)
    const prefix = start > 0 ? `…[${start} chars]` : ""
    const suffix = end < line.length ? `…[${line.length - end} chars]` : ""
    return `${prefix}${line.slice(start, end)}${suffix}`
}

// ---------------------------------------------------------------------------
// Quarantine registry (read-only, tolerant of absence)
// ---------------------------------------------------------------------------

async function readQuarantine(archiveRoot) {
    const path = join(dirname(archiveRoot), ".quarantine.json")
    let raw
    try {
        raw = await readFile(path, "utf8")
    } catch {
        return []
    }
    let parsed
    try {
        parsed = JSON.parse(raw)
    } catch (error) {
        return [`(.quarantine.json is unreadable: ${error.message})`]
    }
    const records = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.generations)
          ? parsed.generations
          : Array.isArray(parsed?.entries)
            ? parsed.entries
            : parsed !== null && typeof parsed === "object"
              ? Object.entries(parsed).map(([key, value]) =>
                    value !== null && typeof value === "object"
                        ? { generation: key, ...value }
                        : { generation: key, value },
                )
              : []
    return records.map((record) =>
        record !== null && typeof record === "object"
            ? Object.entries(record)
                  .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
                  .join(" ")
            : String(record),
    )
}

// ---------------------------------------------------------------------------
// Argument and path plumbing
// ---------------------------------------------------------------------------

function parseFlags(argv, spec) {
    const flags = {}
    const positional = []
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index]
        if (!token.startsWith("--")) {
            positional.push(token)
            continue
        }
        const body = token.slice(2)
        const equals = body.indexOf("=")
        const name = equals === -1 ? body : body.slice(0, equals)
        if (!Object.prototype.hasOwnProperty.call(spec, name)) {
            throw new UsageError(`unknown option --${name}`)
        }
        if (equals !== -1) {
            flags[name] = body.slice(equals + 1)
            continue
        }
        index += 1
        if (index >= argv.length) throw new UsageError(`--${name} needs a value`)
        flags[name] = argv[index]
    }
    return { flags, positional }
}

function parseCount(value, name) {
    if (!/^\d+$/.test(value)) {
        throw new UsageError(
            `--${name} expects a non-negative integer, got ${JSON.stringify(value)}`,
        )
    }
    return Number(value)
}

function normalizeBound(value, name) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) || KEY_PATTERN.test(value)) return value
    throw new UsageError(
        `--${name} expects YYYY-MM-DD or a full snapshot key (YYYY-MM-DDTHH-mm-ss-SSSZ), got ${JSON.stringify(value)}`,
    )
}

function globToRegExp(glob) {
    const escaped = glob.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return new RegExp(`^${escaped.replace(/\\\*/g, ".*").replace(/\\\?/g, ".")}$`)
}

/** Archives live in `context/`, a sibling of this reader's own directory. */
function resolveArchiveRoot(override) {
    if (override !== undefined) return resolve(override)
    const here = dirname(fileURLToPath(import.meta.url))
    return resolve(join(here, "..", "context"))
}

async function fileSize(path) {
    try {
        const handle = await open(path, "r")
        try {
            return (await handle.stat()).size
        } finally {
            await handle.close()
        }
    } catch {
        return 0
    }
}

function formatBytes(bytes) {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"]
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
    }
    return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`
}

const HELP = `ICM archive reader — reads .icmsnap archives of ICM debug context snapshots.

  search <pattern> [--since D] [--until D] [--session <glob>] [--max N] [--context N] [--root <dir>]
                             Search every archive in range. <pattern> is a JavaScript
                             regular expression. Reports session, snapshot, and line.
                             --since/--until skip archives using the header index, with
                             no decompression at all.
  sessions [--since D] [--until D] [--root <dir>]
                             Which sessions are archived, how many snapshots each holds,
                             how large, over what dates. Header-only. Also reports any
                             quarantined generations.
  list <archive>             Snapshot names, sizes, and keys in order. Header-only.
  cat <archive> <snapshot>   One snapshot whole, on stdout, for jq or ConvertFrom-Json.
  extract <archive> [outDir] Restore byte-identical plain .json files.
  verify <archive>           Walk the framing, check every declared length and sha256,
                             and regenerate the header to compare against the stored one.

Dates are YYYY-MM-DD or a full snapshot key (YYYY-MM-DDTHH-mm-ss-SSSZ).
--root defaults to the sibling context/ directory beside this reader.

Plain .json directories under context/ need no reader at all — grep them directly.
Exit codes: 0 success, 1 failure or integrity problem, 2 usage error.
`

const COMMANDS = {
    search: commandSearch,
    sessions: commandSessions,
    list: commandList,
    cat: commandCat,
    extract: commandExtract,
    verify: commandVerify,
}

async function main(argv) {
    const command = argv[0]
    if (command === undefined || command === "--help" || command === "-h" || command === "help") {
        process.stdout.write(HELP)
        return command === undefined ? 2 : 0
    }
    const handler = COMMANDS[command]
    if (handler === undefined) {
        process.stderr.write(`unknown command "${command}"\n\n${HELP}`)
        return 2
    }
    return await handler(argv.slice(1))
}

// Run only when invoked as a program. Importing this file (which is how the
// reader's own conformance tests exercise the shared name grammar) must not
// execute a command.
const invokedPath = process.argv[1]
const invokedDirectly =
    typeof invokedPath === "string" && resolve(invokedPath) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
    main(process.argv.slice(2))
        .then((code) => {
            process.exitCode = code
        })
        .catch((error) => {
            if (error instanceof UsageError) {
                process.stderr.write(`${error.message}\n`)
                process.exitCode = 2
                return
            }
            process.stderr.write(`${error instanceof ArchiveError ? error.message : error.stack}\n`)
            process.exitCode = 1
        })
}

export {
    ARCHIVE_SUFFIX,
    ArchiveError,
    computeManifestSha256,
    iterateFrames,
    KEY_LENGTH,
    MAGIC,
    parseArchiveName,
    readHeader,
    regenerateIndex,
    snapshotKey,
    SUPPORTED_CONTAINER_VERSION,
    UsageError,
}

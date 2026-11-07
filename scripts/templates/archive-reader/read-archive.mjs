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
 * Commands: search | sessions | list | cat | extract | verify | requests | diff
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
    // CP-ctx-081: `cat --session ...` selects an ICM 3.x capture; the archive form is unchanged.
    if (argv.some((token) => token === "--session" || token.startsWith("--session="))) return commandCatCapture(argv)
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
// ICM 3.x captures (CP-ctx-081): requests | cat --session | diff
//
// An ICM 3.x capture is one compact JSON object, {"icmSnapshot":1,"header":…,
// "request":…,"sources":…}. Its content fields (system, messages, tools, …)
// are exactly what Core built; the model is a descriptor of named values, and
// HTTP settings, provider options and other fields are redacted to names or an
// "omitted" marker: every redacted field is an object with an "icm" property.
// Files of any other shape (ICM 2.x arrays, earlier ICM 3.x test builds) are
// reported as unrecognized. Each file is parsed whole; nothing is indexed.
// ---------------------------------------------------------------------------

const SESSION_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

function keyWithin(key, since, until) {
    if (since !== null && key.slice(0, since.length) < since) return false
    if (until !== null && key.slice(0, until.length) > until) return false
    return true
}

/** A request's attempt as ICM writes it: a non-negative integer. */
function isAttempt(value) {
    return Number.isInteger(value) && value >= 0
}

/** @returns null when `value` is a well-formed capture record, else the reason. */
function captureProblem(value) {
    if (!isObject(value.header)) return "header is not an object"
    if (typeof value.header.assistantMessageID !== "string") return "header.assistantMessageID is not a string"
    if (!isAttempt(value.header.attempt)) return `header.attempt is ${JSON.stringify(value.header.attempt) ?? "missing"}, not a non-negative integer`
    if (!isObject(value.request)) return "request is not an object"
    const sources = value.sources
    if (!isObject(sources) || typeof sources.available !== "boolean" || !Array.isArray(sources.rows)) {
        return "sources is malformed"
    }
    const messages = Array.isArray(value.request.messages) ? value.request.messages.length : 0
    if (sources.rows.length !== messages) {
        return `sources.rows has ${sources.rows.length} entr${sources.rows.length === 1 ? "y" : "ies"} for ${messages} message(s)`
    }
    if (value.header.messages !== messages) {
        return `header.messages is ${JSON.stringify(value.header.messages)} for ${messages} message(s)`
    }
    return null
}

/**
 * Classifies one file's bytes: `record` (a valid capture), `unrecognized`
 * (valid JSON of another shape), or `problem` (malformed JSON or an invalid
 * capture record). An invalid record also returns what its header still
 * says about its request, as `identity`: `message` when the message ID is a
 * string and `attempt` when the attempt is a valid integer, each otherwise
 * undefined (unknown). Malformed JSON has no identity.
 */
function classifyCapture(content) {
    const text = content.toString("utf8")
    let value
    try {
        value = JSON.parse(text)
    } catch (error) {
        return { problem: `malformed JSON (${error.message})` }
    }
    if (!isObject(value) || value.icmSnapshot !== 1) return { unrecognized: true }
    const problem = captureProblem(value)
    if (problem === null) return { record: value, text }
    const header = isObject(value.header) ? value.header : undefined
    return {
        problem,
        identity: {
            message: typeof header?.assistantMessageID === "string" ? header.assistantMessageID : undefined,
            attempt: isAttempt(header?.attempt) ? header.attempt : undefined,
        },
    }
}

/**
 * Whether an invalid file could hold the capture a message selector asks
 * for. Only a known different message, or a known different attempt of the
 * same message, rules it out: an unknown message or attempt does not.
 */
function invalidCouldMatch(identity, selector) {
    if (identity?.message === undefined) return true
    if (identity.message !== selector.message) return false
    if (selector.attempt === undefined || identity.attempt === undefined) return true
    return identity.attempt === selector.attempt
}

/**
 * Streams every capture of one session, from its plain directory and every
 * archive generation named for it, calling `visit` once per file. Returns
 * the visited entries' summaries in key order; content is kept only where
 * `visit` returns something to keep.
 */
async function scanSession(root, sessionId, since, until, visit) {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
        throw new UsageError(`--session expects a session ID, got ${JSON.stringify(sessionId)}`)
    }
    const seen = []
    const plainDir = join(root, sessionId)
    let entries = []
    try {
        entries = await readdir(plainDir, { withFileTypes: true })
    } catch (error) {
        if (error.code !== "ENOENT") throw error
    }
    let rootEntries
    try {
        rootEntries = await listArchives(root)
    } catch (error) {
        if (!(error instanceof UsageError)) throw error
        rootEntries = []
    }
    const archives = rootEntries.filter((archive) => archive.sessionId === sessionId)
    if (entries.length === 0 && archives.length === 0) {
        throw new ArchiveError(`no plain directory or archive for session ${sessionId} under ${root}`)
    }
    // Only accepted snapshot names: `.part` (unpublished) and other files are never read.
    for (const entry of entries) {
        if (!entry.isFile()) continue
        const key = snapshotKey(entry.name)
        if (key === null || !keyWithin(key, since, until)) continue
        const path = join(plainDir, entry.name)
        const content = await readFile(path)
        seen.push(visit({ key, name: entry.name, tier: "plain", label: path, content }))
    }
    for (const archive of archives) {
        if (!withinRange(archive.firstKey, archive.lastKey, since, until)) continue
        // A failure inside an archive names the archive (and the last frame read).
        let last = null
        try {
            const { payloadOffset, repairs } = await readHeader(archive.path)
            for (const repair of repairs) process.stderr.write(`note: ${archive.name}: ${repair}\n`)
            for await (const frame of iterateFrames(archive.path, payloadOffset)) {
                last = frame.name
                const key = snapshotKey(frame.name)
                if (key === null || !keyWithin(key, since, until)) continue
                seen.push(
                    visit({
                        key,
                        name: frame.name,
                        tier: archive.name,
                        label: `${archive.name}:${frame.name}`,
                        content: frame.content,
                    }),
                )
            }
        } catch (error) {
            if (error instanceof UsageError) throw error
            const where = last === null ? archive.name : `${archive.name} (after frame ${last})`
            throw new ArchiveError(`${where}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    return seen
        .filter((item) => item !== undefined)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : 0))
}

function describePhase(phase) {
    if (!isObject(phase)) return "phase:unavailable"
    const flags = ["management", "entered", "checkpoint", "checkpointClosing", "overflow"].filter(
        (flag) => phase[flag] === true,
    )
    const at = phase.sampledAt === "prepared" ? "@prepared" : "@row"
    return `${phase.mode ?? "?"}:${flags.length ? flags.join("+") : "work"}${at}`
}

function describeFigure(figure) {
    if (!isObject(figure)) return "figure:?"
    if (figure.state !== "done") return `figure:${figure.state}`
    return `figure:${figure.projected ?? "?"}${figure.overTrigger === true ? ":over" : ""}`
}

function describeCapture(item) {
    const header = item.header
    const reasons = Array.isArray(header.capture?.reasons) && header.capture.reasons.length
        ? header.capture.reasons.join("+")
        : header.capture?.mode ?? "?"
    const cycle = isObject(header.phase) && header.phase.cycle !== null ? `cycle:${header.phase.cycle}` : "cycle:-"
    return (
        `${item.key}  ${item.tier}  ${header.assistantMessageID}/${header.attempt}  rev:${header.revision}  ` +
        `${reasons}  ${describePhase(header.phase)}  ${cycle}  ${describeFigure(header.figure)}  ` +
        `msgs:${header.messages}  ${formatBytes(item.bytes)}`
    )
}

async function commandRequests(argv) {
    const { flags, positional } = parseFlags(argv, {
        session: "value",
        root: "value",
        since: "value",
        until: "value",
    })
    if (positional.length !== 0 || flags.session === undefined) {
        throw new UsageError("usage: requests --session <id> [--since D] [--until D] [--root <dir>]")
    }
    const root = resolveArchiveRoot(flags.root)
    const since = flags.since === undefined ? null : normalizeBound(flags.since, "since")
    const until = flags.until === undefined ? null : normalizeBound(flags.until, "until")
    const items = await scanSession(root, flags.session, since, until, (file) => {
        const classified = classifyCapture(file.content)
        return {
            key: file.key,
            tier: file.tier,
            label: file.label,
            bytes: file.content.length,
            header: classified.record?.header,
            unrecognized: classified.unrecognized === true,
            problem: classified.problem,
        }
    })
    // No partial listing: an invalid file (malformed JSON or a bad record) is
    // named on stderr and nothing is printed. Unrecognized files are listed.
    const problems = items.filter((item) => item.problem !== undefined)
    if (problems.length > 0) {
        for (const item of problems) process.stderr.write(`requests: ${item.label}: ${item.problem}\n`)
        return 1
    }
    process.stdout.write(`# session ${flags.session}: ${items.length} file(s)\n`)
    for (const item of items) {
        if (item.unrecognized) {
            process.stdout.write(`${item.key}  ${item.tier}  unrecognized  ${formatBytes(item.bytes)}\n`)
        } else {
            process.stdout.write(`${describeCapture(item)}\n`)
        }
    }
    return 0
}

/** `<key>` or `<assistantMessageID>[/<attempt>]`. */
function parseSelector(value, flag) {
    if (KEY_PATTERN.test(value)) return { key: value }
    const slash = value.lastIndexOf("/")
    if (slash === -1) return { message: value }
    const attempt = value.slice(slash + 1)
    if (!/^\d+$/.test(attempt)) throw new UsageError(`${flag}: attempt must be a non-negative integer, got ${JSON.stringify(attempt)}`)
    return { message: value.slice(0, slash), attempt: Number(attempt) }
}

/**
 * Selects exactly one capture. A capture is identified by its key: a plain
 * file and an archived copy of the same key with identical bytes are one
 * capture; the same key with differing bytes, or a message matching captures
 * at several keys (even with identical bytes), list the candidates and fail.
 * A message selection also fails, naming the file, when an invalid file
 * could hold the requested capture (its message or attempt is unknown or
 * matches), since choosing among the rest would be a guess; and when a
 * selected key has any other copy, whatever that copy's header says: copies
 * with identical bytes classify and match identically, so a copy that did not
 * match differs from the one that did.
 */
async function selectCapture(root, sessionId, selector, command) {
    const wanted = selector.key ?? `${selector.message}${selector.attempt === undefined ? "" : `/${selector.attempt}`}`
    const suspects = []
    const others = new Map()
    const unmatched = (file) => {
        others.set(file.key, [...(others.get(file.key) ?? []), file.label])
        return undefined
    }
    const matches = await scanSession(root, sessionId, null, null, (file) => {
        if (selector.key !== undefined) {
            return file.key === selector.key ? { ...file } : undefined
        }
        const classified = classifyCapture(file.content)
        if (classified.problem !== undefined) {
            if (invalidCouldMatch(classified.identity, selector)) suspects.push(`  ${file.label}: ${classified.problem}`)
            return unmatched(file)
        }
        const header = classified.record?.header
        if (!header || header.assistantMessageID !== selector.message) return unmatched(file)
        if (selector.attempt !== undefined && header.attempt !== selector.attempt) return unmatched(file)
        return { ...file, header }
    })
    if (suspects.length > 0) {
        throw new ArchiveError(`${command}: cannot select ${wanted} in session ${sessionId}; invalid file(s) that may hold it:\n${suspects.join("\n")}`)
    }
    const describe = (file) =>
        file.header ? `${file.label} ${file.header.assistantMessageID}/${file.header.attempt} rev:${file.header.revision}` : file.label
    if (matches.length === 0) throw new ArchiveError(`${command}: no capture ${wanted} in session ${sessionId}`)
    const byKey = new Map()
    for (const file of matches) byKey.set(file.key, [...(byKey.get(file.key) ?? []), file])
    for (const [key, copies] of byKey) {
        const divergent = others.get(key) ?? []
        if (divergent.length > 0 || copies.some((copy) => !copy.content.equals(copies[0].content))) {
            throw new ArchiveError(
                `${command}: key ${key} has copies with different bytes:\n` +
                    [...copies.map((file) => `  ${describe(file)}`), ...divergent.map((label) => `  ${label}`)].join("\n"),
            )
        }
    }
    const captures = [...byKey.values()].map((copies) => copies[0])
    if (captures.length > 1) {
        throw new ArchiveError(
            `${command}: ${wanted} matches ${captures.length} captures; select one by --key:\n` +
                captures.map((file) => `  ${describe(file)}`).join("\n"),
        )
    }
    return captures[0]
}

/** The checks `cat` and `diff` need before reading a capture's members. */
function requireCapture(file, command) {
    const classified = classifyCapture(file.content)
    if (classified.unrecognized) throw new ArchiveError(`${command}: ${file.label} is not an ICM 3.x capture (unrecognized)`)
    if (classified.problem !== undefined) throw new ArchiveError(`${command}: ${file.label}: ${classified.problem}`)
    return classified
}

async function commandCatCapture(argv) {
    const { flags, positional } = parseFlags(argv, {
        session: "value",
        key: "value",
        message: "value",
        part: "value",
        root: "value",
    })
    const usage = "usage: cat --session <id> (--key <key> | --message <assistantMessageID>[/<attempt>]) [--part header|request|sources] [--root <dir>]"
    if (positional.length !== 0 || (flags.key === undefined) === (flags.message === undefined)) throw new UsageError(usage)
    if (flags.key !== undefined && !KEY_PATTERN.test(flags.key)) {
        throw new UsageError(`--key expects a snapshot key (YYYY-MM-DDTHH-mm-ss-SSSZ), got ${JSON.stringify(flags.key)}`)
    }
    if (flags.part !== undefined && !["header", "request", "sources"].includes(flags.part)) throw new UsageError(usage)
    const selector = flags.key !== undefined ? { key: flags.key } : parseSelector(flags.message, "--message")
    if (selector.key !== undefined && flags.message !== undefined) throw new UsageError(usage)
    const root = resolveArchiveRoot(flags.root)
    const file = await selectCapture(root, flags.session, selector, "cat")
    // Validated before either output: a malformed or unrecognized file is
    // refused, not printed. Raw output keeps a valid file's bytes as written.
    const { record, text } = requireCapture(file, "cat")
    if (flags.part === undefined) {
        process.stdout.write(file.content)
        return 0
    }
    // A member's exact bytes are its serialization only when the whole file is
    // in canonical form: what JSON.stringify produced and parsing then
    // serializing leaves unchanged. ICM always writes that form; an edited or
    // differently encoded file (for example "\u0061" for "a") is refused.
    if (JSON.stringify(record) !== text) {
        throw new ArchiveError(
            `cat: ${file.label} is not in canonical JSON form, so --part cannot print a member's exact bytes; use cat without --part`,
        )
    }
    process.stdout.write(JSON.stringify(record[flags.part]))
    return 0
}

function sha256Hex(text) {
    return createHash("sha256").update(text, "utf8").digest("hex")
}

/** Indices of a longest increasing subsequence of `values`. */
function longestIncreasing(values) {
    const tails = []
    const previous = new Array(values.length).fill(-1)
    for (let index = 0; index < values.length; index += 1) {
        let lo = 0
        let hi = tails.length
        while (lo < hi) {
            const mid = (lo + hi) >> 1
            if (values[tails[mid]] < values[index]) lo = mid + 1
            else hi = mid
        }
        if (lo > 0) previous[index] = tails[lo - 1]
        tails[lo] = index
    }
    const kept = new Set()
    for (let index = tails.length ? tails[tails.length - 1] : -1; index !== -1; index = previous[index]) kept.add(index)
    return kept
}

/**
 * Message identities for matching. With sources, a sourced message is
 * (row, item, n), n counting earlier occurrences of the same (row, item); a
 * row alone is never the identity. Unsourced messages get (content SHA-256, n)
 * and are labelled "matched by content", which is never a claim of the same row.
 */
function messageIdentities(record) {
    const messages = Array.isArray(record.request.messages) ? record.request.messages : []
    const counts = new Map()
    return messages.map((message, index) => {
        const json = JSON.stringify(message)
        const source = record.sources.available ? record.sources.rows[index] : null
        const base = Array.isArray(source)
            ? `row:${JSON.stringify([source[0], source.length > 1 ? source[1] : null])}`
            : `content:${sha256Hex(json)}`
        const n = counts.get(base) ?? 0
        counts.set(base, n + 1)
        return { index, id: `${base}#${n}`, byContent: !Array.isArray(source), message, json }
    })
}

function excerpt(text, at, width = 80) {
    const start = Math.max(0, at - 20)
    const slice = text.slice(start, start + width).replace(/\s+/g, " ")
    return `${start > 0 ? "…" : ""}${slice}${start + width < text.length ? "…" : ""}`
}

function firstDifference(a, b) {
    const limit = Math.min(a.length, b.length)
    let index = 0
    while (index < limit && a[index] === b[index]) index += 1
    return index
}

function role(message) {
    return isObject(message) && typeof message.role === "string" ? message.role : "?"
}

function diffRecords(a, b, write) {
    let changes = 0
    write("header:\n")
    for (const field of new Set([...Object.keys(a.header), ...Object.keys(b.header)])) {
        const left = JSON.stringify(a.header[field])
        const right = JSON.stringify(b.header[field])
        if (left !== right) {
            changes += 1
            write(`  ${field}: ${left ?? "(absent)"} -> ${right ?? "(absent)"}\n`)
        }
    }
    write("request fields:\n")
    for (const field of new Set([...Object.keys(a.request), ...Object.keys(b.request)])) {
        if (field === "messages") continue
        const left = a.request[field]
        const right = b.request[field]
        const leftJson = JSON.stringify(left)
        const rightJson = JSON.stringify(right)
        if (leftJson === rightJson) continue
        changes += 1
        if (isObject(left) && isObject(right) && left.icm === "descriptor" && right.icm === "descriptor") {
            for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
                const l = JSON.stringify(left[name])
                const r = JSON.stringify(right[name])
                if (l !== r) write(`  ${field}.${name}: ${l ?? "(absent)"} -> ${r ?? "(absent)"}\n`)
            }
        } else if (left === undefined || right === undefined) {
            write(`  ${field}: ${left === undefined ? "added" : "removed"}\n`)
        } else {
            write(`  ${field}: changed, ${formatBytes(Buffer.byteLength(leftJson ?? ""))} -> ${formatBytes(Buffer.byteLength(rightJson ?? ""))}\n`)
        }
    }
    const left = messageIdentities(a)
    const right = messageIdentities(b)
    write(`messages: ${left.length} -> ${right.length}\n`)
    const pairs = []
    const unmatchedRight = new Map()
    for (const item of right) unmatchedRight.set(item.id, item)
    const unmatchedLeft = []
    for (const item of left) {
        const match = unmatchedRight.get(item.id)
        if (match) {
            unmatchedRight.delete(item.id)
            pairs.push({ a: item, b: match, byContent: item.byContent })
        } else unmatchedLeft.push(item)
    }
    // A sourced message on one side and an unsourced one on the other can still
    // be equal content: pair those by content, labelled, never as the same row.
    // Two messages that both have a known source are never paired by content:
    // different (row, item) identities stay removed and added, so a changed
    // source is reported even when the bytes are equal.
    const restRight = [...unmatchedRight.values()]
    const byHash = new Map()
    for (const item of restRight) {
        const hash = sha256Hex(item.json)
        byHash.set(hash, [...(byHash.get(hash) ?? []), item])
    }
    const removed = []
    for (const item of unmatchedLeft) {
        const queue = byHash.get(sha256Hex(item.json))
        const at = queue ? queue.findIndex((candidate) => item.byContent || candidate.byContent) : -1
        const match = at === -1 ? undefined : queue.splice(at, 1)[0]
        if (match) {
            unmatchedRight.delete(match.id)
            pairs.push({ a: item, b: match, byContent: true })
        } else removed.push(item)
    }
    const added = [...unmatchedRight.values()]
    pairs.sort((x, y) => x.a.index - y.a.index)
    const stable = longestIncreasing(pairs.map((pair) => pair.b.index))
    const label = (pair) => (pair.byContent ? "  (matched by content)" : "")
    const lines = []
    for (const item of removed) {
        lines.push([item.index, `  removed  #${item.index} ${role(item.message)} ${formatBytes(Buffer.byteLength(item.json))}  ${excerpt(item.json, 0)}\n`])
    }
    pairs.forEach((pair, position) => {
        const moved = !stable.has(position)
        if (pair.a.json === pair.b.json) {
            if (moved) lines.push([pair.a.index, `  moved    #${pair.a.index} -> #${pair.b.index} ${role(pair.a.message)}${label(pair)}\n`])
            return
        }
        const at = firstDifference(pair.a.json, pair.b.json)
        lines.push([
            pair.a.index,
            `  changed  #${pair.a.index} -> #${pair.b.index}${moved ? " (moved)" : ""} ${role(pair.a.message)} ` +
                `${formatBytes(Buffer.byteLength(pair.a.json))} -> ${formatBytes(Buffer.byteLength(pair.b.json))}${label(pair)}\n` +
                `    - ${excerpt(pair.a.json, at)}\n    + ${excerpt(pair.b.json, at)}\n`,
        ])
    })
    lines.sort((x, y) => x[0] - y[0])
    for (const [, line] of lines) write(line)
    for (const item of added) {
        write(`  added    #${item.index} ${role(item.message)} ${formatBytes(Buffer.byteLength(item.json))}  ${excerpt(item.json, 0)}\n`)
    }
    const unsourced = left.filter((item) => item.byContent).length + right.filter((item) => item.byContent).length
    if (unsourced > 0) write(`# ${unsourced} unsourced message occurrence(s) were matched by content only\n`)
    return changes + lines.length + added.length
}

async function commandDiff(argv) {
    const { flags, positional } = parseFlags(argv, {
        session: "value",
        files: "value",
        root: "value",
    })
    const usage = "usage: diff --session <id> <a> <b> [--root <dir>]  |  diff --files <fileA> <fileB>"
    let files
    if (flags.files !== undefined) {
        if (flags.session !== undefined || positional.length !== 1) throw new UsageError(usage)
        files = []
        for (const path of [flags.files, positional[0]]) {
            files.push({ label: resolve(path), key: basename(path), tier: "file", content: await readFile(resolve(path)) })
        }
    } else {
        if (flags.session === undefined || positional.length !== 2) throw new UsageError(usage)
        const root = resolveArchiveRoot(flags.root)
        files = []
        for (const value of positional) {
            files.push(await selectCapture(root, flags.session, parseSelector(value, "diff"), "diff"))
        }
    }
    const [a, b] = files.map((file) => requireCapture(file, "diff").record)
    process.stdout.write(`# diff ${files[0].key} (${files[0].tier}) -> ${files[1].key} (${files[1].tier})\n`)
    const differences = diffRecords(a, b, (text) => process.stdout.write(text))
    if (differences === 0) process.stdout.write("# no differences\n")
    return 0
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

ICM 3.x captures (one header-format record per model request; plain and archived alike):
  requests --session <id> [--since D] [--until D] [--root <dir>]
                             One line per capture in key order: key, tier (plain or archive),
                             assistantMessageID/attempt, revision, capture reasons, phase,
                             cycle, ICM's figure, message count, size. Other shapes are listed
                             as unrecognized.
  cat --session <id> (--key <key> | --message <assistantMessageID>[/<attempt>])
      [--part header|request|sources] [--root <dir>]
                             One capture's bytes; with --part, that member's exact bytes.
  diff --session <id> <a> <b> [--root <dir>]   (a, b: a key or <assistantMessageID>[/<attempt>])
  diff --files <fileA> <fileB>
                             Header and request-field differences, then messages removed,
                             added, changed or moved. Messages are matched by Core's source
                             row and item; unsourced ones by content, and labelled so.
A capture is a redacted observation: the conversation, system prompt and tools are exact;
the model, HTTP settings, provider options and other fields are reduced to named values,
names or an "omitted" marker (each such field is an object with an "icm" property).

Dates are YYYY-MM-DD or a full snapshot key (YYYY-MM-DDTHH-mm-ss-SSSZ).
--root defaults to the sibling context/ directory beside this reader.

Plain .json directories under context/ need no reader at all — grep them directly.
Exit codes: 0 success, 1 failure or integrity problem, 2 usage error.
`

const COMMANDS = {
    requests: commandRequests,
    diff: commandDiff,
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
    classifyCapture,
    computeManifestSha256,
    diffRecords,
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

#!/usr/bin/env npx tsx

import { spawn } from "node:child_process"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import {
    archiveDetachedGeneration,
    createGenerationStagingDirectory,
    syncArchiveReaderFiles,
    verifySnapshotArchiveAgainstDetachedOriginals,
} from "../lib/log-maintenance.js"
import { ARCHIVE_SUFFIX, configuredIcmLogFolder, parseSnapshotName } from "../lib/log-paths.js"

const READER_FILENAME = "read-archive.mjs"
const COPY_BUFFER_BYTES = 64 * 1024

type VerificationPath = "internal" | "reader" | "archive-inventory"
type DiscrepancyKind = "missing" | "extra" | "duplicate" | "mismatched"

export interface SourceFile {
    name: string
    path: string
    bytes: number
}

interface SourceSession {
    sessionId: string
    directory: string
    files: SourceFile[]
}

export interface Discrepancy {
    path: VerificationPath
    kind: DiscrepancyKind
    file: string
    detail: string
}

export interface PathCounts {
    archives: number
    files: number
    bytes: number
}

export interface DryRunCounts {
    sourceSessions: number
    sourceFiles: number
    sourceBytes: number
    ignoredParts: number
    archivesProduced: number
    archivesEnumerated: number
    internal: PathCounts
    reader: PathCounts
}

export interface DryRunOptions {
    /** A copied `context/` directory containing raw `<session>/<ISO-ms>.json` snapshots. */
    corpusRoot: string
    /** An absent or empty directory. Every write made by the command stays below it. */
    outputRoot: string
    /**
     * Further live ICM log roots to refuse, each absolute (CP-ctx-100): the CLI's repeatable
     * `--live-log-root`, for a home whose service serves another layout. They add to the root
     * computed from this process's environment, which is always refused; they never replace it.
     */
    liveLogRoots?: readonly string[]
    report?: (line: string) => void
}

export interface StageSourceFileContext {
    sourceDirectory: string
    sourceFiles: readonly SourceFile[]
    sourceFile: SourceFile
    index: number
    targetPath: string
}

export interface DryRunHooks {
    /**
     * Test-only correlated-defect seam. Production omits it and streams each
     * source file to the same target name. A test can deliberately shift the
     * source chosen for a target name while leaving the resulting archive
     * internally self-consistent.
     */
    stageSourceFile?: (context: StageSourceFileContext) => Promise<void>
}

export interface DryRunResult {
    exitCode: 0 | 1
    counts: DryRunCounts
    discrepancies: readonly Discrepancy[]
    errors: readonly string[]
}

class UsageError extends Error {}
class SafetyRefusal extends Error {}

function comparablePath(path: string): string {
    // `resolve` drops trailing separators, this platform's own only, and keeps a filesystem root whole
    // (`C:\` trimmed to `C:` would mean that drive's working folder). Nothing more is trimmed: on POSIX
    // a trailing `\` is part of a name.
    const absolute = resolve(path)
    return process.platform === "win32" ? absolute.toLowerCase() : absolute
}

// Outside means exactly `..` or a leading `..` segment, split on this platform's own separator. A
// descendant whose name starts with two dots, such as `..scratch` (or, on POSIX, `..\x`, where `\` is a
// name character), is inside (CP-ctx-100 C2).
const OUTSIDE = new RegExp(`^\\.\\.(?:${sep === "\\" ? "\\\\" : "/"}|$)`)

function isSameOrInside(candidate: string, parent: string): boolean {
    const child = comparablePath(candidate)
    const ancestor = comparablePath(parent)
    const pathFromParent = relative(ancestor, child)
    return pathFromParent === "" || (!OUTSIDE.test(pathFromParent) && !isAbsolute(pathFromParent))
}

/**
 * A path that names one place whatever the working folder or drive: on Windows a drive with a
 * separator, or a UNC path with both its server and its share (`\\server` alone resolves onto the
 * caller's drive).
 */
function isFullyQualified(path: string): boolean {
    return process.platform === "win32"
        ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(path)
        : isAbsolute(path)
}

function isErrno(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    )
}

async function assertNoLinkedExistingComponents(target: string): Promise<void> {
    const absolute = resolve(target)
    const root = parse(absolute).root
    const components = absolute
        .slice(root.length)
        .split(sep)
        .filter(Boolean)
    let current = root

    for (const component of components) {
        current = join(current, component)
        let stats
        try {
            stats = await lstat(current)
        } catch (error) {
            if (isErrno(error, "ENOENT")) return
            throw error
        }
        if (stats.isSymbolicLink()) {
            throw new SafetyRefusal(`linked path component is not allowed: ${current}`)
        }
        const canonical = await realpath(current)
        if (comparablePath(canonical) !== comparablePath(current)) {
            throw new SafetyRefusal(`reparse-point path component is not allowed: ${current}`)
        }
    }
}

/**
 * The real location of `target`, created nowhere: the longest existing ancestor resolved
 * through every link and reparse point, with the not-yet-existing remainder appended.
 */
async function canonicalSpelling(target: string): Promise<string> {
    const absolute = resolve(target)
    const remainder: string[] = []
    let current = absolute
    for (;;) {
        try {
            return join(await realpath(current), ...remainder.reverse())
        } catch (error) {
            if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) throw error
        }
        const parent = dirname(current)
        if (parent === current) return absolute
        remainder.push(basename(current))
        current = parent
    }
}

/**
 * Every spelling of every live ICM log root this run refuses (CP-ctx-100 C2). The root this
 * process's environment gives (`configuredIcmLogFolder`, the resolver ICM itself uses) is always
 * among them; `--live-log-root` values add to it. Each root is refused both as configured and as
 * its canonical path, so a corpus or output named through a linked parent's real target is
 * refused too.
 */
async function guardedLiveRootSpellings(extra: readonly string[]): Promise<string[]> {
    for (const root of extra) {
        if (!isFullyQualified(root)) throw new UsageError(`--live-log-root must be an absolute path: ${root}`)
    }
    let configured: string
    try {
        configured = configuredIcmLogFolder()
    } catch (error) {
        throw new SafetyRefusal(
            `cannot determine this environment's live ICM log root: ${error instanceof Error ? error.message : String(error)}`,
        )
    }
    const spellings: string[] = []
    for (const root of [configured, ...extra]) {
        spellings.push(resolve(root), await canonicalSpelling(root))
    }
    return spellings
}

function insideAny(candidate: string, roots: readonly string[]): boolean {
    return roots.some((root) => isSameOrInside(candidate, root))
}

async function resolveAndGuardRoots(
    corpusRoot: string,
    outputRoot: string,
    liveRoots: readonly string[],
): Promise<{ corpusRoot: string; outputRoot: string }> {
    const corpusCandidate = resolve(corpusRoot)
    const outputCandidate = resolve(outputRoot)

    // This lexical check runs before lstat/realpath of the corpus or output. Passing
    // a live root, as configured or as its real path, therefore refuses without
    // opening it.
    if (insideAny(corpusCandidate, liveRoots)) {
        throw new SafetyRefusal(
            `corpus root is the live ICM log root or one of its descendants: ${corpusCandidate}`,
        )
    }
    if (insideAny(outputCandidate, liveRoots)) {
        throw new SafetyRefusal(
            `output root is the live ICM log root or one of its descendants: ${outputCandidate}`,
        )
    }
    if (
        isSameOrInside(corpusCandidate, outputCandidate) ||
        isSameOrInside(outputCandidate, corpusCandidate)
    ) {
        throw new SafetyRefusal(
            "corpus and output roots must be disjoint (neither may contain the other)",
        )
    }

    await assertNoLinkedExistingComponents(corpusCandidate)
    const corpusStats = await lstat(corpusCandidate)
    if (corpusStats.isSymbolicLink() || !corpusStats.isDirectory()) {
        throw new SafetyRefusal(`corpus root is not a regular directory: ${corpusCandidate}`)
    }
    const canonicalCorpus = await realpath(corpusCandidate)
    if (comparablePath(canonicalCorpus) !== comparablePath(corpusCandidate)) {
        throw new SafetyRefusal(
            `corpus root resolves through a link or reparse point: ${corpusCandidate}`,
        )
    }
    if (insideAny(canonicalCorpus, liveRoots)) {
        throw new SafetyRefusal(
            `corpus root resolves into the live ICM log root: ${canonicalCorpus}`,
        )
    }

    await assertNoLinkedExistingComponents(outputCandidate)
    // Before anything is created: the output's real location, through its longest existing ancestor.
    const outputBeforeCreate = await canonicalSpelling(outputCandidate)
    if (insideAny(outputBeforeCreate, liveRoots)) {
        throw new SafetyRefusal(`output root resolves into the live ICM log root: ${outputBeforeCreate}`)
    }
    let outputExists = true
    try {
        const outputStats = await lstat(outputCandidate)
        if (outputStats.isSymbolicLink() || !outputStats.isDirectory()) {
            throw new SafetyRefusal(`output root is not a regular directory: ${outputCandidate}`)
        }
        if ((await readdir(outputCandidate)).length !== 0) {
            throw new SafetyRefusal(
                `output root must be absent or empty; refusing to mix or overwrite a prior run: ${outputCandidate}`,
            )
        }
    } catch (error) {
        if (isErrno(error, "ENOENT")) outputExists = false
        else throw error
    }
    if (!outputExists) await mkdir(outputCandidate, { recursive: true })

    const canonicalOutput = await realpath(outputCandidate)
    if (comparablePath(canonicalOutput) !== comparablePath(outputCandidate)) {
        throw new SafetyRefusal(
            `output root resolves through a link or reparse point: ${outputCandidate}`,
        )
    }
    if (insideAny(canonicalOutput, liveRoots)) {
        throw new SafetyRefusal(`output root resolves into the live ICM log root: ${canonicalOutput}`)
    }
    if (
        isSameOrInside(canonicalCorpus, canonicalOutput) ||
        isSameOrInside(canonicalOutput, canonicalCorpus)
    ) {
        throw new SafetyRefusal("canonical corpus and output roots overlap after path resolution")
    }

    return { corpusRoot: canonicalCorpus, outputRoot: canonicalOutput }
}

function safeNumber(value: bigint, label: string): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`${label} exceeds the safely representable byte range`)
    }
    return Number(value)
}

async function scanSourceCorpus(
    corpusRoot: string,
): Promise<{ sessions: SourceSession[]; ignoredParts: number }> {
    const sessions: SourceSession[] = []
    let ignoredParts = 0
    const rootEntries = await readdir(corpusRoot, { withFileTypes: true })
    rootEntries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of rootEntries) {
        const entryPath = join(corpusRoot, entry.name)
        if (!entry.isDirectory()) {
            throw new Error(
                `corpus root must be a copied context/ directory containing only session directories; found ${entry.name}`,
            )
        }
        const canonicalEntry = await realpath(entryPath)
        if (comparablePath(canonicalEntry) !== comparablePath(entryPath)) {
            throw new SafetyRefusal(`session directory resolves through a link: ${entryPath}`)
        }

        const files: SourceFile[] = []
        const children = await readdir(entryPath, { withFileTypes: true })
        children.sort((left, right) => left.name.localeCompare(right.name))
        for (const child of children) {
            if (child.name.endsWith(".part")) {
                // D-18: enumeration may report a part; it is never opened,
                // parsed, copied, published, quarantined, or deleted.
                ignoredParts += 1
                continue
            }
            if (parseSnapshotName(child.name) === null) {
                throw new Error(
                    `session ${entry.name} contains a non-snapshot entry other than a report-only .part: ${child.name}`,
                )
            }
            const path = join(entryPath, child.name)
            const stats = await lstat(path, { bigint: true })
            if (stats.isSymbolicLink() || !stats.isFile()) {
                throw new SafetyRefusal(`source snapshot is not a regular file: ${path}`)
            }
            const canonical = await realpath(path)
            if (comparablePath(canonical) !== comparablePath(path)) {
                throw new SafetyRefusal(`source snapshot resolves through a link: ${path}`)
            }
            files.push({
                name: child.name,
                path,
                bytes: safeNumber(stats.size, `source snapshot ${entry.name}/${child.name}`),
            })
        }
        if (files.length > 0) {
            sessions.push({ sessionId: entry.name, directory: entryPath, files })
        }
    }

    if (sessions.length === 0) {
        throw new Error("source corpus contains no accepted snapshot files")
    }
    return { sessions, ignoredParts }
}

export async function copySourceFileStreaming(
    sourcePath: string,
    targetPath: string,
): Promise<void> {
    await pipeline(
        createReadStream(sourcePath, { highWaterMark: COPY_BUFFER_BYTES }),
        createWriteStream(targetPath, { flags: "wx", highWaterMark: COPY_BUFFER_BYTES }),
    )
}

async function compareFileBytes(
    sourcePath: string,
    candidatePath: string,
): Promise<{ equal: true; bytes: number } | { equal: false; offset: number; detail: string }> {
    const source = await open(sourcePath, "r")
    const candidate = await open(candidatePath, "r")
    const sourceBuffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
    const candidateBuffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
    const readFully = async (
        handle: Awaited<ReturnType<typeof open>>,
        buffer: Buffer,
        length: number,
        position: number,
    ): Promise<void> => {
        let received = 0
        while (received < length) {
            const result = await handle.read(
                buffer,
                received,
                length - received,
                position + received,
            )
            if (result.bytesRead === 0) {
                throw new Error(`file ended unexpectedly at byte ${position + received}`)
            }
            received += result.bytesRead
        }
    }
    let offset = 0
    try {
        const [sourceStats, candidateStats] = await Promise.all([source.stat(), candidate.stat()])
        if (sourceStats.size !== candidateStats.size) {
            return {
                equal: false,
                offset: Math.min(sourceStats.size, candidateStats.size),
                detail: `length mismatch: source=${sourceStats.size} bytes candidate=${candidateStats.size} bytes`,
            }
        }
        while (offset < sourceStats.size) {
            const length = Math.min(COPY_BUFFER_BYTES, sourceStats.size - offset)
            await Promise.all([
                readFully(source, sourceBuffer, length, offset),
                readFully(candidate, candidateBuffer, length, offset),
            ])
            const leftBytes = sourceBuffer.subarray(0, length)
            const rightBytes = candidateBuffer.subarray(0, length)
            if (!leftBytes.equals(rightBytes)) {
                let first = 0
                while (first < length && leftBytes[first] === rightBytes[first]) first += 1
                return {
                    equal: false,
                    offset: offset + first,
                    detail: `bytes differ at offset ${offset + first}`,
                }
            }
            offset += length
        }
        return { equal: true, bytes: offset }
    } finally {
        await Promise.all([source.close(), candidate.close()])
    }
}

function duplicateNames(names: readonly string[]): string[] {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    for (const name of names) {
        if (seen.has(name)) duplicates.add(name)
        seen.add(name)
    }
    return [...duplicates].sort()
}

function inventoryDiscrepancies(
    expected: readonly string[],
    actual: readonly string[],
): { missing: string[]; extra: string[]; duplicate: string[] } {
    const expectedSet = new Set(expected)
    const actualSet = new Set(actual)
    return {
        missing: expected.filter((name) => !actualSet.has(name)).sort(),
        extra: [...new Set(actual.filter((name) => !expectedSet.has(name)))].sort(),
        duplicate: duplicateNames(actual),
    }
}

function archiveInventoryDiscrepancies(
    writerReported: readonly string[],
    enumerated: readonly string[],
): {
    missing: string[]
    extra: string[]
    writerDuplicate: string[]
    enumeratedDuplicate: string[]
} {
    const inventory = inventoryDiscrepancies(writerReported, enumerated)
    return {
        missing: inventory.missing,
        extra: inventory.extra,
        writerDuplicate: duplicateNames(writerReported),
        enumeratedDuplicate: inventory.duplicate,
    }
}

function sourceAssociationName(message: string): string | null {
    const match = /Decoded frame ([^ ]+) (?:differs|has)/.exec(message)
    return match?.[1] ?? null
}

function duplicateNameFromReader(message: string): string | null {
    const match = /duplicate frame name:\s*(?:"([^"]+)"|([^\s]+))/i.exec(message)
    return match?.[1] ?? match?.[2] ?? null
}

async function runReaderExtract(
    readerPath: string,
    archivePath: string,
    extractionDirectory: string,
): Promise<{ code: number; output: string }> {
    return await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
            process.execPath,
            [readerPath, "extract", archivePath, extractionDirectory],
            {
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
            },
        )
        const chunks: Buffer[] = []
        child.stdout.on("data", (chunk: Buffer | string) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        )
        child.stderr.on("data", (chunk: Buffer | string) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        )
        child.on("error", rejectPromise)
        child.on("close", (code) => {
            resolvePromise({
                code: code ?? 1,
                output: Buffer.concat(chunks).toString("utf8").trim(),
            })
        })
    })
}

async function extractedNames(directory: string): Promise<string[]> {
    let entries
    try {
        entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
        if (isErrno(error, "ENOENT")) return []
        throw error
    }
    const names: string[] = []
    for (const entry of entries) {
        if (!entry.isFile()) {
            names.push(`${entry.name}/`)
            continue
        }
        names.push(entry.name)
    }
    return names.sort()
}

function zeroCounts(): DryRunCounts {
    return {
        sourceSessions: 0,
        sourceFiles: 0,
        sourceBytes: 0,
        ignoredParts: 0,
        archivesProduced: 0,
        archivesEnumerated: 0,
        internal: { archives: 0, files: 0, bytes: 0 },
        reader: { archives: 0, files: 0, bytes: 0 },
    }
}

function discrepancySummary(discrepancies: readonly Discrepancy[], path: VerificationPath): string {
    const pathDiscrepancies = discrepancies.filter((entry) => entry.path === path)
    const count = (kind: DiscrepancyKind) =>
        pathDiscrepancies.filter((entry) => entry.kind === kind).length
    return `missing=${count("missing")} extra=${count("extra")} duplicate=${count("duplicate")} mismatched=${count("mismatched")}`
}

function printSummary(
    report: (line: string) => void,
    counts: DryRunCounts,
    discrepancies: readonly Discrepancy[],
    errors: readonly string[],
): void {
    report(
        `source: sessions=${counts.sourceSessions} files=${counts.sourceFiles} bytes=${counts.sourceBytes} ignoredParts=${counts.ignoredParts}`,
    )
    report(
        `archives: produced=${counts.archivesProduced} enumeratedBy=.icmsnap:${counts.archivesEnumerated}`,
    )
    report(
        `internal path: archives=${counts.internal.archives} files=${counts.internal.files} bytes=${counts.internal.bytes} ${discrepancySummary(discrepancies, "internal")}`,
    )
    report(
        `reader extract path: archives=${counts.reader.archives} files=${counts.reader.files} bytes=${counts.reader.bytes} ${discrepancySummary(discrepancies, "reader")}`,
    )
    report(`archive inventory: ${discrepancySummary(discrepancies, "archive-inventory")}`)
    report(`errors: ${errors.length}`)
}

export async function runSnapshotArchiveDryRun(
    options: DryRunOptions,
    hooks: DryRunHooks = {},
): Promise<DryRunResult> {
    const report = options.report ?? ((line: string) => process.stdout.write(`${line}\n`))
    const counts = zeroCounts()
    const discrepancies: Discrepancy[] = []
    const errors: string[] = []
    const discrepancyKeys = new Set<string>()
    const addDiscrepancy = (entry: Discrepancy): void => {
        const key = `${entry.path}\0${entry.kind}\0${entry.file}\0${entry.detail}`
        if (discrepancyKeys.has(key)) return
        discrepancyKeys.add(key)
        discrepancies.push(entry)
        report(`DISCREPANCY [${entry.path}] ${entry.kind} ${entry.file}: ${entry.detail}`)
    }
    const addError = (path: string, error: unknown): void => {
        const message = error instanceof Error ? error.message : String(error)
        errors.push(`[${path}] ${message}`)
        report(`ERROR [${path}] ${message}`)
    }

    const roots = await resolveAndGuardRoots(
        options.corpusRoot,
        options.outputRoot,
        await guardedLiveRootSpellings(options.liveLogRoots ?? []),
    )
    const scanned = await scanSourceCorpus(roots.corpusRoot)
    const sessions = scanned.sessions
    counts.ignoredParts = scanned.ignoredParts
    counts.sourceSessions = sessions.length
    for (const session of sessions) {
        counts.sourceFiles += session.files.length
        counts.sourceBytes += session.files.reduce((total, file) => total + file.bytes, 0)
    }

    const contextDirectory = join(roots.outputRoot, "context")
    const readerDirectory = join(roots.outputRoot, "archive-reader")
    const extractionRoot = join(roots.outputRoot, "reader-extract")
    await Promise.all([
        mkdir(contextDirectory, { recursive: true }),
        mkdir(extractionRoot, { recursive: true }),
    ])
    const readerActions = await syncArchiveReaderFiles(readerDirectory)
    if (readerActions[READER_FILENAME] === "failed") {
        throw new Error("the shipped read-archive.mjs could not be installed under the output root")
    }
    const readerPath = join(readerDirectory, READER_FILENAME)
    const expectedArchiveNames: string[] = []

    for (let sessionIndex = 0; sessionIndex < sessions.length; sessionIndex += 1) {
        const session = sessions[sessionIndex]
        const sessionDiscrepancyStart = discrepancies.length
        const sessionErrorStart = errors.length
        let stagingDirectory = ""
        let extractionDirectory = ""
        try {
            stagingDirectory = await createGenerationStagingDirectory(
                roots.outputRoot,
                session.sessionId,
            )
            for (let index = 0; index < session.files.length; index += 1) {
                const sourceFile = session.files[index]
                const targetPath = join(stagingDirectory, sourceFile.name)
                if (hooks.stageSourceFile !== undefined) {
                    await hooks.stageSourceFile({
                        sourceDirectory: session.directory,
                        sourceFiles: session.files,
                        sourceFile,
                        index,
                        targetPath,
                    })
                } else {
                    await copySourceFileStreaming(sourceFile.path, targetPath)
                }
            }

            const maintenanceMessages: string[] = []
            const archived = await archiveDetachedGeneration({
                logRoot: roots.outputRoot,
                contextDirectory,
                stagingDirectory,
                sessionId: session.sessionId,
                logger: {
                    info: () => {},
                    error: (message, data) =>
                        maintenanceMessages.push(
                            data === undefined ? message : `${message} ${JSON.stringify(data)}`,
                        ),
                },
            })
            if (archived.status === "failed") {
                addError(
                    `writer:${session.sessionId}`,
                    `${archived.reason}: ${archived.error}${maintenanceMessages.length > 0 ? ` (${maintenanceMessages.join(" | ")})` : ""}`,
                )
                continue
            }

            counts.archivesProduced += 1
            expectedArchiveNames.push(archived.archiveName)
            const sourceNames = session.files.map((file) => file.name)
            const manifestNames = archived.manifest.files.map((file) => file.name)
            const internalInventory = inventoryDiscrepancies(sourceNames, manifestNames)
            for (const name of internalInventory.missing) {
                addDiscrepancy({
                    path: "internal",
                    kind: "missing",
                    file: `${session.sessionId}/${name}`,
                    detail: "source snapshot is absent from the writer manifest",
                })
            }
            for (const name of internalInventory.extra) {
                addDiscrepancy({
                    path: "internal",
                    kind: "extra",
                    file: `${session.sessionId}/${name}`,
                    detail: "writer manifest contains no corresponding source snapshot",
                })
            }
            for (const name of internalInventory.duplicate) {
                addDiscrepancy({
                    path: "internal",
                    kind: "duplicate",
                    file: `${session.sessionId}/${name}`,
                    detail: "writer manifest repeats the frame name",
                })
            }

            let internalPassed = false
            try {
                await verifySnapshotArchiveAgainstDetachedOriginals(
                    archived.finalPath,
                    archived.manifest,
                    session.directory,
                )
                internalPassed =
                    internalInventory.missing.length === 0 &&
                    internalInventory.extra.length === 0 &&
                    internalInventory.duplicate.length === 0
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                const duplicate = /duplicate frame name/i.test(message)
                const name =
                    sourceAssociationName(message) ??
                    (duplicate ? duplicateNameFromReader(message) : null) ??
                    archived.archiveName
                addDiscrepancy({
                    path: "internal",
                    kind: duplicate ? "duplicate" : "mismatched",
                    file: name.endsWith(ARCHIVE_SUFFIX) ? name : `${session.sessionId}/${name}`,
                    detail: message,
                })
            }
            if (internalPassed) {
                counts.internal.archives += 1
                counts.internal.files += archived.manifest.count
                counts.internal.bytes += archived.manifest.rawBytes
            }

            extractionDirectory = join(
                extractionRoot,
                archived.archiveName.slice(0, -ARCHIVE_SUFFIX.length),
            )
            const extracted = await runReaderExtract(
                readerPath,
                archived.finalPath,
                extractionDirectory,
            )
            const readerNames = await extractedNames(extractionDirectory)
            const readerInventory = inventoryDiscrepancies(sourceNames, readerNames)
            for (const name of readerInventory.missing) {
                addDiscrepancy({
                    path: "reader",
                    kind: "missing",
                    file: `${session.sessionId}/${name}`,
                    detail: "installed reader did not extract the source snapshot name",
                })
            }
            for (const name of readerInventory.extra) {
                addDiscrepancy({
                    path: "reader",
                    kind: "extra",
                    file: `${session.sessionId}/${name}`,
                    detail: "installed reader extracted a file with no source counterpart",
                })
            }
            for (const name of readerInventory.duplicate) {
                addDiscrepancy({
                    path: "reader",
                    kind: "duplicate",
                    file: `${session.sessionId}/${name}`,
                    detail: "installed reader produced a duplicate name",
                })
            }
            const readerDuplicate = duplicateNameFromReader(extracted.output)
            if (readerDuplicate !== null) {
                addDiscrepancy({
                    path: "reader",
                    kind: "duplicate",
                    file: `${session.sessionId}/${readerDuplicate}`,
                    detail: extracted.output,
                })
            }
            if (extracted.code !== 0 && readerDuplicate === null) {
                addDiscrepancy({
                    path: "reader",
                    kind: "mismatched",
                    file: archived.archiveName,
                    detail: `installed reader exited ${extracted.code}: ${extracted.output || "no diagnostic"}`,
                })
            }

            const extractedSet = new Set(readerNames)
            let matchedReaderFiles = 0
            let matchedReaderBytes = 0
            for (const sourceFile of session.files) {
                if (!extractedSet.has(sourceFile.name)) continue
                const comparison = await compareFileBytes(
                    sourceFile.path,
                    join(extractionDirectory, sourceFile.name),
                )
                if (!comparison.equal) {
                    addDiscrepancy({
                        path: "reader",
                        kind: "mismatched",
                        file: `${session.sessionId}/${sourceFile.name}`,
                        detail: comparison.detail,
                    })
                    continue
                }
                matchedReaderFiles += 1
                matchedReaderBytes += comparison.bytes
            }
            counts.reader.files += matchedReaderFiles
            counts.reader.bytes += matchedReaderBytes
            const readerPassed =
                extracted.code === 0 &&
                readerInventory.missing.length === 0 &&
                readerInventory.extra.length === 0 &&
                readerInventory.duplicate.length === 0 &&
                matchedReaderFiles === session.files.length
            if (readerPassed) counts.reader.archives += 1

            if (
                discrepancies.length === sessionDiscrepancyStart &&
                errors.length === sessionErrorStart
            ) {
                // Keep the durable archives, but release the two raw output copies
                // after both independent paths have established the association.
                await Promise.all([
                    rm(stagingDirectory, { recursive: true, force: true }),
                    rm(extractionDirectory, { recursive: true, force: true }),
                ])
            }
        } catch (error) {
            addError(`session:${session.sessionId}`, error)
        }
        const completed = sessionIndex + 1
        if (completed === 1 || completed % 100 === 0 || completed === sessions.length) {
            report(
                `progress: sessions=${completed}/${sessions.length} archives=${counts.archivesProduced}`,
            )
        }
    }

    try {
        const archiveEntries = await readdir(contextDirectory, { withFileTypes: true })
        const archiveNames = archiveEntries
            .filter((entry) => entry.name.endsWith(ARCHIVE_SUFFIX))
            .map((entry) => entry.name)
            .sort()
        counts.archivesEnumerated = archiveNames.length
        const inventory = archiveInventoryDiscrepancies(expectedArchiveNames, archiveNames)
        for (const name of inventory.missing) {
            addDiscrepancy({
                path: "archive-inventory",
                kind: "missing",
                file: name,
                detail: "writer reported the archive, but .icmsnap suffix enumeration did not find it",
            })
        }
        for (const name of inventory.extra) {
            addDiscrepancy({
                path: "archive-inventory",
                kind: "extra",
                file: name,
                detail: "output contains an unreported .icmsnap archive",
            })
        }
        for (const name of inventory.writerDuplicate) {
            addDiscrepancy({
                path: "archive-inventory",
                kind: "duplicate",
                file: name,
                detail: "writer reported the same archive name more than once",
            })
        }
        for (const name of inventory.enumeratedDuplicate) {
            addDiscrepancy({
                path: "archive-inventory",
                kind: "duplicate",
                file: name,
                detail: ".icmsnap suffix enumeration returned the same archive name more than once",
            })
        }
    } catch (error) {
        addError("archive-inventory", error)
    }

    const expectedCompleteCounts =
        counts.archivesProduced === counts.sourceSessions &&
        counts.archivesEnumerated === counts.archivesProduced &&
        counts.internal.archives === counts.archivesProduced &&
        counts.internal.files === counts.sourceFiles &&
        counts.internal.bytes === counts.sourceBytes &&
        counts.reader.archives === counts.archivesProduced &&
        counts.reader.files === counts.sourceFiles &&
        counts.reader.bytes === counts.sourceBytes
    if (!expectedCompleteCounts && discrepancies.length === 0 && errors.length === 0) {
        addDiscrepancy({
            path: "archive-inventory",
            kind: "mismatched",
            file: "<aggregate counts>",
            detail: "source, archive, internal, and reader totals do not reconcile",
        })
    }

    printSummary(report, counts, discrepancies, errors)
    const exitCode = discrepancies.length === 0 && errors.length === 0 ? 0 : 1
    report(
        exitCode === 0
            ? "VERDICT: PASS — both paths verified every source name and every source byte"
            : "VERDICT: FAIL — at least one discrepancy or execution error was reported above",
    )
    return { exitCode, counts, discrepancies, errors }
}

function parseCli(argv: readonly string[]): {
    corpusRoot: string
    outputRoot: string
    liveLogRoots: string[]
} {
    let corpusRoot: string | null = null
    let outputRoot: string | null = null
    const liveLogRoots: string[] = []
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index]
        const takeValue = (name: string): string => {
            index += 1
            const value = argv[index]
            if (value === undefined) throw new UsageError(`${name} requires a path`)
            return value
        }
        if (token === "--corpus-root") corpusRoot = takeValue(token)
        else if (token === "--output-root") outputRoot = takeValue(token)
        else if (token === "--live-log-root") {
            const value = takeValue(token)
            if (!isFullyQualified(value)) {
                throw new UsageError(`--live-log-root must be an absolute path: ${value}`)
            }
            liveLogRoots.push(value)
        } else if (token === "--help" || token === "-h") throw new UsageError("")
        else throw new UsageError(`unknown argument: ${token}`)
    }
    if (corpusRoot === null || outputRoot === null) {
        throw new UsageError("both --corpus-root and --output-root are required")
    }
    return { corpusRoot, outputRoot, liveLogRoots }
}

const HELP = `Usage:
  npm run verify-snapshot-archive-dry-run -- --corpus-root <copied-context-root> --output-root <absent-or-empty-output-root> [--live-log-root <absolute-path>]...

The corpus root must be an isolated copy of an ICM log root's context folder
(<XDG_DATA_HOME>/opencode/log/icm/context), never the live tree. The command
refuses the live ICM log root this environment gives, and every descendant, as
configured and as its real path; keeps the input read-only; writes only below
the output root; and exits nonzero on any missing, extra, duplicate, or
byte-mismatched file.

--live-log-root adds another live root to refuse, for example that of a home
whose service still serves another layout; pass the root that home's service
reports (icm-cmd log-sweep --status). It may be repeated, and it never removes
the root this environment gives.
`

async function main(argv: readonly string[]): Promise<number> {
    try {
        const options = parseCli(argv)
        return (await runSnapshotArchiveDryRun(options)).exitCode
    } catch (error) {
        if (error instanceof UsageError) {
            if (error.message.length > 0) process.stderr.write(`${error.message}\n\n`)
            process.stderr.write(HELP)
            return 2
        }
        if (error instanceof SafetyRefusal) {
            process.stderr.write(`SAFETY REFUSAL: ${error.message}\n`)
            return 2
        }
        process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
        return 1
    }
}

const invokedPath = process.argv[1]
const invokedDirectly =
    typeof invokedPath === "string" && resolve(invokedPath) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
    main(process.argv.slice(2)).then((code) => {
        process.exitCode = code
    })
}

export {
    archiveInventoryDiscrepancies,
    inventoryDiscrepancies,
    main,
    SafetyRefusal,
    UsageError,
}

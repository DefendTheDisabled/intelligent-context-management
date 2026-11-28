import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
import {
    archiveInventoryDiscrepancies,
    copySourceFileStreaming,
    inventoryDiscrepancies,
    main,
    runSnapshotArchiveDryRun,
    type StageSourceFileContext,
} from "../scripts/verify-snapshot-archive-dry-run.js"

// `tmpdir()` itself, which the runner preload makes this process's own folder. The former
// `tmpdir()/opencode` assumed a folder the preload's fresh temp folder does not contain.
const SCRATCH_PARENT = tmpdir()
let root = ""
let counter = 0

before(async () => {
    root = await mkdtemp(join(SCRATCH_PARENT, "icm-archive-dry-run-"))
})

after(async () => {
    await rm(root, { recursive: true, force: true })
})

async function createCorpus(
    label: string,
    sessions: Record<string, readonly [string, Buffer][]>,
): Promise<string> {
    const corpusRoot = join(root, `${++counter}-${label}-context`)
    await mkdir(corpusRoot, { recursive: true })
    for (const [sessionId, files] of Object.entries(sessions)) {
        const directory = join(corpusRoot, sessionId)
        await mkdir(directory, { recursive: true })
        for (const [name, content] of files) await writeFile(join(directory, name), content)
    }
    return corpusRoot
}

function captureLines(): { lines: string[]; report: (line: string) => void } {
    const lines: string[] = []
    return { lines, report: (line) => lines.push(line) }
}

const SNAPSHOTS = {
    ses_alpha: [
        ["2026-07-01T00-00-00-000Z.json", Buffer.from("alpha\n")],
        ["2026-07-01T01-00-00-000Z.json", Buffer.alloc(8193, 0xa1)],
    ],
    ses_beta: [["2026-07-02T00-00-00-000Z.json", Buffer.from([0, 1, 2, 255, 0])]],
} satisfies Record<string, readonly [string, Buffer][]>

describe("CP-044 C-38 snapshot archive dry-run", () => {
    it("passes a correct corpus through the internal oracle and installed reader", async () => {
        const corpusRoot = await createCorpus("correct", SNAPSHOTS)
        const strandedPart = join(corpusRoot, "ses_alpha", "2026-07-01T02-00-00-000Z.fixture.part")
        await writeFile(strandedPart, Buffer.from("report only; C-38 must not read or copy this"))
        const outputRoot = join(root, `${counter}-correct-output`)
        const captured = captureLines()
        const before = new Map<string, Buffer>()
        for (const [sessionId, files] of Object.entries(SNAPSHOTS)) {
            for (const [name] of files) {
                before.set(
                    `${sessionId}/${name}`,
                    await readFile(join(corpusRoot, sessionId, name)),
                )
            }
        }

        const result = await runSnapshotArchiveDryRun({
            corpusRoot,
            outputRoot,
            liveLogRoots: [join(root, "declared-live-root")],
            report: captured.report,
        })

        assert.equal(result.exitCode, 0, captured.lines.join("\n"))
        assert.deepEqual(result.counts.internal, { archives: 2, files: 3, bytes: 8204 })
        assert.deepEqual(result.counts.reader, { archives: 2, files: 3, bytes: 8204 })
        assert.equal(result.counts.archivesProduced, 2)
        assert.equal(result.counts.archivesEnumerated, 2, ".verified hardlinks are not archives")
        assert.equal(result.counts.ignoredParts, 1)
        assert.match(captured.lines.at(-1) ?? "", /^VERDICT: PASS/)
        assert.match((await readFile(strandedPart)).toString("utf8"), /must not read or copy/)

        for (const [relativePath, content] of before) {
            assert.deepEqual(
                await readFile(join(corpusRoot, ...relativePath.split("/"))),
                content,
                `${relativePath} stayed byte-identical in the read-only corpus`,
            )
        }
        const outputEntries = await readdir(join(outputRoot, "context"))
        assert.equal(outputEntries.filter((name) => name.endsWith(".icmsnap")).length, 2)
        assert.equal(outputEntries.filter((name) => name.endsWith(".verified")).length, 2)
    })

    it("fails a correlated shifted-association archive through both paths", async () => {
        const corpusRoot = await createCorpus("shifted", { ses_shift: SNAPSHOTS.ses_alpha })
        const outputRoot = join(root, `${counter}-shifted-output`)
        const captured = captureLines()
        const shiftAssociation = async (context: StageSourceFileContext): Promise<void> => {
            const shifted = context.sourceFiles[(context.index + 1) % context.sourceFiles.length]
            await copySourceFileStreaming(shifted.path, context.targetPath)
        }

        const result = await runSnapshotArchiveDryRun(
            {
                corpusRoot,
                outputRoot,
                liveLogRoots: [join(root, "declared-live-root")],
                report: captured.report,
            },
            { stageSourceFile: shiftAssociation },
        )

        assert.equal(result.exitCode, 1)
        assert.equal(result.counts.archivesProduced, 1, "the defective archive self-verifies")
        assert.ok(
            result.discrepancies.some(
                (entry) => entry.path === "internal" && entry.kind === "mismatched",
            ),
            captured.lines.join("\n"),
        )
        assert.ok(
            result.discrepancies.some(
                (entry) => entry.path === "reader" && entry.kind === "mismatched",
            ),
            captured.lines.join("\n"),
        )
        assert.match(captured.lines.join("\n"), /ses_shift\/2026-07-01T00-00-00-000Z\.json/)
        assert.match(captured.lines.at(-1) ?? "", /^VERDICT: FAIL/)
    })

    it("classifies missing, extra, and duplicate names independently", () => {
        assert.deepEqual(inventoryDiscrepancies(["a", "b"], ["b", "c", "c"]), {
            missing: ["a"],
            extra: ["c"],
            duplicate: ["c"],
        })
        assert.deepEqual(
            archiveInventoryDiscrepancies(["same.icmsnap", "same.icmsnap"], ["same.icmsnap"]),
            {
                missing: [],
                extra: [],
                writerDuplicate: ["same.icmsnap"],
                enumeratedDuplicate: [],
            },
            "archive inventory names a duplicate on the writer-reported side",
        )
    })

    it("refuses the declared live root before attempting to read it", async () => {
        const declaredLiveRoot = join(root, `${++counter}-does-not-exist-live-root`)
        const outputRoot = join(root, `${counter}-refusal-output`)
        const original = process.env.XDG_DATA_HOME
        process.env.XDG_DATA_HOME = join(root, `${counter}-xdg`)
        const derivedLiveRoot = join(process.env.XDG_DATA_HOME, "opencode", "log", "icm")
        try {
            const code = await main(["--corpus-root", derivedLiveRoot, "--output-root", outputRoot])
            assert.equal(code, 2)
            await assert.rejects(readFile(outputRoot), /ENOENT/)
        } finally {
            if (original === undefined) delete process.env.XDG_DATA_HOME
            else process.env.XDG_DATA_HOME = original
        }

        // Keep the direct API's explicit safety root covered without relying on
        // global environment state shared by the rest of the suite.
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: declaredLiveRoot,
                outputRoot: join(root, `${counter}-direct-refusal-output`),
                liveLogRoots: [declaredLiveRoot],
            }),
            /live ICM log root/,
        )
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(declaredLiveRoot, "context"),
                outputRoot: join(root, `${counter}-descendant-refusal-output`),
                liveLogRoots: [declaredLiveRoot],
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(root, `${counter}-source-must-not-be-read`),
                outputRoot: join(declaredLiveRoot, "forbidden-output"),
                liveLogRoots: [declaredLiveRoot],
            }),
            /output root is the live ICM log root or one of its descendants/,
        )
    })
})

/**
 * CP-ctx-100 T-7: the guard refuses the live root ICM itself resolves (`<XDG_DATA_HOME>/opencode/
 * log/icm`) under both spellings, `--live-log-root` only adds roots, a relative flag is rejected,
 * and a descendant named `..scratch` is inside, not outside.
 */
describe("CP-ctx-100 T-7 dry-run live-root guard", () => {
    const LINK_TYPE = process.platform === "win32" ? "junction" : "dir"

    async function withDataHome<T>(dataHome: string, run: () => Promise<T>): Promise<T> {
        const original = process.env.XDG_DATA_HOME
        process.env.XDG_DATA_HOME = dataHome
        try {
            return await run()
        } finally {
            if (original === undefined) delete process.env.XDG_DATA_HOME
            else process.env.XDG_DATA_HOME = original
        }
    }

    async function seedContext(contextRoot: string): Promise<void> {
        await mkdir(join(contextRoot, "ses_guard"), { recursive: true })
        await writeFile(join(contextRoot, "ses_guard", "2026-07-03T00-00-00-000Z.json"), "guard\n")
    }

    it("refuses the live root as configured and through a linked log folder's real target", async (t) => {
        const dataHome = join(root, `${++counter}-t7-data`)
        const realLog = join(root, `${counter}-t7-real-log`)
        await mkdir(join(dataHome, "opencode"), { recursive: true })
        await mkdir(realLog, { recursive: true })
        try {
            await symlink(realLog, join(dataHome, "opencode", "log"), LINK_TYPE)
        } catch (error) {
            // Only a platform that cannot make the link skips; any other failure is the test's own.
            if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
            t.skip(`cannot create a ${LINK_TYPE} link here: ${(error as Error).message}`)
            return
        }
        // The live corpus, named by its real path: no link in it, so only the canonical
        // spelling of the configured root can catch it.
        const realContext = join(realLog, "icm", "context")
        await seedContext(realContext)
        const isolated = join(root, `${counter}-t7-isolated-context`)
        await seedContext(isolated)

        await withDataHome(dataHome, async () => {
            await assert.rejects(
                runSnapshotArchiveDryRun({
                    corpusRoot: join(dataHome, "opencode", "log", "icm", "context"),
                    outputRoot: join(root, `${counter}-t7-out-configured`),
                    report: () => {},
                }),
                /live ICM log root/,
                "the configured spelling is refused",
            )
            await assert.rejects(
                runSnapshotArchiveDryRun({
                    corpusRoot: realContext,
                    outputRoot: join(root, `${counter}-t7-out-real`),
                    report: () => {},
                }),
                /corpus root is the live ICM log root or one of its descendants/,
                "the real target of the linked log folder is refused",
            )
            await assert.rejects(
                runSnapshotArchiveDryRun({
                    corpusRoot: isolated,
                    outputRoot: join(realLog, "icm", "forbidden-output"),
                    report: () => {},
                }),
                /output root is the live ICM log root or one of its descendants/,
                "an output under the real target is refused",
            )
            await assert.rejects(readFile(join(realLog, "icm", "forbidden-output")), /ENOENT/)

            const control = await runSnapshotArchiveDryRun({
                corpusRoot: isolated,
                outputRoot: join(root, `${counter}-t7-out-control`),
                report: () => {},
            })
            assert.equal(control.exitCode, 0, "an isolated copy is accepted")
        })
    })

    it("--live-log-root adds a guarded root and never unguards the environment's root", async () => {
        const dataHome = join(root, `${++counter}-t7-flag-data`)
        const otherLive = join(root, `${counter}-t7-other-home-live-root`)
        const isolated = join(root, `${counter}-t7-flag-isolated`)
        await seedContext(isolated)
        await withDataHome(dataHome, async () => {
            const defaultRoot = join(dataHome, "opencode", "log", "icm")
            assert.equal(
                await main([
                    "--corpus-root",
                    join(defaultRoot, "context"),
                    "--output-root",
                    join(root, `${counter}-t7-flag-out-1`),
                    "--live-log-root",
                    otherLive,
                ]),
                2,
                "the environment's root stays refused with the flag present",
            )
            assert.equal(
                await main([
                    "--corpus-root",
                    join(otherLive, "context"),
                    "--output-root",
                    join(root, `${counter}-t7-flag-out-2`),
                    "--live-log-root",
                    otherLive,
                ]),
                2,
                "the added root is refused",
            )
            await assert.rejects(readFile(join(root, `${counter}-t7-flag-out-2`)), /ENOENT/)
            assert.equal(
                await main([
                    "--corpus-root",
                    isolated,
                    "--output-root",
                    join(root, `${counter}-t7-flag-out-3`),
                    "--live-log-root",
                    otherLive,
                ]),
                0,
                "an isolated copy is accepted with the flag",
            )
        })
    })

    it("rejects a relative --live-log-root before creating anything", async () => {
        const isolated = join(root, `${++counter}-t7-relative-isolated`)
        await seedContext(isolated)
        const outputRoot = join(root, `${counter}-t7-relative-out`)
        assert.equal(
            await main([
                "--corpus-root",
                isolated,
                "--output-root",
                outputRoot,
                "--live-log-root",
                join("relative", "live-root"),
            ]),
            2,
        )
        await assert.rejects(readFile(outputRoot), /ENOENT/)
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: isolated,
                outputRoot,
                liveLogRoots: ["relative-root"],
                report: () => {},
            }),
            /must be an absolute path/,
        )
        await assert.rejects(readFile(outputRoot), /ENOENT/)
    })

    // 3.1.0 review finding 2: a filesystem root stays a root when compared, a Windows drive-less rooted path is
    // not accepted as a guarded root, and on POSIX `\` is a name character, not a separator.
    it("3.1.0 T-7: a guarded filesystem root refuses everything below it", async () => {
        const driveRoot = parse(root).root
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(root, `${++counter}-t7-root-corpus`),
                outputRoot: join(root, `${counter}-t7-root-out`),
                liveLogRoots: [driveRoot],
                report: () => {},
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
    })

    it("3.1.0 T-7: a Windows path rooted without a drive is not a fully qualified --live-log-root",
        { skip: process.platform !== "win32" }, async () => {
            const isolated = join(root, `${++counter}-t7-driveless-isolated`)
            await seedContext(isolated)
            const outputRoot = join(root, `${counter}-t7-driveless-out`)
            assert.equal(await main(["--corpus-root", isolated, "--output-root", outputRoot, "--live-log-root", "\\some\\live\\root"]), 2)
            await assert.rejects(readFile(outputRoot), /ENOENT/)
        })

    it("3.1.0 T-7: on POSIX a descendant named ..\\x is inside the live root", { skip: process.platform === "win32" }, async () => {
        const declaredLive = join(root, `${++counter}-t7-backslash-live`)
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(declaredLive, "..\\x"),
                outputRoot: join(root, `${counter}-t7-backslash-out`),
                liveLogRoots: [declaredLive],
                report: () => {},
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
    })

    // Re-review: a trailing `\` is a name character on POSIX, so `..\` is a child, not the parent.
    it("3.1.0 T-7: on POSIX a descendant named ..\\ (trailing backslash) is inside the live root", { skip: process.platform === "win32" }, async () => {
        const declaredLive = join(root, `${++counter}-t7-trailing-live`)
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(declaredLive, "..\\"),
                outputRoot: join(root, `${counter}-t7-trailing-out`),
                liveLogRoots: [declaredLive],
                report: () => {},
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
    })

    // Re-review: `\\server` without a share resolves onto the caller's drive; it is not fully qualified.
    it("3.1.0 T-7: a Windows UNC path without its share is not a fully qualified live root, in the CLI or the API",
        { skip: process.platform !== "win32" }, async () => {
            const isolated = join(root, `${++counter}-t7-unc-isolated`)
            await seedContext(isolated)
            const outputRoot = join(root, `${counter}-t7-unc-out`)
            assert.equal(await main(["--corpus-root", isolated, "--output-root", outputRoot, "--live-log-root", "\\\\server"]), 2)
            await assert.rejects(readFile(outputRoot), /ENOENT/)
            await assert.rejects(
                runSnapshotArchiveDryRun({ corpusRoot: isolated, outputRoot, liveLogRoots: ["\\\\server"], report: () => {} }),
                /--live-log-root must be an absolute path/,
            )
            await assert.rejects(readFile(outputRoot), /ENOENT/)
        })

    it("treats a descendant named ..scratch as inside the live root", async () => {
        const declaredLive = join(root, `${++counter}-t7-dots-live`)
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(declaredLive, "..scratch"),
                outputRoot: join(root, `${counter}-t7-dots-out`),
                liveLogRoots: [declaredLive],
                report: () => {},
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(root, `${counter}-t7-dots-isolated`),
                outputRoot: join(declaredLive, "..scratch", "out"),
                liveLogRoots: [declaredLive],
                report: () => {},
            }),
            /output root is the live ICM log root or one of its descendants/,
        )
    })
})

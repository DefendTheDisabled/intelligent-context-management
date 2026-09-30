import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
            liveLogRoot: join(root, "declared-live-root"),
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
                liveLogRoot: join(root, "declared-live-root"),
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
        const original = process.env.XDG_CONFIG_HOME
        process.env.XDG_CONFIG_HOME = join(root, `${counter}-xdg`)
        const derivedLiveRoot = join(process.env.XDG_CONFIG_HOME, "opencode", "logs", "icm")
        try {
            const code = await main(["--corpus-root", derivedLiveRoot, "--output-root", outputRoot])
            assert.equal(code, 2)
            await assert.rejects(readFile(outputRoot), /ENOENT/)
        } finally {
            if (original === undefined) delete process.env.XDG_CONFIG_HOME
            else process.env.XDG_CONFIG_HOME = original
        }

        // Keep the direct API's explicit safety root covered without relying on
        // global environment state shared by the rest of the suite.
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: declaredLiveRoot,
                outputRoot: join(root, `${counter}-direct-refusal-output`),
                liveLogRoot: declaredLiveRoot,
            }),
            /live ICM log root/,
        )
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(declaredLiveRoot, "context"),
                outputRoot: join(root, `${counter}-descendant-refusal-output`),
                liveLogRoot: declaredLiveRoot,
            }),
            /corpus root is the live ICM log root or one of its descendants/,
        )
        await assert.rejects(
            runSnapshotArchiveDryRun({
                corpusRoot: join(root, `${counter}-source-must-not-be-read`),
                outputRoot: join(declaredLiveRoot, "forbidden-output"),
                liveLogRoot: declaredLiveRoot,
            }),
            /output root is the live ICM log root or one of its descendants/,
        )
    })
})

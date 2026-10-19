import assert from "node:assert/strict"
import { chmod, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { gatherGenerations, indexContextArtifacts } from "../lib/log-maintenance/reconcile.js"
import { runMaintenanceSweep } from "../lib/log-maintenance/sweeper.js"

const logger = { info() {}, error() {} }
const retention = { plainDays: 7, retainDays: 45, sweepIntervalHours: 24, sessionCapGiB: 4 }
const now = new Date("2026-10-19T12:00:00.000Z")
const freshRoot = () => mkdtemp(join(tmpdir(), "cp072-context-"))

async function sweep(logRoot: string) {
    const lines: string[] = []
    const summary = await runMaintenanceSweep({
        logRoot,
        logger,
        retention,
        clock: () => now,
        scheduleHeartbeat: false,
        channel: (line) => lines.push(line),
    })
    return { summary, lines }
}

describe("CP-ctx-072 T-E1: only a missing context folder is empty", () => {
    for (const present of [false, true]) {
        it(`${present ? "present-empty" : "absent"} context finishes the sweep without failure`, async () => {
            const root = await freshRoot()
            const context = join(root, "context")
            if (present) await mkdir(context)
            const index = await indexContextArtifacts(root, context)
            assert.equal(index.finals.size, 0)
            assert.equal(index.recoveries.size, 0)
            const { summary, lines } = await sweep(root)
            assert.equal(summary.status, "swept")
            assert.equal(summary.failures, 0, lines.join("\n"))
            assert.equal(summary.scanned, 0)
            assert.equal(summary.stateSaved, true)
        })
    }

    it("absent context does not hide populated staging or its failed recovery", async () => {
        const root = await freshRoot()
        const context = join(root, "context")
        const stagingRoot = join(root, "staging")
        const staging = join(stagingRoot, "ses_recovery.01234567-abcd")
        const name = "2026-09-01T00-00-00-000Z.json"
        const body = '{"onlyCopy":"detached"}'
        await mkdir(staging, { recursive: true })
        await writeFile(join(staging, name), body)

        const gathered = await gatherGenerations(root, context, stagingRoot)
        assert.equal(gathered.generations.length, 1)
        assert.equal(gathered.generations[0].stagingDirectory, staging)
        assert.deepEqual(gathered.generations[0].survivingOriginals, [name])

        // Publication still requires its destination. E1 must reach the
        // existing retry/quarantine path, never pretend staging was empty.
        const { summary, lines } = await sweep(root)
        assert.equal(summary.status, "swept")
        assert.ok(summary.failures > 0, "the failed recovery is reported")
        assert.ok(summary.unresolvedStaging.some((entry) => entry.path === staging))
        assert.ok(lines.some((line) => /quarantin|failure/i.test(line)))
        assert.equal(await readFile(join(staging, name), "utf8"), body)
        await assert.rejects(lstat(context), { code: "ENOENT" })
    })

    it("does not hide a missing log root or intermediate ancestor", async () => {
        const root = await freshRoot()
        const missingRoot = join(root, "missing-root")
        await assert.rejects(indexContextArtifacts(missingRoot, join(missingRoot, "context")), {
            code: "ENOENT",
        })
        await assert.rejects(indexContextArtifacts(root, join(root, "missing-parent", "context")), {
            code: "ENOENT",
        })
    })

    it("a file at context is still an error", async () => {
        const root = await freshRoot()
        await writeFile(join(root, "context"), "not a directory")
        await assert.rejects(indexContextArtifacts(root, join(root, "context")), {
            code: "ENOTDIR",
        })
    })

    it("a linked context folder still fails confinement", async (t) => {
        const root = await freshRoot()
        const target = join(root, "target")
        await mkdir(target)
        try {
            await symlink(
                target,
                join(root, "context"),
                process.platform === "win32" ? "junction" : "dir",
            )
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EPERM") {
                t.skip("symbolic link creation is unavailable")
                return
            }
            throw error
        }
        await assert.rejects(indexContextArtifacts(root, join(root, "context")), /linked|reparse/)
        await assert.rejects(sweep(root), /linked|reparse/)
    })

    it("a dangling context link is not mistaken for absence", async (t) => {
        const root = await freshRoot()
        try {
            await symlink(
                join(root, "missing-target"),
                join(root, "context"),
                process.platform === "win32" ? "junction" : "dir",
            )
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EPERM") {
                t.skip("symbolic link creation is unavailable")
                return
            }
            throw error
        }
        await assert.rejects(indexContextArtifacts(root, join(root, "context")), /linked|reparse/)
    })

    it(
        "an unreadable context folder still fails with EACCES",
        { skip: process.platform === "win32" || process.getuid?.() === 0 },
        async () => {
            const root = await freshRoot()
            const context = join(root, "context")
            await mkdir(context)
            await chmod(context, 0o000)
            try {
                await assert.rejects(indexContextArtifacts(root, context), { code: "EACCES" })
                await assert.rejects(sweep(root), { code: "EACCES" })
            } finally {
                await chmod(context, 0o700)
            }
        },
    )
})

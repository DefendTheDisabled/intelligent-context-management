import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import type { BigIntStats } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
    BOTH_ZERO_BIRTH_POLICY,
    identityFromStats,
    mayBeSameObject,
    sameIncarnation,
    trackIdentityComparisons,
    zeroBirthComparisonCount,
} from "../lib/log-maintenance/object-identity.js"
import {
    createGenerationStagingDirectory,
    detachFrozenSelection,
    frozenIdentityMatches,
    scanSnapshotSession,
    selectSnapshotGeneration,
} from "../lib/log-maintenance/selection.js"

const first = { dev: 3n, ino: 7n, birthNs: 11n, size: 20n, mtimeNs: 30n }

describe("CP-ctx-072 file-incarnation identity", () => {
    it("T-A1: rejects a recycled slot even when size and last-write time match", () => {
        const successor = { ...first, birthNs: 12n }
        assert.equal(sameIncarnation(first, { ...first }), true)
        assert.equal(sameIncarnation(first, successor), false)
        assert.equal(mayBeSameObject(first, successor), true, "the weak relation is only a veto")
        assert.equal(sameIncarnation(first, { ...first, ino: 8n }), false)
        assert.equal(sameIncarnation(first, { ...first, dev: 4n }), false)
        assert.equal(sameIncarnation(first, null), false)
        assert.equal(sameIncarnation(null, first), false)
        assert.equal(mayBeSameObject(null, first), false)
        for (const current of [first, { ...first, birthNs: 0n }]) {
            assert.equal(sameIncarnation({ ...first, ino: 0n }, current), false)
            assert.equal(sameIncarnation(current, { ...first, ino: 0n }), false)
            assert.equal(mayBeSameObject(current, { ...first, ino: 0n }), false)
        }
    })

    it("T-A1: mixed availability refuses in both directions; both-zero follows DD-4", () => {
        const unavailable = { ...first, birthNs: 0n }
        assert.equal(sameIncarnation(first, unavailable), false)
        assert.equal(sameIncarnation(unavailable, first), false)
        assert.equal(
            sameIncarnation(unavailable, { ...unavailable }),
            BOTH_ZERO_BIRTH_POLICY === "accept",
        )
    })

    it("T-A1: captures birth from a regular nonzero-inode stat, never from ctime", async () => {
        const root = await mkdtemp(join(tmpdir(), "cp072-id-"))
        const path = join(root, "file")
        await writeFile(path, "identity")
        const stats = await lstat(path, { bigint: true })
        const birth = stats.birthtimeNs
        assert.deepEqual(identityFromStats(stats), {
            dev: stats.dev,
            ino: stats.ino,
            birthNs: birth,
        })
        const stub = (fields: Partial<BigIntStats>) =>
            Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, fields)
        assert.equal(identityFromStats(stub({ ino: 0n })), null)
        assert.equal(identityFromStats(await lstat(root, { bigint: true })), null)
        assert.equal(identityFromStats(stub({ birthtimeNs: 0n, ctimeNs: 900n }))?.birthNs, 0n)
    })

    it("T-A3: zero-birth diagnostic counts calls, is async-scope local and resets", async () => {
        const zero = { ...first, birthNs: 0n }
        const results = await Promise.all(
            [1, 2].map((count) =>
                trackIdentityComparisons(async () => {
                    for (let index = 0; index < count; index++) sameIncarnation(zero, zero)
                    await Promise.resolve()
                    sameIncarnation(first, first)
                    return zeroBirthComparisonCount()
                }),
            ),
        )
        assert.deepEqual(results, [1, 2])
        assert.equal(zeroBirthComparisonCount(), 0)
    })

    it("T-A5: frozen selection consults birth and still detaches its true original", async () => {
        assert.equal(frozenIdentityMatches(first, { ...first, birthNs: 12n }), false)
        assert.equal(frozenIdentityMatches(first, { ...first }), true)
        const root = await mkdtemp(join(tmpdir(), "cp072-freeze-"))
        const sessionId = "ses_frozen"
        const folder = join(root, "context", sessionId)
        await mkdir(folder, { recursive: true })
        const name = "2026-01-01T00-00-00-000Z.json"
        await writeFile(join(folder, name), "original")
        const scan = await scanSnapshotSession({
            logRoot: root,
            sessionId,
            plainDays: 7,
            sessionCapGiB: 0,
            now: new Date("2026-03-01"),
        })
        const selected = selectSnapshotGeneration(scan)
        assert.ok(selected)
        const changed = {
            ...selected,
            candidates: selected.candidates.map((entry) => ({
                ...entry,
                birthNs: entry.birthNs + 1n,
            })),
        }
        const negative = await detachFrozenSelection(
            changed,
            await createGenerationStagingDirectory(root, sessionId),
        )
        assert.equal(negative.status, "recompute-required")
        assert.equal(negative.reason, "identity-mismatch")
        const positive = await detachFrozenSelection(
            selected,
            await createGenerationStagingDirectory(root, sessionId),
        )
        assert.equal(positive.status, "detached")
        assert.equal(positive.detached.length, 1)
    })
})

const ROOT = fileURLToPath(new URL("../", import.meta.url))

function scenarioChild(scenario: string, extra: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env, CP072_IDENTITY_SCENARIO: scenario, ...extra }
    delete env.NODE_TEST_CONTEXT
    const child = spawnSync(
        process.execPath,
        [
            "--import",
            "tsx",
            "--import",
            "./tests/xdg-isolate.mjs",
            "--import",
            "./tests/cp072-identity-overlay.mjs",
            "./tests/cp072-identity-scenarios.mjs",
        ],
        { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 },
    )
    assert.ifError(child.error)
    return child
}

describe("CP-ctx-072 authorizing chains", () => {
    const sites = [
        "helper-birth",
        "verified-final",
        "pair",
        "pair-eexist",
        "temp-cleanup",
        "attempt-cleanup",
        "unlink-floor",
        "wrong-occupant",
    ]
    for (const site of sites) {
        it(`T-A8: ${site} has a truthful control, a same-inode birth negative and a killed site-local bypass`, () => {
            const ordinary = scenarioChild(site)
            assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr)
            const mutant = scenarioChild(site, { CP072_IDENTITY_MUTATION: site })
            assert.equal(mutant.status, 1, mutant.stdout + mutant.stderr)
            assert.match(
                mutant.stdout,
                /"negative":false/,
                "the mutation must preserve the truthful control",
            )
            assert.match(mutant.stderr, /AssertionError/)
            assert.ok(
                mutant.stderr.includes(`CP072 ${site} negative:`),
                "the intended negative, not startup or a loader, must fail",
            )
            assert.doesNotMatch(mutant.stderr, /CP072 overlay (selector drift|target not loaded)/)
        })
    }
    for (const site of ["daily-state", "daily-fresh", "daily-reused", "stale-expiry"]) {
        it(`T-A2/A3/A4: ${site} discriminates birth without allocator assumptions`, () => {
            const child = scenarioChild(site)
            assert.equal(child.status, 0, child.stdout + child.stderr)
        })
    }
    for (const policy of ["accept", "refuse"]) {
        it(`T-DD4: actual BOTH_ZERO_BIRTH_POLICY=${policy} through publication, daily compression, staged recovery and expiry`, () => {
            const child = scenarioChild("zero", { CP072_BOTH_ZERO_POLICY: policy })
            assert.equal(child.status, 0, child.stdout + child.stderr)
            const row = JSON.parse(child.stdout.trim())
            assert.equal(row.result.policy, policy)
            assert.ok(row.result.zeroBirthComparisons.some((n: number) => n > 0))
        })
    }
})

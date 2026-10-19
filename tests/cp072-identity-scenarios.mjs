/** Isolated, plain child driver. Stats are stubbed; product source is never written. */
import assert from "node:assert/strict"
import { existsSync, linkSync } from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { mock } from "node:test"
import { gzipSync } from "node:zlib"
import * as maintenance from "../lib/log-maintenance.ts"
import { BOTH_ZERO_BIRTH_POLICY, sameIncarnation } from "../lib/log-maintenance/object-identity.ts"

const fsp = createRequire(import.meta.url)("node:fs/promises")
const scenario = process.env.CP072_IDENTITY_SCENARIO
const NOW = new Date("2026-08-01T00:00:00.000Z")
const KEY = "2026-01-01T00-00-00-000Z"
const SNAPSHOT = `${KEY}.json`
const roots = []
const comparable = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p))
const samePath = (a, b) => comparable(a) === comparable(b)
const logger = () => ({ info() {}, error() {} })

async function fixture(label) {
    const root = await fsp.mkdtemp(join(tmpdir(), `cp072-${label}-`))
    roots.push(root)
    const contextDirectory = join(root, "context")
    await fsp.mkdir(contextDirectory)
    const sessionId = "ses_identity"
    const stagingDirectory = await maintenance.createGenerationStagingDirectory(root, sessionId)
    const original = join(stagingDirectory, SNAPSHOT)
    await fsp.writeFile(original, "source bytes")
    const generation = `${sessionId}.${KEY}__${KEY}`
    return {
        root,
        contextDirectory,
        sessionId,
        stagingDirectory,
        original,
        generation,
        final: join(contextDirectory, `${generation}.icmsnap`),
        recovery: join(contextDirectory, `${generation}.verified`),
    }
}

async function publish(f) {
    const result = await maintenance.archiveDetachedGeneration({
        logRoot: f.root,
        contextDirectory: f.contextDirectory,
        stagingDirectory: f.stagingDirectory,
        sessionId: f.sessionId,
        logger: logger(),
    })
    assert.equal(result.status, "published")
    return result
}

async function withLstat(rule, run) {
    const original = fsp.lstat
    const replacement = mock.method(fsp, "lstat", (p, options) =>
        rule(resolve(String(p)), options, () => original.call(fsp, p, options)),
    )
    syncBuiltinESMExports()
    try {
        return await run()
    } finally {
        replacement.mock.restore()
        // Restoring the CJS member alone leaves ESM named imports on the wrapper.
        syncBuiltinESMExports()
    }
}

async function sweep(f, hooks = {}) {
    const errors = [],
        completions = []
    const result = await maintenance.runMaintenanceSweep({
        logRoot: f.root,
        clock: () => NOW,
        retention: { plainDays: 7, retainDays: 45, sessionCapGiB: 0, sweepIntervalHours: 1 },
        logger: {
            info(message, data) {
                if (message === "ICM log maintenance sweep complete") completions.push(data)
            },
            error(message) {
                errors.push(message)
            },
        },
        channel: () => {},
        ignoreDebounce: true,
        scheduleHeartbeat: false,
        hooks,
    })
    return { result, errors, completions }
}

function requireBirth(stats) {
    assert.notEqual(
        stats.birthtimeNs,
        0n,
        "this negative needs two nonzero births, not mixed availability",
    )
    return stats
}

async function pairScenario(negative, kind) {
    const f = await fixture(kind)
    await publish(f)
    if (kind === "pair-eexist") await fsp.unlink(f.recovery)
    let armed = false,
        sawArchiving = false,
        paused = false,
        shift = false,
        shifted = 0,
        races = 0
    const out = await withLstat(
        async (p, options, real) => {
            let stats
            try {
                stats = await real()
            } catch (error) {
                if (
                    kind === "pair-eexist" &&
                    paused &&
                    !options?.bigint &&
                    samePath(p, f.recovery) &&
                    error.code === "ENOENT"
                ) {
                    // Pause after the absent-name probe and publish a real racing
                    // alias. The product's following link gets a genuine EEXIST.
                    linkSync(f.final, f.recovery)
                    races++
                    shift = negative
                }
                throw error
            }
            if (!armed || !options?.bigint || (!samePath(p, f.final) && !samePath(p, f.recovery)))
                return stats
            requireBirth(stats)
            if (!paused && samePath(p, f.final)) {
                paused = true
                await Promise.resolve() // explicit pause after acquiring the final record
                if (kind === "verified-final") shift = negative
                else if (kind === "pair") {
                    shift = negative
                    return stats // sampled final precedes the consistent successor pair
                }
            }
            if (shift) {
                stats.birthtimeNs += 1n
                shifted++
            }
            return stats
        },
        () =>
            sweep(f, {
                afterPhase: async (phase) => {
                    if (phase === "checking" && sawArchiving) armed = true
                    if (phase === "archiving") sawArchiving = true
                },
            }),
    )
    assert.ok(paused, "the identity-read barrier must have fired")
    if (kind === "pair-eexist") assert.equal(races, 1, "the OS EEXIST branch must have fired")
    if (negative) {
        assert.ok(shifted > 0, "the changed-birth record must have been observed")
        assert.equal(
            out.result.reaped,
            0,
            `CP072 ${kind} negative: a successor must not authorize REAP`,
        )
        assert.equal(existsSync(f.original), true, `CP072 ${kind} negative: original retained`)
        const diagnostic =
            kind === "verified-final"
                ? /not the archive that was verified/
                : kind === "pair"
                  ? /pair-invariant repair refused/
                  : /lost a race for the recovery name/
        assert.match(
            out.errors.join("\n"),
            diagnostic,
            `CP072 ${kind} negative: the intended guard refused`,
        )
    } else {
        assert.equal(out.result.reaped, 1)
        assert.equal(existsSync(f.original), false)
    }
    return { reaped: out.result.reaped, paused, shifted, races }
}

async function tempScenario(negative) {
    const f = await fixture("temp")
    let reached = 0
    const result = await withLstat(
        async (p, options, real) => {
            const stats = await real()
            if (options?.bigint && p.endsWith(".tmp") && existsSync(f.recovery)) {
                requireBirth(stats)
                reached++
                if (negative) stats.birthtimeNs += 1n
            }
            return stats
        },
        () =>
            maintenance.archiveDetachedGeneration({
                logRoot: f.root,
                contextDirectory: f.contextDirectory,
                stagingDirectory: f.stagingDirectory,
                sessionId: f.sessionId,
                logger: logger(),
            }),
    )
    assert.equal(reached, 1)
    if (negative) {
        assert.equal(
            result.status,
            "failed",
            "CP072 temp-cleanup negative: changed birth must refuse cleanup",
        )
        assert.equal(result.reason, "promotion-failed")
        assert.match(result.error, /Promoted temp identity changed/)
        assert.equal(existsSync(result.tempPath), true)
        assert.equal(existsSync(f.recovery), true)
    } else {
        assert.equal(result.status, "published")
        assert.equal(existsSync(result.tempPath), false)
    }
    return { status: result.status, tempSurvives: existsSync(result.tempPath) }
}

async function removalScenario(negative, kind) {
    const f = await fixture(kind)
    await fsp.writeFile(f.recovery, "unpublished or foreign")
    await fsp.writeFile(f.final, "authoritative final")
    const identity = await maintenance.readIdentity(f.recovery)
    assert.ok(identity)
    assert.notEqual(identity.birthNs, 0n)
    const request =
        kind === "wrong-occupant"
            ? {
                  class: "wrong-object-occupant",
                  finalPath: f.final,
                  occupantIdentity: {
                      ...identity,
                      birthNs: identity.birthNs + (negative ? 1n : 0n),
                  },
              }
            : {
                  class: "attempt-owned-prepublication",
                  detachedOriginalsSurvive: true,
                  provenance: {
                      kind: "createdByThisAttempt",
                      ...identity,
                      birthNs:
                          identity.birthNs + (negative && kind === "attempt-cleanup" ? 1n : 0n),
                  },
              }
    let reads = 0
    const result = await withLstat(
        async (p, options, real) => {
            const stats = await real()
            if (kind === "unlink-floor" && options?.bigint && samePath(p, f.recovery)) {
                reads++
                if (negative && reads === 2) stats.birthtimeNs += 1n
            }
            return stats
        },
        () =>
            maintenance.performGuardedRemoval({
                ...request,
                logRoot: f.root,
                contextDirectory: f.contextDirectory,
                generation: f.generation,
            }),
    )
    if (kind === "unlink-floor") assert.equal(reads, 2)
    if (negative) {
        assert.equal(
            result.status,
            "refused",
            `CP072 ${kind} negative: stale authorization must refuse`,
        )
        const reason =
            kind === "attempt-cleanup"
                ? /no longer matches the object promoted/
                : kind === "wrong-occupant"
                  ? /occupant changed since/
                  : /not the object this removal was authorized against/
        assert.match(
            result.reason,
            reason,
            `CP072 ${kind} negative: the site-local guard must consult birth`,
        )
        assert.equal(existsSync(f.recovery), true)
    } else assert.equal(result.status, "removed")
    return result
}

async function dailyFixture() {
    const f = await fixture("daily")
    const folder = join(f.root, "daily")
    await fsp.mkdir(folder)
    const name = "2026-01-01.log",
        path = join(folder, name)
    const time = new Date("2026-01-01T12:00:00.000Z")
    await fsp.writeFile(path, "AAAAAAAAAAA")
    await fsp.utimes(path, time, time)
    const stats = await fsp.lstat(path, { bigint: true })
    const state = {
        ...maintenance.identityFromStats(stats),
        size: Number(stats.size),
        mtimeNs: stats.mtimeNs,
        mtime: stats.mtime,
        atime: stats.atime,
    }
    return {
        ...f,
        folder,
        path,
        time,
        target: { directory: folder, name, path, stem: "2026-01-01", state, segments: [] },
        segment: join(folder, "2026-01-01.log.gz"),
    }
}

async function dailyScenario(negative, kind) {
    const f = await dailyFixture()
    assert.notEqual(f.target.state.birthNs, 0n)
    if (kind === "daily-state" && negative) f.target.state.birthNs += 1n
    if (kind === "daily-reused") {
        await fsp.writeFile(f.segment, gzipSync("AAAAAAAAAAA"))
        await fsp.utimes(f.segment, f.time, f.time)
        f.target.segments.push({ name: "2026-01-01.log.gz", generation: 1 })
    }
    let shift = false,
        shifted = 0
    const result = await withLstat(
        async (p, options, real) => {
            const stats = await real()
            if (shift && options?.bigint && samePath(p, f.segment)) {
                requireBirth(stats).birthtimeNs += 1n
                shifted++
            }
            return stats
        },
        () =>
            maintenance.compressDailyLog(f.root, f.target, {
                beforeUnlink() {
                    shift = negative && kind !== "daily-state"
                },
            }),
    )
    if (negative) {
        assert.equal(
            result.status,
            "changed",
            `CP072 ${kind} negative: changed birth must retain the plain file`,
        )
        assert.equal(existsSync(f.path), true)
        if (kind !== "daily-state") assert.equal(shifted, 1)
    } else {
        assert.equal(result.status, kind === "daily-reused" ? "already-compressed" : "compressed")
        assert.equal(existsSync(f.path), false)
    }
    return { status: result.status, shifted }
}

async function expiryScenario(negative) {
    const f = await fixture("expiry")
    await fsp.writeFile(f.final, "archive")
    await fsp.link(f.final, f.recovery)
    const identity = await maintenance.readIdentity(f.final)
    assert.ok(identity)
    assert.notEqual(identity.birthNs, 0n)
    const authorization = {
        kind: "expiry",
        generation: f.generation,
        activityAge: 90,
        wallAge: 90,
        retainDays: 45,
        archiveIdentity: { ...identity, birthNs: identity.birthNs + (negative ? 1n : 0n) },
    }
    const results = []
    for (const kind of ["expiry-recovery-name", "archive"])
        results.push(
            await maintenance.performGuardedRemoval({
                class: kind,
                logRoot: f.root,
                contextDirectory: f.contextDirectory,
                generation: f.generation,
                authorization,
            }),
        )
    assert.deepEqual(
        results.map((r) => r.status),
        negative ? ["refused", "refused"] : ["removed", "removed"],
        "CP072 stale-expiry negative: a grant binds birth across both unlinks",
    )
    assert.equal(existsSync(f.final), negative)
    return results
}

async function zeroScenario() {
    const expected = process.env.CP072_BOTH_ZERO_POLICY
    assert.equal(
        BOTH_ZERO_BIRTH_POLICY,
        expected,
        "the actual production constant must be overlaid",
    )
    const accept = expected === "accept"
    const f = await fixture("zero-publication")
    const staged = await fixture("zero-staging")
    const expiry = await fixture("zero-expiry")
    await fsp.writeFile(expiry.final, "archive")
    await fsp.link(expiry.final, expiry.recovery)
    const handle = await fsp.open(f.original, "r")
    const prototype = Object.getPrototypeOf(handle)
    await handle.close()
    const originalStat = prototype.stat
    const stat = mock.method(prototype, "stat", async function (options) {
        const stats = await originalStat.call(this, options)
        if (options?.bigint) stats.birthtimeNs = 0n
        return stats
    })
    try {
        return await withLstat(
            async (_p, options, real) => {
                const stats = await real()
                if (options?.bigint) stats.birthtimeNs = 0n
                return stats
            },
            async () => {
                const fresh = await maintenance.archiveDetachedGeneration({
                    logRoot: f.root,
                    contextDirectory: f.contextDirectory,
                    stagingDirectory: f.stagingDirectory,
                    sessionId: f.sessionId,
                    logger: logger(),
                })
                assert.equal(fresh.status, accept ? "published" : "failed")
                assert.equal(existsSync(f.original), true)
                const daily = await dailyFixture()
                const compressed = await maintenance.compressDailyLog(daily.root, daily.target)
                assert.equal(compressed.status, accept ? "compressed" : "changed")
                assert.equal(existsSync(daily.path), !accept)
                const first = await sweep(staged)
                const second = await sweep(staged)
                assert.equal(existsSync(staged.original), !accept)
                assert.equal(first.result.reaped + second.result.reaped, accept ? 1 : 0)
                const counts = [...first.completions, ...second.completions].map(
                    (data) => data.zeroBirthComparisons,
                )
                assert.ok(counts.every((n) => typeof n === "number"))
                assert.ok(
                    counts.some((n) => n > 0),
                    "A3 reports actual zero-birth comparisons",
                )
                const saved = await maintenance.loadSweepState(staged.root)
                assert.equal(
                    JSON.stringify(saved).includes("zeroBirthComparisons"),
                    false,
                    "A3 is not persisted",
                )
                const identity = await maintenance.readIdentity(expiry.final)
                assert.equal(identity.birthNs, 0n)
                const authorization = {
                    kind: "expiry",
                    generation: expiry.generation,
                    activityAge: 90,
                    wallAge: 90,
                    retainDays: 45,
                    archiveIdentity: identity,
                }
                const expired = []
                for (const kind of ["expiry-recovery-name", "archive"])
                    expired.push(
                        await maintenance.performGuardedRemoval({
                            class: kind,
                            logRoot: expiry.root,
                            contextDirectory: expiry.contextDirectory,
                            generation: expiry.generation,
                            authorization,
                        }),
                    )
                assert.deepEqual(
                    expired.map((r) => r.status),
                    accept ? ["removed", "removed"] : ["refused", "refused"],
                )
                return {
                    policy: expected,
                    freshPublication: fresh.status,
                    dailyCompression: compressed.status,
                    stagedRecovery: {
                        firstReaped: first.result.reaped,
                        secondReaped: second.result.reaped,
                        originalsRetained: existsSync(staged.original),
                        finalExists: existsSync(staged.final),
                    },
                    expiry: expired.map((r) => r.status),
                    zeroBirthComparisons: counts,
                }
            },
        )
    } finally {
        stat.mock.restore()
    }
}

try {
    if (scenario === "zero") console.log(JSON.stringify({ scenario, result: await zeroScenario() }))
    else
        for (const negative of [false, true]) {
            let result
            if (["verified-final", "pair", "pair-eexist"].includes(scenario))
                result = await pairScenario(negative, scenario)
            else if (scenario === "temp-cleanup") result = await tempScenario(negative)
            else if (["attempt-cleanup", "unlink-floor", "wrong-occupant"].includes(scenario))
                result = await removalScenario(negative, scenario)
            else if (["daily-state", "daily-fresh", "daily-reused"].includes(scenario))
                result = await dailyScenario(negative, scenario)
            else if (scenario === "stale-expiry") result = await expiryScenario(negative)
            else if (scenario === "helper-birth") {
                const old = { dev: 1n, ino: 1n, birthNs: 1n }
                assert.equal(
                    sameIncarnation(old, { ...old, birthNs: negative ? 2n : 1n }),
                    !negative,
                    "CP072 helper-birth negative: a changed birth must refuse",
                )
                result = "checked"
            } else throw Error(`Unknown identity scenario ${scenario}`)
            console.log(JSON.stringify({ scenario, negative, result }))
        }
} finally {
    for (const root of roots) await fsp.rm(root, { recursive: true, force: true })
}

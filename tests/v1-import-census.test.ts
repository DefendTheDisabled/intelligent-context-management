// Author: Partner-Opus 2026-11-08T19:48-06:00
// Edited by: Partner-Opus 2026-11-08T21:21-06:00 - review M3D-D01: block-shaped sidecar text never reaches the census
// M3d: the real-session dry-run census instrument, proved on synthetic FX1 fixtures only. It must read the
// source read-only, convert in memory, write counts/codes/IDs and never content, and clean its copies.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, describe, it } from "node:test"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { census, clean, idsOnly, sample } from "./instruments/icm3-m3d-dry-run-census"

const FIXTURES = join(import.meta.dirname, "fixtures", "v1-import", "v1")
const root = mkdtempSync(join(tmpdir(), "icm3-m3d-census-"))
after(() => rmSync(root, { recursive: true, force: true }))

const fixtures = new Map<string, any>()
for (const name of readdirSync(FIXTURES).filter((n) => n.endsWith(".json")).sort()) {
    const fixture = JSON.parse(readFileSync(join(FIXTURES, name), "utf8"))
    if (!fixtures.has(fixture.session.id)) fixtures.set(fixture.session.id, fixture)
}
const source = join(root, "source")
const storage = join(source, "storage", "plugin")
mkdirSync(join(storage, "icm"), { recursive: true })
const dbPath = join(source, "opencode.db")
{
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`)
    const session = db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)")
    const message = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
    const part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)")
    for (const fixture of fixtures.values()) {
        const times = fixture.rows.message.map((row: any) => row.time_updated)
        session.run(fixture.session.id, fixture.session.parentID ?? null, fixture.session.agent ?? null,
            fixture.session.title ?? null, Math.min(...times), Math.max(...times))
        for (const row of fixture.rows.message) message.run(row.id, row.session_id, row.time_created, row.time_updated, row.data)
        for (const row of fixture.rows.part)
            part.run(row.id, row.message_id, row.session_id, row.time_created, row.time_updated, row.data)
        if (fixture.sidecar !== null) writeFileSync(join(storage, "icm", `${fixture.session.id}.json`), fixture.sidecar)
    }
    db.close()
}
const digest = () => createHash("sha256").update(readFileSync(dbPath)).digest("hex")

/** Every free-text string a fixture carries: message/part text, tool input/output, sidecar summaries. */
function contentStrings(): string[] {
    const found = new Set<string>()
    const walk = (value: unknown, key = "") => {
        if (typeof value === "string") {
            if (value.length >= 16 && !/^(ses|msg|prt|call|toolu)_/.test(value) &&
                ["text", "output", "storedSummary", "summary", "content", "prompt", "description"].includes(key))
                found.add(value)
        } else if (Array.isArray(value)) value.forEach((item) => walk(item, key))
        else if (value && typeof value === "object")
            for (const [k, v] of Object.entries(value)) walk(v, k)
    }
    for (const fixture of fixtures.values()) {
        for (const row of [...fixture.rows.message, ...fixture.rows.part]) walk(JSON.parse(row.data))
        if (fixture.sidecar !== null) walk(JSON.parse(fixture.sidecar))
    }
    return [...found]
}

describe("M3d dry-run census instrument (synthetic fixtures only)", () => {
    it("refuses a run folder outside the throwaway root, and a source inside the run", () => {
        assert.throws(() => sample({ run: join(tmpdir(), "elsewhere"), sourceDb: dbPath, sourceStorage: storage, recent: 1, root }), /must lie under/)
        assert.throws(() => sample({ run: source, sourceDb: dbPath, sourceStorage: storage, recent: 1, root }), /must not lie inside/)
    })

    it("samples read-only, converts every window session cleanly, writes no content, and cleans its copies", async () => {
        const run = join(root, "run-recent")
        const before = digest()
        const sampled = sample({ run, sourceDb: dbPath, sourceStorage: storage, recent: 100, days: 100_000, root })
        assert.equal(digest(), before, "the source database is unchanged")
        assert.deepEqual(new Set(sampled.sessions), new Set(fixtures.keys()))

        const result = await census({ run, root })
        assert.equal(result.policy.source, "default")
        assert.equal(result.totals.sessions, fixtures.size)
        assert.deepEqual(result.numbered, [], "no loss, refusal or error in the supported window")
        assert.equal(result.totals.dryRunClean, fixtures.size)
        for (const entry of result.sessions) {
            assert.ok(!("failed" in entry.projection), `${entry.session}: real host projection ran`)
            assert.equal(entry.import.status, "dry-run")
        }
        const region = result.sessions.find((entry) => fixtures.get(entry.session).scenario === "region")!
        assert.equal((region.import as any).summary.regions, 1)
        const none = result.sessions.find((entry) => fixtures.get(entry.session).sidecar === null)!
        assert.equal(none.v1.sidecar, null)

        const written = readFileSync(join(run, "census.json"), "utf8")
        const strings = contentStrings()
        // Positive control: the same detector finds content in the raw copies it must not reach the census.
        const copies = readdirSync(join(run, "copies")).map((name) => readFileSync(join(run, "copies", name), "utf8")).join("\n")
        assert.ok(strings.length >= 10 && strings.filter((text) => copies.includes(JSON.stringify(text).slice(1, -1))).length >= 10,
            "the leak detector sees fixture content in the copies")
        const leaks = strings.filter((text) => written.includes(text) || written.includes(JSON.stringify(text).slice(1, -1)))
        assert.deepEqual(leaks, [], "census.json carries no fixture content")

        clean({ run, root })
        assert.equal(existsSync(join(run, "copies")), false)
        assert.ok(existsSync(join(run, "census.json")))
    })

    it("applies the given owner policy: an excluded child is refused, numbered for the decision", async () => {
        const child = [...fixtures.values()].find((fixture) => fixture.session.parentID)
        assert.ok(child?.session.agent, "the window has a child fixture with an agent")
        const run = join(root, "run-policy")
        sample({ run, sourceDb: dbPath, sourceStorage: storage, sessions: [child.session.id], root })
        const result = await census({ run, root, disabledAgents: [child.session.agent] })
        assert.equal(result.policy.source, "flags")
        assert.deepEqual(result.sessions.map((entry) => entry.import.status), ["refused"])
        assert.equal((result.sessions[0].import as any).code, "declined")
        assert.deepEqual(result.numbered, [`1. ${child.session.id}: refused declined`])
        clean({ run, root })
    })

    it("a malformed copy fails with a code and a class name; no content reaches stdout, stderr or census.json (M3D-07)", () => {
        const run = join(root, "run-malformed")
        const target = [...fixtures.values()].find((fixture) => fixture.sidecar !== null)!
        sample({ run, sourceDb: dbPath, sourceStorage: storage, sessions: [target.session.id], root })
        const path = join(run, "copies", `${target.session.id}.json`)
        const copy = JSON.parse(readFileSync(path, "utf8"))
        // A short, unmistakable plant: JSON.parse quotes the first ten characters of what it rejects.
        copy.rows.message[0].data = "ZQPLANT call_secretword not JSON"
        copy.rows.part[0].data = "ZQPLANT tool_secretpart not JSON"
        writeFileSync(path, JSON.stringify(copy))
        writeFileSync(join(run, "copies", "ses_unreadable.json"), "ZQPLANT not a copy")
        const runner = join(root, "runner.mts")
        writeFileSync(runner, `import { runCli } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "instruments", "icm3-m3d-dry-run-census.ts")).href)}\n` +
            `process.exitCode = await runCli(process.argv.slice(2), { root: ${JSON.stringify(root)} })\n`)
        const child = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs", runner, "census", "--run", run],
            { cwd: process.cwd(), encoding: "utf8", env: { ...process.env } })
        assert.equal(child.status, 0, "the census completes and reports the failures")
        const written = readFileSync(join(run, "census.json"), "utf8")
        for (const [where, text] of [["stdout", child.stdout], ["stderr", child.stderr], ["census.json", written]] as const)
            for (const plant of ["ZQPL", "PLANT", "secretword", "secretpart", "not JSON", "not a copy"])
                assert.ok(!text.includes(plant), `${where} carries no content (${plant})`)
        const result = JSON.parse(written)
        const failed = result.sessions.find((entry: any) => entry.session === target.session.id)
        assert.equal(failed.import.status, "error")
        assert.equal(failed.import.stage, "extract")
        assert.equal(failed.import.kind, "SyntaxError")
        assert.equal(result.sessions.find((entry: any) => entry.session === "ses_unreadable").import.stage, "copy")
        assert.equal(result.totals.errors, 2)
        // A CLI-level failure prints only its command and error class.
        const bad = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs", runner, "census", "--run", join(root, "absent-run")],
            { cwd: process.cwd(), encoding: "utf8", env: { ...process.env } })
        assert.equal(bad.status, 1)
        // Node's own SQLite ExperimentalWarning aside, the only line is the command and error class.
        const lines = bad.stderr.trim().split(/\r?\n/).filter((line) => !/ExperimentalWarning|--trace-warnings/.test(line))
        assert.equal(lines.length, 1, bad.stderr)
        assert.match(lines[0], /^\{"error":"census failed","kind":"\w+"\}$/)
        clean({ run, root })
    })

    it("keeps only the session's own identifiers from free-text details", () => {
        const trusted = new Set(["msg_abc12", "call_xyz"])
        assert.deepEqual(idsOnly("row msg_abc12 lost; text said call_me_maybe and tool_use for call_xyz and b3", trusted),
            ["msg_abc12", "call_xyz"])
        // M3D-D01: a block label is kept only when the trusted set holds it (the census adds the graph's blocks).
        assert.deepEqual(idsOnly("b3 consumed b4", new Set(["b3"])), ["b3"])
    })

    it("a malformed sidecar's block-shaped text never reaches the census output (M3D-D01)", () => {
        const run = join(root, "run-blockshaped")
        const target = [...fixtures.values()].find((fixture) => fixture.sidecar !== null)!
        sample({ run, sourceDb: dbPath, sourceStorage: storage, sessions: [target.session.id], root })
        const path = join(run, "copies", `${target.session.id}.json`)
        const copy = JSON.parse(readFileSync(path, "utf8"))
        // JSON.parse quotes the start of what it rejects, so this ID-shaped word enters the refusal detail.
        copy.sidecar.text = "b123456789 INVALID_JSON"
        writeFileSync(path, JSON.stringify(copy))
        const runner = join(root, "runner-blockshaped.mts")
        writeFileSync(runner, `import { runCli } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "instruments", "icm3-m3d-dry-run-census.ts")).href)}\n` +
            `process.exitCode = await runCli(process.argv.slice(2), { root: ${JSON.stringify(root)} })\n`)
        const child = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs", runner, "census", "--run", run],
            { cwd: process.cwd(), encoding: "utf8", env: { ...process.env } })
        assert.equal(child.status, 0, child.stderr)
        const written = readFileSync(join(run, "census.json"), "utf8")
        const entry = JSON.parse(written).sessions.find((item: any) => item.session === target.session.id)
        assert.equal(entry.extract.refusal.code, "sidecar-refused", "the planted text did reach the refusal path")
        assert.deepEqual(entry.extract.refusal.ids, [])
        for (const [where, text] of [["stdout", child.stdout], ["stderr", child.stderr], ["census.json", written]] as const)
            for (const plant of ["b123456789", "INVALID_JSON"])
                assert.ok(!text.includes(plant), `${where} carries no content (${plant})`)
        clean({ run, root })
    })

    it("keeps only identifiers from free-text details", () => {
        assert.deepEqual(idsOnly("row msg_abc12 lost; summary said 'deploy the secret plan' for call_xyz and b3"),
            ["msg_abc12", "call_xyz", "b3"])
    })
})

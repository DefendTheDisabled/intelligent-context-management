// Author: Partner-Opus 2026-11-09T04:40-06:00
// A7 delta audit, converter lens (Artifacts_Agents/relay-files/2026-11-09T03-42_review_icm3-a7-delta-
// converter-lens.md): F1 surviving groups keep their execute boundaries after the outer import commit
// goes; F2 the packet's original v1 content is admitted before any proof is replaced; F3 malformed
// nested packet data is a named refusal; F4 a quoted packet path keeps its spaces through the real
// `/icm` dispatcher. Each finding is tested with its opposing control.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createCommandExecuteHandler } from "../lib/hooks"
import { importV1Session, type IcmImportReport } from "../lib/host/v2/import"
import { createIcmImportCommand, formatImportReport } from "../lib/host/v2/import-command"
import { IMPORT_USAGE, quoteImportPath, splitImportArguments } from "../lib/host/v2/import-arguments"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { buildRawMessageIndex } from "../lib/messages/active-representation"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph"
import { computeStoredSummaryFingerprint } from "../lib/state/fingerprints"
import { v1RawFromRows } from "../lib/v1-import/raw"
import { createV1ImportCounterRegistry, extractV1Session } from "../lib/v1-import/extract"
import { projectV1 } from "./instruments/icm3-m3d-host-import"
import { v1Session } from "./v1-import-session"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { extract as extractFixture, fixture, importSource } from "./v1-import-lifetime-helpers"

const registry = await createV1ImportCounterRegistry()
const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return logger } }
type Fake = ReturnType<typeof createFake>

// ---------------------------------------------------------------------------------------------
// F1. Two executes in one imported row, then a fork or revert that removes the import commit's
// own author row (the newest row) while the historical author row and all five records survive.
// ---------------------------------------------------------------------------------------------

/** M3D-01's session: compress, execute, then a second compress and execute in the same row. */
async function twoExecutes() {
    const v = await v1Session({ registry, sameRow: true })
    assert.ok(await v.compressPreserving(["keepm3d01"]))
    assert.ok(await v.execute())
    assert.ok(await v.compressSecond({ start: "b1", end: "msg_m3d_03", summary: "M3D REWRITTEN SUMMARY", replace: ["b1"] }))
    assert.ok(await v.executeSecond())
    const packet = await extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: v.sidecar(), icmVersion: "test" })
    assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
    const [projected] = projectV1([{ name: v.sessionID, session: v.session, rows: v.rows() as any }])
    const rows = projected.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID: v.sessionID as any })
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const report = await importV1Session({ core: fake.domain as any, sessionID: v.sessionID as any, packet,
        config: deepCloneConfig(defaultConfig), facts: { agent: "build", parentID: undefined }, registry, apply: true })
    assert.equal(report.status, "applied", JSON.stringify(report))
    return { v, fake, cut: rows.at(-1)!.seq }
}

/** Register ICM's owner on a fake built from a snapshot (a fork child, or an edited copy). */
async function from(sessionID: string, snapshot: any) {
    const fake = createFake([], { sessionID: sessionID as any, snapshot })
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    return fake
}

/** ICM's record reader, v1's validator over its graph, and an ordinary cold owner preparation. */
async function inspect(fake: Fake, sessionID: string) {
    const view = await fake.domain.view(sessionID as any, { presented: false, bodies: true })
    const saved = decodeIcmV2State(view.state)
    const bodies = await fake.domain.bodies(sessionID as any, undefined, { presented: false })
    const mapped = mapRows(sessionID, bodies as any, view.rows, saved.importedCompanions)
    let read: string, boundaries: unknown[] = []
    try {
        const graph = readRecordHistory(view as any, mapped, saved.blockLabelHighWater).graph
        boundaries = graph.records.filter((r: any) => r.kind === "exact-compress")
            .map((r: any) => [r.commit.kind, r.commit.callId, mapped.messages.find((m: any) => m.info.id === r.commit.messageId)?.parts
                .some((part: any) => part.type === "tool" && part.callID === r.commit.callId && part.id === r.commit.partId) ?? false]).sort()
        validateOutputAuthorityCandidateGraph(graph, buildRawMessageIndex(mapped.messages))
        read = "accepted"
    } catch (error) {
        read = String(error)
    }
    const h = await createA3Fixture({ sessionID: sessionID as any, snapshot: fake.drive.snapshot() as any })
    let available = false
    try {
        let preparation = "accepted"
        try { await h.prepare("msg_a7_f1_cold") } catch (error) { preparation = String(error) }
        try { available = preparation === "accepted" && !!h.state() } catch { available = false }
        return {
            importCommit: view.commits.some((commit) => commit.authorKind === "import"),
            records: view.records.length,
            executors: view.records.filter((e) => e.kind === "carrier").map((e) => (e.meta as any).executor).sort(),
            read,
            boundaries,
            available,
            refused: h.logs.filter((log) => /record read refused/.test(log.message)).length,
            refusedCause: JSON.stringify(h.logs.filter((log) => /record read refused/.test(log.message)).map((log) => log.data)),
        }
    } finally {
        await h.close()
    }
}

/** Each group at its own execute call: a part of its boundary message (a fork remaps the row ID). */
const BOTH = [["tool-call", "exe2m3d01", true], ["tool-call", "exe4m3d01", true]]

describe("A7 F1: imported groups keep their own execute boundaries when the import commit goes", () => {
    it("full history and a fork that keeps the import commit's row: two boundaries, management available (controls)", async () => {
        const { v, fake, cut } = await twoExecutes()
        const full = await inspect(fake, v.sessionID)
        assert.equal(full.importCommit, true)
        assert.deepEqual(full.boundaries, BOTH)
        assert.equal(full.read, "accepted")
        assert.equal(full.available, true)
        assert.equal(full.refused, 0)
        const id = "ses_a7_f1_whole"
        const whole = await from(id, fake.drive.fork({ sessionID: id, eventID: "evt_a7_f1_whole", through: cut } as any).snapshot)
        const kept = await inspect(whole, id)
        assert.equal(kept.importCommit, true)
        assert.deepEqual(kept.boundaries, BOTH)
        assert.equal(kept.read, "accepted")
        assert.equal(kept.available, true)
    })

    it("a prefix fork before the import commit's row keeps both boundaries; cold preparation makes management available", async () => {
        // Catches: honouring the executor stamp only while the outer import commit survives (both
        // groups collapse to one request-tail boundary: "duplicate same-commit output ownership").
        const { v, fake, cut } = await twoExecutes()
        const id = "ses_a7_f1_prefix"
        const child = await from(id, fake.drive.fork({ sessionID: id, eventID: "evt_a7_f1_prefix", through: cut - 1 } as any).snapshot)
        const r = await inspect(child, id)
        assert.equal(r.importCommit, false, "the fork dropped the import commit")
        assert.equal(r.records, 5, "every imported record survives with its own author row")
        assert.deepEqual(r.executors, ["exe2m3d01", "exe4m3d01"])
        assert.deepEqual(r.boundaries, BOTH, "each group reads back at its own execute call")
        assert.equal(r.read, "accepted", "v1's validator accepts the read graph")
        assert.equal(r.available, true, "management is available after cold preparation")
        assert.equal(r.refused, 0)
    })

    it("a suffix revert of the import commit's row keeps both boundaries; cold preparation makes management available", async () => {
        const { v, fake, cut } = await twoExecutes()
        await fake.drive.revert(cut)
        const r = await inspect(fake, v.sessionID)
        assert.equal(r.importCommit, false, "the revert removed the import commit")
        assert.equal(r.records, 5)
        assert.deepEqual(r.boundaries, BOTH)
        assert.equal(r.read, "accepted")
        assert.equal(r.available, true)
        assert.equal(r.refused, 0)
    })

    it("a wrong stamp fails closed: a call absent from the author row, or two groups claiming one call", async () => {
        const { fake, cut } = await twoExecutes()
        const snapshot = fake.drive.fork({ sessionID: "ses_a7_f1_wrong", eventID: "evt_a7_f1_wrong", through: cut - 1 } as any).snapshot as any
        for (const [what, stamp, expected] of [
            ["absent call", "exe9m3d01", /author does not resolve/],
            ["duplicated call", "exe2m3d01", /duplicate same-commit output ownership/],
        ] as const) {
            const id = `ses_a7_f1_wrong_${stamp}`
            const edit = (record: any) => record.kind === "carrier" && record.meta?.executor === "exe4m3d01"
                ? { ...record, meta: { ...record.meta, executor: stamp } } : record
            const entries = snapshot.entries.map((entry: any) => ({ ...entry, record: edit(entry.record), effective: edit(entry.effective) }))
            assert.equal(entries.filter((entry: any) => entry.record.kind === "carrier" && entry.record.meta?.executor === stamp).length,
                what === "absent call" ? 1 : 2, "one carrier restamped")
            const r = await inspect(await from(id, { ...snapshot, entries }), id)
            assert.match(`${r.read} ${r.refusedCause}`, expected, what)
            assert.equal(r.available, false, `${what}: management stays unavailable rather than guessing`)
            assert.equal(r.refused, 1, what)
        }
    })
})

// ---------------------------------------------------------------------------------------------
// F2. A record changed after extraction, its integrity fingerprint left as extracted.
// ---------------------------------------------------------------------------------------------

const nothingWritten = async (fake: Fake, sessionID: any) => {
    const view = await fake.domain.view(sessionID, { presented: false })
    assert.equal(view.commits.length, 0, "no commit")
    assert.equal(view.records.length, 0, "no record")
}
const refused = (report: IcmImportReport, code: string, detail?: RegExp) => {
    assert.equal(report.status, "refused", JSON.stringify(report))
    assert.equal((report as any).code, code, (report as any).detail)
    if (detail) assert.match((report as any).detail, detail)
}

describe("A7 F2: the packet's original v1 content is admitted before any proof is replaced", () => {
    for (const [arm, name, kind, change] of [
        ["exact", "two-applications.92e6c4f4", "exact-compress",
            (record: any) => { record.storedSummary += "\nA LINE ADDED AFTER EXTRACTION" }],
        ["legacy", "legacy.92e6c4f4", "legacy-compress",
            (record: any) => { record.storedSummary += "\nA LINE ADDED AFTER EXTRACTION" }],
        ["removal", "consumed.92e6c4f4", "block-removal",
            (record: any) => { record.consumedBlocks[0].storedSummaryFingerprint = computeStoredSummaryFingerprint("another summary") }],
    ] as const)
        it(`${arm}: the unchanged packet applies; the changed record with its old fingerprint is refused and nothing is written`, async () => {
            const { source, rows } = fixture(name)
            const packet = await extractFixture(source)
            assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
            // Control: the unchanged packet converts.
            assert.equal((await importSource(source, rows, true, packet)).report.status, "applied")
            const changed = structuredClone(packet) as any
            const record = changed.graph.records.find((r: any) => r.kind === kind)
            const fingerprint = record.recordIntegrityFingerprint
            change(record)
            assert.equal(record.recordIntegrityFingerprint, fingerprint, "the fingerprint is the one v1 extracted")
            // v1's certifier, over the v1 rows, refuses the same change: the gate is v1's own judgement.
            assert.throws(() => validateOutputAuthorityCandidateGraph(changed.graph,
                buildRawMessageIndex(v1RawFromRows(source.rows as any) as any)), /fingerprint mismatch/)
            for (const apply of [false, true]) {
                const r = await importSource(source, rows, apply, changed)
                refused(r.report, "packet-invalid", /fingerprint mismatch/)
                await nothingWritten(r.fake, r.sessionID)
            }
        })
})

// ---------------------------------------------------------------------------------------------
// F3. Malformed nested packet data: a named refusal, never an untyped exception.
// ---------------------------------------------------------------------------------------------

describe("A7 F3: malformed nested packet data is refused by name and writes nothing", () => {
    for (const [what, change, reason] of [
        ["graph = {}", (p: any) => { p.graph = {} }, /records must be an array/],
        ["graph.records[0] = null", (p: any) => { p.graph.records[0] = null }, /./],
        ["regions.revisions.fake = null", (p: any) => { p.regions.revisions.fake = null }, /resolve to no evidence record/],
        ["graph = \"corrupt\"", (p: any) => { p.graph = "corrupt" }, /records must be an array/],
        ["a region list that is not a list", (p: any) => {
            const key = Object.keys(p.regions.evidence)[0]
            p.regions.revisions[key] = { not: "a list" }
        }, /not a non-empty array/],
    ] as const)
        it(what, async () => {
            const name = what.startsWith("a region") ? "region.92e6c4f4" : "two-applications.92e6c4f4"
            const { source, rows } = fixture(name)
            const packet = structuredClone(await extractFixture(source)) as any
            assert.equal(packet.refusal, null)
            if (what.startsWith("a region")) assert.ok(Object.keys(packet.regions.evidence).length > 0, "the fixture carries a region")
            change(packet)
            const r = await importSource(source, rows, true, packet)
            refused(r.report, "packet-invalid", reason)
            await nothingWritten(r.fake, r.sessionID)
            const view = await r.fake.domain.view(r.sessionID, { presented: false })
            assert.equal(view.owner, undefined, "not enrolled")
            assert.match(formatImportReport(r.report, "packet.json"), /^v1 import REFUSED \(packet-invalid\): .*\nNothing was written\./)
        })

    it("control: the region fixture's unchanged packet applies", async () => {
        const { source, rows } = fixture("region.92e6c4f4")
        assert.equal((await importSource(source, rows)).report.status, "applied")
    })
})

// ---------------------------------------------------------------------------------------------
// F4. A packet path with spaces, through the real `/icm` dispatcher.
// ---------------------------------------------------------------------------------------------

const PATHS = ["C:/packet.json", "C:/audit packet.json", "C:\\Users\\John Smith\\packet.json", "it's here.json",
    'a"b c.json', "a'b\"c d.json", "  lead.json", "tab\there.json"]

describe("A7 F4: /icm import keeps a quoted packet path whole", () => {
    it("the grammar: quotes keep spaces, segments join, backslashes are literal, an open quote is refused", () => {
        assert.deepEqual(splitImportArguments(` --apply "C:/audit packet.json" `), ["--apply", "C:/audit packet.json"])
        assert.deepEqual(splitImportArguments(`'C:/audit packet.json' --apply`), ["C:/audit packet.json", "--apply"])
        assert.deepEqual(splitImportArguments(`C:/"audit packet".json`), ["C:/audit packet.json"])
        assert.deepEqual(splitImportArguments(`C:\\Users\\a\\p.json`), ["C:\\Users\\a\\p.json"])
        assert.deepEqual(splitImportArguments(`"it's" 'say "hi"'`), ["it's", `say "hi"`])
        assert.deepEqual(splitImportArguments(""), [])
        assert.deepEqual(splitImportArguments(`""`), [""])
        assert.equal(splitImportArguments(`"C:/open packet.json`), undefined)
    })

    it("quoteImportPath round-trips every path through the grammar", () => {
        for (const path of PATHS) assert.deepEqual(splitImportArguments(quoteImportPath(path)), [path], path)
        assert.equal(quoteImportPath("C:/packet.json"), "C:/packet.json", "a plain path stays bare")
    })

    /** The real dispatcher with the real import command; the packet reader records and fails. */
    function dispatch() {
        const requested: string[] = [], notes: string[] = []
        const config = deepCloneConfig(defaultConfig)
        config.commands.enabled = true
        const command = createIcmImportCommand({ core: {} as any, config, logger, session: async () => ({ agent: "build", parentID: undefined }),
            registry: async () => registry, applied() {},
            readPacket: async (path: string) => { requested.push(path); throw new Error("expected: no packet file in this test") } })
        const handler = createCommandExecuteHandler({
            client: { session: { note: async ({ body }: any) => { notes.push(body) } } },
            getState: () => undefined, readMessages: async () => [], sweep: async () => "", importV1: command,
        } as any, logger, config)
        const run = async (args: string) =>
            assert.rejects(handler({ command: "icm", sessionID: "ses_a7_f4", arguments: args }, { parts: [] }), /__ICM_IMPORT_HANDLED__/)
        return { requested, notes, run }
    }

    it("the dispatcher passes the quoted path whole, with and without --apply; a bare path is unchanged", async () => {
        // Catches: the shared whitespace split reaching the import command (it returned Usage and read no file).
        const d = dispatch()
        await d.run(`import "C:/audit packet.json"`)
        await d.run(`import --apply "C:/audit packet.json"`)
        await d.run(`import 'C:\\Users\\John Smith\\packet.json' --apply`)
        await d.run(`import C:/packet.json`)
        await d.run(`IMPORT  --apply   C:/packet.json  `)
        assert.deepEqual(d.requested, ["C:/audit packet.json", "C:/audit packet.json", "C:\\Users\\John Smith\\packet.json",
            "C:/packet.json", "C:/packet.json"])
        assert.ok(d.notes.every((note) => note.startsWith("No v1 import packet at ")), "each reached the packet reader")
    })

    it("an open quote, two paths or an empty path is Usage, and no file is read", async () => {
        const d = dispatch()
        await d.run(`import "C:/open packet.json`)
        await d.run(`import "C:/a b.json" C:/c.json`)
        await d.run(`import ""`)
        await d.run(`import --force`)
        assert.deepEqual(d.requested, [])
        assert.deepEqual(d.notes, [IMPORT_USAGE, IMPORT_USAGE, IMPORT_USAGE, IMPORT_USAGE])
    })

    it("the dry run's --apply line is a command the dispatcher reads back to the same path", async () => {
        const report: IcmImportReport = { status: "dry-run", residuals: [], normalized: 0, summary: { records: 1, groups: 1, blocks: 1,
            toolRevisions: 0, regions: 0, floorRows: 0, labels: 1, companions: 0, readingBinding: false } }
        for (const path of PATHS) {
            const line: string = formatImportReport(report, path).split("\n").find((text: string) => text.startsWith("To convert: "))!
            assert.ok(line, path)
            const d = dispatch()
            await d.run(line.replace(/^To convert: \/icm /, ""))
            assert.deepEqual(d.requested, [path], `${path} round-trips through ${line}`)
        }
    })
})

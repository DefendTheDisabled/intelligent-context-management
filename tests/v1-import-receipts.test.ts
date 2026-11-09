// Author: Partner-Opus 2026-11-08T23:40-06:00
/**
 * M3e (CP-ctx-074 2.15; SAMS context-management:2605, 2724, 2725): imported v1 receipts. The host
 * importer's CP-ocp-106 (landed as acf-main-v2 2e71d6f8) writes a v1 ignored-only user message, which is how v1's
 * sendIgnoredMessage stores an ICM receipt, as a Q-AT user-only NOTE; a801, its base, wrote an
 * empty synthetic row. Both projections are the REAL importer (tests/instruments/icm3-m3d-host-import.ts)
 * over the same v1 rows; Core is C0's fake (b121). Expected values are v1's own (its graph and
 * numbering) and Core's (ordinals, presentation), never this converter's output.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite"
import { userOnly } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session, type IcmImportReport } from "../lib/host/v2/import"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { CarrierMeta } from "../lib/host/v2/records/meta"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { scopeHandoverBodies, scopeToHandover } from "../lib/host/v2/handover"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { isStoredOnlyUserRow } from "../lib/messages/utils"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"
import type { V1ImportPacket } from "../lib/v1-import/packet"
import { projectV1 } from "./instruments/icm3-m3d-host-import"
import { v1Session } from "./v1-import-session"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"
import { writeV7Sidecar } from "./v7-sidecar-writer"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { handleInitManagement } from "../lib/commands/init-management"
import { snapshotPersistedSessionState } from "../lib/state/persistence"
import { resolveRequestTailBoundary } from "../lib/state/bind"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph"

const registry = await createV1ImportCounterRegistry()
const A801 = "a801b90e10c4c81d7ac6273b8568fe7a5aff75b6"
const CP106 = "2e71d6f82affeae1a5ea04b6169c92b2ed7e533f"
type Host = typeof A801 | typeof CP106
const RECEIPTS = ["msg_m3d_02r", "msg_m3d_11r"]

type Built = Awaited<ReturnType<typeof v1Session>>
/** A prune then a compress over msg_m3d_01..03, whose interior holds the receipt msg_m3d_02r. */
async function receiptsSession(options: { receipts?: boolean | "long"; replayMarker?: boolean } = {}) {
    const v = await v1Session({ registry, receipts: true, ...options })
    assert.ok(await v.prune("bodym3d01"))
    await v.execute(false)
    assert.ok(await v.compress())
    await v.execute()
    return v
}
const extract = (v: Built) => extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: v.sidecar(), icmVersion: "test" })
function hosted(v: Built, host: Host) {
    const [projected] = projectV1([{ name: v.sessionID, session: v.session, rows: v.rows() as any }], host)
    const rows = projected.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
    return { rows, fake: createFake(rows, { sessionID: v.sessionID as any } as any) }
}
async function imported(v: Built, host: Host, packet?: V1ImportPacket, apply = true) {
    const { rows, fake } = hosted(v, host)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const report = await importV1Session({ core: fake.domain as any, sessionID: v.sessionID as any, packet: packet ?? await extract(v),
        config: deepCloneConfig(defaultConfig), facts: { agent: "build", parentID: undefined }, registry, apply })
    return { rows, fake, report }
}
const ok = (report: IcmImportReport) => {
    assert.notEqual(report.status, "refused", report.status === "refused" ? `${report.code}: ${report.detail}` : "")
    return report as Extract<IcmImportReport, { status: "dry-run" | "applied" }>
}
/** ICM's own model-view readback: notes leave with their bodies (handover.ts), as in readPolicyView. */
async function readBack(fake: ReturnType<typeof createFake>, sessionID: string) {
    const raw = await fake.domain.view(sessionID as any, { presented: false, bodies: true })
    const state = decodeIcmV2State(raw.state)
    const bodies = await fake.domain.bodies(sessionID as any, undefined, { presented: false })
    const view = scopeToHandover(raw as any, null) as any
    const mapped = mapRows(sessionID, scopeHandoverBodies(raw as any, bodies as any, null) as any, view.rows, state.importedCompanions)
    return { raw, view, state, mapped, history: readRecordHistory(view, mapped, state.blockLabelHighWater) }
}

describe("M3e: imported v1 receipts", () => {
    it("premise: v1 stores each receipt as a standalone ignored-only user message, numbers it, and its compress names the interior one", async () => {
        const v = await receiptsSession()
        for (const id of RECEIPTS) {
            const message = v.raw.find((item) => item.info.id === id)!
            assert.equal(message.info.role, "user")
            assert.deepEqual(message.parts.map((part: any) => [part.type, part.ignored]), [["text", true]], `${id}: one ignored text part`)
            assert.ok(v.state.messageRefs.byRawId.has(id), `${id}: v1 numbers it`)
        }
        const packet = await extract(v)
        const exact = (packet.graph as any).records.find((record: any) => record.kind === "exact-compress")
        // v1's compress spans the receipt by position but never selects a stored-only row.
        assert.deepEqual(exact.selectedSourceMessageIds, ["msg_m3d_01", "msg_m3d_02", "msg_m3d_03"])
        assert.deepEqual(exact.removableMessageIds, exact.selectedSourceMessageIds, "D")
        assert.deepEqual(exact.omittedMessageIds, exact.selectedSourceMessageIds, "O")
        assert.ok(!packet.labels.some((label) => RECEIPTS.includes(label.messageID)), "the packet carries no number for a receipt")
    })

    it("CP-106 rows: each receipt is a user-only note with v1's report bytes and its first nonblank line as title", async () => {
        const v = await receiptsSession()
        const { rows } = hosted(v, CP106)
        for (const id of RECEIPTS) {
            const row = rows.find((item) => item.message.id === id)!
            const original = (v.raw.find((item) => item.info.id === id)!.parts[0] as any).text as string
            assert.equal(row.message.type, "synthetic")
            assert.equal(userOnly(row.message), true, `${id}: Core's own note predicate`)
            assert.equal((row.message as any).text, original, `${id}: byte-preserved report`)
            assert.equal((row.message as any).description, original.split("\n").find((line) => line.trim())!.trim(), `${id}: title`)
        }
        const a801 = hosted(v, A801).rows
        for (const id of RECEIPTS) {
            const row = a801.find((item) => item.message.id === id)!
            assert.equal(userOnly(row.message), false, `${id}: a801 control writes no mark`)
            assert.equal((row.message as any).text, "", `${id}: a801 control writes an empty synthetic row`)
        }
    })

    it("converter over CP-106 rows: dry run and apply are clean; numbering, blocks and stored D are v1's, without the notes", async () => {
        const v = await receiptsSession()
        const packet = await extract(v)
        const dry = ok((await imported(v, CP106, packet, false)).report)
        assert.deepEqual(dry.residuals.filter((item) => item.kind === "loss"), [], "no residual loss")
        assert.deepEqual(dry.residuals.filter((item) => ["receipt-notes", "receipt-references"].includes(item.code)).map((item) => [item.code, item.count]),
            [["receipt-notes", 2]], "v1's records name no receipt here")
        const { fake, report } = await imported(v, CP106, packet)
        assert.equal(ok(report).status, "applied")
        const { raw, view, history } = await readBack(fake, v.sessionID)
        // Notes: stored, unnumbered; every other row keeps v1's number.
        for (const id of RECEIPTS) {
            const row = raw.rows.find((item) => item.id === id)!
            assert.equal(row.userOnly, true)
            assert.equal(row.ordinal, undefined, `${id}: a note takes no ordinal`)
        }
        for (const label of packet.labels)
            assert.equal(raw.rows.find((row) => row.id === label.messageID)?.ordinal, label.ordinal, `${label.messageID} keeps v1's number`)
        // The same session imported over a801 rows numbers its non-receipt rows identically.
        const control = await imported(v, A801, packet)
        ok(control.report)
        const controlRows = (await control.fake.domain.view(v.sessionID as any, { presented: false })).rows
        for (const row of raw.rows.filter((item) => !RECEIPTS.includes(item.id as string)))
            assert.equal(controlRows.find((item) => item.id === row.id)?.ordinal, row.ordinal, `${row.id}: geometry unchanged`)
        // Blocks: one active exact block; its stored D is v1's D less the note, and reads back so.
        const exactV1 = (packet.graph as any).records.find((record: any) => record.kind === "exact-compress")
        const expectedD = exactV1.removableMessageIds.filter((id: string) => !RECEIPTS.includes(id))
        const carrier = raw.records.find((entry) => entry.kind === "carrier")!
        const meta = CarrierMeta.parse(carrier.meta)
        assert.equal(meta.kind, "exact-compress")
        const runs: [number, number][] = []
        let run: [number, number] | undefined
        for (const row of view.rows as any[]) {
            if (!expectedD.includes(row.id)) { run = undefined; continue }
            if (run) run[1] = row.seq
            else runs.push((run = [row.seq, row.seq]))
        }
        assert.deepEqual(meta.kind === "exact-compress" ? meta.direct : undefined, runs, "direct runs walk the model rows, as native compile does")
        assert.equal(runs.length, 1, "the note does not split v1's D: one run across it")
        const read = history.graph.records.find((record: any) => record.kind === "exact-compress") as any
        assert.deepEqual(read.removableMessageIds, expectedD, "readback D is v1's D")
        assert.ok(!read.omittedMessageIds.includes("msg_m3d_02r"), "no note is an omitted row")
        // Core's raw coverage spans the note (transparent to intervals); ICM's model view never names it.
        const omit = raw.records.find((entry) => entry.kind === "omit" && (entry.meta as any)?.kind === "exact-compress")!
        assert.ok(omit.targets.includes("msg_m3d_02r" as any), "Core's raw omit coverage spans the note")
        // Over a801 rows the same receipt was an ordinary row v1 never selected: the omit stops around it.
        const controlOmit = (await control.fake.domain.view(v.sessionID as any, { presented: false })).records
            .find((entry) => entry.kind === "omit" && (entry.meta as any)?.kind === "exact-compress")!
        assert.ok(!controlOmit.targets.includes("msg_m3d_02r" as any), "a801 control: the empty receipt row stays outside the omit")
        // The import binds its author where Core binds one: the newest model row, never a note. (Here the
        // importer's trailing legacy-tool `system` row follows the tail note, as it does whenever v1 called
        // a tool v2 no longer has; FX2's fixtures show the same.)
        const commit = raw.commits.find((item) => item.authorKind === "import")!
        const newest = raw.rows.filter((row) => row.userOnly !== true).at(-1)!
        assert.equal(commit.authorSeq, newest.seq)
        assert.notEqual(raw.rows.find((row) => row.seq === commit.authorSeq)!.userOnly, true)
    })

    it("after import: notes are never model input or a ref, are not counted, and stay stored and in the physical index", async () => {
        const figures: number[] = []
        for (const receipts of [true, "long"] as const) {
            const v = await receiptsSession({ receipts })
            const { fake } = await imported(v, CP106)
            const h = await createA3Fixture({ sessionID: v.sessionID as any, snapshot: fake.drive.snapshot() as any, rowIndex: true })
            try {
                const step = await h.prepare("msg_m3e_cold")
                figures.push(step.projection.figure)
                const slot = h.entry() as RecordsSession
                for (const id of RECEIPTS) {
                    assert.equal(slot.policy!.messageRefs.byRawId.has(id), false, `${id}: no ref`)
                    assert.ok(!step.rows.some((row: any) => row.message.id === id), `${id}: not in Core's model rows`)
                    assert.ok(h.core.drive.snapshot().rows.some((row) => row.message.id === id), `${id}: still stored`)
                }
                const policy = await readPolicyView(h.context, h.sid, slot, h.config, h.toolContext.logger, "latest")
                assert.ok(!policy.messages.some((message) => RECEIPTS.includes(message.info.id)), "not in ICM's policy view")
                assert.ok(!policy.messages.some((message) => isStoredOnlyUserRow(message)), "3.x has no stored-only row (CP-082 C1 stays inert)")
                await h.primeIndex()
                for (const id of RECEIPTS)
                    assert.ok(h.services.rowIndex!.entries(h.sid)?.has(id), `${id}: the physical index keeps the note`)
                assert.deepEqual(h.logs.filter((log) => /record read refused/.test(log.message)).map((log) => log.data), [])
            } finally { await h.close() }
        }
        assert.equal(figures[0], figures[1], "ICM's figure does not change when the notes' text is many times longer")
    })

    it("observation 1 (CP-ctx-082): over a801 rows a receipt was an empty, admitted user message; over CP-106 it is absent from ICM's view", async () => {
        const v = await receiptsSession()
        const views: Record<string, any> = {}
        for (const host of [A801, CP106] as const) {
            const { fake } = await imported(v, host)
            const h = await createA3Fixture({ sessionID: v.sessionID as any, snapshot: fake.drive.snapshot() as any })
            try {
                const step = await h.prepare("msg_m3e_obs")
                // A new row after the import: Core numbers it by its continuation rule.
                h.append({ id: "msg_m3e_next", type: "user", text: "next request" } as any)
                const raw = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
                const policy = await readPolicyView(h.context, h.sid, h.entry() as RecordsSession, h.config, h.toolContext.logger, "latest")
                views[host] = {
                    inView: RECEIPTS.filter((id) => policy.messages.some((message) => message.info.id === id)),
                    presented: RECEIPTS.filter((id) => step.rows.some((row: any) => row.message.id === id)),
                    ordinals: Object.fromEntries(RECEIPTS.map((id) => [id, raw.rows.find((row) => row.id === id)?.ordinal])),
                    storedOnly: policy.messages.filter((message) => isStoredOnlyUserRow(message)).map((message) => message.info.id),
                    next: raw.rows.find((row) => row.id === "msg_m3e_next")?.ordinal,
                    texts: RECEIPTS.map((id) => (policy.messages.find((message) => message.info.id === id)?.parts[0] as any)?.text),
                }
            } finally { await h.close() }
        }
        const last = (await extract(v)).labels.reduce((max, label) => Math.max(max, label.ordinal), -1)
        // a801: both receipts were admitted, empty user messages; the interior one sat inside the frozen
        // map unnumbered, the tail one took the next number after it, so the first new row came after that.
        assert.deepEqual(views[A801].inView, RECEIPTS)
        // ...and Core presented both as model input, the interior one inside the compressed range, where
        // v1 (whose ignored parts never reach the model) showed nothing.
        assert.deepEqual(views[A801].presented, RECEIPTS)
        assert.deepEqual(views[A801].texts, ["", ""])
        assert.deepEqual(views[A801].ordinals, { msg_m3d_02r: undefined, msg_m3d_11r: last + 1 })
        assert.equal(views[A801].next, last + 2)
        // CP-106: both are notes, outside ICM's view and unnumbered; the first new row is next after v1's last.
        assert.deepEqual(views[CP106].inView, [])
        assert.deepEqual(views[CP106].presented, [], "never model input: v1 parity restored")
        assert.deepEqual(views[CP106].ordinals, { msg_m3d_02r: undefined, msg_m3d_11r: undefined })
        assert.equal(views[CP106].next, last + 1)
        for (const host of [A801, CP106]) assert.deepEqual(views[host].storedOnly, [], `${host.slice(0, 8)}: no stored-only row in 3.x`)
    })

    it("the empty replay marker leaves its mixed message an ordinary, numbered user row at both pins", async () => {
        const v = await receiptsSession({ receipts: false, replayMarker: true })
        const packet = await extract(v)
        const label = packet.labels.find((item) => item.messageID === "msg_m3d_04")
        assert.ok(label, "v1 numbers the mixed message")
        for (const host of [A801, CP106] as const) {
            const { rows } = hosted(v, host)
            const own = rows.filter((row) => String(row.message.id).startsWith("msg_m3d_04"))
            assert.deepEqual(own.map((row) => [row.message.id, row.message.type, userOnly(row.message)]),
                [["msg_m3d_04", "user", false]], `${host.slice(0, 8)}: one plain user row, no companion, no mark`)
            const { fake, report } = await imported(v, host, packet)
            assert.deepEqual(ok(report).residuals.filter((item) => item.kind === "loss"), [])
            const row = (await fake.domain.view(v.sessionID as any, { presented: false })).rows.find((item) => item.id === "msg_m3d_04")!
            assert.equal(row.ordinal, label!.ordinal, `${host.slice(0, 8)}: keeps v1's number`)
        }
    })

    it("a v1 legacy floor naming a receipt drops only that name over CP-106 rows (a801 control omits the row)", async () => {
        // v1's own writer and loader accept the floor member (as M3D-02 does for a summary row).
        const v = await v1Session({ registry, receipts: true })
        v.state.outputAuthority.legacyCompressedMessageIds = ["msg_m3d_01", "msg_m3d_02r"]
        assert.ok(await writeV7Sidecar(v.sessionID, snapshotPersistedSessionState(v.state), v.logger, v.raw))
        const packet = await extract(v)
        assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
        assert.deepEqual((packet.graph as any).legacyCompressedMessageIds, ["msg_m3d_01", "msg_m3d_02r"], "v1 keeps both members")
        const notes = await imported(v, CP106, packet)
        assert.deepEqual(ok(notes.report).residuals.filter((item) => ["receipt-notes", "receipt-references"].includes(item.code)).map((item) => [item.code, item.count]),
            [["receipt-notes", 2], ["receipt-references", 1]])
        assert.equal(ok(notes.report).summary.floorRows, 1, "one floor row: the note is never a floor target")
        const control = await imported(v, A801, packet)
        assert.equal(ok(control.report).summary.floorRows, 2, "a801 control: the empty receipt row is a floor row")
    })

    it("a v1 record anchored at a receipt refuses by name instead of re-anchoring", async () => {
        const v = await receiptsSession()
        const packet = structuredClone(await extract(v))
        const record = (packet.graph as any).records.find((record: any) => record.kind === "exact-compress")
        record.anchorMessageId = "msg_m3d_02r"
        // A record v1 itself wrote anchored there carries its own integrity fingerprint: the import's
        // source admission (A7 F2) refuses an edited record with its old one as packet-invalid.
        record.recordIntegrityFingerprint = candidateIntegrity(record)
        const { report } = await imported(v, CP106, packet, false)
        assert.equal(report.status, "refused")
        assert.equal(report.status === "refused" && report.code, "receipt-anchor")
    })

    for (const unfinishedLast of [false, true])
        it(`a v1 commit position at a receipt binds where Core binds an author over the history before it (${unfinishedLast ? "the assistant before it is unfinished" : "control: it is completed"})`, async () => {
            // v1's request-tail boundary (state/bind.ts resolveRequestTailBoundary) is the request's newest
            // message by creation time, which can be a receipt written mid-step. Constructed from one
            // ordinary application, bound by v1's own resolver and saved through v1's serializer; the
            // converter's rule is under test, not an observed producer run. Review M3E-01: the expected
            // author is Core's own binding over the prefix before the receipt, never this converter's.
            const v = await v1Session({ registry, receipts: true, unfinishedLast })
            assert.ok(await v.prune("bodym3d01"))
            await v.execute(false)
            const boundary = resolveRequestTailBoundary(v.raw)
            assert.equal(boundary?.messageId, "msg_m3d_11r", "premise: v1's request tail is the receipt")
            const revisions = (v.state.outputAuthority as any).outputs.revisions.bodym3d01.revisions
            assert.equal(revisions.length, 1, "premise: one prune revision")
            revisions[0] = { ...revisions[0], commit: boundary! }
            assert.ok(await writeV7Sidecar(v.sessionID, snapshotPersistedSessionState(v.state), v.logger, v.raw), "v1 saves it")
            const packet = await extract(v)
            assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
            // Core's own author binding over the stored prefix before the receipt.
            const { rows } = hosted(v, CP106)
            const receiptSeq = rows.find((row) => row.message.id === "msg_m3d_11r")!.seq
            const prefix = createFake(rows.filter((row) => row.seq < receiptSeq), { sessionID: v.sessionID as any } as any)
            await prefix.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
            assert.equal(await prefix.drive.enroll(facts(0, v.sessionID as any)), true)
            const base = (await prefix.domain.view(v.sessionID as any, { presented: false })).revision
            const bound = await prefix.domain.commit(v.sessionID as any, { base, author: { kind: "operator" }, records: [],
                labels: { emit: true, separator: "\n", open: "<icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4, close: "</icm-id>" } } as any)
            assert.ok(bound.ok, JSON.stringify(bound))
            const expected = (await prefix.domain.view(v.sessionID as any, { presented: false })).commits.at(-1)!.authorMessageID
            assert.equal(expected, unfinishedLast ? "msg_m3d_10" : "msg_m3d_11", "premise: Core skips an unfinished assistant")
            const { fake, report } = await imported(v, CP106, packet)
            ok(report)
            const { history } = await readBack(fake, v.sessionID)
            const commit = (history.graph.outputs.revisions as any).bodym3d01.revisions.at(-1).commit
            assert.equal(commit.messageId, expected, "the imported commit binds Core's author")
            if (!unfinishedLast) {
                // a801 control: the receipt was an ordinary row, so the commit stays on it.
                const control = await imported(v, A801, packet)
                ok(control.report)
                const read = await readBack(control.fake, v.sessionID)
                assert.equal((read.history.graph.outputs.revisions as any).bodym3d01.revisions.at(-1).commit.messageId, "msg_m3d_11r")
            }
        })
})

// ---------------------------------------------------------------------------------------------
// R4 (CP-ctx-068): a v1 session saved with its init-management phase still open. v1's own restore
// returns the opportunity (latch := the record's pre-command value, record cleared), so the
// converter carries a returned latch and no record: K-8 never needs A7-02's `phaseOpen` evidence.
// Fixtures: FX1's pinned-writer files (tests/fixtures/v1-import/v1/init-open.<pin8>.json); the
// closed-phase control is state.<pin8>.json.
// ---------------------------------------------------------------------------------------------
const FIXTURES = join(import.meta.dirname, "fixtures", "v1-import", "v1")
const fixturesOf = (scenario: string) => readdirSync(FIXTURES).filter((name) => name.startsWith(`${scenario}.`) && name.endsWith(".json"))

async function importFixture(name: string) {
    const v1 = JSON.parse(readFileSync(join(FIXTURES, name), "utf8"))
    const sessionID = v1.session.id
    const packet = await extractV1Session({ sessionID, rows: v1.rows,
        sidecar: { bytes: Buffer.from(v1.sidecar, "utf8"), path: `fixture:${name}` }, icmVersion: "test" })
    const [projected] = projectV1([{ name, session: v1.session, rows: v1.rows }], CP106)
    const rows = projected.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID } as any)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const report = await importV1Session({ core: fake.domain as any, sessionID, packet, config: deepCloneConfig(defaultConfig),
        facts: { agent: v1.session.agent ?? undefined, parentID: undefined }, registry, apply: true })
    ok(report)
    return { v1, sessionID, packet, fake, saved: JSON.parse(v1.sidecar) }
}
/** The actual tool-shell init-management path (as host-v2-a7-fixes.test.ts drives it). */
async function initCommand(h: Awaited<ReturnType<typeof createA3Fixture>>, suffix: string) {
    const id = `msg_m3e_init_${suffix}`, call = `call_m3e_init_${suffix}`
    await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model: h.runtime.owner.sessions.get(h.sid)!.boundary,
        content: [{ type: "tool", id: call, name: "shell", state: {
            status: "running", input: { command: "icm-cmd init-management" }, metadata: {},
        }, time: { created: 2000 } }] } as any)
    const services = createIcmV2CommandServices({ context: h.context, config: h.config, logger: h.toolContext.logger,
        getSlot: (sid) => h.runtime.owner.sessions.get(sid), activation: h.activation })
    const authority = await services.authorize({ command: "init-management", args: [], sessionId: h.sid,
        shellSource: "tool", messageID: id, invokerCallId: call })
    const messages = await services.readMessages(h.sid, authority.check)
    return handleInitManagement({ client: h.toolContext.client, state: h.state(), config: h.config,
        logger: h.toolContext.logger, sessionId: h.sid, messages, invoker: authority.invoker, check: authority.beforeInstall,
        persistCandidate: async (value) => authority.persistCandidate("init-management", value) })
}

describe("M3e R4: an init phase open at v1's save converts with its opportunity returned by v1's own restore", () => {
    const open = fixturesOf("init-open")
    it("FX1 supplies init-open fixtures", () => assert.ok(open.length > 0, "no init-open fixture"))
    for (const name of open)
        it(`${name}: v1 refunds, the packet and K-8 carry no record, and the resumed session may enter management`, async () => {
            const { sessionID, packet, fake, saved } = await importFixture(name)
            // Premise: the pin's writer saved an open phase with a spent latch and its current-epoch record.
            assert.equal(saved.session?.contextAwareness?.managementPhaseActive ?? saved.contextAwareness?.managementPhaseActive, true)
            assert.equal(packet.state!.initManagementUsedThisEpoch, false, "v1's restore returned the opportunity")
            assert.equal(packet.state!.initControl, null, "and cleared the record")
            const state = decodeIcmV2State((await fake.domain.view(sessionID as any, { presented: false })).state)
            assert.equal(state.initManagementUsedThisEpoch, false)
            assert.equal(state.initControlRecord ?? null, null, "no record, so no phaseOpen evidence is needed")
            const h = await createA3Fixture({ mode: "optimize", sessionID, snapshot: fake.drive.snapshot() as any })
            try {
                await h.prepare("msg_m3e_resumed")
                assert.equal(h.state().contextAwareness.managementPhaseActive, false, "the phase itself never restores")
                assert.equal(h.state().initManagementUsedThisEpoch, false)
                const entered = await initCommand(h, "after_import")
                assert.equal(entered.success, true, entered.message)
                assert.equal(h.state().contextAwareness.managementPhaseActive, true)
            } finally { await h.close() }
        })
    for (const name of fixturesOf("state").slice(0, 1))
        it(`control ${name}: a phase closed before v1's save stays spent after import`, async () => {
            const { sessionID, packet, fake } = await importFixture(name)
            assert.equal(packet.state!.initManagementUsedThisEpoch, true)
            assert.ok(packet.state!.initControl, "the current-epoch record travels")
            const h = await createA3Fixture({ mode: "optimize", sessionID, snapshot: fake.drive.snapshot() as any })
            try {
                await h.prepare("msg_m3e_resumed_closed")
                assert.equal(h.state().initManagementUsedThisEpoch, true)
                const refused = await initCommand(h, "refused")
                assert.equal(refused.success, false)
                assert.match(refused.message, /opportunity for this interval has been used/)
            } finally { await h.close() }
        })
})
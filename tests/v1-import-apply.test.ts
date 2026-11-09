// Author: Partner-Opus 2026-11-08T19:13-06:00
// Edited by: Partner-Opus 2026-11-08T22:17-06:00 - T-IMPORT: refused provenance-without-import sessions stay healthy (control)
// M3d (CP-ctx-074 §2.15): the v2 importer through C0's import fake, over v2 rows written by the
// REAL host importer (a801 transformSession, tests/instruments/icm3-m3d-host-import.ts).
// SAMS context-management:2605 items 1–8 are this file's acceptance list.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session, icmWouldOwn, type IcmImportReport } from "../lib/host/v2/import"
import { createIcmImportCommand } from "../lib/host/v2/import-command"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { enrollmentReading } from "../lib/host/v2/loaded-state"
import { CarrierMeta, RecordMeta } from "../lib/host/v2/records/meta"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"
import type { V1ImportPacket } from "../lib/v1-import/packet"
import { projectV1 } from "./instruments/icm3-m3d-host-import"
import { canonical, request } from "./instruments/icm3-accounting-fixture"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import type { RecordsSession } from "../lib/host/v2/policy-view"
import { v1Session } from "./v1-import-session"
import { writeV7Sidecar } from "./v7-sidecar-writer"
import { snapshotPersistedSessionState } from "../lib/state/persistence"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const registry = await createV1ImportCounterRegistry()
const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return logger } }

type Built = Awaited<ReturnType<typeof v1Session>>
async function managedSession(options: { parentID?: string; second?: boolean } = {}) {
    const v = await v1Session({ registry })
    if (options.parentID) v.session.parentID = options.parentID
    assert.ok(await v.prune("bodym3d01"))
    await v.execute(false)
    assert.ok(await v.compress())
    await v.execute()
    return v
}
/** Real importer rows in C0's fake, with an ICM-named owner registered as Core would hold it. */
async function hosted(v: Built, options: { owns?: () => boolean; prior?: "labels"; invalidations?: { count: number } } = {}) {
    const [projected] = projectV1([{ name: v.sessionID, session: v.session, rows: v.rows() as any }])
    const rows = projected.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const lifecycle: unknown[] = []
    let asked = 0
    const fake = createFake(rows, {
        sessionID: v.sessionID as any,
        ...(options.invalidations ? { invalidate: async () => { options.invalidations!.count++ } } : {}),
        ...(v.session.parentID ? { parentID: v.session.parentID } : {}),
    } as any)
    await fake.domain.register({
        ...FOUNDATION_OWNER,
        owns: async () => { asked++; return options.owns?.() ?? true },
        hooks: { ...FOUNDATION_OWNER.hooks, lifecycle: async (event: unknown) => { lifecycle.push(event) } },
    } as any)
    if (options.prior === "labels") {
        // ICM's first preparation: Core enrolls it, then its label template write lands.
        assert.equal(await fake.drive.enroll(facts(0, v.sessionID as any)), true)
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        const result = await fake.domain.commit(v.sessionID as any, { base: view.revision, author: { kind: "preparation" }, records: [],
            labels: { emit: true, separator: "\n", open: "<icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4, close: "</icm-id>" } } as any)
        assert.ok(result.ok, JSON.stringify(result))
    }
    return { fake, rows, lifecycle, asked: () => asked }
}
async function run(v: Built, fake: ReturnType<typeof createFake>, packet: unknown, apply: boolean, config = deepCloneConfig(defaultConfig),
    facts: { agent?: string; parentID?: string } = { agent: "build", parentID: v.session.parentID ?? undefined }) {
    return importV1Session({ core: fake.domain as any, sessionID: v.sessionID as any, packet, config,
        facts: { agent: facts.agent, parentID: facts.parentID }, registry, apply })
}
const extract = (v: Built) => extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: v.sidecar(), icmVersion: "test" })
const ok = (report: IcmImportReport) => {
    assert.notEqual(report.status, "refused", report.status === "refused" ? `${report.code}: ${report.detail}` : "")
    return report as Extract<IcmImportReport, { status: "dry-run" | "applied" }>
}

describe("M3d importer (v2, C0 import fake, real host-importer rows)", () => {
    it("dry run is clean, writes nothing, and reports what would convert", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const before = await fake.domain.view(v.sessionID as any, { presented: false })
        const report = ok(await run(v, fake, await extract(v), false))
        assert.equal(report.status, "dry-run")
        assert.equal(report.summary.blocks, 1)
        assert.ok(report.summary.toolRevisions >= 1)
        assert.deepEqual(report.residuals.filter((r) => r.kind === "loss"), [])
        const after = await fake.domain.view(v.sessionID as any, { presented: false })
        assert.equal(after.revision, before.revision)
        assert.equal(after.owner, undefined, "a dry run never enrolls")
        assert.equal(after.commits.length, 0)
    })

    it("item 1: fresh enrollment from the imported history, never a warm continuation", async () => {
        const v = await managedSession()
        const { fake, rows } = await hosted(v)
        const report = ok(await run(v, fake, await extract(v), true))
        assert.equal(report.status, "applied")
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        assert.equal(view.owner, "icm")
        assert.ok(view.enrolledSeq! > Math.max(...rows.map((row) => row.seq)), "enrollment follows every imported row")
        const state = decodeIcmV2State(view.state)
        assert.equal(state.writerSessionID, v.sessionID)
        assert.deepEqual(state.importProvenance, { icmVersion: "test", sidecarVersion: 7 })
        // The v1 history slots travel; nothing transient exists to inherit.
        assert.equal(state.checkpointEpoch, v.state.checkpointEpoch)
        assert.equal(state.managementCycleCount, v.state.contextAwareness.managementCycleCount)
        const policy = restorePolicyHistory(state, v.sessionID as any)
        assert.equal(policy.contextAwareness.managementPhaseActive, false)
        assert.deepEqual(policy.stagedOps, [])
        assert.equal(policy.promotedCallIds?.size ?? 0, 0)
    })

    it("item 1: the command drops any warm entry after applying", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        const dropped: string[] = []
        const command = createIcmImportCommand({
            core: fake.domain as any, config: deepCloneConfig(defaultConfig), logger,
            session: async () => ({ agent: "build", parentID: undefined }),
            registry: async () => registry, applied: (id) => { dropped.push(id) }, readPacket: async () => packet,
        })
        const dry = await command(v.sessionID, [])
        assert.match(dry, /DRY RUN/)
        assert.deepEqual(dropped, [])
        const applied = await command(v.sessionID, ["--apply"])
        assert.match(applied, /APPLIED/)
        assert.deepEqual(dropped, [v.sessionID])
    })

    it("item 2: never imports a session ICM would decline", async () => {
        const v = await managedSession({ parentID: "ses_m3d_parent" })
        const { fake } = await hosted(v)
        const excluded = deepCloneConfig(defaultConfig)
        excluded.contextAwareness.disabledAgents = ["build"]
        assert.equal(icmWouldOwn(excluded, { agent: "build", parentID: "ses_m3d_parent" }), false)
        const report = await run(v, fake, await extract(v), true, excluded)
        assert.equal(report.status, "refused")
        assert.equal((report as any).code, "declined")
        assert.equal((await fake.domain.view(v.sessionID as any, { presented: false })).commits.length, 0)
        // The same exclusion does not decline a primary, and an included child imports.
        assert.equal(icmWouldOwn(excluded, { agent: "build", parentID: undefined }), true)
        const off = deepCloneConfig(defaultConfig)
        off.enabled = false
        assert.equal(icmWouldOwn(off, { agent: "build", parentID: undefined }), false)
        ok(await run(v, fake, await extract(v), false))
    })

    it("item 3: refuses after ICM's first write; nothing is erased or replayed", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v, { prior: "labels" })
        const before = await fake.domain.view(v.sessionID as any, { presented: false })
        const report = await run(v, fake, await extract(v), true)
        assert.equal(report.status, "refused")
        assert.equal((report as any).code, "not-empty")
        const after = await fake.domain.view(v.sessionID as any, { presented: false })
        assert.equal(after.revision, before.revision)
        assert.equal(after.commits.length, before.commits.length)
    })

    it("item 4 (C0 only): a successful import drops cached owns; dry runs and refusals do not", async () => {
        const v = await managedSession()
        const invalidations = { count: 0 }
        const hostedSession = await hosted(v, { owns: () => false, invalidations })
        const { fake } = hostedSession
        await fake.drive.enroll(facts(0, v.sessionID as any))
        const cached = hostedSession.asked()
        await fake.drive.enroll(facts(0, v.sessionID as any))
        assert.equal(hostedSession.asked(), cached, "the owns answer is cached")
        ok(await run(v, fake, await extract(v), false))
        await fake.drive.enroll(facts(0, v.sessionID as any))
        assert.equal(hostedSession.asked(), cached, "a dry run invalidates nothing")
        assert.equal(invalidations.count, 0)
        ok(await run(v, fake, await extract(v), true))
        assert.ok(invalidations.count > 0, "the import's record/template change invalidates")
        await fake.drive.enroll(facts(0, v.sessionID as any))
        assert.ok(hostedSession.asked() > cached, "a successful import drops cached owns")
    })

    it("own import gets no lifecycle callback", async () => {
        const v = await managedSession()
        const { fake, lifecycle } = await hosted(v)
        ok(await run(v, fake, await extract(v), true))
        assert.deepEqual(lifecycle, [])
    })

    it("item 5: carries v1's validated binding and epoch; a foreign binding does not travel", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        assert.ok(packet.state?.readingBinding)
        ok(await run(v, fake, packet, true))
        const state = decodeIcmV2State((await fake.domain.view(v.sessionID as any, { presented: false })).state)
        assert.equal(state.readingBinding?.epoch, packet.state!.readingBinding!.epoch)
        assert.equal(state.readingBinding?.binding.reading.messageId, "msg_m3d_11")
        assert.equal(state.readingBinding?.binding.reading.stepFinishPartId, "msg_m3d_11#step-finish")
        assert.equal(state.accumulationAnchor, packet.state!.accumulationAnchor)

        const foreign = structuredClone(packet) as V1ImportPacket
        ;(foreign.state!.readingBinding!.binding as any).sessionId = "ses_some_other_session"
        const other = await managedSession()
        const otherHost = await hosted(other)
        const otherPacket = await extract(other)
        otherPacket.state!.readingBinding = foreign.state!.readingBinding
        const report = ok(await run(other, otherHost.fake, otherPacket, true))
        assert.equal(report.summary.readingBinding, false)
        assert.ok(report.residuals.some((r) => r.code === "reading-binding-not-carried" && r.kind === "loss"))
        const otherState = decodeIcmV2State((await otherHost.fake.domain.view(other.sessionID as any, { presented: false })).state)
        assert.equal(otherState.readingBinding, null)
        assert.equal(otherState.accumulationAnchor, null, "no anchor without its binding")
    })

    it("item 5: a binding whose epoch this build cannot reproduce does not travel, even when its reading matches", async () => {
        // Catches: apply persisting a packet binding on reading identity alone, without v1's restore
        // validation of the epoch against this build's counter (R-92).
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        const binding = packet.state!.readingBinding!
        packet.state!.readingBinding = { ...binding, epoch: `${binding.epoch}-tampered` }
        const report = ok(await run(v, fake, packet, true))
        assert.equal(report.summary.readingBinding, false)
        assert.ok(report.residuals.some((r) => r.code === "reading-binding-not-carried" && r.kind === "loss"))
        assert.equal(decodeIcmV2State((await fake.domain.view(v.sessionID as any, { presented: false })).state).readingBinding, null)
    })
    it("R-88 subsumes v1's inherited-reading cutoff: no imported reading is credited", async () => {
        const v = await managedSession({ parentID: "ses_m3d_parent" })
        const { fake, rows } = await hosted(v)
        ok(await run(v, fake, await extract(v), true))
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        const readings = await fake.domain.readings(v.sessionID as any, {})
        assert.ok(readings.length > 0, "imported assistant rows carry readings")
        for (const reading of readings)
            assert.equal(enrollmentReading(view, reading), undefined, `imported reading ${reading.assistantMessageID} is not credited`)
        assert.ok(rows.length)
    })

    it("F6 subsumed by R-88: an imported child's under-counting inherited reading is not its first figure", async () => {
        // v1's reduced-carry fork shape: the child's only reading is its parent's (4,030 tokens)
        // while its history holds a ~40K-token body. v1 guarded this with inheritedReadingCutoff.
        const body = "inherited body content ".repeat(8_000)
        const v = await v1Session({ registry, body, lastInput: 4_030 })
        v.session.parentID = "ses_m3d_parent"
        const packet = await extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: null, icmVersion: "test" })
        const { fake } = await hosted(v)
        ok(await run(v, fake, packet, true))
        const sid = v.sessionID as any
        const view = await fake.domain.view(sid, { presented: false })
        const state = decodeIcmV2State(view.state)
        const slot = createIcmV2SessionState() as RecordsSession
        slot.ownerState = state
        slot.policy = restorePolicyHistory(state, sid)
        slot.policy.agentName = "build"
        const config = deepCloneConfig(defaultConfig)
        config.compactionAuto = false
        const accounting = createIcmV2Accounting({ context: fake.domain as any, getSlot: () => slot, config, logger })
        const inherited = (await fake.domain.readings(sid, {})).find((reading) => reading.assistantMessageID === "msg_m3d_11")!
        assert.equal(inherited.tokens.input, 4_030)
        const f = { ...facts(view.revision, sid), reading: inherited,
            capacity: { ...facts().capacity, auto: false, input: 200_000, context: 200_000, ceiling: 180_000 } }
        await accounting.preRender(f)
        const a = canonical("assistant", "msg_m3d_02", [{ type: "tool-call", id: "bodym3d01", name: "read", input: { path: "bodym3d01" } }])
        const b = canonical("tool", undefined, [{ type: "tool-result", id: "bodym3d01", name: "read", result: { type: "text", value: body } }])
        const r = canonical("assistant", "msg_m3d_11", [{ type: "text", text: "done" }])
        const sources = new Map([[a, { row: "msg_m3d_02", item: 1 }], [b, { row: "msg_m3d_02", item: 1 }], [r, { row: "msg_m3d_11" }]]) as any
        const result = await accounting.project({ ...f, assistantMessageID: "msg_m3d_next" as any, attempt: 0,
            request: request([a, b, r]), sources })
        const frame = accounting.getFrame(sid)!
        assert.equal(frame.reading, undefined, "the inherited reading is not credited")
        assert.equal(frame.view.anchorIndex, -1, "the first projection counts the full view")
        assert.ok(result.figure > 30_000, `full-view figure ${result.figure}, not the inherited 4,030`)
    })

    it("item 7: stored D travels as exact direct runs; never inferred from O", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        ok(await run(v, fake, packet, true))
        const view = await fake.domain.view(v.sessionID as any, { presented: false, bodies: true })
        const carriers = view.records.filter((entry) => entry.kind === "carrier")
        assert.equal(carriers.length, 1)
        const meta = CarrierMeta.parse(carriers[0].meta)
        assert.equal(meta.kind, "exact-compress")
        const exact = (packet.graph as any).records.find((r: any) => r.kind === "exact-compress")
        const seqOf = new Map(view.rows.map((row) => [row.id, row.seq]))
        const direct = new Set(meta.kind === "exact-compress" ? meta.direct.flatMap(([lo, hi]) =>
            view.rows.filter((row) => row.seq >= lo && row.seq <= hi).map((row) => row.id)) : [])
        assert.deepEqual([...direct].sort(), [...exact.removableMessageIds].sort(), "D is v1's stored removableMessageIds")
        assert.ok(exact.removableMessageIds.every((id: string) => seqOf.has(id as any)))
        // Readback through ICM's own decoder certifies the same D.
        const bodies = await fake.domain.bodies(v.sessionID as any, undefined, { presented: false })
        const state = decodeIcmV2State(view.state)
        const mapped = mapRows(v.sessionID, bodies as any, view.rows, state.importedCompanions)
        const history = readRecordHistory(view as any, mapped, state.blockLabelHighWater)
        const read = history.graph.records.find((r: any) => r.kind === "exact-compress") as any
        assert.deepEqual(read.removableMessageIds, exact.removableMessageIds)
        for (const entry of view.records) RecordMeta.parse(entry.meta)
    })

    it("labels: v1's restart numbering is frozen on the imported rows", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        ok(await run(v, fake, packet, true))
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        for (const label of packet.labels) {
            const row = view.rows.find((item) => item.id === label.messageID)
            assert.equal(row?.ordinal, label.ordinal, `ordinal of ${label.messageID}`)
        }
    })

    it("item 7 / R-81: a compressed summary checkpoint stays in D while Core keeps its row shown", async () => {
        const v = await v1Session({ registry, compacted: true })
        assert.ok(await v.compress("msg_m3c_01", "msg_m3d_03"))
        await v.execute(2)
        const packet = await extract(v)
        const exact = (packet.graph as any).records[0]
        assert.ok(exact.removableMessageIds.includes("msg_m3c_01"), "v1's D holds its summary message")
        const { fake } = await hosted(v)
        const report = ok(await run(v, fake, packet, true))
        // R-68 (review M3D-03): the one checkpoint row is addressed by the SUMMARY's v1 number.
        assert.ok(report.residuals.some((r) => r.code === "compaction-marker-number-unused"))
        assert.ok(!report.residuals.some((r) => r.code === "labels-without-row"))
        const view = await fake.domain.view(v.sessionID as any, { presented: false, bodies: true })
        const compaction = view.rows.find((row) => row.id === "msg_m3c_00")!
        assert.equal(compaction.type, "compaction")
        const summaryNumber = packet.labels.find((l) => l.messageID === "msg_m3c_01")!.ordinal
        const markerNumber = packet.labels.find((l) => l.messageID === "msg_m3c_00")!.ordinal
        assert.notEqual(summaryNumber, markerNumber)
        assert.equal(compaction.ordinal, summaryNumber, "the checkpoint keeps the summary's v1 number")
        assert.ok(!view.rows.some((row) => row.ordinal === markerNumber), "the marker's number stays unused")
        const meta = CarrierMeta.parse(view.records.find((entry) => entry.kind === "carrier")!.meta)
        assert.ok(meta.kind === "exact-compress" && meta.direct.some(([lo, hi]) => lo <= compaction.seq && compaction.seq <= hi),
            "D keeps the summary checkpoint row (R-81)")
        const omits = view.records.filter((entry) => entry.kind === "omit")
        assert.ok(omits.every((entry) => !entry.targets.includes("msg_m3c_00" as any)), "Core's omission never covers its kept row")
        assert.ok(view.records.some((entry) => entry.kind === "replace" && entry.targets.includes("msg_m3c_00" as any)),
            "the summary is hidden by its linked text replacement")
        const bodies = await fake.domain.bodies(v.sessionID as any, undefined, { presented: false })
        const state = decodeIcmV2State(view.state)
        assert.equal(state.compactionProcessedSeq, compaction.seq)
        const mapped = mapRows(v.sessionID, bodies as any, view.rows, state.importedCompanions)
        const read = readRecordHistory(view as any, mapped, state.blockLabelHighWater).graph.records[0] as any
        assert.deepEqual(read.removableMessageIds, ["msg_m3c_00", "msg_m3d_01", "msg_m3d_02", "msg_m3d_03"])
    })

    it("a consuming compress imports as one lineage: its carrier supersedes the consumed block", async () => {
        const v = await v1Session({ registry })
        assert.ok(await v.compress())
        await v.execute(2)
        assert.ok(await v.compressOver("b1"))
        await v.execute(3)
        const { fake } = await hosted(v)
        const report = ok(await run(v, fake, await extract(v), true))
        assert.equal(report.summary.blocks, 2)
        const view = await fake.domain.view(v.sessionID as any, { presented: false, bodies: true })
        const carriers = view.records.filter((entry) => entry.kind === "carrier")
        const second = carriers.find((entry) => CarrierMeta.parse(entry.meta).blockId === 2)!
        const first = carriers.find((entry) => CarrierMeta.parse(entry.meta).blockId === 1)!
        assert.deepEqual(second.supersedes, [first.id])
        assert.equal(first.masked, true)
        assert.equal(decodeIcmV2State(view.state).blockLabelHighWater, 2)
        // Each block's records are authored by their own historical application.
        assert.equal(first.authorMessageID, "msg_m3d_08")
        assert.equal(second.authorMessageID, "msg_m3d_11")
    })

    it("a v1 user message with generated text: its companion row folds back and keeps no label", async () => {
        const v = await v1Session({ registry, companion: true })
        assert.ok(await v.compress())
        await v.execute(2)
        const { fake, rows } = await hosted(v)
        const companion = rows.find((row) => row.message.id === "msg_m3d_04_1")
        assert.ok(companion, "the host importer split the generated text into a companion row")
        const report = ok(await run(v, fake, await extract(v), true))
        assert.equal(report.summary.companions, 1)
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        assert.deepEqual(decodeIcmV2State(view.state).importedCompanions, [companion!.seq])
        assert.equal(view.rows.find((row) => row.id === "msg_m3d_04_1")?.ordinal, undefined)
        assert.equal(view.rows.find((row) => row.id === "msg_m3d_04")?.ordinal, 4)
    })

    it("refuses a packet for another session and a packet v1 itself refused", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        const packet = await extract(v)
        const mismatch = await run(v, fake, { ...packet, sessionID: "ses_elsewhere" }, false)
        assert.equal((mismatch as any).code, "session-mismatch")
        const refused = await run(v, fake, { ...packet, refusal: { code: "sidecar-refused", detail: "v1 refused" } }, false)
        assert.equal((refused as any).code, "sidecar-refused")
        assert.equal((await fake.domain.view(v.sessionID as any, { presented: false })).commits.length, 0)
    })
})

describe("M3d review fixes (Associate-GPT review 2026-11-08T20-10)", () => {
    const readBack = async (fake: ReturnType<typeof createFake>, sessionID: string) => {
        const view = await fake.domain.view(sessionID as any, { presented: false, bodies: true })
        const state = decodeIcmV2State(view.state)
        const bodies = await fake.domain.bodies(sessionID as any, undefined, { presented: false })
        const mapped = mapRows(sessionID, bodies as any, view.rows, state.importedCompanions)
        return { view, state, history: readRecordHistory(view as any, mapped, state.blockLabelHighWater) }
    }
    /** Rewrite the session's v7 sidecar from its (edited) kernel state with the real v1 writer. */
    const rewrite = async (v: Built) => {
        assert.ok(await writeV7Sidecar(v.sessionID, snapshotPersistedSessionState(v.state), v.logger, v.raw))
    }

    it("M3D-01: two executes in one imported row keep their own calls, and the import cold-restores", async () => {
        // Catches: import records without their execute call read back as ONE request-tail boundary,
        // which v1's validator refuses ("duplicate same-commit output ownership").
        const v = await v1Session({ registry, sameRow: true })
        assert.ok(await v.compressPreserving(["keepm3d01"]))
        assert.ok(await v.execute())
        assert.ok(await v.compressSecond({ start: "b1", end: "msg_m3d_03", summary: "M3D REWRITTEN SUMMARY", replace: ["b1"] }))
        assert.ok(await v.executeSecond())
        const packet = await extract(v)
        assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
        const commits = (packet.graph as any).records.filter((r: any) => r.kind === "exact-compress").map((r: any) => r.commit)
        assert.deepEqual(commits.map((c: any) => [c.kind, c.messageId, c.callId]),
            [["tool-call", "msg_m3d_08", "exe2m3d01"], ["tool-call", "msg_m3d_08", "exe4m3d01"]], "v1 holds two distinct applications")
        const { fake } = await hosted(v)
        ok(await run(v, fake, packet, true))
        const { view, history } = await readBack(fake, v.sessionID)
        assert.deepEqual(view.records.filter((e) => e.kind === "carrier").map((e) => (e.meta as any).executor).sort(), ["exe2m3d01", "exe4m3d01"])
        const read = history.graph.records.filter((r: any) => r.kind === "exact-compress").map((r: any) => r.commit)
        assert.deepEqual(read.map((c: any) => [c.kind, c.messageId, c.callId]).sort(),
            [["tool-call", "msg_m3d_08", "exe2m3d01"], ["tool-call", "msg_m3d_08", "exe4m3d01"]], "readback keeps both calls")
        // The owner's cold restore certifies the imported history (population read + v1's validator).
        const h = await createA3Fixture({ sessionID: v.sessionID as any, snapshot: fake.drive.snapshot() as any })
        try {
            await h.prepare("msg_m3d_cold")
            assert.ok(h.state(), "management is available after import")
            assert.deepEqual(h.logs.filter((log) => /record read refused/.test(log.message)).map((log) => log.data), [])
        } finally { await h.close() }
    })

    it("M3D-01 control: executes in distinct rows read back as their own tool-call boundaries", async () => {
        const v = await managedSession()
        const { fake } = await hosted(v)
        ok(await run(v, fake, await extract(v), true))
        const { history } = await readBack(fake, v.sessionID)
        const read = history.graph.records.find((r: any) => r.kind === "exact-compress") as any
        assert.deepEqual([read.commit.kind, read.commit.messageId, read.commit.callId], ["tool-call", "msg_m3d_08", "exe2m3d01"])
    })

    it("M3D-02: a legacy floor that hides the compaction summary is a numbered loss, never a clean conversion", async () => {
        // Catches: a floor member Core keeps shown silently vanishing from the converted history.
        const v = await v1Session({ registry, compacted: true })
        v.state.outputAuthority.legacyCompressedMessageIds = ["msg_m3c_01"]
        await rewrite(v)
        const packet = await extract(v)
        assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
        assert.deepEqual((packet.graph as any).legacyCompressedMessageIds, ["msg_m3c_01"], "v1 accepts and keeps the floor member")
        const { fake } = await hosted(v)
        const dry = ok(await run(v, fake, packet, false))
        assert.deepEqual(dry.residuals.filter((r) => r.kind === "loss").map((r) => [r.code, r.count]), [["floor-summary-shown", 1]])
    })

    it("M3D-04: a saved binding whose stamp no longer matches its v1 reading is not restamped into a match", async () => {
        for (const [what, edit] of [
            ["creation time", (r: any) => ({ ...r, timeCreated: r.timeCreated - 1 })],
            ["step-finish part", (r: any) => ({ ...r, stepFinishPartId: "prt_m3d_11_98" })],
            ["message", (r: any) => ({ ...r, messageId: "msg_m3d_08" })],
        ] as const) {
            const v = await managedSession()
            const saved = v.state.acceptedReadingBinding!
            v.state.acceptedReadingBinding = { ...saved, reading: edit(saved.reading) } as any
            await rewrite(v)
            const packet = await extract(v)
            assert.equal(packet.state?.readingBinding, null, `${what}: an uncorroborated binding does not travel`)
            assert.ok(packet.residuals.some((r) => r.code === "reading-binding-not-carried" && r.kind === "loss"), what)
            const { fake } = await hosted(v)
            const report = ok(await run(v, fake, packet, true))
            assert.equal(report.summary.readingBinding, false, what)
            const state = decodeIcmV2State((await fake.domain.view(v.sessionID as any, { presented: false })).state)
            assert.equal(state.readingBinding, null, what)
            assert.equal(state.accumulationAnchor, null, `${what}: no anchor without its binding`)
        }
        // Control: the untouched binding is corroborated in v1 and travels.
        const v = await managedSession()
        const packet = await extract(v)
        assert.ok(packet.state?.readingBinding)
        assert.ok(!packet.residuals.some((r) => r.code === "reading-binding-not-carried"))
    })

    it("M3D-05: import provenance without a retained import commit refuses (prefix fork, suffix revert)", async () => {
        // Catches: a session already imported, whose import commit an undo or fork removed, imported again.
        const v = await managedSession()
        const { fake, rows } = await hosted(v)
        const packet = await extract(v)
        ok(await run(v, fake, packet, true))
        const anchor = rows.at(-1)!.seq
        const childID = "ses_m3d_forkchild"
        const child = createFake([], { sessionID: childID as any,
            snapshot: fake.drive.fork({ sessionID: childID as any, eventID: "evt_m3dfork", through: anchor - 1 }).snapshot } as any)
        await child.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
        const childView = await child.domain.view(childID as any, { presented: false })
        assert.equal(childView.commits.length, 0, "the fork predates the import commit")
        assert.ok(decodeIcmV2State(childView.state).importProvenance)
        const forked = await importV1Session({ core: child.domain as any, sessionID: childID as any, packet: { ...packet, sessionID: childID },
            config: deepCloneConfig(defaultConfig), facts: { agent: "build", parentID: undefined }, registry, apply: true })
        assert.equal(forked.status, "refused")
        assert.equal((forked as any).code, "provenance-without-import")
        assert.match((forked as any).detail, /undo past the import or a fork taken before it/)
        assert.match((forked as any).detail, /fresh session/)
        assert.equal((await child.domain.view(childID as any, { presented: false })).revision, childView.revision, "nothing committed")

        await fake.drive.revert(anchor)
        const reverted = await fake.domain.view(v.sessionID as any, { presented: false })
        assert.ok(!reverted.commits.some((commit) => commit.authorKind === "import"), "the revert removed the import commit")
        const again = await run(v, fake, packet, true)
        assert.equal((again as any).code, "provenance-without-import")
        assert.equal((await fake.domain.view(v.sessionID as any, { presented: false })).revision, reverted.revision, "nothing committed")

        // T-IMPORT: both refused sessions stay healthy; ICM's ordinary owner cold-restores and manages them.
        for (const [sid, snapshot] of [[childID, child.drive.snapshot()], [v.sessionID, fake.drive.snapshot()]] as const) {
            const h = await createA3Fixture({ sessionID: sid as any, snapshot: snapshot as any })
            try {
                await h.prepare("msg_m3d_after_refusal")
                assert.ok(h.state(), `${sid}: management continues after the refusal`)
                assert.deepEqual(h.logs.filter((log) => /record read refused/.test(log.message)).map((log) => log.data), [])
            } finally { await h.close() }
        }
    })

    it("M3D-06: provenance keeps the version the sidecar was written in; an older one is labelled best-effort", async () => {
        const v = await managedSession()
        const packet = await extract(v)
        assert.equal(packet.source.sidecarVersion, 7)
        assert.ok(!packet.residuals.some((r) => r.code === "best-effort-older-sidecar"))
        const { fake } = await hosted(v)
        const command = createIcmImportCommand({ core: fake.domain as any, config: deepCloneConfig(defaultConfig), logger,
            session: async () => ({ agent: "build", parentID: undefined }), registry: async () => registry,
            applied: () => {}, readPacket: async () => ({ ...packet, residuals: [...packet.residuals,
                { code: "best-effort-older-sidecar", kind: "by-design" as const, count: 1, detail: "BEST EFFORT: v3" }] }) })
        const text = await command(v.sessionID, [])
        assert.match(text, /^v1 import DRY RUN[\s\S]*\nBEST EFFORT: v3/, "the qualification is shown with the result, not in the by-design list")
        assert.doesNotMatch(text, /- best-effort-older-sidecar/)
    })
})
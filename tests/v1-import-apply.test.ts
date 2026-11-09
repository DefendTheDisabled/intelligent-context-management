// Author: Partner-Opus 2026-11-08T22:20-06:00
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
import { v1Session } from "./v1-import-session"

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
    const [projected] = projectV1([{ name: v.sessionID, session: v.session, rows: v.rows() }])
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
        const view = await fake.domain.view(v.sessionID as any, { presented: false })
        const result = await fake.domain.commit(v.sessionID as any, { base: view.revision, author: { kind: "operator" }, records: [],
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
        assert.equal(state.readingBinding?.binding.reading.messageId, "msg_m3d_08")
        assert.equal(state.readingBinding?.binding.reading.stepFinishPartId, "msg_m3d_08#step-finish")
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
        assert.ok(exact.removableMessageIds.every((id: string) => seqOf.has(id)))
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

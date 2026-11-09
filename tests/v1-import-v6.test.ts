// Author: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00
// Historical v6 exact records in the v1 converter (S14-S16 fixtures, real v6 tools at a69608d2,
// upgraded and re-saved by each window pin). The window suite owns presentation equality; this
// file owns the refusals that remain and the conversion's own invariants.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session } from "../lib/host/v2/import"
import { createV1ImportCounterRegistry, currentFormOfV6Record, extractV1Session } from "../lib/v1-import/extract"
import { v1FilterCompacted, v1RawFromRows } from "../lib/v1-import/raw"
import { buildRawMessageIndex } from "../lib/messages/active-representation"
import { computeHistoricalV6RecordIntegrity } from "../lib/state/output-authority-historical-v6"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints"
import * as lifetime from "./v1-import-lifetime-helpers"
import { releaseClock } from "./fixtures/v1-import/generate-v1"
import { releasePinnedV1At } from "./instruments/icm3-pinned-v1-at"

after(() => {
    releaseClock()
    releasePinnedV1At()
})

const ROOT = join(import.meta.dirname, "fixtures", "v1-import")
const registry = await createV1ImportCounterRegistry()
const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, "v1", name), "utf8"))
const projection = (name: string) =>
    JSON.parse(readFileSync(join(ROOT, "v2-2e71d6f8", name.replace(/\.json$/, ".v2.json")), "utf8"))
const rawOf = (v1: any) => buildRawMessageIndex(v1FilterCompacted(v1RawFromRows(v1.rows)))
const extract = (v1: any, sidecar: string) =>
    extractV1Session({
        sessionID: v1.session.id,
        rows: v1.rows,
        sidecar: { bytes: Buffer.from(sidecar, "utf8"), path: "fixture:v6" },
        icmVersion: "v6-test",
    }, { registry })
async function importPacket(name: string, packet: unknown) {
    const v1 = fixture(name), v2 = projection(name)
    const rows = v2.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID: v1.session.id } as any)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const report = await importV1Session({
        core: fake.domain as any, sessionID: v1.session.id, packet, config: deepCloneConfig(defaultConfig),
        facts: { agent: v2.importer.session.agent ?? undefined, parentID: undefined }, registry, apply: false,
    })
    return { report, fake, v1 }
}
const NAME = "v6-records.92e6c4f4.json"
const wrappers = (sidecar: string) => JSON.parse(sidecar).graph.records.filter((r: any) => r.kind === "recorded-v6-exact-compress")

describe("v1 converter: historical v6 exact records", () => {
    it("converts each v6 record to the current exact form with v1's own topology and D", () => {
        const v1 = fixture(NAME)
        const raw = rawOf(v1)
        for (const wrapper of wrappers(v1.sidecar)) {
            const result = currentFormOfV6Record(wrapper, raw)
            assert.ok("record" in result, "refusal" in result ? result.refusal.detail : "")
            const { record } = result
            const own = wrapper.record
            for (const field of ["selectedSourceMessageIds", "removableMessageIds", "omittedMessageIds", "retainedMessageIds",
                "marginallyNewlyOmittedMessageIds", "createdBlockId", "anchorMessageId", "storedSummary", "consumedBlocks",
                "commit", "authoredKey"] as const)
                assert.deepEqual((record as any)[field], own[field], `b${own.createdBlockId} ${field} is v1's own`)
            assert.equal(record.kind, "exact-compress")
            assert.deepEqual(record.outputEffects, [])
            assert.equal(Object.hasOwn(record, "inducedOutputIds"), false)
            assert.equal(record.recordIntegrityFingerprint, computeCandidateRecordIntegrity(record), "sealed in the current form")
        }
    })

    it("refuses a v6 record whose frozen digest does not verify (the converter's own check)", () => {
        const v1 = fixture(NAME)
        const [wrapper] = wrappers(v1.sidecar)
        wrapper.record.storedSummary += " (altered)"
        const result = currentFormOfV6Record(wrapper, rawOf(v1))
        assert.ok("refusal" in result)
        assert.equal(result.refusal.code, "historical-v6-record")
        assert.match(result.refusal.detail, /frozen v6 grammar and digest \(Historical v6 compression record: integrity mismatch\)/)
    })

    it("refuses a v6 record whose current form v1's exact-record validator rejects", () => {
        const v1 = fixture(NAME)
        const [wrapper] = wrappers(v1.sidecar)
        // Grammar-valid and resealed, but its authored preserve names a parent the record does not retain.
        wrapper.record.preserveEvidence = [{ callId: "toolu_000202s14v1fx", parentMessageId: "msg_v1fx_s14_0002", reason: "authored-preserve" }]
        wrapper.record.recordIntegrityFingerprint = computeHistoricalV6RecordIntegrity(wrapper.record)
        const result = currentFormOfV6Record(wrapper, rawOf(v1))
        assert.ok("refusal" in result)
        assert.equal(result.refusal.code, "historical-v6-record")
        assert.match(result.refusal.detail, /^historical v6 block b1 does not validate in the current exact form: .*not retained/)
    })

    it("a corrupted v6 record in the sidecar refuses the session, with v1's own loader reason, never labels-only", async () => {
        const v1 = fixture(NAME)
        const file = JSON.parse(v1.sidecar)
        file.graph.records[1].record.storedSummary += " (altered)"
        const packet = await extract(v1, JSON.stringify(file, null, 2))
        assert.ok(packet.refusal, "refused")
        assert.equal(packet.refusal!.code, "sidecar-refused")
        assert.match(packet.refusal!.detail, /^v1's loader refuses this sidecar: /)
        assert.equal(packet.graph, null)
        const { report } = await importPacket(NAME, packet)
        assert.equal(report.status, "refused")
        assert.equal(report.status === "refused" && report.code, "sidecar-refused")
    })

    it("an unaltered sidecar extracts cleanly and reports the conversion", async () => {
        const v1 = fixture(NAME)
        const packet = await extract(v1, v1.sidecar)
        assert.equal(packet.refusal, null)
        assert.deepEqual((packet.graph as any).records.map((r: any) => r.kind), ["exact-compress", "exact-compress", "exact-compress"])
        assert.equal(packet.residuals.find((r) => r.code === "historical-v6-converted")?.count, 3)
        assert.equal(packet.residuals.some((r) => r.kind === "loss"), false)
    })

    // Lifetimes: a converted v6 record keeps its own author group, so a revert removes exactly
    // what v1 stops presenting after the same revert (the pin's restore over the truncated history).
    for (const pin of ["d2d3d133", "54e39f49", "92e6c4f4"] as const)
        it(`v6-records.${pin}: a revert between the two v6 applications presents what v1 presents after it`, async () => {
            const { source, rows } = lifetime.fixture(`v6-records.${pin}`)
            const r = await lifetime.importSource(source, rows)
            lifetime.accepted(r.report)
            const id = (n: string) => `msg_v1fx_s14_${n}`
            const authors = r.batch.groups.map((group: any) => group.author.messageID)
            assert.ok(authors.includes(id("0008")) && authors.includes(id("0014")), "each v6 application is its own group, authored by its execute")
            assert.deepEqual(await lifetime.presented(r.fake, r.sessionID), await lifetime.v1Presents(source), "unreverted import presents v1")
            await r.fake.drive.revert(await lifetime.seqOf(r.fake, r.sessionID, id("0013")))
            const v1 = await lifetime.v1Presents(source, await lifetime.survivingV1Ids(r.fake, r.sessionID, r.packet), lifetime.aliasOf(r.packet))
            assert.deepEqual(await lifetime.presented(r.fake, r.sessionID), v1)
            assert.deepEqual(v1.active, [1], "v1 presents b1 again once b2 is undone")
            assert.notDeepEqual(v1, await lifetime.v1Presents(source))
        })

    for (const [revertAt, active] of [["0019", [2, 3]], ["0013", [1]]] as const)
        it(`v6-mixed.92e6c4f4: a revert from ${revertAt} presents what v1 presents after it (blocks ${active.join(", ")})`, async () => {
            const { source, rows } = lifetime.fixture("v6-mixed.92e6c4f4")
            const r = await lifetime.importSource(source, rows)
            lifetime.accepted(r.report)
            assert.deepEqual(await lifetime.presented(r.fake, r.sessionID), await lifetime.v1Presents(source), "unreverted import presents v1")
            await r.fake.drive.revert(await lifetime.seqOf(r.fake, r.sessionID, `msg_v1fx_s15_${revertAt}`))
            const v1 = await lifetime.v1Presents(source, await lifetime.survivingV1Ids(r.fake, r.sessionID, r.packet), lifetime.aliasOf(r.packet))
            assert.deepEqual(await lifetime.presented(r.fake, r.sessionID), v1)
            assert.deepEqual(v1.active, [...active])
        })

    it("the importer refuses a packet that still carries a frozen v6 record", async () => {
        const v1 = fixture(NAME)
        const packet: any = await extract(v1, v1.sidecar)
        packet.graph.records[0] = wrappers(v1.sidecar)[0]
        const { report, fake } = await importPacket(NAME, packet)
        assert.equal(report.status, "refused")
        assert.equal(report.status === "refused" && report.code, "historical-v6-record")
        assert.match(report.status === "refused" ? report.detail : "", /extract the session again with this build/)
        assert.equal((await fake.domain.view(v1.session.id, { presented: false })).commits.length, 0, "nothing is committed")
    })
})

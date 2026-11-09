// Author: Partner-Opus 2026-11-08T19:36-06:00
// Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00 - D compared with the fixture sidecar's own records; S14-S16 v6 conversion checks
// M3d (CP-ctx-074 §2.15, T-IMPORT): the supported version window. Every FX1 fixture (v1 rows and a
// sidecar written by its pin's own v1 writer: d2d3d133, 54e39f49, 92e6c4f4, plus the v3 file) is
// projected by the REAL host importer (FX2, committed v2 files), extracted, dry-run and applied
// through C0's import fake, and the result compared with the pin's own oracle.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session, type IcmImportReport } from "../lib/host/v2/import"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { CarrierMeta, RecordMeta } from "../lib/host/v2/records/meta"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { scopeHandoverBodies, scopeToHandover } from "../lib/host/v2/handover"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"

const ROOT = join(import.meta.dirname, "fixtures", "v1-import")
const registry = await createV1ImportCounterRegistry()
const fixtures = readdirSync(join(ROOT, "v1")).filter((name) => name.endsWith(".json"))
// M3e: every fixture is projected by both importer pins: a801 (its base) and CP-ocp-106 as landed on acf-main-v2 2e71d6f8 (re-pinned from its task-branch commit 9094ae18; identical projections),
// which writes v1 receipts as user-only notes.
const HOSTS = [{ dir: "v2", label: "a801" }, { dir: "v2-2e71d6f8", label: "CP-106" }] as const
const load = (name: string, dir: string) => {
    const v1 = JSON.parse(readFileSync(join(ROOT, "v1", name), "utf8"))
    const v2 = JSON.parse(readFileSync(join(ROOT, dir, name.replace(/\.json$/, ".v2.json")), "utf8"))
    return { v1, v2 }
}
async function convert(name: string, apply: boolean, dir: string) {
    const { v1, v2 } = load(name, dir)
    const sessionID = v1.session.id
    const packet = await extractV1Session({
        sessionID,
        rows: v1.rows,
        sidecar: v1.sidecar === null ? null : { bytes: Buffer.from(v1.sidecar, "utf8"), path: `fixture:${name}` },
        icmVersion: "window-test",
    })
    const rows = v2.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID, ...(v1.session.parentID ? { parentID: v1.session.parentID } : {}) } as any)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const report = await importV1Session({
        core: fake.domain as any, sessionID, packet, config: deepCloneConfig(defaultConfig),
        facts: { agent: v2.importer.session.agent ?? undefined, parentID: v1.session.parentID ?? undefined },
        registry, apply,
    })
    return { v1, v2, packet, fake, report, sessionID }
}
const accepted = (report: IcmImportReport) => {
    assert.notEqual(report.status, "refused", report.status === "refused" ? `${report.code}: ${report.detail}` : "")
    return report as Extract<IcmImportReport, { status: "dry-run" | "applied" }>
}

for (const { dir, label: host } of HOSTS) describe(`M3d supported window: FX1 fixtures through the real host importer (${host})`, () => {
    for (const name of fixtures)
        it(`${name}: dry run is clean, and the applied import presents what v1 presented`, async () => {
            const dry = await convert(name, false, dir)
            const report = accepted(dry.report)
            assert.deepEqual(report.residuals.filter((item) => item.kind === "loss"), [], `${name} has no residual loss`)
            assert.equal((await dry.fake.domain.view(dry.sessionID, { presented: false })).commits.length, 0)

            const { v1, packet, fake, sessionID, report: applied } = await convert(name, true, dir)
            assert.equal(accepted(applied).status, "applied")
            const view = await fake.domain.view(sessionID, { presented: false, bodies: true })
            assert.equal(view.owner, "icm")
            const state = decodeIcmV2State(view.state)
            assert.deepEqual(state.importProvenance, { icmVersion: "window-test", sidecarVersion: packet.source.sidecarVersion ?? 0 })
            // Provenance is the version the file was written in (review M3D-06), and older is best-effort.
            const written = v1.sidecar === null ? null : JSON.parse(v1.sidecar).persistedVersion
            assert.equal(packet.source.sidecarVersion, written, `${name}: the sidecar's own version`)
            assert.equal(packet.residuals.some((r) => r.code === "best-effort-older-sidecar"), written !== null && written < 7,
                `${name}: best-effort exactly when older than the v7 window`)
            if (name.startsWith("legacy-v3-raw")) assert.equal(written, 3)
            for (const entry of view.records) (entry.kind === "carrier" ? CarrierMeta : RecordMeta).parse(entry.meta)

            // Labels: v1's own restart numbering (the pin's assignMessageRefs), on every tagged row.
            const ordinal = new Map(view.rows.map((row) => [row.id as string, row.ordinal]))
            for (const label of packet.labels) {
                if (!ordinal.has(label.messageID)) continue
                // R-68: the compaction pair's one row is addressed by the summary's v1 number.
                const pair = packet.compaction
                const source = pair && label.messageID === pair.userMessageID ? pair.summaryMessageID : label.messageID
                assert.equal(`msg${String(ordinal.get(label.messageID)).padStart(4, "0")}`, v1.oracle.refs[source],
                    `${name}: ${label.messageID} keeps v1's number`)
            }

            // What v1 omitted is what the imported records omit (a summary row is hidden by its linked
            // text replacement; a folded companion row omits with its user message).
            const companion = new Map<string, string>()
            for (const seq of state.importedCompanions) {
                const row = view.rows.find((item) => item.seq === seq)!, parent = view.rows.find((item) => item.seq === seq - 1)!
                companion.set(row.id, parent.id)
            }
            const alias = new Map(packet.compaction ? [[packet.compaction.summaryMessageID, packet.compaction.userMessageID]] : [])
            // Core's raw omit coverage also spans a user-only note (transparent to intervals); a note is never
            // model input, so it is not one of the rows a record omits (M3e).
            const notes = new Set(view.rows.filter((row) => row.userOnly === true).map((row) => row.id as string))
            const omitted = new Set<string>()
            for (const entry of view.records) {
                if (entry.retired || entry.masked) continue
                if (entry.kind === "omit" || (entry.kind === "replace" && entry.record?.kind === "replace" &&
                    entry.record.field === "text" && entry.record.value === "" && view.rows.find((r) => r.id === entry.targets[0])?.type === "compaction"))
                    for (const id of entry.targets) if (!notes.has(id)) omitted.add(companion.get(id) ?? id)
            }
            // Each v1 receipt (an ignored-only user message) is a note at CP-106 and an ordinary row at a801;
            // the packet numbers none of them.
            const receipts = (v1.rows.message as any[]).filter((message) => {
                const parts = (v1.rows.part as any[]).filter((part) => part.message_id === message.id).map((part) => JSON.parse(part.data))
                return JSON.parse(message.data).role === "user" && parts.length > 0 &&
                    parts.every((part) => part.type === "text" && part.ignored === true)
            }).map((message) => message.id as string)
            for (const id of receipts) {
                const row = view.rows.find((item) => item.id === id)
                assert.ok(row, `${name}: receipt ${id} is stored`)
                assert.equal(row!.userOnly === true, host === "CP-106", `${name}: ${id} is a note exactly at CP-106`)
                if (host === "CP-106") assert.equal(row!.ordinal, undefined, `${name}: ${id} takes no number`)
                assert.ok(!packet.labels.some((label) => label.messageID === id), `${name}: the packet numbers no receipt`)
            }
            const expected = new Set((v1.oracle.omittedMessageIds as string[]).map((id) => alias.get(id) ?? id))
            assert.deepEqual([...omitted].sort(), [...expected].sort(), `${name}: omitted rows`)

            // Active blocks: live, unmasked carriers no live hide removes.
            const hidden = new Set(view.records.filter((e) => !e.retired && e.record?.kind === "hideCarrier")
                .map((e) => (e.record as any).carrier))
            const active = view.records.filter((e) => e.kind === "carrier" && !e.retired && !e.masked && !hidden.has(e.id))
                .map((e) => CarrierMeta.parse(e.meta).blockId).sort()
            assert.deepEqual(active, [...v1.oracle.activeBlockIds].sort(), `${name}: active blocks`)

            // ICM's own reader decodes the imported history; managed outputs match v1's active forms.
            // ICM reads its model view: notes leave with their bodies (handover.ts, as readPolicyView does).
            const bodies = await fake.domain.bodies(sessionID, undefined, { presented: false })
            const model = scopeToHandover(view as any, null) as any
            const mapped = mapRows(sessionID, scopeHandoverBodies(view as any, bodies as any, null) as any, model.rows, state.importedCompanions)
            const history = readRecordHistory(model, mapped, state.blockLabelHighWater)
            // The presented form of each managed output, from the stored records Core presents (review
            // M3D-08: compared exactly, for every v1 journal form): a dropItem removes the part, a prune
            // replacement stubs it, any other tool replacement presents a body.
            const forms: Record<string, string> = {}
            for (const entry of view.records) {
                if (entry.retired || entry.masked || !entry.record) continue
                const meta = RecordMeta.safeParse(entry.meta)
                if (!meta.success || meta.data.kind !== "tool") continue
                const record = entry.record as any
                const callId = record.target.callID ?? mapped.shells.get(record.target.messageID)?.callID
                forms[callId] = entry.kind === "dropItem" ? "journal-part-removed" : meta.data.form === "prune" ? "journal-prune" : "journal-body"
            }
            const oracleForms = Object.fromEntries(Object.entries(v1.oracle.activeManagedOutputs ?? {})
                .filter(([, form]) => String(form).startsWith("journal-")))
            for (const [callId, form] of Object.entries(oracleForms))
                assert.equal(forms[callId], form, `${name}: ${callId} keeps its managed form`)
            if (name.startsWith("region.")) {
                assert.equal(Object.keys(history.regions).length, 1, "the callback region travels")
                assert.ok(!report.residuals.some((item) => item.code === "regions-not-placeable"))
            }

            // Item 7 / R-78 (review M3D-08): each exact record's stored D is v1's own removableMessageIds,
            // as direct runs and on readback, never its O. Presentation alone cannot tell them apart.
            // "v1's own" is the fixture sidecar the pin wrote (a historical v6 record's inner record),
            // never the packet the converter produced from it.
            const seqOf = new Map(view.rows.map((row) => [row.id as string, row.seq]))
            const sidecarRecords: any[] = v1.sidecar === null ? [] : (JSON.parse(v1.sidecar).graph?.records ?? [])
            const v1Own = new Map(sidecarRecords
                .map((record) => (record.kind === "recorded-v6-exact-compress" ? record.record : record))
                .filter((record) => record.kind === "exact-compress")
                .map((record) => [record.createdBlockId as number, record]))
            const v1Exact = ((packet.graph as any)?.records ?? []).filter((record: any) => record.kind === "exact-compress")
            assert.ok(!((packet.graph as any)?.records ?? []).some((record: any) => record.kind === "recorded-v6-exact-compress"),
                `${name}: the packet carries no frozen v6 record`)
            for (const record of v1Exact) {
                const own = v1Own.get(record.createdBlockId)
                assert.ok(own, `${name}: b${record.createdBlockId} is one of v1's own exact records`)
                assert.deepEqual(record.removableMessageIds, own.removableMessageIds,
                    `${name}: b${record.createdBlockId} travels with v1's own D`)
                const removable = (own.removableMessageIds as string[]).map((id) => alias.get(id) ?? id)
                const directSeqs = new Set(removable.map((id) => seqOf.get(id)!))
                const runs: [number, number][] = []
                let run: [number, number] | undefined
                for (const row of model.rows as typeof view.rows) {
                    if (!directSeqs.has(row.seq)) { run = undefined; continue }
                    if (run) run[1] = row.seq
                    else runs.push((run = [row.seq, row.seq]))
                }
                const carrier = view.records.find((entry) => entry.kind === "carrier" &&
                    CarrierMeta.parse(entry.meta).blockId === record.createdBlockId)!
                const meta = CarrierMeta.parse(carrier.meta)
                assert.equal(meta.kind, "exact-compress", `${name}: b${record.createdBlockId} stays exact`)
                assert.deepEqual(meta.kind === "exact-compress" ? meta.direct : undefined, runs,
                    `${name}: b${record.createdBlockId} stores v1's D as direct runs`)
                const readBack = history.graph.records.find((item: any) =>
                    item.kind === "exact-compress" && item.createdBlockId === record.createdBlockId) as any
                assert.deepEqual(readBack.removableMessageIds, removable, `${name}: b${record.createdBlockId} reads back v1's D`)
            }
            if (name.startsWith("consumed.")) {
                // The discriminating case: a consuming block whose D is a proper subset of its O.
                const consuming = v1Exact.filter((record: any) =>
                    record.omittedMessageIds.length !== record.removableMessageIds.length)
                assert.ok(consuming.length > 0, `${name}: some block has D != O`)
            }
            // Historical v6 records (S14-S16): every one v1 still presents is converted, none dropped,
            // and one converted v6 block discriminates D from O (b2 replaces b1: D strictly inside O).
            const historical = sidecarRecords.filter((record) => record.kind === "recorded-v6-exact-compress")
            if (name.startsWith("v6-")) {
                assert.equal(historical.length, 3, `${name}: the pin kept three frozen v6 records`)
                for (const wrapper of historical)
                    assert.ok(v1Exact.some((record: any) => record.createdBlockId === wrapper.record.createdBlockId),
                        `${name}: v6 b${wrapper.record.createdBlockId} is converted, not dropped`)
                const discriminating = historical.filter((wrapper) =>
                    wrapper.record.omittedMessageIds.length !== wrapper.record.removableMessageIds.length)
                assert.deepEqual(discriminating.map((wrapper) => wrapper.record.createdBlockId), [2], `${name}: v6 b2 has D != O`)
                assert.equal(report.residuals.find((item) => item.code === "historical-v6-converted")?.count, 3,
                    `${name}: the report counts the converted v6 records`)
            } else assert.equal(historical.length, 0)
            if (name.startsWith("v6-preserve.")) {
                // The frozen b1 retains its held message on configured-protection evidence: the record
                // keeps v1's retained parent, carries no configured-protection entry, and the held
                // message is shown (above: omitted rows equal v1's) with its held output raw.
                const own = v1Own.get(1)!, converted = v1Exact.find((record: any) => record.createdBlockId === 1)
                assert.deepEqual(own.preserveEvidence.map((e: any) => e.reason), ["configured-protection"])
                assert.deepEqual(converted.retainedMessageIds, own.retainedMessageIds, `${name}: b1 keeps v1's retained parent`)
                assert.deepEqual(converted.preserveEvidence, [], `${name}: no configured-protection entry travels`)
                const held = own.preserveEvidence[0]
                assert.ok(!expected.has(held.parentMessageId), `${name}: the held message is shown, as in v1`)
                assert.equal(forms[held.callId], undefined, `${name}: the held output keeps no managed form (raw, as in v1)`)
                assert.equal(report.residuals.find((item) => item.code === "v6-configured-protection-evidence")?.count, 1)
                assert.equal(report.residuals.find((item) => item.code === "v6-induced-outputs")?.count, 1)
                // b3's authored preserve travels as is, and reads back with its retained parent.
                const b3 = v1Exact.find((record: any) => record.createdBlockId === 3)
                assert.deepEqual(b3.preserveEvidence, v1Own.get(3)!.preserveEvidence)
                const readB3 = history.graph.records.find((item: any) => item.kind === "exact-compress" && item.createdBlockId === 3) as any
                assert.deepEqual(readB3.retainedMessageIds, v1Own.get(3)!.retainedMessageIds, `${name}: b3 reads back v1's retained parent`)
            }
        })
})

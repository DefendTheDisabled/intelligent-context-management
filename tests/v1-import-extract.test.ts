// Author: Partner-Opus 2026-11-08T19:08-06:00
// M3d (CP-ctx-074 §2.15): the v1-domain extractor over real v1 management made by the real tools.
import assert from "node:assert/strict"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { describe, it } from "node:test"
import { productionFixture, message, text } from "./cp054-production-fixture"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"
import { parseV1ImportPacket } from "../lib/v1-import/packet"
import { v1FilterCompacted, v1RawFromRows } from "../lib/v1-import/raw"
import { getSessionFilePath } from "../lib/state/persistence"
import { v1RowsFrom, storageOrdered } from "./v1-import-harness"

async function managed(options: { prune?: boolean; compress?: boolean } = { prune: true, compress: true }) {
    const f = productionFixture({ ordinaryCounters: await createV1ImportCounterRegistry() })
    f.raw = storageOrdered(f.raw)
    if (options.prune) {
        assert.ok(await f.body("prune", "bodyBB"))
        await f.execute(true, true)
    }
    if (options.compress) {
        assert.ok(await f.compress())
        await f.execute()
    }
    return f
}
const sidecarOf = (sessionId: string) => {
    const path = getSessionFilePath(sessionId)
    return { bytes: readFileSync(path), path }
}

describe("M3d extractor (v1 domain)", () => {
    it("rebuilds v1's raw transcript from its database rows", async () => {
        const f = await managed({})
        assert.deepEqual(
            v1RawFromRows(v1RowsFrom(f.raw)).map((m) => [m.info.id, m.parts.map((p) => p.id)]),
            f.raw.map((m) => [m.info.id, m.parts.map((p) => p.id)]),
        )
    })

    it("no sidecar: labels only, numbered as a v1 restart numbers them", async () => {
        const f = await managed({})
        const packet = await extractV1Session({ sessionID: f.state.sessionId!, rows: v1RowsFrom(f.raw), sidecar: null, icmVersion: "test" })
        parseV1ImportPacket(packet)
        assert.equal(packet.graph, null)
        assert.equal(packet.state, null)
        assert.deepEqual(packet.labels, f.raw.map((m, ordinal) => ({ messageID: m.info.id, ordinal })))
    })

    it("carries v1's validated graph, binding and history without inferring D from O", async () => {
        const f = await managed()
        const sessionID = f.state.sessionId!
        const before = sidecarOf(sessionID)
        const mtime = statSync(before.path).mtimeMs
        const packet = await extractV1Session({ sessionID, rows: v1RowsFrom(f.raw), sidecar: before, icmVersion: "test" })
        assert.equal(packet.refusal, null)
        assert.equal(packet.source.sidecarVersion, 7)
        const graph = packet.graph as any
        const exact = graph.records.find((r: any) => r.kind === "exact-compress")
        assert.ok(exact, "the exact compress record travels")
        const live = f.state.outputAuthority.records.find((r: any) => r.kind === "exact-compress") as any
        assert.deepEqual(exact.removableMessageIds, live.removableMessageIds, "stored D, not a derivation")
        assert.deepEqual(exact.omittedMessageIds, live.omittedMessageIds)
        assert.ok(graph.outputs.revisions.bodyBB, "the prune revision travels")
        assert.ok(packet.state?.readingBinding, "the accepted reading binding and its epoch travel (R-92)")
        assert.equal(packet.state!.readingBinding!.epoch, f.state.ordinaryCounterEpoch)
        // Preserve-first: the extractor never writes the v1 sidecar.
        assert.deepEqual(readFileSync(before.path), before.bytes)
        assert.equal(statSync(before.path).mtimeMs, mtime)
    })

    it("drops what v1 no longer presents: an undone application's records", async () => {
        const f = await managed()
        const sessionID = f.state.sessionId!
        // /undo removed the executing step: its commit no longer survives.
        const raw = f.raw.filter((m) => m.info.id !== "execute-author")
        const packet = await extractV1Session({ sessionID, rows: v1RowsFrom(raw), sidecar: sidecarOf(sessionID), icmVersion: "test" })
        assert.equal(packet.refusal, null)
        assert.equal((packet.graph as any).records.length, 0)
        assert.ok(packet.residuals.some((r) => r.code === "dead-records" && r.kind === "by-design"))
    })

    it("refuses, rather than importing labels alone, when v1's loader refuses the sidecar", async () => {
        const f = await managed()
        const sessionID = f.state.sessionId!
        const side = sidecarOf(sessionID)
        const json = JSON.parse(side.bytes.toString("utf8"))
        const records = JSON.stringify(json).match(/"recordIntegrityFingerprint":"([0-9a-f]+)"/)
        assert.ok(records, "the sidecar carries an integrity-bearing record")
        const corrupt = Buffer.from(side.bytes.toString("utf8").split(records[1]).join("0".repeat(records[1].length)))
        assert.notDeepEqual(corrupt, side.bytes)
        const packet = await extractV1Session({ sessionID, rows: v1RowsFrom(f.raw), sidecar: { bytes: corrupt, path: side.path }, icmVersion: "test" })
        assert.equal(packet.refusal?.code, "sidecar-refused")
    })

    it("applies v1's restart compaction check: an unprocessed completed compaction resets", async () => {
        const f = await managed()
        const sessionID = f.state.sessionId!
        const created = Math.max(...f.raw.map((m) => m.info.time.created)) + 1
        const user = message("z-compact-user", created, [{ id: "z-compact-part", type: "compaction", auto: false }], "user")
        const summary = message("z-compact-summary", created + 1, [text("z-summary-text", "SUMMARY OF EARLIER WORK")])
        Object.assign(summary.info as any, { summary: true, finish: "stop", parentID: "z-compact-user" })
        for (const m of [user, summary]) (m.info as any).sessionID = sessionID
        const raw = [...f.raw, user, summary]
        const packet = await extractV1Session({ sessionID, rows: v1RowsFrom(raw), sidecar: sidecarOf(sessionID), icmVersion: "test" })
        assert.equal(packet.refusal, null)
        assert.deepEqual(packet.compaction, { userMessageID: "z-compact-user", summaryMessageID: "z-compact-summary", processed: true })
        assert.equal((packet.graph as any).records.length, 0, "v1's reset retires the journals")
        assert.ok(packet.residuals.some((r) => r.code === "compaction-reset"))
        // Labels follow v1's narrowed history, starting at the compaction.
        assert.deepEqual(packet.labels.map((l) => l.messageID), v1FilterCompacted(raw).map((m) => m.info.id))
        assert.equal(packet.labels[0].messageID, "z-compact-user")
    })

    it("the importer-shaped v1 session fixture carries real management", async () => {
        const { v1Session } = await import("./v1-import-session")
        const v = await v1Session({ registry: await createV1ImportCounterRegistry() })
        assert.ok(await v.prune("bodym3d01"))
        await v.execute(false)
        assert.ok(await v.compress())
        await v.execute()
        const packet = await extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: v.sidecar(), icmVersion: "test" })
        assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
        const graph = packet.graph as any
        assert.equal(graph.records.filter((r: any) => r.kind === "exact-compress").length, 1)
        assert.ok(graph.outputs.revisions.bodym3d01)
        assert.ok(packet.state?.readingBinding)
    })

    it("a consuming compress: O inherits the consumed block's omissions; D and O travel as v1 stored them", async () => {
        const { v1Session } = await import("./v1-import-session")
        const v = await v1Session({ registry: await createV1ImportCounterRegistry() })
        assert.ok(await v.compress())
        await v.execute(2)
        assert.ok(await v.compressOver("b1"))
        await v.execute(3)
        const packet = await extractV1Session({ sessionID: v.sessionID, rows: v.rows(), sidecar: v.sidecar(), icmVersion: "test" })
        assert.equal(packet.refusal, null, JSON.stringify(packet.refusal))
        const exact = (packet.graph as any).records.filter((r: any) => r.kind === "exact-compress")
        assert.equal(exact.length, 2)
        const second = exact.find((r: any) => r.consumedBlocks.length === 1)
        assert.ok(second, "the second record consumes b1")
        const first = exact.find((r: any) => r.consumedBlocks.length === 0)
        assert.ok(first.omittedMessageIds.length > 0)
        assert.ok(first.omittedMessageIds.every((id: string) => second.omittedMessageIds.includes(id)), "O inherits b1's omissions")
        assert.ok(second.removableMessageIds.every((id: string) => second.omittedMessageIds.includes(id)), "D is within O")
        // v1's producer puts a consumed block's whole interior inside the new range, so here those rows
        // are in D as well (D equals O). The packet carries both lists exactly as v1 stored them; D-from-O
        // is caught where they differ: the apply suite's R-81 summary checkpoint, whose D keeps the
        // compaction row the omit record excludes (mutant M3d-direct-from-omission).
        assert.deepEqual([...second.removableMessageIds].sort(), [...second.omittedMessageIds].sort())
    })

    it("does not number untagged receipts", async () => {
        const f = await managed({})
        const receipt = message("receipt", 100, [{ id: "receipt-text", type: "text", text: "ICM report", ignored: true }], "user")
        ;(receipt.info as any).sessionID = f.state.sessionId
        const raw = [...f.raw, receipt]
        const packet = await extractV1Session({ sessionID: f.state.sessionId!, rows: v1RowsFrom(raw), sidecar: null, icmVersion: "test" })
        assert.ok(!packet.labels.some((l) => l.messageID === "receipt"))
        assert.equal(packet.labels.length, f.raw.length)
        writeFileSync // keep the import used for a later fixture write
    })
})

// Author: Partner-Opus 2026-11-09T00:20-06:00
// M3d (CP-ctx-074 §2.15): an imported v1 Task callback is a v2 synthetic row. The v1 envelope
// classifier admits it by the text part ID ICM's own mapper records for that row, so its region
// revisions import and it stays manageable as a region. Native v2 callbacks are unchanged
// (host-v2-ref-round-trip.test.ts is their control); the v1 host path is unchanged.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session } from "../lib/host/v2/import"
import { mapRows } from "../lib/host/v2/evidence"
import { admitStructuralCandidate, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"
import { v1RawFromRows } from "../lib/v1-import/raw"
import { createDistillTool } from "../lib/tools/distill"
import { createPruneTool } from "../lib/tools/prune"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const ROOT = join(import.meta.dirname, "fixtures", "v1-import")
const NAME = "region.92e6c4f4"
const CALLBACK = "msg_v1fx_s05_0004", LAUNCH = "msg_v1fx_s05_0002"
const registry = await createV1ImportCounterRegistry()
const v1 = JSON.parse(readFileSync(join(ROOT, "v1", `${NAME}.json`), "utf8"))
const v2 = JSON.parse(readFileSync(join(ROOT, "v2", `${NAME}.v2.json`), "utf8"))
const sessionID = v1.session.id

async function imported() {
    const rows = v2.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID } as any)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const packet = await extractV1Session({ sessionID, rows: v1.rows,
        sidecar: { bytes: Buffer.from(v1.sidecar, "utf8"), path: `fixture:${NAME}` }, icmVersion: "callback-test" })
    const report = await importV1Session({ core: fake.domain as any, sessionID, packet, config: deepCloneConfig(defaultConfig),
        facts: { agent: "build", parentID: undefined }, registry, apply: true })
    assert.equal(report.status, "applied", JSON.stringify(report))
    return { fake, report }
}
async function mapped() {
    const rows = v2.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message) }))
    const fake = createFake(rows, { sessionID } as any)
    const view = await fake.domain.view(sessionID, { presented: false, bodies: true })
    const bodies = await fake.domain.bodies(sessionID, undefined, { presented: false })
    return mapRows(sessionID, bodies as any, view.rows.map(({ ordinal: _ordinal, ...row }: any) => row), [], { seal: false }).messages
}

describe("M3d imported v1 callbacks", () => {
    it("an imported callback classifies on its v2 row, with v1's own witness", async () => {
        const messages = await mapped()
        const outcome = classifyAsyncCallbacks(messages).get(CALLBACK)
        assert.equal(outcome?.kind, "classified")
        const v1Outcome = classifyAsyncCallbacks(v1RawFromRows(v1.rows)).get(CALLBACK)
        assert.equal(v1Outcome?.kind, "classified")
        if (outcome?.kind === "classified" && v1Outcome?.kind === "classified") {
            assert.equal(outcome.witness.sourceTaskCallId, v1Outcome.witness.sourceTaskCallId)
            assert.equal(outcome.witness.childSessionId, v1Outcome.witness.childSessionId)
            assert.equal(outcome.witness.canonicalTextSha256, v1Outcome.witness.canonicalTextSha256)
            assert.equal(outcome.witness.partId, `${CALLBACK}#0`)
        }
    })

    it("its region revisions import: no regions-not-placeable residual", async () => {
        const { fake, report } = await imported()
        assert.ok(report.status !== "refused" && !report.residuals.some((item) => item.code === "regions-not-placeable"))
        const view = await fake.domain.view(sessionID, { presented: false })
        assert.equal(view.records.filter((entry) => (entry.meta as any)?.kind === "region").length, 1)
    })

    it("after import its region ref is accepted by prune and extract-distill", async () => {
        const { fake } = await imported()
        const h = await createA3Fixture({ sessionID, snapshot: fake.drive.snapshot() as any })
        try {
            await h.prepare("msg_imp_warm")
            const state = h.state()!
            state.contextAwareness.activated = true
            state.contextAwareness.managementPhaseActive = true
            state.managementPhaseActiveLastStep = true
            state.phaseReason = "optimization-checkpoint"
            await h.prepare("msg_imp_render")
            const region = `${state.messageRefs.byRawId.get(CALLBACK)}-task_result`
            assert.equal(state.messageRefs.byRawId.get(CALLBACK), "msg0003", "the callback keeps its v1 number")
            const pruned = String(await createPruneTool(h.toolContext).execute({ ids: [region] }, h.invocation("msg_imp_render", "call_imp_prune")))
            assert.doesNotMatch(pruned, /Failed|Skipped|not a recognized/, pruned)
            assert.deepEqual(state.stagedOps.flatMap((op: any) => [...(op.regions ?? []), ...(op.region ? [op.region] : [])].map((r: any) => r.ref)), [region])
            state.stagedOps.length = 0
            state.stagedPrimaryTargets.clear()
            const distilled = String(await createDistillTool(h.toolContext).execute({ targets: [{ id: region, distillation: "imported region product" }] },
                h.invocation("msg_imp_render", "call_imp_distill")))
            assert.doesNotMatch(distilled, /Failed|not a recognized/, distilled)
            assert.deepEqual(state.stagedOps.flatMap((op: any) => [...(op.regions ?? []), ...(op.region ? [op.region] : [])].map((r: any) => r.ref)), [region])
        } finally { await h.close() }
    })

    it("negatives: no launch, no host facts, a different mapped part, or a malformed v1-path ID are not callbacks", async () => {
        const messages = await mapped()
        // A mapped ID whose launch is absent: admitted structurally, refused by correlation.
        assert.notEqual(classifyAsyncCallbacks(messages.filter((m) => m.info.id !== LAUNCH)).get(CALLBACK)?.kind, "classified")
        const callback = messages.find((m) => m.info.id === CALLBACK)!
        assert.equal(admitStructuralCandidate(callback, callback.parts[0]).kind, "admitted")
        // The same mapped ID on a message without host facts (the v1 host path): malformed.
        const hostless = { info: callback.info, parts: callback.parts }
        assert.deepEqual(admitStructuralCandidate(hostless as any, hostless.parts[0]), { kind: "rejected", reason: "malformed-part-id" })
        // Host facts, but not the text part ID ICM's mapper recorded for this row.
        const other = { ...callback, parts: [{ ...callback.parts[0], id: `${CALLBACK}#1` }] }
        assert.deepEqual(admitStructuralCandidate(other as any, other.parts[0]), { kind: "rejected", reason: "malformed-part-id" })
        // Host facts naming another row.
        const foreign = { ...callback, host: { ...callback.host!, row: { ...callback.host!.row, id: LAUNCH } } }
        assert.deepEqual(admitStructuralCandidate(foreign as any, foreign.parts[0]), { kind: "rejected", reason: "malformed-part-id" })
        // A v1 message whose part ID is not a host ID stays malformed, as before.
        const v1Callback = v1RawFromRows(v1.rows).find((m) => m.info.id === CALLBACK)!
        const malformed = { ...v1Callback, parts: [{ ...v1Callback.parts[0], id: `${CALLBACK}#0` }] }
        assert.deepEqual(admitStructuralCandidate(malformed as any, malformed.parts[0]), { kind: "rejected", reason: "malformed-part-id" })
        assert.equal(admitStructuralCandidate(v1Callback, v1Callback.parts[0]).kind, "admitted", "the v1 host path is unchanged")
    })
})

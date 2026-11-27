/**
 * Cost fix D5 (A4 report §9, director 2026-11-06). After a re-enrollment (R-88), A4 measured
 * three requests of extra O(stored) work beyond R-88's designed full count of the final view. Traced
 * on the A4 g5k venue (enrolled_seq raised to head on a DB copy) with probes in the bundled packet:
 *   1. the epoch's first in-epoch reading switches the ordinary counter, so the restore selection's
 *      quiet path fails its counter-discrimination proof and re-derived from FULL history, although
 *      its records gate had passed (same tuple, presentation and record revision);
 *   2. ICM's own CP-077 applied-call write on the next request moved the record revision, so the
 *      following request's warm selection was stale and re-derived from full history again.
 * These tests pin both fixes through the real driver services and the C0 fake Core.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { sameAccountingPresentation } from "../lib/host/v2/accounting-facts"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import type { ManageToolContext } from "../lib/tools/types"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { harness, id, model, request, row, usage, type ServicesFixture } from "./host-v2-services-fixture"
import { createA3Fixture, model as a3Model, tool as a3Tool } from "./host-v2-a3-phaseb-fixture"

/** One real compress + execute, so the session holds records and the selection's record branch
 * (full history read + render) is the expensive arm these tests discriminate. */
async function withRecords(h: ServicesFixture) {
    const f = await h.prepare()
    const args = { topic: "d5 records", content: { startId: "msg0001", endId: "msg0001", summary: "The source establishes the evidence." } }
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "d5_stage", "assistant", { content: [{ type: "tool", id: "call_d5_compress", name: "compress",
        state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 400, completed: 401 } }] }))
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "d5_execute", "assistant", { content: [{ type: "tool", id: "call_d5_execute", name: "execute-management",
        state: { status: "running", input: {}, metadata: {} }, time: { created: 500 } }] }))
    await h.prepare()
    const state = h.services.getState(f.sessionID)
    state.contextAwareness.managementPhaseActive = true
    const bridge = recordsToolBridge(h.context, (sid) => h.owner.sessions.get(sid as typeof f.sessionID)!, h.config, h.logger,
        { select: h.services.select, revalue: h.services.accounting.revalue, applied: h.services.accounting.applied,
            valueApplication: h.services.accounting.valueApplication })
    const context: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "", getState: h.services.getState,
        client: { session: { messages: async () => { assert.fail("v1 SDK history is not the source") } }, tui: { showToast: async () => {} } } as any,
        readPolicyView: bridge.readPolicyView, commitPolicyGraph: bridge.commitPolicyGraph }
    const invocation = (messageID: string, callID: string) => ({ sessionID: f.sessionID, messageID, callID,
        agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
    await createCompressTool(context).execute(args, invocation(id("d5_stage"), "call_d5_compress"))
    await createExecuteTool(context).execute({}, invocation(id("d5_execute"), "call_d5_execute"))
    state.contextAwareness.managementPhaseActive = false
    const view = await h.context.view(f.sessionID, { presented: false })
    assert.ok(view.records.length > 0, "the fixture holds real records")
    return f
}

test("D5-A: a warm slot whose records are current re-establishes only the reading's counter, without a full history read", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
    try {
        const f = await withRecords(h), state = h.services.getState(f.sessionID), slot = h.owner.sessions.get(f.sessionID)!
        const settled = { ...(await h.prepare()), revision: slot.accounting!.expectedRevision }
        await h.services.prepareRestoreSelection(settled)
        await h.services.preRender(settled)
        h.clearCalls()
        await h.services.prepareRestoreSelection({ ...settled })
        assert.equal(h.calls.view, 0, "positive control: the warm proof holds for an observed reading (quiet)")
        // A new in-epoch reading the warm slot has neither observed nor bound (as at the first
        // reading after re-enrollment): quiet cannot prove its identity, but its records gate passed.
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "d5_reading", "assistant", { model,
            content: [{ type: "text", text: "first in-epoch answer" }], tokens: usage() }))
        await h.core.drive.prepared({ sessionID: f.sessionID, assistantMessageID: id("d5_reading"), attempt: 0,
            revision: settled.revision, boundary: model, request: request([]) })
        h.core.drive.reading({ assistantMessageID: id("d5_reading"), tokens: usage() })
        const reading = (await h.core.domain.readings(f.sessionID, {})).find((item) => item.assistantMessageID === id("d5_reading"))
        assert.ok(reading)
        // Put its identity out of quiet's proof (neither observed forward nor bound); the records gate
        // still passes. In the traced re-enrollment the unproved part was the counter switch; both
        // reach the same RECORDS_CURRENT arm.
        state.ordinaryRequestObservations.delete(reading.assistantMessageID)
        assert.notEqual(state.acceptedReadingBinding?.reading.messageId, reading.assistantMessageID)
        const next = { ...settled, reading }
        h.clearCalls()
        await h.services.prepareRestoreSelection(next)
        const fast = h.services.select(f.sessionID, { kind: "preparation", facts: next })
        const fastCalls = { ...h.calls }, fastReads = h.policyReads()
        assert.ok(fastCalls.view > 0, "the counter is re-derived from current Core facts, not reused")
        assert.equal(fastReads, 0, "records proved current: no full history read")
        // Control: the same facts with the warm proof dropped take the full record branch.
        h.services.invalidateSelection(f.sessionID)
        h.clearCalls()
        const control = { ...next }
        await h.services.prepareRestoreSelection(control)
        const full = h.services.select(f.sessionID, { kind: "preparation", facts: control })
        assert.ok(h.policyReads() > 0, "calibration: the full derive reads all bodies on this fixture")
        assert.equal(full.counter.kind, fast.counter.kind)
        assert.deepEqual([...full.suppressed].sort(), [...fast.suppressed].sort(), "same suppression from both arms")
        const sample = "The selection counts this evidence with the arithmetic the reading selects.", pair = ["first evidence", "second evidence"]
        assert.equal(fast.counter.count(sample), full.counter.count(sample), "same count from both arms")
        assert.equal(fast.counter.countBatch(pair), full.counter.countBatch(pair), "same batch count from both arms")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
test("D5-B: ICM's own input-only applied-call write keeps the warm selection current; any other write does not", async () => {
    for (const arm of ["input-only", "pair", "journal-input", "other-record", "records-moved", "unobserved"] as const) {
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
        try {
            const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!
            const settled = { ...f, revision: entry.accounting!.expectedRevision }
            await h.services.prepareRestoreSelection(settled)
            await h.services.preRender(settled)
            const view = await h.context.view(f.sessionID, { presented: false })
            // A real CAS write at the warm revision; its record content is the arm's claim.
            const committed = await h.context.commit(f.sessionID, { base: view.revision, author: { kind: "preparation" }, records: [], state: view.state })
            assert.ok(committed.ok)
            const claimed = arm === "other-record"
                ? [{ id: "d5_omit", kind: "omit", owner: "icm", targets: [] }]
                : [{ id: "d5_input", kind: "replace", field: "tool.input", owner: "icm", target: { messageID: id("body"), callID: "call_read" },
                    // journal-input: an input replacement that is NOT an applied call stays in the record graph.
                    meta: { v: 2, kind: arm === "journal-input" ? "tool" : "applied-call" } },
                    // pair: CP-ctx-090's compress form adds an applied-call result record in the same write.
                    ...(arm === "pair" ? [{ id: "d5_note", kind: "replace", field: "tool.output", owner: "icm", target: { messageID: id("body"), callID: "call_read" },
                        meta: { v: 2, kind: "applied-call" } }] : [])]
            // records-moved: an input-only claim whose CAS base already holds a record created after the warm proof.
            const base = arm === "records-moved" ? { ...view, records: [...view.records, { id: "d5_foreign", kind: "omit", targets: [], createdSeq: view.revision, supersedes: [], masked: false }] } : view
            if (arm !== "unobserved")
                h.services.committed!(f.sessionID, view.revision, committed.revision, { base: view.revision, author: { kind: "preparation" }, records: claimed } as any, base as any)
            const next = { ...settled, revision: committed.revision }
            const event = h.event(`d5_${arm}`)
            await h.services.accounting.project({ ...next, assistantMessageID: event.assistantMessageID!, attempt: 0,
                request: request(event.messages), sources: h.sources(event) })
            assert.equal(sameAccountingPresentation(entry.accounting, next.revision), true)
            h.clearCalls()
            await h.services.prepareRestoreSelection(next)
            if (arm === "input-only" || arm === "pair") assert.equal(h.calls.view, 0, `own ${arm} applied-call write: the warm proof stays current (quiet)`)
            else assert.ok(h.calls.view > 0, `${arm}: the selection re-derives as before`)
        } finally { await h.close() }
    }
})

/** The real producer path (review SH1): actual assembly wires the reconciler's accepted-write
 * notification. A same-row compress + execute defers its earlier-call placeholder; the reconciler's
 * optional pass commits it as a preparation-authored applied-call input write AFTER that preparation
 * recorded its warm proof. Returns the full-history reads of the request after that write. */
async function appliedWriteThenNext(between?: (h: Awaited<ReturnType<typeof createA3Fixture>>) => Promise<void>) {
    const h = await createA3Fixture({ change: (config) => { config.tools.settings.appliedCallPlaceholders = true } })
    try {
        await h.prepare("msg_d5_warm"); await h.complete("msg_d5_warm", 10100)
        const args = { topic: "primary evidence", content: { startId: "msg0001", endId: "msg0001",
            summary: "The primary evidence establishes the needed facts, with their rationale. ".repeat(40) } }
        const running = { type: "tool", id: "call_d5_exec", name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 900 } }
        await h.prepare("msg_d5_both")
        h.append({ id: "msg_d5_both", type: "assistant", agent: "build", model: a3Model, content: [a3Tool("call_d5_stage", "staged", "compress", args), running] })
        h.state().contextAwareness.managementPhaseActive = true
        await createCompressTool(h.toolContext).execute(args, h.invocation("msg_d5_both", "call_d5_stage"))
        assert.match(String(await createExecuteTool(h.toolContext).execute({}, h.invocation("msg_d5_both", "call_d5_exec"))), /^Executed: 1 op/)
        h.state().contextAwareness.managementPhaseActive = false
        await h.complete("msg_d5_both", 10200, [a3Tool("call_d5_stage", "staged", "compress", args),
            { ...running, state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] }, time: { created: 900, completed: 901 } }])
        const before = h.commits.length
        await h.prepare("msg_d5_write"); await h.complete("msg_d5_write", 10300)
        const written = h.commits.slice(before)
        assert.equal(written.length, 1, "the deferred placeholder is one reconciler write")
        assert.equal(written[0].author.kind, "preparation")
        assert.ok(written[0].records.length > 0 && written[0].records.every((record: any) =>
            record.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output") && record.meta?.kind === "applied-call"), "an actual applied-call write")
        // CP-ctx-090: the compress call's input `{}` and its result note, in that one write.
        assert.deepEqual(written[0].records.map((record: any) => record.field).sort(), ["tool.input", "tool.output"])
        await between?.(h)
        const reads0 = () => h.calls.allBodies + (h.services.rowIndex?.stats().hydrations ?? 0); let base = reads0()
        await h.prepare("msg_d5_next")
        const reads = reads0() - base
        base = reads0()
        await h.prepare("msg_d5_after")
        return { reads, settled: reads0() - base }
    } finally { await h.close() }
}
test("D5-C: ICM's real applied-call input write keeps the next preparation off full history; a foreign record write does not", async () => {
    const own = await appliedWriteThenNext()
    assert.equal(own.reads, 0, "accepted applied-call write advanced the warm proof (no full-history derive)")
    assert.equal(own.settled, 0)
    // CP-ctx-096: ICM's own second deliberate application (a second compress, from its own rows) now advances the
    // proof too, so it no longer serves as the re-derive control.
    const application = await appliedWriteThenNext(async (h) => {
        h.state().contextAwareness.managementPhaseActive = true
        await h.stage("A second, separate finding with its own rationale. ".repeat(30), "msg0002", "_d5")
        await h.execute("_d5")
        h.state().contextAwareness.managementPhaseActive = false
    })
    assert.equal(application.reads, 0, "CP-ctx-096: ICM's own deliberate application advances the warm proof")
    // Opposite control: a record another writer commits, unobserved by ICM, between the applied-call write and
    // the next request makes the selection re-derive.
    const other = await appliedWriteThenNext(async (h) => {
        const view = await h.context.view(h.sid, { presented: false })
        const result = await h.context.commit(h.sid, { base: view.revision, author: { kind: "preparation" }, state: view.state,
            records: [{ id: "d5_foreign_input", kind: "replace", field: "tool.input", target: { messageID: "msg_body", callID: "call_body" },
                value: { path: "other.ts" }, meta: { v: 2, kind: "applied-call" } }] } as any)
        assert.ok(result.ok, JSON.stringify(result))
    })
    assert.ok(other.reads > 0, "calibration: an unobserved record write re-derives from full history")
})
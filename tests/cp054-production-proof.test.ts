import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { productionFixture, observe, cold, projectedForkAndCold as forkAndCold, toolPart, text } from "./cp054-production-fixture.js"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { overflowSelectionFixture } from "./overflow-selection-fixture.js"
import { flushPendingPersistence, getSessionFilePath, snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { PreserveApplicationError } from "../lib/state/staged-queue.js"
import type { ExactCompressCommitRecordCandidate } from "../lib/state/types.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { messageGrantKey, regionGrantKey } from "../lib/messages/utils.js"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph.js"
import { restoreFromPersistence } from "../lib/state/state.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { COMMIT_BOUNDARY_UNRESOLVED } from "../lib/state/bind.js"

for (const path of ["execute", "overflow"] as const) for (const prior of [false, true]) {
    test(`A-T1/2/6/13 U-T2/5: real compound preserve ${path}, ${prior ? "prior replacement" : "raw"}, cold/fork/shared death`, async () => {
        const f = productionFixture()
        if (prior) {
            await f.body("extract-distill", "bodyBB")
            await f.execute(true, true)
            f.state.promotedCallIds.add("bodyBB")
        }
        const predecessor = observe(f, f.raw).output("bodyBB")
        const kept = observe(f, f.raw).output("keepAA")
        const result = await f.compress([f.outputRef("keepAA")])
        assert.match(result, /2 message\(s\)/)
        assert.equal(f.state.stagedOps.length, 1)
        assert.equal(f.state.outputAuthority.records.length, 0, "staging is not apply")
        if (path === "overflow") {
            f.state.contextAwareness.lastTokenCount = 19_999
            const projection = projectOverflow(f.state, f.config, f.raw, new Set())!
            assert.ok(Number.isFinite(projection.triggerThreshold) && projection.projected > projection.triggerThreshold)
            assert.ok(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()))
            assert.equal(f.state.persistPending, true)
            await flushPendingPersistence(f.state, f.logger, f.raw)
            assert.equal(f.state.persistFailedOutstanding, false)
        } else await f.execute()
        assert.equal(f.state.stagedOps.length, 0)
        assert.equal(f.state.pendingDegradeWarnings, 0)
        const record = f.state.outputAuthority.records[0]
        assert.equal(record.kind, "exact-compress")
        if (record.kind !== "exact-compress") throw Error("not exact")
        assert.deepEqual(record.selectedSourceMessageIds, ["R1", "P", "R2"])
        assert.deepEqual(record.retainedMessageIds, ["P"])
        assert.deepEqual(record.removableMessageIds, ["R1", "R2"])
        assert.deepEqual(record.omittedMessageIds, ["R1", "R2"])
        assert.deepEqual(record.preserveEvidence, [{ callId: "keepAA", parentMessageId: "P", reason: "authored-preserve" }])
        assert.deepEqual(record.outputEffects, [{ callId: "bodyBB", parentMessageId: "P", disposition: "surviving-revision", parentBases: ["authored-retained"] }])
        const stream = f.state.outputAuthority.outputs.revisions.bodyBB
        assert.equal(stream.renderFrom, 0)
        assert.equal(stream.revisions.filter((r) => r.source === "compress-induced").length, 1)
        assert.deepEqual(stream.revisions.at(-1)!.commit, record.commit)
        assert.equal(record.commit.kind, path === "execute" ? "tool-call" : "request-tail")
        assert.equal(Object.hasOwn(f.state.manage, "toolIds"), false)
        const restored = await cold(f)
        assert.deepEqual(restored.state.outputAuthority, f.state.outputAuthority)
        const child = await forkAndCold(restored, f.raw)
        const childRecord = child.state.outputAuthority.records[0] as ExactCompressCommitRecordCandidate
        assert.deepEqual(childRecord.selectedSourceMessageIds, ["child-R1", "child-P", "child-R2"])
        assert.deepEqual(childRecord.outputEffects.map((e) => e.parentMessageId), ["child-P"])
        assert.equal(childRecord.forkLineage.length, 1)
        assert.equal(childRecord.forkLineage[0].sourceRecordIntegrityFingerprint, record.recordIntegrityFingerprint)
        for (const [subject, raw, prefix] of [[f, f.raw, ""], [restored, f.raw, ""], [child, child.raw, "child-"]] as const) {
            const live = observe(subject, raw)
            assert.deepEqual([...live.replay.activeBlocks.keys()], [1])
            assert.equal(live.output("keepAA"), kept)
            assert.equal(live.output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
            assert.equal(live.table.get("bodyBB")?.kind, "journal-prune")
            assert.equal(live.model.some((m) => m.info.id === `${prefix}P`), true)
            assert.equal(live.model.some((m) => m.info.id === `${prefix}R1` || m.info.id === `${prefix}R2`), false)
            const dead = observe(subject, raw.filter((m) => m.info.id !== `${prefix}execute-author`))
            assert.equal(dead.replay.activeBlocks.size, 0)
            assert.equal(dead.replay.omittedMessageIds.size, 0)
            assert.equal(dead.output("keepAA"), kept)
            assert.equal(dead.output("bodyBB"), predecessor)
            assert.equal(dead.body("bodyBB"), predecessor)
            assert.equal(dead.table.get("bodyBB")?.kind, prior ? "journal-body" : "raw-terminal")
        }
    })
}

for (const bothRefs of [false, true]) test(`A-T3/15: real message preserve freezes every body; compound precedence ${bothRefs}`, async () => {
    const f = productionFixture()
    f.config.tools.compress.protectedTools = ["read"]
    const before = structuredClone(f.raw.find((m) => m.info.id === "P")!.parts)
    await f.compress([f.ref("P"), ...(bothRefs ? [f.outputRef("keepAA")] : [])])
    await f.execute()
    const record = f.state.outputAuthority.records[0]
    assert.equal(record.kind, "exact-compress")
    if (record.kind !== "exact-compress") throw Error("not exact")
    assert.deepEqual(record.selectedSourceMessageIds, bothRefs ? ["R1", "P", "R2"] : ["R1", "R2"])
    assert.deepEqual(record.retainedMessageIds, bothRefs ? ["P"] : [])
    assert.equal(record.preserveEvidence.length, bothRefs ? 1 : 0)
    assert.deepEqual(record.outputEffects, [])
    assert.deepEqual(f.state.outputAuthority.outputs.revisions, {})
    const model = observe(f, f.raw).model
    assert.deepEqual(model.find((m) => m.info.id === "P")!.parts, before)
})

for (const tool of ["extract-distill", "prune"] as const) test(`A-T7: public ${tool} then compound preserve retains the primary operation`, async () => {
    const f = productionFixture()
    await f.body(tool, "keepAA")
    await f.compress([f.outputRef("keepAA")])
    assert.equal(f.state.stagedOps.length, 2)
    await f.execute()
    const live = observe(f, f.raw)
    assert.equal(live.table.get("keepAA")?.kind, tool === "prune" ? "journal-prune" : "journal-body")
    assert.match(live.output("keepAA")!, tool === "prune" ? /Output removed/ : /PRIOR REPLACEMENT keepAA/)
    assert.equal(live.output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(f.state.outputAuthority.outputs.revisions.keepAA.revisions.map((r) => r.source), [tool])
    assert.deepEqual(f.state.outputAuthority.outputs.revisions.bodyBB.revisions.map((r) => r.source), ["compress-induced"])
    const dead = observe(f, f.raw.filter((m) => m.info.id !== "execute-author"))
    assert.match(dead.output("keepAA")!, /RAW keepAA/)
    assert.match(dead.output("bodyBB")!, /RAW bodyBB/)
})

for (const path of ["execute", "unresolved-execute", "overflow"] as const) test(`A-T11/12 U-T20: public preserve staging then stale target through ${path}`, async () => {
    const f = productionFixture()
    if (path === "overflow") {
        const body = f.raw.find((m) => m.info.id === "P")!.parts.find((p) => p.type === "tool" && p.callID === "bodyBB")!
        if (body.type === "tool" && body.state.status === "completed") body.state.output = "RECOVERABLE RAW ".repeat(1000)
    }
    const preservedRef = f.outputRef("keepAA")
    await f.compress([preservedRef])
    const queue = structuredClone(f.state.stagedOps)
    const authority = structuredClone(f.state.outputAuthority)
    const stats = structuredClone(f.state.stats)
    const disk = await readFile(getSessionFilePath(f.state.sessionId!))
    f.raw.find((m) => m.info.id === "P")!.parts = f.raw.find((m) => m.info.id === "P")!.parts.filter((p) => p.type !== "tool" || p.callID !== "keepAA")
    const expected = `Cannot apply compress: preserve target ${preservedRef} no longer resolves to its containing message. Nothing applied; the queue is retained. \`icm-cmd queue-clear compress\` clears every queued compress operation; run it, then re-stage the compress work from current refs.`
    if (path === "overflow") {
        f.state.contextAwareness.lastTokenCount = 19_999
        assert.equal(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()), null)
        const failed = f.events.find((e) => e.message === "Overflow queue auto-apply failed — withholding instead; queue retained")
        assert.ok(failed?.fields.error instanceof PreserveApplicationError)
        assert.equal(failed.fields.error.message, expected)
    } else await assert.rejects(f.execute(path === "execute"), (error: unknown) => {
        assert.ok(error instanceof PreserveApplicationError)
        assert.equal(error.message, expected)
        return true
    })
    assert.deepEqual(f.state.outputAuthority, authority)
    assert.deepEqual(f.state.stats, stats)
    assert.deepEqual(f.state.stagedOps, queue)
    assert.deepEqual(await readFile(getSessionFilePath(f.state.sessionId!)), disk)
    assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
    assert.equal(f.state.contextAwareness.managementPhaseActive, true)
    assert.equal(f.state.persistPending, true)
    assert.equal(f.state.pendingDegradeWarnings, 0)
    if (path === "overflow") {
        // R47 retires the v1 request-writer tail, not queue atomicity or recoverability.
        // Real Core fallback/queue retention is witnessed by host-v2-floor's T0-refusal case.
        const recovery = overflowSelectionFixture(f.state, f.config, f.raw)
        assert.ok(recovery.projection.projected > recovery.projection.triggerThreshold)
        assert.ok(recovery.selected.length > 0)
        assert.ok(recovery.projection.projected - recovery.netSaved <= recovery.projection.effectiveBoundary)
        assert.deepEqual(f.state.stagedOps, queue)
    }
})

type Hold = "configured" | "file" | "step" | "user" | "callback" | "callback-step" | "mixed"
const taskFixture = JSON.parse(readFileSync(new URL("./fixtures/opencode-task-return-envelopes.json", import.meta.url), "utf8"))
const taskBytes = (name: string): string => {
    const found = taskFixture.cases.find((c: any) => c.name === name)
    assert.ok(found)
    return found.text
}

function heldFixture(hold: Hold) {
    const f = productionFixture()
    const p = f.raw.find((m) => m.info.id === "P")!
    const a = p.parts.find((part) => part.type === "tool" && part.callID === "keepAA")!
    const b = p.parts.find((part) => part.type === "tool" && part.callID === "bodyBB")!
    assert.ok(a.type === "tool")
    const bases: string[] = []
    if (hold === "configured" || hold === "mixed") {
        a.tool = "task"
        f.config.tools.compress.protectedTools = ["task"]
        bases.push("configured-protection")
    }
    if (hold === "file" || hold === "mixed") {
        a.state.input = { filePath: "fixture/protected.pem" }
        f.config.protectedFilePatterns = ["**/*.pem"]
        bases.push("file-hold")
    }
    if (hold === "step" || hold === "callback-step" || hold === "mixed") {
        f.config.contextAwareness.stepProtection = hold === "callback-step" ? 2 : 1
        f.config.stepProtection.enabled = true
        f.config.stepProtection.steps = f.config.contextAwareness.stepProtection
        f.raw.find((m) => m.info.id === "R1")!.parts.unshift({ id: "step-before-P", type: "step-start" } as any)
        p.parts = [b, { id: "step-mid-P", type: "step-start" } as any, a]
        bases.push("step-hold")
    }
    if (hold === "user" || hold === "mixed") {
        ;(p.info as any).role = "user"
        p.parts.unshift(text("authored-P", "An earlier genuine user instruction") as any)
        bases.push("protected-user")
    }
    if (hold === "callback" || hold === "callback-step" || hold === "mixed") {
        const source = f.raw[0]
        ;(source.info as any).role = "assistant"
        const task = toolPart("task-source", "task", taskBytes("running.started"))
        task.state.metadata = { background: true, sessionId: taskFixture.childSessionId, jobId: taskFixture.childSessionId, parentSessionId: f.state.sessionId }
        source.parts = [task as any]
        ;(p.info as any).role = "user"
        if (hold !== "mixed") for (const part of p.parts) (part as any).synthetic = true
        p.parts.unshift({ id: "prt_callback000000000000000000000", type: "text", synthetic: true, text: taskBytes("completed.plain") } as any)
        f.config.tools.compress.protectedTools = ["task"]
        assert.equal(classifyAsyncCallbacks(f.raw).get("P")?.kind, "classified", "actual stored envelope/source pair classifies")
        bases.push("callback-hold")
    }
    return { f, bases }
}

for (const hold of ["configured", "file", "step", "user", "callback", "callback-step", "mixed"] as const) {
    test(`A-T4/U-T3: public ${hold} hold, external/compound/message precedence and shared death`, async () => {
        for (const mode of ["external", "compound", "message", "both"] as const) {
            const { f, bases } = heldFixture(hold)
            const before = observe(f, f.raw)
            const preserved = mode === "compound" || mode === "both"
            const whole = mode === "message" || mode === "both"
            await f.compress([...(preserved ? [f.outputRef("keepAA")] : []), ...(whole ? [f.ref("P")] : [])])
            const op = f.state.stagedOps[0]
            assert.ok(op.tool === "compress")
            assert.deepEqual(op.outputAuthorityEvidence.externalBases.find((e) => e.parentMessageId === "P")?.parentBases, bases)
            await f.execute()
            const r = f.state.outputAuthority.records[0]
            assert.ok(r.kind === "exact-compress")
            assert.deepEqual(r.selectedSourceMessageIds, preserved ? ["R1", "P", "R2"] : ["R1", "R2"])
            assert.deepEqual(r.retainedMessageIds, preserved ? ["P"] : [])
            assert.deepEqual(r.removableMessageIds, ["R1", "R2"])
            const effectIds = whole || hold === "callback-step" ? [] :
                !preserved && (hold === "user" || hold === "callback") ? ["keepAA", "bodyBB"] : ["bodyBB"]
            const rawOrder = f.raw.find((m) => m.info.id === "P")!.parts.flatMap((p) => p.type === "tool" && effectIds.includes(p.callID) ? [p.callID] : [])
            assert.deepEqual(r.outputEffects, rawOrder.map((callId) => ({ callId, parentMessageId: "P", disposition: "surviving-revision", parentBases: [...(preserved ? ["authored-retained"] : []), ...bases] })))
            const live = observe(f, f.raw)
            assert.equal(live.replay.activeBlocks.size, 1)
            assert.equal(live.replay.omittedMessageIds.has("P"), false)
            for (const callId of ["keepAA", "bodyBB"]) {
                assert.equal(live.output(callId), effectIds.includes(callId) ? REMOVED_TOOL_OUTPUT_REPLACEMENT : before.output(callId))
                assert.equal(f.state.outputAuthority.outputs.revisions[callId]?.revisions.length ?? 0, effectIds.includes(callId) ? 1 : 0)
            }
            if (whole) assert.deepEqual(live.model.find((m) => m.info.id === "P")!.parts, before.model.find((m) => m.info.id === "P")!.parts)
            const dead = observe(f, f.raw.filter((m) => m.info.id !== "execute-author"))
            assert.equal(dead.replay.activeBlocks.size, 0)
            assert.equal(dead.replay.omittedMessageIds.size, 0)
            for (const callId of ["keepAA", "bodyBB"]) {
                assert.equal(dead.output(callId), before.output(callId))
                assert.equal(dead.body(callId), before.body(callId))
            }
        }
    })
}

for (const hold of ["configured", "user", "callback"] as const) test(`A-T4/14 U-T3: public ${hold} promotion/allPromoted opposite controls`, async () => {
    for (const all of [false, true]) {
        const { f } = heldFixture(hold)
        if (all) f.state.allPromoted = true
        else if (hold === "configured") f.state.promotedCallIds.add("keepAA")
        else if (hold === "user") f.state.promotedCallIds.add(messageGrantKey("P"))
        else {
            const callback = classifyAsyncCallbacks(f.raw).get("P")
            assert.ok(callback?.kind === "classified")
            f.state.promotedCallIds.add(regionGrantKey("P", callback.witness.partId, callback.value.regionTag))
        }
        await f.compress()
        await f.execute()
        const r = f.state.outputAuthority.records[0]
        assert.ok(r.kind === "exact-compress")
        assert.deepEqual(r.selectedSourceMessageIds, ["R1", "P", "R2"])
        assert.deepEqual(r.retainedMessageIds, [])
        assert.deepEqual(r.preserveEvidence, [])
        assert.ok(r.outputEffects.length === 2 && r.outputEffects.every((e) => e.disposition === "subsumed-by-parent-removal"))
        assert.deepEqual(f.state.outputAuthority.outputs.revisions, {})
        assert.equal(observe(f, f.raw).model.some((m) => m.info.id === "P"), false)
        assert.match(observe(f, f.raw.filter((m) => m.info.id !== "execute-author")).output("bodyBB")!, /RAW bodyBB/)
    }
})

for (const hold of ["file", "step", "callback-step"] as const) test(`A-T4 U-T3: public ${hold} allPromoted/reset contrast applies, cold-loads and dies`, async () => {
    for (const reset of [false, true]) {
        const { f } = heldFixture(hold)
        f.state.allPromoted = true
        f.state.resetActive = reset
        const before = observe(f, f.raw)
        await f.compress()
        await f.execute()
        const r = f.state.outputAuthority.records[0]
        assert.ok(r.kind === "exact-compress")
        const remains = hold === "file" || !reset
        assert.deepEqual(r.selectedSourceMessageIds, remains ? ["R1", "R2"] : ["R1", "P", "R2"])
        assert.deepEqual(r.retainedMessageIds, [])
        assert.deepEqual(r.preserveEvidence, [])
        const callIds = f.raw.find((m) => m.info.id === "P")!.parts.flatMap((p) => p.type === "tool" ? [p.callID] : [])
        assert.deepEqual(r.outputEffects, !remains ? callIds.map((callId) => ({ callId, parentMessageId: "P", disposition: "subsumed-by-parent-removal" })) :
            hold === "callback-step" ? [] : [{ callId: "bodyBB", parentMessageId: "P", disposition: "surviving-revision", parentBases: [hold === "file" ? "file-hold" : "step-hold"] }])
        const restored = await cold(f)
        assert.deepEqual(restored.state.outputAuthority, f.state.outputAuthority)
        for (const subject of [f, restored]) {
            const live = observe(subject, f.raw)
            assert.equal(live.model.some((m) => m.info.id === "P"), remains)
            if (remains) {
                assert.equal(live.output("keepAA"), before.output("keepAA"))
                assert.equal(live.output("bodyBB"), hold === "callback-step" ? before.output("bodyBB") : REMOVED_TOOL_OUTPUT_REPLACEMENT)
            } else assert.deepEqual(subject.state.outputAuthority.outputs.revisions, {}, "removed-parent bodies are subsumed, never separately revised")
            const dead = observe(subject, f.raw.filter((m) => m.info.id !== "execute-author"))
            assert.equal(dead.replay.activeBlocks.size, 0)
            assert.equal(dead.replay.omittedMessageIds.size, 0)
            for (const callId of ["keepAA", "bodyBB"]) {
                assert.equal(dead.output(callId), before.output(callId))
                assert.equal(dead.body(callId), before.body(callId))
            }
        }
    }
})

// Real ingress for distinct body effects in one externally retained parent: body tools use S,
// while compression anchoring uses C. This is not two selective compresses: a range enumerates
// every tool in P, compound preserve would select P, and message preserve freezes all its bodies.
// The legal two-compress/disjoint-effects graph remains a separately labelled schema contract
// in output-authority-p3-graph.test.ts, not an invented successful public producer history.
for (const path of ["execute", "overflow"] as const) for (const second of ["compress-induced", "direct-prune"] as const) {
    test(`A-T7/8 U-T10/21: public disjoint external-parent bodies ${second} through ${path}, cold/fork/death`, async () => {
        const { f } = heldFixture("configured")
        await f.body("extract-distill", "keepAA") // S=0 permits body work although C keeps P.
        if (second === "direct-prune") await f.body("prune", "bodyBB")
        await f.compress(second === "direct-prune" ? [f.ref("P")] : [])
        assert.equal(f.state.stagedOps.length, second === "direct-prune" ? 3 : 2)
        if (path === "overflow") {
            f.state.contextAwareness.lastTokenCount = 19_999
            assert.ok(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()))
            await flushPendingPersistence(f.state, f.logger, f.raw)
        } else await f.execute()
        assert.equal(f.state.stagedOps.length, 0)
        assert.equal(f.state.pendingDegradeWarnings, 0)
        const record = f.state.outputAuthority.records[0]
        assert.ok(record.kind === "exact-compress")
        assert.deepEqual(record.selectedSourceMessageIds, ["R1", "R2"])
        assert.deepEqual(record.retainedMessageIds, [])
        assert.deepEqual(record.preserveEvidence, [])
        assert.deepEqual(record.outputEffects, second === "direct-prune" ? [] : [{ callId: "bodyBB", parentMessageId: "P",
            disposition: "surviving-revision", parentBases: ["configured-protection"] }])
        assert.deepEqual(f.state.outputAuthority.outputs.revisions.keepAA.revisions.map((r) => r.source), ["extract-distill"])
        assert.deepEqual(f.state.outputAuthority.outputs.revisions.bodyBB.revisions.map((r) => r.source), [second === "direct-prune" ? "prune" : "compress-induced"])
        for (const callId of ["keepAA", "bodyBB"]) assert.deepEqual(f.state.outputAuthority.outputs.revisions[callId].revisions[0].commit, record.commit)
        const loaded = await cold(f)
        const child = await forkAndCold(loaded, f.raw)
        for (const [subject, raw, prefix] of [[f, f.raw, ""], [loaded, f.raw, ""], [child, child.raw, "child-"]] as const) {
            const live = observe(subject, raw)
            assert.equal(live.replay.omittedMessageIds.has(`${prefix}P`), false)
            assert.match(live.output("keepAA")!, /PRIOR REPLACEMENT keepAA/)
            assert.equal(live.output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
            const dead = observe(subject, raw.filter((m) => m.info.id !== `${prefix}execute-author`))
            assert.equal(dead.replay.activeBlocks.size, 0)
            assert.equal(dead.replay.omittedMessageIds.size, 0)
            for (const callId of ["keepAA", "bodyBB"]) {
                assert.match(dead.output(callId)!, new RegExp(`RAW ${callId}`))
                assert.equal(dead.body(callId), dead.output(callId))
            }
        }
    })
}

for (const mixed of [false, true]) test(`A-T8/15: two public ranges share a message-preserved parent; mixed compound ${mixed}`, async () => {
    const { f } = heldFixture("configured")
    f.raw.find((m) => m.info.id === "R1")!.parts.push(toolPart("firstOO") as any)
    f.raw.find((m) => m.info.id === "R2")!.parts.push(toolPart("secondOO") as any)
    const before = observe(f, f.raw).model.find((m) => m.info.id === "P")!.parts
    await f.compress([f.ref("P")], "R1", "P")
    await f.compress([f.ref("P"), ...(mixed ? [f.outputRef("keepAA")] : [])], "P", "R2", true)
    assert.equal(f.state.stagedOps.length, 2)
    await f.execute()
    const [first, second] = f.state.outputAuthority.records
    assert.ok(first.kind === "exact-compress" && second.kind === "exact-compress")
    assert.deepEqual(first.selectedSourceMessageIds, ["R1"])
    assert.deepEqual(second.selectedSourceMessageIds, mixed ? ["P", "R2"] : ["R2"])
    assert.deepEqual(second.retainedMessageIds, mixed ? ["P"] : [])
    assert.deepEqual(first.outputEffects.map((e) => e.callId), ["firstOO"])
    assert.deepEqual(second.outputEffects.map((e) => e.callId), ["secondOO"])
    assert.deepEqual(f.state.outputAuthority.outputs.revisions, {})
    const loaded = await cold(f)
    const child = await forkAndCold(loaded, f.raw)
    for (const [subject, raw, prefix] of [[f, f.raw, ""], [loaded, f.raw, ""], [child, child.raw, "child-"]] as const) {
        const live = observe(subject, raw)
        assert.equal(live.replay.activeBlocks.size, 2)
        const actual = live.model.find((m) => m.info.id === `${prefix}P`)!.parts
        assert.deepEqual(actual.map((p) => ({ ...p, id: p.id.replace(/^child-/, "") })), before)
        const dead = observe(subject, raw.filter((m) => m.info.id !== `${prefix}execute-author`))
        assert.equal(dead.replay.activeBlocks.size, 0)
        assert.match(dead.output("firstOO")!, /RAW firstOO/)
        assert.match(dead.output("secondOO")!, /RAW secondOO/)
    }
})

for (const path of ["execute", "overflow"] as const) test(`A-T10/11/12 F7/CB3: ${path} topology-invalid refuses, missing authored key degrades`, async () => {
    for (const fault of ["none", "missing-output", "missing-authored-key"] as const) {
        const f = productionFixture()
        await f.compress([f.outputRef("keepAA")])
        const op = f.state.stagedOps[0]
        assert.ok(op.tool === "compress")
        // Post-ingress fault injection: the valid draft came from the public producer.
        // These are application-precondition controls, not a claim the producer emits corruption.
        if (fault === "missing-output") op.manageableToolIds.push("absent-output")
        if (fault === "missing-authored-key") delete op.authoredKey
        const queue = structuredClone(f.state.stagedOps)
        const before = structuredClone(f.state.outputAuthority)
        const disk = await readFile(getSessionFilePath(f.state.sessionId!))
        if (path === "overflow") {
            f.state.contextAwareness.lastTokenCount = 19_999
            const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
            assert.equal(applied !== null, fault !== "missing-output")
        } else if (fault === "missing-output") await assert.rejects(f.execute(), /no longer resolves against current context: absent-output/)
        else await f.execute()
        if (fault === "missing-output") {
            assert.deepEqual(f.state.outputAuthority, before)
            assert.deepEqual(f.state.stagedOps, queue)
            assert.deepEqual(await readFile(getSessionFilePath(f.state.sessionId!)), disk)
            assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
            assert.equal(f.state.contextAwareness.managementPhaseActive, true)
            continue
        }
        assert.equal(f.state.stagedOps.length, 0)
        assert.equal(f.state.outputAuthority.records[0].kind, fault === "none" ? "exact-compress" : "legacy-compress")
        const live = observe(f, f.raw)
        assert.equal(live.output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(live.replay.omittedMessageIds.has("P"), false)
        assert.equal(Object.hasOwn(f.state.manage, "toolIds"), false)
        if (fault === "missing-authored-key") {
            assert.ok(f.events.some((e) => e.message === COMMIT_BOUNDARY_UNRESOLVED && JSON.stringify(e.fields).includes("missing-authored-key")))
            assert.deepEqual(f.state.outputAuthority.legacyCompressedMessageIds, ["R1", "R2"])
            assert.deepEqual(f.state.outputAuthority.outputs.revisions.bodyBB.revisions[0].commit, { kind: "legacy-unanchored" })
            assert.equal(f.state.pendingDegradeWarnings, 1)
            assert.equal(observe(f, f.raw.filter((m) => m.info.id !== "execute-author")).output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
        }
    }
})

test("A-T10 U-T6: public compound preserve unresolved explicit executor is CB3, not stale-preserve refusal", async () => {
    const f = productionFixture()
    await f.compress([f.outputRef("keepAA")])
    const result = await f.execute(false)
        // CP-ctx-060 BLOCK 27 — the header's redundant attestation is gone; the result is now the
        // one fact the agent cannot see, the MEASURED outcome.
        assert.match(result, /^Executed: \d+ ops?, ~\S+ → ~\S+\./)
    assert.equal(f.state.pendingDegradeWarnings, 1, "the operator warning is deferred to transform, not part of this toolbox result")
    assert.ok(f.events.some((e) => e.message === COMMIT_BOUNDARY_UNRESOLVED && /CB-3/.test(e.fields.reason)))
    assert.equal(f.state.stagedOps.length, 0)
    assert.equal(f.state.outputAuthority.records[0].kind, "legacy-compress")
    assert.deepEqual(f.state.outputAuthority.legacyCompressedMessageIds, ["R1", "R2"])
    assert.deepEqual(f.state.outputAuthority.outputs.revisions.bodyBB.revisions[0].commit, { kind: "legacy-unanchored" })
    const after = await cold(f)
    assert.deepEqual(after.state.outputAuthority, f.state.outputAuthority)
    assert.equal(observe(after, f.raw.filter((m) => m.info.id !== "execute-author")).output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
})

async function twoPublicDrafts() {
    const { f } = heldFixture("configured")
    f.raw.find((m) => m.info.id === "R1")!.parts.push(toolPart("firstOO") as any)
    await f.compress([], "R1", "R1")
    await f.compress([], "P", "R2", true)
    assert.equal(f.state.stagedOps.length, 2)
    return f
}

for (const path of ["execute", "overflow"] as const) test(`U-T21 A-T8: real ${path} rejects corrupted sibling ownership/removal atomically`, async () => {
    for (const fault of ["none", "duplicate-output", "removal-vs-survivor"] as const) {
        const f = await twoPublicDrafts()
        const [first, second] = f.state.stagedOps
        assert.ok(first.tool === "compress" && second.tool === "compress")
        if (fault === "duplicate-output") {
            first.manageableToolIds.push("bodyBB")
            first.outputAuthorityEvidence = structuredClone(second.outputAuthorityEvidence)
        }
        if (fault === "removal-vs-survivor") first.manageableMessageIds.push("P")
        const queue = structuredClone(f.state.stagedOps)
        const authority = structuredClone(f.state.outputAuthority)
        const stats = structuredClone(f.state.stats)
        const disk = await readFile(getSessionFilePath(f.state.sessionId!))
        if (path === "overflow") {
            f.state.contextAwareness.lastTokenCount = 19_999
            const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
            assert.equal(applied !== null, fault === "none")
        } else if (fault === "none") await f.execute()
        else await assert.rejects(f.execute(), /same.commit|sibling|duplicate|overlap|ownership|surviving/i)
        if (fault === "none") {
            assert.equal(f.state.stagedOps.length, 0)
            assert.equal(f.state.outputAuthority.records.length, 2)
            assert.equal(observe(f, f.raw).output("bodyBB"), REMOVED_TOOL_OUTPUT_REPLACEMENT)
        } else {
            assert.deepEqual(f.state.outputAuthority, authority)
            assert.deepEqual(f.state.stats, stats)
            assert.deepEqual(f.state.stagedOps, queue)
            assert.deepEqual(await readFile(getSessionFilePath(f.state.sessionId!)), disk)
            assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
            assert.equal(f.state.persistPending, true)
            if (path === "overflow") {
                // Same R47 split: actual kernel selection, not an in-tree v1 notice writer.
                const recovery = overflowSelectionFixture(f.state, f.config, f.raw)
                assert.ok(recovery.projection.projected > recovery.projection.triggerThreshold)
                assert.ok(recovery.selected.length > 0)
                assert.deepEqual(f.state.stagedOps, queue)
            }
        }
    }
})

test("U-T21 A-T8: real cold loader refuses a whole malformed sibling group, never salvages one record", async () => {
    for (const fault of ["duplicate-output", "removal-vs-survivor"] as const) {
        const f = await twoPublicDrafts()
        await f.execute()
        const envelope = snapshotPersistedSessionState(f.state)
        const [first, second] = envelope.graph.records
        assert.ok(first.kind === "exact-compress" && second.kind === "exact-compress")
        if (fault === "duplicate-output") {
            first.outputEffects.push(structuredClone(second.outputEffects[0]))
            envelope.graph.outputs.revisions.bodyBB.revisions.push({ source: "compress-induced", representation: { kind: "prune" }, commit: first.commit, authoredKey: first.authoredKey })
        } else {
            for (const values of [first.selectedSourceMessageIds, first.removableMessageIds, first.omittedMessageIds, first.marginallyNewlyOmittedMessageIds]) values.push("P")
        }
        first.recordIntegrityFingerprint = candidateIntegrity(first)
        // Deliberately corrupt isolated persisted bytes, bypassing only the writer's validator
        // so this negative genuinely exercises the loader's own whole-graph admission.
        await writeFile(getSessionFilePath(f.state.sessionId!), JSON.stringify(envelope))
        const target = createSessionState()
        assert.equal(await restoreFromPersistence(target, f.state.sessionId!, f.logger, f.raw), null)
        assert.ok(target.persistedStateUnreadable)
        assert.deepEqual(target.outputAuthority.records, [])
        assert.deepEqual(target.outputAuthority.outputs.revisions, {})
        assert.equal(f.state.outputAuthority.records.length, 2, "source live state remains unmodified")
    }
})

test("A-T8: real producer rejects selected-parent overlap and stale queued preserve before staging", async () => {
    const f = productionFixture()
    await f.compress([f.outputRef("keepAA")], "R1", "P")
    const queue = structuredClone(f.state.stagedOps)
    await assert.rejects(f.compress([], "P", "R2", true), /Overlaps a queued compress range/)
    assert.deepEqual(f.state.stagedOps, queue)
    f.raw.find((m) => m.info.id === "P")!.parts = f.raw.find((m) => m.info.id === "P")!.parts.filter((p) => p.type !== "tool" || p.callID !== "keepAA")
    await assert.rejects(f.compress([], "R2", "R2", true), /Queued compress operation #1 has stale preserve target.*clears every queued compress operation/)
    assert.deepEqual(f.state.stagedOps, queue)
})

test("A-T9 U-T15: real retained-parent accounting excludes arbitrarily large preserved body", async () => {
    const readings: unknown[] = []
    for (const repeats of [1, 1000]) {
        const f = productionFixture()
        const a = f.raw.find((m) => m.info.id === "P")!.parts[0]
        assert.ok(a.type === "tool" && a.state.status === "completed")
        a.state.output = "PRESERVED ONLY ".repeat(repeats)
        const stageResult = await f.compress([f.outputRef("keepAA")])
        const op = f.state.stagedOps[0]
        assert.ok(op.tool === "compress")
        const removal = op.liveRemoved
        const planned = op.plannedDelta
        const executeResult = await f.execute()
        readings.push({ removal, planned, stageResult, executeResult, count: f.state.contextAwareness.lastTokenCount })
        assert.equal(observe(f, f.raw).output("keepAA"), a.state.output)
    }
    assert.deepEqual(readings[0], readings[1], "a 1000x retained-body contrast cannot change credited removal or result message count")
})

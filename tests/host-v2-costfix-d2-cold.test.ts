/**
 * Cost fix D2 (director's ruling on the restart burst, 2026-11-07): a cold session's two restorations, the
 * restore selection (cold-selection derive) and the lifecycle restore (driver-services reader.restore),
 * share one full history read, brought current through S14 before the restore uses it; and cold
 * restorations take a process-wide first-come slot (cold-admission.ts), held for the cold preparation.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { admitCold, createColdAdmission, processColdAdmission } from "../lib/host/v2/cold-admission"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { harness, id, row, type ServicesFixture } from "./host-v2-services-fixture"
import { compressed, rows } from "./host-v2-costfix-s2-scene"

test("D2 admission: first come, first served, `slots` at a time; release is idempotent and passes the slot on", async () => {
    const queue = createColdAdmission(2)
    const order: string[] = []
    const a = await admitCold(queue), b = await admitCold(queue)
    assert.equal(queue.active, 2)
    const c = admitCold(queue).then((release) => { order.push("c"); return release })
    const d = admitCold(queue).then((release) => { order.push("d"); return release })
    await new Promise((done) => setImmediate(done))
    assert.deepEqual(order, [], "both slots held: later arrivals wait")
    a(); a()
    const releaseC = await c
    await new Promise((done) => setImmediate(done))
    assert.deepEqual(order, ["c"], "one release admits exactly one waiter, the first to arrive")
    assert.equal(queue.active, 2)
    b()
    const releaseD = await d
    assert.deepEqual(order, ["c", "d"])
    releaseC(); releaseD()
    assert.equal(queue.active, 0)
    assert.equal(queue.waiting.length, 0)
    assert.throws(() => createColdAdmission(0))
    assert.equal(processColdAdmission(), processColdAdmission(), "one queue per process (coordination holder)")
})

type Arm = "shared" | "capture-fails" | "appended" | "updated" | "reset" | "read-gap" | "delta-fails" | "reread-short" | "no-seam" | "mixed" | "mixed-control" | "shared-write"
/** A session with records (so the restore selection reads in full), then a cold restart of its owner entry. */
async function coldRestart(arm: Arm, admit?: (sid: string) => Promise<() => void>) {
    // C2 (review 8458917): one update plus two appends, made after the shared read (mixed) or before it (control).
    const mix = (h: ServicesFixture) => {
        const snapshot = h.core.drive.snapshot()
        const target = snapshot.rows.findLast((entry) => (entry.message as any).content?.some((part: any) => part.type === "tool" && part.name === "read"))!
        const content = (target.message as any).content.map((item: any) => item.type === "tool" && item.name === "read"
            ? { ...item, state: { ...item.state, input: { ...item.state.input, path: "d2-updated.ts" } } } : item)
        ;(target as any).message = { ...target.message, content }
        for (const [n, name] of [[1, "d2-new-a.ts"], [2, "d2-new-b.ts"]] as const)
            h.core.drive.append(row(h.core.drive.snapshot().clock + 1, `d2_mix_${n}`, "assistant", { content: [{ type: "tool", id: `call_d2_mix_${n}`,
                name: "read", state: { status: "completed", input: { path: name }, content: [{ type: "text", text: `mixed ${n}` }] },
                time: { created: 960 + n, completed: 961 + n } }] }))
    }
    setHostToolBinding(V2_HOST_BINDING)
    let handoff = false, captures = 0, gapped = false, pendingWrite: any[] | undefined
    let h!: ServicesFixture
    h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: arm !== "no-seam", admitCold: admit,
        // shared-write: the first metadata read after the shared full read writes into one of its rows.
        wrapView: (next) => (async (...args: any[]) => {
            if (pendingWrite) { const target = pendingWrite.at(-1); pendingWrite = undefined; target.time = { ...target.time, probe: 1 } }
            return (next as any)(...args)
        }) as typeof next,
        // read-gap: a row stored just after the shared full read returns (so after the S14 capture before it).
        wrapBodies: (next) => async (...args) => {
            const result = await next(...args)
            // shared-write: a writer into a row both restorations read, after the shared read stored its fingerprint.
            if (handoff && arm === "shared-write" && args[1] === undefined && !gapped) {
                gapped = true
                pendingWrite = result as any[]
            }
            if (handoff && arm === "read-gap" && args[1] === undefined && !gapped) {
                gapped = true
                h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "d2_gap", "assistant", { content: [{ type: "tool", id: "call_d2_gap",
                    name: "read", state: { status: "completed", input: { path: "d2-gap.ts" }, content: [{ type: "text", text: "stored after the read" }] },
                    time: { created: 950, completed: 951 } }] }))
            }
            return result
        },
        wrapChangesRevision: (next) => async (input) => {
            captures++
            if (handoff && arm === "capture-fails") throw new Error("probe capture")
            return next(input)
        },
        wrapChanges: (next) => (async (input: any) => {
            // The restore's handoff pull: change the session between the shared read and the restore.
            if (handoff && input.after !== undefined) {
                handoff = false
                const snapshot = h.core.drive.snapshot()
                if (arm === "appended") h.core.drive.append(row(snapshot.clock + 1, "d2_new", "assistant", { content: [{ type: "tool", id: "call_d2_new",
                    name: "read", state: { status: "completed", input: { path: "d2-new.ts" }, content: [{ type: "text", text: "appended after the shared read" }] },
                    time: { created: 900, completed: 901 } }] }))
                if (arm === "updated") {
                    const target = snapshot.rows.findLast((entry) => (entry.message as any).content?.some((part: any) => part.type === "tool" && part.name === "read"))!
                    // A fresh message object, as Core decodes one per read: the shared rows keep the old one.
                    const content = (target.message as any).content.map((item: any) => item.type === "tool" && item.name === "read"
                        ? { ...item, state: { ...item.state, input: { ...item.state.input, path: "d2-updated.ts" } } } : item)
                    ;(target as any).message = { ...target.message, content }
                }
                if (arm === "reset") return { revision: "log:reset", reset: true, entries: [] }
                if (arm === "delta-fails") throw new Error("probe delta pull")
                if (arm === "mixed") mix(h)
                if (arm === "reread-short") {
                    const delta = await next(input)
                    return { ...delta, entries: [...delta.entries, { seq: snapshot.clock + 5, message: { id: "msg_d2_phantom", type: "assistant" } }] }
                }
            }
            return next(input)
        }) as typeof next,
    })
    const sid = await compressed(h)
    h.services.forget(sid as never)
    h.owner.sessions.clear()
    h.clearCalls()
    if (arm === "mixed-control") mix(h)
    handoff = true
    const before = captures
    await h.prepare()
    return { h, sid, captured: captures - before }
}
const ordered = (h: ServicesFixture, sid: string) => [...h.services.getState(sid).toolParameters.values()]
    .map((entry: any) => entry.parameters?.path).filter(Boolean)
const paths = (h: ServicesFixture, sid: string) => ordered(h, sid).sort()

test("D2 shared cold read: the restore selection's full read serves the lifecycle restore; a failed capture reads twice, with the same result", async () => {
    const shared = await coldRestart("shared"), control = await coldRestart("capture-fails")
    try {
        assert.ok(shared.captured >= 1, "the cold read captured S14 first")
        assert.equal(shared.h.calls.allBodies, 1, "one full history read for both cold restorations")
        assert.equal(control.h.calls.allBodies, 2, "calibration: without the capture each restoration reads in full")
        assert.deepEqual(paths(shared.h, shared.sid), paths(control.h, control.sid), "the restored tool cache is the same")
        assert.deepEqual(shared.h.owner.sessions.get(shared.sid as never)?.latestViewRevision,
            control.h.owner.sessions.get(control.sid as never)?.latestViewRevision)
    } finally { await shared.h.close(); await control.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

for (const arm of ["appended", "updated", "reset", "read-gap"] as const)
    test(`D2 shared cold read: a row ${arm === "reset" ? "reset by S14" : arm === "read-gap" ? "stored just after the shared read" : arm} between the shared read and the restore ${arm === "reset" ? "sends the restore to a full read" : "is merged by ID before the restore uses it"}`, async () => {
        const { h, sid } = await coldRestart(arm)
        try {
            const restored = paths(h, sid)
            if (arm === "appended") assert.ok(restored.includes("d2-new.ts"), `the appended row reached the restore (${restored.join(", ")})`)
            if (arm === "updated") assert.ok(restored.includes("d2-updated.ts"), `the updated input reached the restore (${restored.join(", ")})`)
            if (arm === "read-gap") assert.ok(restored.includes("d2-gap.ts"), `a row stored after the shared read reached the restore (${restored.join(", ")})`)
            assert.equal(h.calls.allBodies, arm === "reset" ? 2 : 1, arm === "reset" ? "a reset reads in full" : "merged without a second full read")
        } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

test("D2 cold admission: a truly cold preparation waits for its slot before restoring and holds it to the end; a warm one asks for none", async () => {
    const asked: string[] = []
    let open!: () => void
    const gate = new Promise<void>((done) => { open = done })
    let released = 0
    const admit = async (sid: string) => { asked.push(sid); await gate; return () => { released++ } }
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true, admitCold: async (sid) => {
            // The fixture enrolls through this owner too: admit its enrollment without the gate.
            if (!armed) return () => {}
            return admit(sid)
        } })
    let armed = false
    try {
        const sid = await compressed(h)
        h.services.forget(sid as never)
        h.owner.sessions.clear()
        h.clearCalls()
        armed = true
        const pending = h.prepare()
        await new Promise((done) => setTimeout(done, 50))
        assert.deepEqual(asked, [sid], "the cold preparation asked for a slot")
        assert.equal(h.calls.allBodies, 0, "and restores nothing before it is admitted")
        assert.equal(h.owner.sessions.get(sid as never), undefined)
        open()
        await pending
        assert.ok(h.owner.sessions.get(sid as never)?.policy, "admitted: the session restored")
        assert.equal(released, 1, "the slot is released once, at the end of the preparation")
        await h.prepare()
        assert.deepEqual(asked, [sid], "a warm preparation asks for no slot")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("D2 cold admission: a preparation that fails after admission still releases its slot", async () => {
    let released = 0, armed = false
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true,
        admitCold: async () => () => { if (armed) released++ },
        wrapBodies: (next) => async (...args) => {
            if (armed && args[1] === undefined) throw new Error("probe cold read")
            return next(...args)
        } })
    try {
        const sid = await compressed(h)
        h.services.forget(sid as never)
        h.owner.sessions.clear()
        armed = true
        await assert.rejects(h.prepare(), /probe cold read/)
        assert.equal(released, 1, "released on the failing exit")
        assert.ok(id("d2") !== undefined)
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

for (const arm of ["delta-fails", "reread-short", "no-seam"] as const)
    test(`D2 shared cold read (review C2): ${arm === "delta-fails" ? "a rejected delta pull" : arm === "reread-short" ? "a short targeted re-read" : "a host without the capture seam"} takes the full read and restores the same state`, async () => {
        const probe = await coldRestart(arm), control = await coldRestart("capture-fails")
        try {
            assert.equal(probe.h.calls.allBodies, 2, "the restore read in full instead of failing")
            assert.deepEqual(paths(probe.h, probe.sid), paths(control.h, control.sid))
            assert.ok(probe.h.owner.sessions.get(probe.sid as never)?.policy, "the cold restore completed")
        } finally { await probe.h.close(); await control.h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

test("D2 shared cold read (review C2): an update and two appends after the shared read restore in the same order as a read that already held them", async () => {
    const mixed = await coldRestart("mixed"), control = await coldRestart("mixed-control")
    try {
        const got = ordered(mixed.h, mixed.sid), want = ordered(control.h, control.sid)
        assert.ok(want.includes("d2-updated.ts") && want.includes("d2-new-a.ts") && want.includes("d2-new-b.ts"), `control holds the changes (${want.join(", ")})`)
        assert.deepEqual(got, want, "merged order equals the full read's order")
        assert.equal(got.filter((path) => path === "d2-updated.ts").length, 1, "the updated row is not duplicated")
        assert.equal(mixed.h.calls.allBodies, 1, "merged without a second full read")
    } finally { await mixed.h.close(); await control.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("D2 shared cold read (review C2): in test mode a write into the shared rows before the restore takes them fails its guard", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    let caught: unknown
    try { await coldRestart("shared-write") } catch (error) { caught = error }
    finally { setHostToolBinding(V1_HOST_BINDING) }
    assert.match(String(caught), /shared cold read was written before the lifecycle restore took it/)
})

test("D2 cold admission (review C1): a preparation superseded while it waits releases its slot, and the newer one restores", async () => {
    const waiting: Array<() => void> = []
    let armed = false, admitted = 0, released = 0
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true, admitCold: async () => {
            if (!armed) return () => {}
            await new Promise<void>((done) => waiting.push(done))
            admitted++
            return () => { released++ }
        } })
    try {
        const sid = await compressed(h)
        h.services.forget(sid as never)
        h.owner.sessions.clear()
        h.clearCalls()
        armed = true
        const first = h.prepare()
        await new Promise((done) => setTimeout(done, 20))
        const second = h.prepare()
        await new Promise((done) => setTimeout(done, 20))
        while (waiting.length) { waiting.shift()!(); await new Promise((done) => setTimeout(done, 20)) }
        await Promise.allSettled([first, second])
        assert.equal(released, admitted, "every admitted preparation released its slot")
        assert.ok(h.owner.sessions.get(sid as never)?.policy, "the newer preparation restored the session")
        assert.equal(h.calls.allBodies, 1, "only the newer preparation restored: the superseded one returned when admitted")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})
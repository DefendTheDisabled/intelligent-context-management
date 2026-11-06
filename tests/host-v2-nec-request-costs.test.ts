/**
 * Necessity follow-up (review outer 4bb7cd8, director ruling 6): per-request costs that do no
 * parity work. Each test counts the call or read the fix removes, through the real producer,
 * and checks the value the removed work used to supply is unchanged where it is still needed.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import type { Logger } from "../lib/logger"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { labelGrowthScope } from "../lib/host/v2/accounting"
import { renderSystemPrompt } from "../lib/prompts"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import type { StagedOperation } from "../lib/state/types"
import { setup, canonical, id, native, request, usage } from "./instruments/icm3-accounting-fixture"
import { harness } from "./host-v2-services-fixture"
import { createCompressTool } from "../lib/tools/compress"
import { createDistillTool } from "../lib/tools/distill"
import { createPruneTool } from "../lib/tools/prune"
import { createA3Fixture, tool as a3Tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"

test("R5: projection leaves the floor-only snapshot and correlation copy to the floor's first use", async () => {
    const t = await setup()
    const before = canonical("user", "co-tenant-before", [{ type: "text", text: "before".repeat(20) }])
    const policy = t.slot.policy!
    // Count reads of the compression journal, the snapshot's first operand.
    const authority = policy.outputAuthority as any
    let records = authority.records, reads = 0
    Object.defineProperty(authority, "records", { configurable: true, enumerable: true,
        get() { reads++; return records }, set(value) { records = value } })
    const clone = globalThis.structuredClone, cloned: unknown[] = []
    globalThis.structuredClone = ((value: any, options?: any) => { cloned.push(value); return clone(value, options) }) as typeof structuredClone
    try {
        await t.project([before, t.a, t.b, t.r])
        const frame = t.accounting.getFrame(SESSION)!
        // The correlation copy is a deep clone of exactly this view's messages.
        assert.equal(cloned.filter((value) => value === frame.view.messages).length, 0,
            "an ordinary attempt makes no correlation copy")
        // Calibrate the instrument: one snapshot reads the journal at least once.
        const probe = reads
        const expected = deriveCurrentCompressionSnapshot(policy, frame.view.messages)
        const perSnapshot = reads - probe
        assert.ok(perSnapshot > 0, "the read counter sees a snapshot")
        // First floor use derives the snapshot once; a second use reuses it.
        const first = reads
        const active = frame.resolveActive()
        const second = reads
        frame.resolveActive()
        const third = reads
        assert.equal((second - first) - (third - second), perSnapshot,
            "the snapshot is derived at the first resolveActive, once")
        assert.deepEqual(active, buildManagementActiveView(policy, frame.view.messages, expected.raw.orderedToolCallIds),
            "the lazily derived active view equals the eager one")
        // A floor without a callback classifies nothing and still copies nothing.
        const outcomes = await frame.classify()
        assert.equal(outcomes.size, 0)
        assert.equal(cloned.filter((value) => value === frame.view.messages).length, 0)
    } finally {
        globalThis.structuredClone = clone
        // Cost fix D4: tests freeze a graph once a valuation shares it; a frozen fixture needs no restore.
        if (!Object.isFrozen(authority)) Object.defineProperty(authority, "records", { configurable: true, enumerable: true, writable: true, value: records })
    }
})

test("R7: with no non-anchor label owed, the label walk visits only the reading's message", () => {
    const message = (id: string) => ({ info: { id }, parts: [{ id: `${id}#0`, type: "text", text: id }] }) as any
    const view = { messages: [message("m1"), message("m2"), message("reading"), message("m4"), message("after")], anchorIndex: 3 }
    assert.deepEqual(labelGrowthScope(view, "reading", false).map((m) => m.info.id), ["m1", "m2", "reading", "m4"],
        "a non-included emitting template still walks every loaded message")
    assert.deepEqual(labelGrowthScope(view, "reading", true).map((m) => m.info.id), ["reading"],
        "included or non-emitting: anchor message only")
    assert.deepEqual(labelGrowthScope({ ...view, anchorIndex: 1 }, "reading", true), [],
        "a reading beyond the anchor slice is not visited, as before")
    // Cost, not only the answer: the anchor-only path reads the anchored slot and nothing else.
    const reads: string[] = []
    const counted = new Proxy(view.messages, { get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads.push(key)
        return Reflect.get(target, key, receiver)
    } })
    const anchored = { messages: counted, anchorIndex: 2 }
    assert.deepEqual(labelGrowthScope(anchored, "reading", true).map((m) => m.info.id), ["reading"])
    assert.deepEqual(reads, ["2"], "one slot read, no prefix scan or copy")
    reads.length = 0
    assert.deepEqual(labelGrowthScope(anchored, "reading", false).map((m) => m.info.id), ["m1", "m2", "reading"])
    assert.deepEqual(reads, ["0", "1", "2"], "the owed-label case still walks the loaded prefix")
})

// Recheck finding (outer 8114d03): the helper test above passed with the kernel's call reverted.
// This one goes through the real projection: with no non-anchor label owed, the kernel's label
// walk makes no copy of the message prefix up to the reading.
test("R7: the kernel's label walk copies no message prefix when no non-anchor label is owed", async () => {
    const t = await setup()
    const reading = t.reading.assistantMessageID
    const slice = Array.prototype.slice
    // A copy of the message list up to the reading, made by the kernel itself or by the label
    // scope helper; any other caller's prefix copy is counted apart (fu1 item 9 removed the
    // restoration partition's, the only one the projection made).
    let prefixCopies = 0, otherCopies = 0
    Array.prototype.slice = function (this: any[], ...args: any[]) {
        const [start, end] = args
        if (start === 0 && typeof end === "number" && end > 0 && this[end - 1]?.info?.id === reading &&
            Array.isArray(this[end - 1]?.parts)) {
            const caller = new Error().stack?.split("\n")[2] ?? ""
            if (/\bat (kernel|labelGrowthScope) /.test(caller)) prefixCopies++
            else otherCopies++
        }
        return slice.apply(this, args as [number?, number?])
    } as typeof slice
    try {
        // Calibrate the instrument on the owed-label path, which is such a copy.
        labelGrowthScope({ messages: [{ info: { id: "m1" }, parts: [] }, { info: { id: reading }, parts: [] }] as any,
            anchorIndex: 1 }, reading, false)
        assert.equal(prefixCopies, 1, "the instrument sees a prefix copy")
        prefixCopies = 0
        // Negative control: another caller's copy of the same shape is not the label walk.
        void [{ info: { id: "m1" }, parts: [] }, { info: { id: reading }, parts: [] }].slice(0, 2)
        assert.equal(prefixCopies, 0)
        assert.equal(otherCopies, 1, "negative control: the instrument separates another caller's prefix copy")
        otherCopies = 0
        await t.project([t.a, t.b, t.r])
        const frame = t.accounting.getFrame(SESSION)!
        assert.equal(frame.view.messages[frame.view.anchorIndex]?.info.id, reading,
            "premise: the kernel's view anchors the reading, so its label walk runs")
        assert.equal(prefixCopies, 0, "the kernel visits the anchored message only")
        assert.equal(otherCopies, 0, "fu1 item 9: the restoration partition builds its sets without a prefix copy")
    } finally {
        Array.prototype.slice = slice
    }
})

// Recheck §7.3 (outer 8114d03): the input-price cache is carried from preparation to preparation
// and was never pruned, one key per reading and counter. The instrument finds it by its key shape,
// JSON [assistantMessageID, revision, counter], since it lives inside the accounting closure.
test("necw2: a long session's carried input-price cache keeps only the current cuts", async () => {
    const t = await setup()
    const caches = new Set<Map<unknown, unknown>>()
    const set = Map.prototype.set
    Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
        if (typeof key === "string" && key.startsWith('["msg_')) {
            try {
                const parsed = JSON.parse(key)
                if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[2] === "string") caches.add(this)
            } catch {}
        }
        return set.call(this, key, value)
    } as typeof set
    const steps = 12
    try {
        for (let n = 1; n <= steps; n++) {
            const name = `step${n}`
            const before = (await t.fake.domain.view(SESSION, { presented: false })).revision
            await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0,
                revision: before, boundary: facts().model, request: request([]) })
            t.fake.drive.append(native(t.fake.drive.snapshot().clock + 1, name, [{ type: "text", text: `step ${n}` }],
                { tokens: usage(), time: { created: 300 + 2 * n, completed: 301 + 2 * n } }))
            t.fake.drive.reading({ assistantMessageID: id(name), tokens: usage() })
            const reading = (await t.fake.domain.readings(SESSION, {})).find((item) => item.assistantMessageID === id(name))!
            const head = (await t.fake.domain.view(SESSION, { presented: false })).revision
            const f = { ...facts(head), reading, capacity: { ...facts().capacity, auto: false } }
            await t.accounting.preRender(f)
            await t.accounting.preRender(f) // a retried attempt over the same reading
            const current = canonical("assistant", id(name), [{ type: "text", text: `step ${n}` }])
            const sources = new Map(t.sources).set(current, { row: id(name) })
            await t.accounting.project({ ...f, assistantMessageID: id(`next${n}`), attempt: 0,
                request: request([t.a, t.b, t.r, current]), sources })
        }
    } finally {
        Map.prototype.set = set
    }
    assert.ok(caches.size > 0, "premise: the instrument found the price cache")
    const largest = Math.max(...[...caches].map((cache) => cache.size))
    // One counter here: the current reading's key, plus at most the prepared cut's.
    assert.ok(largest <= 2, `the cache holds ${largest} keys after ${steps} readings`)
    // The reasoning map is one number per assistant reading, the replay count canonical counting
    // adds to an encrypted-reasoning message still in the request (v1 reads the same number from
    // each stored message's step-finish usage). It grows with readings, never with attempts.
    assert.equal(t.slot.accounting!.reasoning?.size, steps + 1, "one entry per reading (the fixture's own plus each step)")
})

// Recheck §7.7 (outer 8114d03): the system prompt was re-rendered on every context call (~0.17 ms
// and a 23K-character string each, measured), though CP §2.4 says it is cached by flags.
test("necw2: the system prompt renders once per distinct flag set", () => {
    const flags = { prune: true, distill: false, compress: true, executeManagement: true, contextAwareness: true,
        modeCompact: true, taskCompressAnchored: true }
    const replace = String.prototype.replace
    let calls = 0
    String.prototype.replace = function (this: string, ...args: any[]) {
        calls++
        return (replace as any).apply(this, args)
    } as typeof replace
    let first: string, second: string, other: string, rendering: number, reuse: number, change: number
    try {
        first = renderSystemPrompt({ ...flags }); rendering = calls; calls = 0
        second = renderSystemPrompt({ ...flags }); reuse = calls; calls = 0
        other = renderSystemPrompt({ ...flags, compress: false }); change = calls
    } finally {
        String.prototype.replace = replace
    }
    assert.ok(rendering > 0, "calibration: a first render runs the conditional pass")
    assert.equal(reuse, 0, "the same flags reuse the rendered prompt")
    assert.equal(second, first)
    assert.ok(change > 0, "a flag change renders again")
    assert.notEqual(other, first)
})

test("R8: a fork child's R-83 check runs on its first warm load and after invalidation, not every step", async () => {
    const h = await harness()
    let registration: Awaited<ReturnType<ReturnType<typeof createIcmV2Owner>["register"]>> | undefined
    let services: ReturnType<typeof createIcmV2DriverServices> | undefined
    try {
        await h.prepare()
        const childID = "ses_nec_fork_child" as typeof SESSION
        const fork = h.core.drive.fork({ sessionID: childID, eventID: "evt_nec_fork", through: 3 })
        const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
        const logger = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } } as unknown as Logger
        let latestBodies = 0
        const context: ContextDomain = { ...child.domain, view: async (...args) => {
            if (args[1]?.bodies && args[1]?.boundary === "latest") latestBodies++
            return child.domain.view(...args)
        } }
        let owner!: ReturnType<typeof createIcmV2Owner>
        services = createIcmV2DriverServices({ context, config: h.config, logger,
            ordinaryCounters: h.ordinaryCounters, getSlot: (sid) => owner?.sessions.get(sid),
            applied: () => {}, queueDropped: () => {} })
        owner = createIcmV2Owner({ context }, { config: h.config, reader: services.reader,
            isSubagent: async () => false, hooks: services.accounting,
            restoreAppliedCalls: (f) => services!.prepareRestoreSelection(f),
            invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped,
            log: () => {}, enrollmentReady: () => true })
        registration = await owner.register()
        const view = await child.domain.view(childID, { presented: false, boundary: "latest" })
        const reading = (await child.domain.readings(childID, {})).at(-1)!
        const step = () => ({ ...facts(view.revision), sessionID: childID, reading,
            notices: { requestOnly: "allow" as const, source: "user" as const },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } })
        await owner.registration.hooks.preRender(step()) // cold load publishes the child
        const entry = owner.sessions.get(childID)!
        assert.ok(entry.accounting?.fork, "the published child carries its permanent fork fact")
        const counts: number[] = []
        for (let index = 0; index < 3; index++) {
            const before = latestBodies
            await services.prepareRestoreSelection(step())
            counts.push(latestBodies - before)
        }
        assert.deepEqual(counts, [1, 0, 0], "first warm load checks once; later steps do not re-read")
        services.invalidateSelection(childID) // what every lifecycle observation does
        const again: number[] = []
        for (let index = 0; index < 2; index++) {
            const before = latestBodies
            await services.prepareRestoreSelection(step())
            again.push(latestBodies - before)
        }
        assert.deepEqual(again, [1, 0], "invalidation re-arms the check exactly once")
    } finally { await registration?.dispose(); services?.dispose(); await h.close() }
})

test("R9: one lifecycle reaction reads history once, however many operations are staged", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const policy = h.services.getState(SESSION)
        const operation = (seq: number): StagedOperation => ({ tool: "prune", seq, callIDs: ["call_read"],
            origins: new Map(), plannedDelta: 0, counterEpoch: policy.ordinaryCounterEpoch! })
        const reaction = async (count: number) => {
            policy.stagedOps = Array.from({ length: count }, (_, index) => operation(index + 1))
            h.clearCalls()
            await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
            return { allBodies: h.calls.allBodies, view: h.calls.view, kept: h.services.getState(SESSION).stagedOps.length }
        }
        const one = await reaction(1), three = await reaction(3)
        assert.equal(one.kept, 1, "the staged target survives: the predicate ran")
        assert.equal(three.kept, 3)
        assert.deepEqual({ allBodies: three.allBodies, view: three.view }, { allBodies: one.allBodies, view: one.view },
            "two more staged operations add no history read")
    } finally { await h.close() }
})

/** fu1 F1 (necw2 delegate ledger 7): every management tool action read its policy view, whose
 * certified compression snapshot the tool then derived again over the same graph and raw array;
 * explicit execute derived it a third time inside the shared queue preparation. The tools now
 * reuse the read's snapshot (`policyReadSnapshot`), and execute passes it to the preparation.
 * Instrument: a certifying derivation reads `unrenderableBlocksWarned` once (current-compression.ts);
 * each read whose caller is `deriveCurrentCompressionSnapshot` is attributed to the policy read or
 * not by its stack. A fresh derivation compared field by field with each reused one is the separate
 * equivalence evidence, not this test. */
test("F1: a tool action derives the compression snapshot only in its policy read, through the real bridge", async () => {
    const h = await createA3Fixture({ mode: "compact", carrier: "refuse" })
    let clock = 2000
    const outputs = (msg: string, call: string) => h.append({ id: msg, type: "assistant", agent: "build", model: h.entry().boundary,
        content: [{ type: "text", text: `working on ${msg} `.repeat(20) }, a3Tool(call, `RAW ${call} `.repeat(120), "read", { path: `${msg}.ts` })],
        time: { created: (clock += 100), completed: clock + 1 }, finish: "tool-calls" })
    try {
        await h.prepare("msg_f1_warm")
        outputs("msg_f1_five", "call_f1five"); outputs("msg_f1_six", "call_f1six"); outputs("msg_f1_seven", "call_f1seven")
        const state = h.state()
        Object.assign(state.contextAwareness, { activated: true, managementPhaseActive: true })
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.prepare("msg_f1_render")
        const warned = state.unrenderableBlocksWarned
        const derivations: boolean[] = [] // true: inside the policy read
        Object.defineProperty(state, "unrenderableBlocksWarned", { configurable: true, get() {
            const frames = (new Error().stack ?? "").split("\n").slice(2)
            if (/deriveCurrentCompressionSnapshot/.test(frames[0] ?? "")) derivations.push(frames.some((line) => /readPolicyView/.test(line)))
            return warned
        } })
        const ref = (msg: string, call: string) => `${state.messageRefs.byRawId.get(msg)}-${call.slice(5, 11)}`
        const counted = async (name: string, args: object, run: (id: string, call: string) => Promise<unknown>) => {
            const id = `msg_f1_${name}`, call = `call_f1_author_${name}`
            await h.prepare(id)
            h.append({ id, type: "assistant", agent: "build", model: h.entry().boundary,
                content: [a3Tool(call, "queued", name, args)], time: { created: (clock += 100), completed: clock + 1 }, finish: "tool-calls" })
            derivations.length = 0
            const result = String(await run(id, call))
            return { result, read: derivations.filter(Boolean).length, tool: derivations.filter((inRead) => !inRead).length }
        }
        const distillArgs = { targets: [{ id: ref("msg_f1_five", "call_f1five"), distillation: "F1 FIVE" }] }
        const six = state.messageRefs.byRawId.get("msg_f1_six")!
        const compressArgs = { topic: "F1", content: { startId: six, endId: six, summary: "F1 SIX" } }
        const pruneArgs = { ids: [ref("msg_f1_seven", "call_f1seven")] }
        const actions = {
            distill: await counted("extract-distill", distillArgs, (id, call) => createDistillTool(h.toolContext).execute(distillArgs, h.invocation(id, call))),
            compress: await counted("compress", compressArgs, (id, call) => createCompressTool(h.toolContext).execute(compressArgs, h.invocation(id, call))),
            prune: await counted("prune", pruneArgs, (id, call) => createPruneTool(h.toolContext).execute(pruneArgs, h.invocation(id, call))),
        }
        derivations.length = 0
        const executed = String(await h.execute())
        const execute = { result: executed, read: derivations.filter(Boolean).length, tool: derivations.filter((inRead) => !inRead).length }
        assert.deepEqual(state.stagedOps, [], "the three staged operations applied")
        assert.match(executed, /^Executed: 3 op/)
        for (const [name, action] of Object.entries({ ...actions, execute })) {
            assert.ok(action.read >= 1, `INSTRUMENT: ${name}'s policy read is seen deriving (${action.result.slice(0, 60)})`)
            assert.equal(action.tool, 0, `${name} reuses its read's snapshot instead of deriving it again`)
        }
    } finally { await h.close() }
})

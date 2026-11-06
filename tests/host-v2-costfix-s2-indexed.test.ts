/**
 * Cost fix S2 through the real driver services (C0 fake Core, multi-cursor S14 log):
 *   - the ordinary indexed count test (design 11.9 item 5, recheck 2 obligation 5), calibrated by a
 *     planted demand gap that demonstrably forces the full-read fallback;
 *   - the indexed path's outputs equal the full read's from separate, equivalent incoming state;
 *   - section 11.10 (R3): an indexed attempt is detached until its synchronous publication. A newer
 *     action's values survive the first attempt's miss, its retry, and the retry's own failure; with
 *     no intervening action the discarded attempt's own effects do not leak;
 *   - exit paths: a miss caught inside the kernel still forces the full read; an error with an empty
 *     ledger propagates unchanged; a thrown `IcmV2UnloadedBody` with no ledger entry is a miss.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { observeManagementTools } from "../lib/host/v2/management-capabilities"
import { formatMessageRef } from "../lib/ref-grammar"
import { IcmV2UnloadedBody, plantDemandGapForTests } from "../lib/host/v2/row-index"
import type { ManageToolContext } from "../lib/tools/types"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { harness, id, initialRows, row, usage, type ServicesFixture } from "./host-v2-services-fixture"

const WORK = 40
/** goal, body, WORK ordinary assistant rows with read outputs, then the reading. */
function rows() {
    const [goal, body] = initialRows()
    const work = Array.from({ length: WORK }, (_, k) => row(3 + k, `s2_${k}`, "assistant", { content: [
        { type: "text", text: `work ${k}` },
        { type: "tool", id: `call_s2_${k}`, name: "read", time: { created: (3 + k) * 100, completed: (3 + k) * 100 + 1 },
            state: { status: "completed", input: { path: `f${k}.ts` }, content: [{ type: "text", text: `output ${k} `.repeat(80) }] } },
    ] }))
    const reading = row(3 + WORK, "reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() })
    return [goal, body, ...work, reading]
}
type Wrap = { bodies?: (next: ContextDomain["bodies"]) => ContextDomain["bodies"]; view?: (next: ContextDomain["view"]) => ContextDomain["view"] }
async function fixture(rowIndex: boolean, wrap: Wrap = {}) {
    setHostToolBinding(V2_HOST_BINDING)
    return harness((config) => { config.tools.settings.appliedCallPlaceholders = false }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex, wrapBodies: wrap.bodies, wrapView: wrap.view,
    })
}
function tools(h: ServicesFixture) {
    const bridge = recordsToolBridge(h.context, (sid) => h.owner.sessions.get(sid as never)!, h.config, h.logger,
        { select: h.services.select, revalue: h.services.accounting.revalue, applied: h.services.accounting.applied,
            valueApplication: h.services.accounting.valueApplication })
    const context: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "", getState: h.services.getState,
        client: { session: { messages: async () => { assert.fail("v1 SDK history is not the source") } }, tui: { showToast: async () => {} } } as any,
        readPolicyView: bridge.readPolicyView, commitPolicyGraph: bridge.commitPolicyGraph }
    return context
}
const invocation = (h: ServicesFixture, messageID: string, callID: string) => ({ sessionID: [...h.owner.sessions.keys()][0],
    messageID, callID, agent: "build", abort: new AbortController().signal, metadata() {}, ask: async () => {} } as any)
async function refOf(h: ServicesFixture, name: string) {
    const sid = [...h.owner.sessions.keys()][0]
    const meta = (await h.context.view(sid, { presented: false })).rows.find((item) => item.id === id(name))!
    return formatMessageRef(meta.ordinal!)
}
async function stage(h: ServicesFixture, suffix: string, from: string, to: string) {
    const sid = [...h.owner.sessions.keys()][0], clock = () => h.core.drive.snapshot().clock + 1
    const args = { topic: `s2 ${suffix}`, content: { startId: await refOf(h, from), endId: await refOf(h, to), summary: "The work established the evidence." } }
    h.core.drive.append(row(clock(), `stage_${suffix}`, "assistant", { content: [{ type: "tool", id: `call_stage_${suffix}`, name: "compress",
        state: { status: "completed", input: args, content: [{ type: "text", text: "staged" }] }, time: { created: 1, completed: 2 } }] }))
    await h.prepare()
    const state = h.services.getState(sid)
    state.contextAwareness.managementPhaseActive = true
    const result = await createCompressTool(tools(h)).execute(args, invocation(h, id(`stage_${suffix}`), `call_stage_${suffix}`))
    return { state, result }
}
async function execute(h: ServicesFixture, suffix: string) {
    const clock = () => h.core.drive.snapshot().clock + 1
    h.core.drive.append(row(clock(), `execute_${suffix}`, "assistant", { content: [{ type: "tool", id: `call_execute_${suffix}`,
        name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: 1 } }] }))
    await h.prepare()
    return createExecuteTool(tools(h)).execute({}, invocation(h, id(`execute_${suffix}`), `call_execute_${suffix}`))
}
/** A compressed session: most work rows omitted under one real omit record. */
async function compressed(h: ServicesFixture) {
    await h.prepare()
    await stage(h, "a", "s2_0", `s2_${WORK - 6}`)
    await execute(h, "a")
    const sid = [...h.owner.sessions.keys()][0]
    const view = await h.context.view(sid, { presented: false, bodies: true })
    assert.ok(view.records.some((entry) => entry.record?.kind === "omit"), "the fixture holds a real omission")
    return sid
}
async function managementRender(h: ServicesFixture, name: string) {
    const f = await h.prepare(), entry = h.owner.sessions.get(f.sessionID)!, e = h.event(name)
    entry.policy!.contextAwareness.managementPhaseActive = true
    observeManagementTools(e, entry.policy!, h.config)
    return { f, entry, e, rendered: await h.services.reconcile(e, f, entry, { isNewTurn: false }) }
}
const close = async (h: ServicesFixture) => { plantDemandGapForTests(undefined); await h.close(); setHostToolBinding(V1_HOST_BINDING) }

test("S2 count: ordinary indexed management actions take no full read and no miss; a planted gap demonstrably falls back", async () => {
    const h = await fixture(true)
    try {
        await compressed(h)
        await managementRender(h, "warm_build") // the first indexed action builds (capture first)
        const index = h.services.rowIndex!
        assert.ok(index.stats().builds >= 1)
        const base = index.stats()
        h.clearCalls()
        for (let k = 0; k < 4; k++) await managementRender(h, `indexed_${k}`)
        const after = index.stats()
        assert.equal(h.calls.allBodies, 0, "no bodies(undefined): ordinary indexed actions never read the whole history")
        assert.equal(after.fallbacks - base.fallbacks, 0)
        assert.equal(after.misses - base.misses, 0)
        assert.equal(after.builds, base.builds, "incremental: no rebuild")
        assert.ok(after.skeletonRows - base.skeletonRows >= 4 * (WORK - 8), "the omitted rows stayed skeletons")
        // Calibration: plant a gap in the demand (drop a presented row) and the count must move.
        plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
        h.clearCalls()
        await managementRender(h, "planted")
        assert.equal(index.stats().fallbacks - after.fallbacks, 1, "the planted miss falls back exactly once")
        assert.equal(h.calls.allBodies, 1, "the fallback is today's full read")
        assert.equal(index.available([...h.owner.sessions.keys()][0]), false, "the session stays on full reads until a lifecycle event")
    } finally { await close(h) }
})

test("S2 differential: indexed management renders equal the full read's, from separate equivalent incoming state", async () => {
    const results: string[] = []
    for (const rowIndex of [false, true]) {
        const h = await fixture(rowIndex)
        try {
            await compressed(h)
            const outputs: unknown[] = []
            for (let k = 0; k < 3; k++) {
                const { entry, rendered } = await managementRender(h, `diff_${k}`)
                const policy = entry.policy!
                outputs.push({ messages: rendered.messages, topology: rendered.topology, graph: policy.outputAuthority,
                    map: [...policy.manageableIdMap], tools: [...policy.toolParameters].map(([key, value]) => [key, value.tool, value.status, value.parameters]),
                    refs: [...policy.messageRefs.byRef], withheld: [...policy.overflowWithheldCallIds], step: policy.currentStep })
            }
            if (rowIndex) assert.ok(h.services.rowIndex!.stats().skeletonRows > 0, "the indexed run really used skeletons")
            // Wall-clock stamps (a compress summary's creation time) differ between the two runs by design.
            results.push(JSON.stringify(outputs).replace(/:1[78]\d{11}\b/g, ":<wall-clock>"))
        } finally { await close(h) }
    }
    assert.equal(results[1], results[0])
})

/** Hold the indexed attempt's demand read (bodies with an ID list) until released. */
function gate() {
    let armed = false, release!: () => void, reached!: () => void
    const reachedP = new Promise<void>((done) => { reached = done })
    const releaseP = new Promise<void>((done) => { release = done })
    return {
        arm() { armed = true },
        reached: reachedP,
        release,
        bodies: (next: ContextDomain["bodies"]): ContextDomain["bodies"] => async (...args) => {
            // Only the demand read: an ID list longer than the single-row reads preRender makes.
            if (armed && args[1] !== undefined && args[1].length > 5) { armed = false; reached(); await releaseP }
            return next(...args)
        },
    }
}

for (const arm of ["miss", "miss-then-retry-fails"] as const)
    test(`S2 R3: a newer action's values survive an earlier detached attempt's ${arm}`, async () => {
        const g = gate()
        let viewFault: (() => void) | undefined
        const h = await fixture(true, { bodies: g.bodies, view: (next) => async (...args) => { viewFault?.(); return next(...args) } })
        try {
            const sid = await compressed(h)
            await managementRender(h, "build")
            const entry = h.owner.sessions.get(sid as never)!
            // A: a management render whose demand read is held, with a planted gap that makes it miss.
            plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
            const fA = await h.prepare(), eA = h.event("attempt_a")
            g.arm()
            entry.policy!.contextAwareness.managementPhaseActive = true
            observeManagementTools(eA, entry.policy!, h.config)
            const a = h.services.reconcile(eA, fA, entry, { isNewTurn: false })
            await g.reached
            plantDemandGapForTests(undefined)
            // B: another valid action changes the same live entry while A waits: a real staging.
            const before = { revision: entry.latestViewRevision, high: entry.policy!.outputAuthority.nextCompressBlockId }
            const staged = await createCompressTool(tools(h)).execute({ topic: "s2 b", content: { startId: await refOf(h, `s2_${WORK - 4}`),
                endId: await refOf(h, `s2_${WORK - 3}`), summary: "Later work established more evidence." } }, invocation(h, id("reading"), "call_stage_b"))
            assert.match(String(staged), /staged|queued/i)
            const afterB = { ops: entry.policy!.stagedOps.map((op) => op.seq), map: [...entry.policy!.manageableIdMap],
                revision: entry.latestViewRevision!, high: entry.policy!.outputAuthority.nextCompressBlockId }
            assert.equal(afterB.ops.length, 1)
            assert.ok(afterB.revision >= (before.revision ?? 0))
            // B also renders a new row: its tool cache entry and message ref are live state a stale
            // restore would revert, and that no retry re-derives once the retry fails.
            h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "s2_new", "assistant", { content: [{ type: "tool", id: "call_s2_new", name: "read",
                state: { status: "completed", input: { path: "new.ts" }, content: [{ type: "text", text: "new output" }] }, time: { created: 1, completed: 2 } }] }))
            const eB = h.event("attempt_b")
            observeManagementTools(eB, entry.policy!, h.config)
            await h.services.reconcile(eB, fA, entry, { isNewTurn: false })
            assert.ok(entry.policy!.toolParameters.has("call_s2_new"))
            assert.ok(entry.policy!.messageRefs.byRawId.has(id("s2_new")))
            if (arm === "miss-then-retry-fails") viewFault = () => { viewFault = undefined; throw new Error("injected full-retry failure") }
            g.release()
            if (arm === "miss") await a
            else await assert.rejects(a, /injected full-retry failure/)
            // B's values and monotonic guards survive A's refusal/retry boundary, and the retry's failure.
            assert.deepEqual(entry.policy!.stagedOps.map((op) => op.seq), afterB.ops)
            for (const [key] of afterB.map) assert.ok(entry.policy!.manageableIdMap.has(key))
            assert.ok(entry.policy!.toolParameters.has("call_s2_new"), "B's tool-cache entry survives")
            assert.ok(entry.policy!.messageRefs.byRawId.has(id("s2_new")), "B's message ref survives")
            assert.ok(entry.latestViewRevision! >= afterB.revision)
            assert.ok(entry.policy!.outputAuthority.nextCompressBlockId >= afterB.high)
            assert.equal(h.services.rowIndex!.stats().fallbacks, 1)
        } finally { await close(h) }
    })

test("S2 R3 paired no-writer case: a discarded attempt whose retry fails leaves live state exactly as it was", async () => {
    let viewFault: (() => void) | undefined
    const h = await fixture(true, { view: (next) => async (...args) => { viewFault?.(); return next(...args) } })
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const entry = h.owner.sessions.get(sid as never)!
        // The live owner state is this session's, Core's stored one another writer's (as before a fork
        // child's first write), so the read takes the live state; its high-water lags the stored block.
        const head = await h.context.view(sid as never, { presented: false })
        const saved = decodeIcmV2State(head.state)
        assert.ok((await h.context.commit(sid as never, { base: head.revision, author: { kind: "preparation" }, records: [],
            state: encodeIcmV2State({ ...saved, writerSessionID: "ses_s2_other_writer" }) })).ok)
        entry.ownerState = { ...entry.ownerState, blockLabelHighWater: 0 }
        const fingerprint = () => JSON.stringify({ owner: entry.ownerState, revision: entry.latestViewRevision,
            graph: entry.policy!.outputAuthority, map: [...entry.policy!.manageableIdMap], tools: [...entry.policy!.toolParameters],
            refs: [...entry.policy!.messageRefs.byRef], aware: entry.policy!.contextAwareness, stats: entry.policy!.stats })
        const f = await h.prepare(), e = h.event("no_writer")
        entry.policy!.contextAwareness.managementPhaseActive = true
        observeManagementTools(e, entry.policy!, h.config)
        const live = fingerprint(), ownerState = entry.ownerState
        plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
        let views = 0
        viewFault = () => { if (++views === 2) { viewFault = undefined; throw new Error("injected full-retry failure") } }
        await assert.rejects(h.services.reconcile(e, f, entry, { isNewTurn: false }), /injected full-retry failure/)
        assert.equal(fingerprint(), live, "the discarded attempt wrote nothing live")
        assert.strictEqual(entry.ownerState, ownerState)
        assert.equal(entry.ownerState.blockLabelHighWater, 0, "the high-water raise ran on a detached copy")
    } finally { await close(h) }
})

test("S2 exit paths: a miss caught inside the kernel still forces the full read; an empty-ledger error propagates unchanged", async () => {
    const h = await fixture(true)
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const entry = h.owner.sessions.get(sid as never)!
        // syncToolCache wraps its whole body in try/catch: a miss there would be invisible without
        // the ledger. Drop the newest presented work row, whose tool input the cache reads.
        plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 2}`)))
        h.clearCalls()
        const { rendered } = await managementRender(h, "caught")
        assert.equal(h.services.rowIndex!.stats().fallbacks, 1, "the caught miss still discarded the attempt")
        assert.equal(h.calls.allBodies, 1)
        assert.ok(rendered.messages.some((message) => message.info.id === id(`s2_${WORK - 2}`)), "the full read presents the row")
        assert.ok(entry.policy!.toolParameters.has(`call_s2_${WORK - 2}`), "the published cache came from the full read")
    } finally { await close(h) }
    // Negative control: an ordinary domain error with an empty ledger is genuine and propagates unchanged.
    let armed = false
    const g = await fixture(true, { view: (next) => async (...args) => {
        const value = await next(...args)
        if ((args[1] as { bodies?: boolean }).bodies && armed) { armed = false; throw new Error("ordinary domain error") }
        return value
    } })
    try {
        await compressed(g)
        await managementRender(g, "build")
        armed = true
        await assert.rejects(managementRender(g, "domain"), /ordinary domain error/)
        assert.equal(g.services.rowIndex!.stats().fallbacks, 0, "no miss: not converted into a fallback")
    } finally { await close(g) }
})

test("S2 exit paths: an IcmV2UnloadedBody thrown with no ledger entry is a miss, never an error reaching the caller", async () => {
    let throwOnce = false
    const h = await fixture(true, { bodies: (next) => async (...args) => {
        const rows = await next(...args)
        if (throwOnce && args[1] !== undefined && args[1].length > 5) { throwOnce = false; throw new IcmV2UnloadedBody(id("s2_0"), "content.0.text") }
        return rows
    } })
    try {
        await compressed(h)
        await managementRender(h, "build")
        throwOnce = true
        h.clearCalls()
        const { rendered } = await managementRender(h, "thrown")
        assert.ok(rendered.messages.length > 0)
        assert.equal(h.services.rowIndex!.stats().fallbacks, 1)
        assert.equal(h.calls.allBodies, 1, "re-run on the full read")
    } finally { await close(h) }
})

test("S2 freshness: an old omitted row that gains a native task launch is refreshed before demand and fetched", async () => {
    const lists: string[][] = []
    const h = await fixture(true, { bodies: (next) => async (...args) => { if (args[1]) lists.push([...args[1]]); return next(...args) } })
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const index = h.services.rowIndex!
        assert.equal(index.entries(sid)!.get(id("s2_3"))!.toolDemand, false)
        // Lagging index: the old row changes after the index's last refresh, before the next action.
        const old = h.core.drive.snapshot().rows.find((item) => item.message.id === id("s2_3"))!.message as any
        old.content.push({ type: "tool", id: "call_s2_launch", name: "subagent", time: { created: 1, completed: 2 },
            state: { status: "completed", input: {}, metadata: { status: "running", sessionID: "ses_s2_child" }, content: [{ type: "text", text: "launched" }] } })
        lists.length = 0
        await managementRender(h, "after_launch")
        assert.equal(index.entries(sid)!.get(id("s2_3"))!.toolDemand, true, "the refresh merged the update before computing demand")
        assert.ok(lists.some((list) => list.length > 5 && list.includes(id("s2_3"))), "the launch row was in the action's demand")
        assert.ok(!lists.some((list) => list.length > 5 && list.includes(id("s2_4"))), "an unchanged omitted row stayed a skeleton")
        assert.equal(index.stats().fallbacks, 0)
    } finally { await close(h) }
})
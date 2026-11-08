/**
 * Cost fix S2, code-review fixes (review db5078f3, F1-F6), through the real driver services and the C0 fake Core:
 *   F1  a discarded attempt never writes the incoming policy (the withheld-output map included); the
 *       live-write guard survives a miss;
 *   F2  once a read has returned, a consumer's read of an unloaded leaf throws; every consumer exit with
 *       a miss (thrown, swallowed then thrown, or swallowed) discards and re-runs once on a full read;
 *       a demand whose policy inputs moved during hydration declines without disabling the index;
 *   F5  only physical absence earns an absent stamp in R-89's capture-first baseline;
 *   F6  a declined cold index action reuses its census instead of a third metadata head.
 * F3/F4 (retention, single producer) are in host-v2-costfix-s2-row-index; the withholding and floor
 * consumer arms are in host-v2-a7-presentation and host-v2-floor.
 */
import { setColdSeedForTests } from "../lib/host/v2/driver-services"
import assert from "node:assert/strict"
import { test } from "node:test"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { IcmV2LiveWriteViolation, plantStageBForTests, readPolicyView, takeLiveWriteViolationsForTests } from "../lib/host/v2/policy-view"
import { IcmV2UnloadedBody, plantDemandGapForTests, plantLateReadForTests, plantSeedFaultForTests, unloadedLeaves } from "../lib/host/v2/row-index"
import { firstPullStamps } from "../lib/host/v2/withholding-recovery"
import { recordDegradation, recordDroppedCandidate } from "../lib/messages/overflow-currency"
import { createA3Fixture, model as a3Model, usage as a3Usage } from "./host-v2-a3-phaseb-fixture"
import { decodeIcmV2State } from "../lib/host/v2/state"
import type { Snapshot } from "../.c0/packages/core/test/acf/context/fake"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { harness, id, initialRows, row } from "./host-v2-services-fixture"
import { WORK, close, compressed, fixture, managementRender, rows } from "./host-v2-costfix-s2-scene"

/** Read one unloaded leaf of a mapped skeleton (a text, reasoning or tool body the index did not load). */
function readUnloadedLeaf(messages: readonly unknown[]): void {
    for (const message of messages as { parts: Record<string, any>[] }[])
        for (const part of message.parts) {
            const own = unloadedLeaves(part)
            if (own?.length) { void part[own[0]]; return }
            const state = part.state && unloadedLeaves(part.state)
            if (state?.length) { void part.state[state[0]]; return }
        }
    throw new Error("test premise: the indexed read holds a skeleton")
}
async function read(h: Awaited<ReturnType<typeof fixture>>, sid: string) {
    const entry = h.owner.sessions.get(sid as never)!
    return readPolicyView(h.context as never, sid as never, entry as never, h.config, h.logger, undefined, undefined, undefined, false, true,
        h.services.rowIndex)
}

test("S2 F1: a discarded attempt leaves the incoming withheld-output map's contents and identity; an empty-ledger attempt publishes its cleanup", async () => {
    let failFull = false
    const h = await fixture(true, { bodies: (next) => async (...args) => {
        if (failFull && args[1] === undefined) { failFull = false; throw new Error("planted full-read failure") }
        return next(...args)
    } })
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const live = h.owner.sessions.get(sid as never)!.policy!
        // A withholding record on an omitted call: the renderer's obsolete-withholding cleanup deletes its metadata.
        const head = await h.context.view(sid as never, { presented: false })
        const written = await h.context.commit(sid as never, { base: head.revision, author: { kind: "operator" }, records: [{
            id: "s2-f1-wh", kind: "replace", target: { messageID: id("s2_5"), callID: "call_s2_5" }, field: "tool.output",
            value: "[withheld]", recoverable: true,
            meta: { v: 2, kind: "withholding", tier: "storage-only", withheldTokens: 50, counter: activeOrdinaryCounter(live).profileId } }] } as never)
        assert.ok((written as { ok: boolean }).ok)
        const entry = { tool: "read", tier: "storage-only", estimatedTokens: 50 } as never
        const map = live.overflowWithheldOutputs
        // Control: an empty-ledger indexed attempt publishes the cleanup's deletion into the same map.
        map.set("call_s2_5", entry)
        const published = await read(h, sid)
        assert.equal(published.indexed, true)
        assert.equal(live.overflowWithheldOutputs, map, "publication keeps the map's identity")
        assert.equal(map.has("call_s2_5"), false, "the cleanup's deletion is published")
        // A miss, then a failing full-read retry: nothing reaches the incoming map.
        map.set("call_s2_5", entry)
        plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
        failFull = true
        await assert.rejects(read(h, sid), /planted full-read failure/)
        assert.equal(live.overflowWithheldOutputs, map, "identity survives the discard and the failed retry")
        assert.equal(map.get("call_s2_5"), entry, "contents survive the discard and the failed retry")
    } finally { await close(h) }
})

test("S2 recheck SH1: the real degradation mutator inside a detached attempt never reaches the incoming packet; a clean attempt publishes it", async () => {
    for (const packet of ["existing", "null"] as const)
        for (const exit of ["publish", "miss-then-failed-retry"] as const) {
            let failFull = false
            const h = await fixture(true, { bodies: (next) => async (...args) => {
                if (failFull && args[1] === undefined) { failFull = false; throw new Error("planted full-read failure") }
                return next(...args)
            } })
            try {
                const sid = await compressed(h)
                await managementRender(h, "build")
                const live = h.owner.sessions.get(sid as never)!.policy!
                const degradation = packet === "existing" ? { status: "bytelen-degraded-from-test", profileId: null, terms: ["pre"], droppedCandidates: [] as string[] } : null
                const transaction = { currency: { profile: null }, degradation }
                ;(live.overflowBoundEffects as { transaction?: unknown }).transaction = transaction
                // The REAL mutators, at the start of the detached computation (where the renderer's
                // suppression-count fallback would call them).
                plantStageBForTests((_live, working) => {
                    const target = (working.overflowBoundEffects as { transaction?: never }).transaction
                    recordDegradation(target, "s2-sh1-term")
                    recordDroppedCandidate(target, "s2-sh1-candidate")
                })
                if (exit === "miss-then-failed-retry") {
                    plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
                    failFull = true
                    await assert.rejects(read(h, sid), /planted full-read failure/)
                    assert.equal((live.overflowBoundEffects as { transaction?: unknown }).transaction, transaction, "the incoming transaction survives")
                    assert.equal(transaction.degradation, degradation, "the incoming packet's identity survives (null stays null)")
                    if (degradation) assert.deepEqual([degradation.terms, degradation.droppedCandidates], [["pre"], []], "and its arrays are untouched")
                } else {
                    const published = await read(h, sid)
                    assert.equal(published.indexed, true)
                    const after = (live.overflowBoundEffects as { transaction?: typeof transaction }).transaction!
                    assert.equal(after, transaction, "publication keeps the transaction's identity")
                    if (degradation) assert.equal(after.degradation, degradation, "and the packet's identity")
                    assert.deepEqual(after.degradation!.terms, packet === "existing" ? ["pre", "s2-sh1-term"] : ["s2-sh1-term"], "the clean attempt's degradation is published")
                    assert.deepEqual(after.degradation!.droppedCandidates, ["s2-sh1-candidate"])
                }
                assert.deepEqual(takeLiveWriteViolationsForTests(), [], "the guard saw no live write-through")
            } finally { plantStageBForTests(undefined); await close(h) }
        }
})

test("S2 F1: the live-write guard surfaces even when the attempt also missed; a write to the working state is not a violation", async () => {
    for (const write of ["live", "working"] as const) {
        const h = await fixture(true)
        try {
            const sid = await compressed(h)
            await managementRender(h, "build")
            plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
            plantStageBForTests((live, working) => {
                const target = write === "live" ? live : working
                target.lastManagementSucceeded = !target.lastManagementSucceeded
            })
            if (write === "live") {
                await assert.rejects(read(h, sid), IcmV2LiveWriteViolation)
                assert.ok(takeLiveWriteViolationsForTests().some((path) => path.includes("lastManagementSucceeded")))
            } else {
                const fallback = await read(h, sid)
                assert.equal(fallback.indexed, false, "the planted miss still fell back to the full read")
                assert.deepEqual(takeLiveWriteViolationsForTests(), [])
            }
        } finally { plantStageBForTests(undefined); await close(h) }
    }
})

test("S2 F2: after the read returns, a consumer's unloaded-leaf read throws and is recorded", async () => {
    const h = await fixture(true)
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const result = await read(h, sid)
        assert.equal(result.indexed, true)
        assert.equal(result.lateMiss(), false)
        assert.throws(() => readUnloadedLeaf(result.rawMessages), IcmV2UnloadedBody)
        assert.equal(result.lateMiss(), true, "the miss is recorded as well as thrown")
        assert.equal(result.basis.indexed?.missed(), true, "a retained basis carries the same miss proof")
    } finally { await close(h) }
})

for (const mode of ["throw", "swallow-then-throw", "swallow", "ordinary", "none"] as const)
    test(`S2 F2 render consumer: ${mode === "ordinary" ? "an ordinary error with no miss propagates" : mode === "none" ? "no miss, no retry" : `a late miss (${mode}) discards and re-runs once on a full read`}`, async () => {
        const h = await fixture(true)
        try {
            await compressed(h)
            await managementRender(h, "build")
            let armed = mode !== "none"
            plantLateReadForTests((consumer, messages) => {
                if (consumer !== "render" || !armed) return
                armed = false
                if (mode === "ordinary") throw new Error("ordinary render failure")
                if (mode === "throw") return readUnloadedLeaf(messages)
                try { readUnloadedLeaf(messages) } catch { /* a consumer that swallows the throw */ }
                if (mode === "swallow-then-throw") throw new Error("ordinary failure after a swallowed miss")
            })
            const before = h.services.rowIndex!.stats().fallbacks
            h.clearCalls()
            if (mode === "ordinary") {
                await assert.rejects(managementRender(h, "late"), /ordinary render failure/)
                assert.equal(h.services.rowIndex!.stats().fallbacks, before, "no miss: not converted into a fallback")
                return
            }
            const { entry, rendered } = await managementRender(h, "late")
            assert.ok(rendered.messages.length > 0)
            assert.ok(entry.policy!.observationSpine, "the render published its topology")
            if (mode === "none") {
                assert.equal(h.calls.allBodies, 0)
                assert.equal(h.services.rowIndex!.stats().fallbacks, before)
            } else {
                assert.equal(h.services.rowIndex!.stats().fallbacks, before + 1, "one discard")
                assert.equal(h.calls.allBodies, 1, "one full-read re-run")
            }
        } finally { await close(h) }
    })

test("S2 F2: a demand whose policy inputs moved during hydration declines this attempt without disabling the index", async () => {
    let armed = false
    const h = await fixture(true, { view: (next) => async (...args) => {
        const value = await next(...args)
        if (armed && (args[1] as { bodies?: boolean }).bodies) {
            armed = false
            const slot = h.owner.sessions.get([...h.owner.sessions.keys()][0])!
            // A new prepared-population value (here: absent rather than null) changes what the demand covered.
            slot.preparedPopulation = (slot.preparedPopulation === null ? undefined : null) as never
        }
        return value
    } })
    try {
        const sid = await compressed(h)
        await managementRender(h, "build")
        const slot = h.owner.sessions.get(sid as never)!
        const before = h.services.rowIndex!.stats()
        armed = true
        const declined = await read(h, sid)
        assert.equal(declined.indexed, false, "the moved demand took the full read")
        assert.equal(h.services.rowIndex!.stats().fallbacks, before.fallbacks, "not a miss: no fallback is counted")
        assert.equal(h.services.rowIndex!.available(sid), true, "the index stays enabled")
        assert.ok(h.logs.some((text) => /staged plan or prepared population moved/.test(text)))
        assert.equal((await read(h, sid)).indexed, true, "the next action is indexed again")
    } finally { await close(h) }
})

test("S2 F5: R-89's first-pull stamps treat a held but unmapped row as present (baseline), and only a row the read lacks as absent", async () => {
    const h = await harness(undefined, { rows: [...initialRows(),
        row(20, "sys_note", "system", { text: "a control row that maps to no message" })], rowIndex: false })
    try {
        const sid = [...h.owner.sessions.keys()][0] ?? (await h.prepare()).sessionID
        const view = await h.context.view(sid as never, { presented: false })
        const raw = await h.context.bodies(sid as never, undefined, { presented: false })
        const mapped = mapRows(sid as never, raw as unknown as StoredRow[], view.rows)
        assert.ok(mapped.rowByID.has(id("sys_note") as never), "test premise: the read holds the row")
        assert.ok(!mapped.messages.some((message) => message.info.id === id("sys_note")), "test premise: it maps to no message")
        assert.equal(firstPullStamps(mapped, [id("sys_note")]), undefined, "a present, unmapped dependency takes the full baseline")
        const absent = firstPullStamps(mapped, [id("never_stored")])
        assert.ok(absent?.has(id("never_stored")), "a row the complete read lacks gets the absent stamp")
        const mappedRow = firstPullStamps(mapped, [id("goal")])
        assert.ok(mappedRow && mappedRow.get(id("goal")) !== absent!.get(id("never_stored")), "a mapped row gets its own digest")
    } finally { await h.close() }
})

test("S2 F6 (R-87), cold fix: cold restore selection starts no build and reads as the full path; a warm index declined by an S14 reset reuses its view", async () => {
    const views: Record<string, number> = {}
    for (const arm of ["off", "cold", "warm-reset"] as const) {
        let armed = false
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
            rows: rows(), produceReadingAfterEnrollment: true, rowIndex: arm !== "off",
            // The warm index's refresh pulls on its own cursor: force that one to reset.
            wrapChanges: (next) => (input) => next(armed && input.after !== undefined ? (armed = false, { ...input, after: "expired-cursor" }) : input),
        })
        try {
            await compressed(h)
            const slot = h.owner.sessions.get([...h.owner.sessions.keys()][0])!
            const settled = { ...(await h.prepare()), revision: slot.accounting!.expectedRevision }
            h.services.invalidateSelection(settled.sessionID) // also drops the index
            if (arm === "warm-reset") await h.primeIndex(settled.sessionID)
            h.clearCalls()
            const before = h.services.rowIndex?.stats()
            armed = arm === "warm-reset"
            await h.services.prepareRestoreSelection({ ...settled })
            const after = h.services.rowIndex?.stats()
            if (arm === "cold") {
                assert.equal(after!.seeds - before!.seeds, 0, "restore selection never seeds")
                assert.equal(h.services.rowIndex!.published(settled.sessionID), false)
                assert.equal(h.calls.allBodies, 1, "one shared full read")
            }
            if (arm === "warm-reset") {
                assert.ok(after!.resets - before!.resets >= 1, "test premise: the warm refresh was reset")
                assert.equal(h.services.rowIndex!.entries(settled.sessionID), undefined, "the reset index is unpublished")
            }
            views[arm] = h.calls.view
        } finally { await close(h) }
    }
    assert.equal(views.cold, views.off, `metadata heads: full path ${views.off}, cold with the index wired ${views.cold}`)
    assert.equal(views["warm-reset"], views.off, `a declined warm action reuses its view (${views["warm-reset"]})`)
    assert.ok(views.off <= 2, `R-87: at most two metadata heads (${views.off})`)
})

test("S2 recheck SH4 (R-87): an indexed restore selection reads two metadata heads; a miss retries exactly once on the full read, at most four", async () => {
    const counts: Record<string, { view: number; allBodies: number; hydrations: number; fallbacks: number }> = {}
    for (const arm of ["ordinary", "miss"] as const) {
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
            rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true })
        try {
            await compressed(h)
            const slot = h.owner.sessions.get([...h.owner.sessions.keys()][0])!
            const settled = { ...(await h.prepare()), revision: slot.accounting!.expectedRevision }
            h.services.invalidateSelection(settled.sessionID) // drops the index
            // Cold fix: the derive below is indexed only on an index an earlier management action published.
            await h.primeIndex(settled.sessionID)
            h.clearCalls()
            const before = h.services.rowIndex!.stats()
            // A prefetch gap on a shown row the record branch renders.
            if (arm === "miss") plantDemandGapForTests((ids) => ids.filter((value) => value !== id(`s2_${WORK - 1}`)))
            await h.services.prepareRestoreSelection({ ...settled })
            const after = h.services.rowIndex!.stats()
            counts[arm] = { view: h.calls.view, allBodies: h.calls.allBodies,
                hydrations: after.hydrations - before.hydrations, fallbacks: after.fallbacks - before.fallbacks }
        } finally { await close(h) }
    }
    const { ordinary, miss } = counts
    assert.deepEqual([ordinary.allBodies, ordinary.fallbacks, ordinary.hydrations], [0, 0, 1], `ordinary: one indexed cold action (${JSON.stringify(ordinary)})`)
    assert.ok(ordinary.view <= 2, `R-87: the ordinary cold path reads at most two metadata heads (${ordinary.view})`)
    assert.equal(miss.fallbacks, 1, "test premise: the record branch missed")
    assert.equal(miss.hydrations, 1, "the retry never hydrates again")
    assert.equal(miss.allBodies, 1, "exactly one full-fresh retry")
    assert.ok(miss.view <= 4, `the director's bounded miss-path exception: at most four metadata heads (${miss.view})`)
})

test("S2 recheck 3 R1 (R-87): cold restart continuity reads its domain from the fresh index or the attempt's full read: two metadata heads, at most four with a miss", async (t) => {
    const change = (config: any) => { config.tools.settings.appliedCallPlaceholders = true }
    const counts: Record<string, { views: number[]; fresh: number; fallbacks: number }> = {}
    for (const arm of ["cold", "ordinary", "miss"] as const) {
        // A restart simulation: two fixture lifetimes in ONE test process (not two OS processes). In the first,
        const first = await createA3Fixture({ rowIndex: true, change })
        let snapshot!: Snapshot
        try {
            first.window(12000)
            await first.stage()
            await first.execute()
            await first.prepare("msg_r1_before_restart")
            snapshot = structuredClone(first.core.drive.snapshot())
        } finally { await first.close() }
        assert.ok(decodeIcmV2State(snapshot.state).readingBinding, "PREMISE: the saved binding (R1)")
        // In the second, a later same-model reading R2, never accepted by the first lifetime, is selected cold.
        const h = await createA3Fixture({ snapshot, rowIndex: true, change })
        try {
            assert.ok((await h.context.view(h.sid, { presented: false })).records.length > 0, "PREMISE: records, so the record branch runs")
            const reading = (id: string, created: number) => h.append({ id, type: "assistant", agent: "build", model: a3Model,
                content: [{ type: "text", text: "work" }], finish: "stop", tokens: a3Usage(9000), time: { created, completed: created + 1 } })
            reading("msg_r1_between", 10_000)
            reading("msg_r1_selected", 11_000)
            h.core.drive.reading({ assistantMessageID: "msg_r1_selected" as any, tokens: a3Usage(9000) })
            h.window(12000)
            // Cold fix: a restart has no index and restore selection starts none (full read, both arms equal);
            // the indexed continuity path is that of an index an earlier management action published.
            if (arm !== "cold") await h.primeIndex()
            const rows = h.services.rowIndex!, fresh = rows.fresh.bind(rows)
            let freshCalls = 0
            ;(rows as { fresh: typeof fresh }).fresh = async (...args) => { freshCalls++; return fresh(...args) }
            // A prefetch gap on a shown row the record branch renders (not the continuity guard's metadata).
            if (arm === "miss") plantDemandGapForTests((ids) => ids.filter((value) => value !== "msg_r1_between"))
            await h.prepare("msg_r1_after_restart")
            counts[arm] = { views: [...h.selectionViews], fresh: freshCalls, fallbacks: rows.stats().fallbacks }
        } finally { plantDemandGapForTests(undefined); await h.close() }
    }
    const { cold, ordinary, miss } = counts
    t.diagnostic(JSON.stringify(counts))
    assert.equal(cold.fallbacks, 0, "a true cold restart has no index: no miss path")
    assert.ok(cold.views[0] <= 2, `cold: the shared full read keeps two metadata heads (${JSON.stringify(cold.views)})`)
    assert.ok(ordinary.fresh >= 1 && miss.fresh >= 1, `PREMISE: the continuity domain was read in both arms (${ordinary.fresh}, ${miss.fresh})`)
    assert.equal(ordinary.fallbacks, 0)
    assert.ok(miss.fallbacks >= 1, "PREMISE: the cold record branch missed")
    assert.ok(ordinary.views[0] <= 2, `R-87: the cold selection reads at most two metadata heads (${JSON.stringify(ordinary.views)})`)
    assert.ok(miss.views[0] <= 4, `the bounded miss-path exception: at most four (${JSON.stringify(miss.views)})`)
    // This cold path holds a prepared head, which the retry reuses; its continuity domain is the full raw read the
    assert.ok(miss.views[0] <= 3, `the retry reuses its head and reads no extra one (${JSON.stringify(miss.views)})`)
})
for (const mode of ["thrown-miss", "ordinary"] as const)
    test(`S2 F2 lifecycle restore consumer: ${mode === "thrown-miss" ? "a late miss re-runs the restoration once on a full read" : "an ordinary error with no miss propagates"}`, async () => {
        const h = await fixture(true)
        try {
            const sid = await compressed(h)
            h.services.forget(sid as never)
            h.owner.sessions.clear()
            // Cold fix: restoration uses an index only when one is published (it never starts a build).
            await h.primeIndex(sid)
            let armed = true, reached = false
            plantLateReadForTests((consumer) => {
                if (consumer !== "restore" || !armed) return
                armed = false; reached = true
                if (mode === "ordinary") throw new Error("ordinary restore failure")
                throw new IcmV2UnloadedBody(id("s2_0"), "content.0.text")
            })
            if (mode === "ordinary") {
                await assert.rejects(h.prepare(), /ordinary restore failure/)
                assert.equal(h.services.rowIndex!.stats().fallbacks, 0)
                return
            }
            h.clearCalls()
            await h.prepare()
            assert.equal(reached, true, "test premise: the cold restore read through the index")
            assert.equal(h.services.rowIndex!.stats().fallbacks, 1, "one discard")
            assert.ok(h.calls.allBodies >= 1, "the restoration re-ran on the full read")
            assert.ok(h.owner.sessions.get(sid as never)?.policy, "the restored policy is published")
        } finally { await close(h) }
    })
// Gap Phase 2 G5 seeds at the cold restore for a session with records (tests/host-v2-gap2-g5.test.ts). This is the
// seed-off arm: the cold-fix rule it replaces (cold paths never seed; the first management render does).
test("cold fix (G5 seed off): a cold first request and a cold lifecycle restore seed no index; the first management render seeds it from its own full read; a session that never manages holds none", async () => {
    setColdSeedForTests(false)
    const h = await fixture(true)
    try {
        const sid = await compressed(h)
        const rows = h.services.rowIndex!
        // compressed() ran tools and preparations only; tools stay on the full read and start nothing.
        assert.equal(rows.stats().seeds, 0, "no management render yet: no index")
        // A cold restart of this session's owner entry (the lifecycle restore and restore selection).
        h.services.forget(sid as never)
        h.owner.sessions.clear()
        h.clearCalls()
        await h.prepare()
        assert.equal(rows.stats().seeds, 0, "neither the cold restore nor the cold restore selection seeds")
        assert.equal(rows.published(sid), false, "a session that has not managed holds no index")
        assert.ok(h.calls.allBodies >= 1, "the cold path read in full, as before S2")
        // The first management-state action declines and seeds the index from its own full read.
        h.clearCalls()
        const first = await managementRender(h, "first")
        assert.ok(first.rendered.messages.length > 0)
        assert.equal(rows.stats().seeds, 1, "one seed, from the first management render")
        assert.equal(h.calls.allBodies, 1, "that render itself read in full")
        assert.ok(h.indexIO.bodies <= 1, `the seed read no history of its own: only the delta since its capture (${h.indexIO.bodies} body calls)`)
        assert.ok(rows.published(sid), "the seed published")
        // The next management render is indexed.
        h.clearCalls()
        const hydrations = rows.stats().hydrations
        await managementRender(h, "second")
        assert.equal(h.calls.allBodies, 0, "the next management render reads through the index")
        assert.equal(rows.stats().hydrations, hydrations + 1)
        assert.equal(rows.stats().seeds, 1, "no second seed")
    } finally { await close(h); setColdSeedForTests(true) }
})
for (const arm of ["none", "capture", "construct", "delta", "full-read", "readiness"] as const)
    test(`C2 review F1: ${arm === "none" ? "positive control, the first management render seeds" : arm === "full-read" || arm === "readiness" ? `a genuine ${arm} error still propagates` : `a failed seed ${arm} declines seeding; the action completes its own full read`}`, async () => {
        let armed = false
        const h = await fixture(true, {
            changesRevision: (next) => async (input) => {
                if (armed && (arm === "capture" || arm === "readiness")) throw new Error("probe capture")
                return next(input)
            },
            changes: (next) => (async (input: any) => {
                if (armed && arm === "delta") throw new Error("probe delta")
                return next(input)
            }) as typeof next,
            bodies: (next) => async (...args) => {
                if (armed && arm === "full-read" && args[1] === undefined) throw new Error("probe full-read")
                return next(...args)
            },
        })
        try {
            const sid = await compressed(h)
            const rows = h.services.rowIndex!
            if (arm === "construct") plantSeedFaultForTests(() => { throw new Error("probe construct") })
            armed = true
            h.clearCalls()
            if (arm === "full-read") {
                await assert.rejects(managementRender(h, "first"), /probe full-read/)
                assert.equal(rows.published(sid), false)
                return
            }
            if (arm === "readiness") {
                // The capture fails AND the action is no longer current: the readiness refusal is not swallowed.
                const entry = h.owner.sessions.get(sid as never)!
                await assert.rejects(readPolicyView(h.context as never, sid as never, entry as never, h.config, h.logger, undefined,
                    () => { throw new Error("probe readiness") }, undefined, false, true, rows), /probe readiness/)
                assert.equal(rows.published(sid), false)
                return
            }
            const { rendered } = await managementRender(h, "first")
            assert.ok(rendered.messages.length > 0, "the action completed")
            assert.equal(h.calls.allBodies, 1, "with its own single full read")
            const stats = rows.stats()
            if (arm === "none") {
                assert.equal(rows.published(sid), true, "positive control: the seed published")
                assert.equal(stats.seedFailures, 0)
            } else {
                assert.equal(rows.published(sid), false, "no index from a failed seed")
                assert.equal(stats.retainedBytes, 0, "and no bytes held")
                if (arm !== "delta") assert.equal(stats.seedFailures, 1, "counted as a seed failure")
                else assert.ok(stats.unbuilt >= 1, "the finish failed after construction: unbuilt")
            }
        } finally { plantSeedFaultForTests(undefined); await close(h) }
    })
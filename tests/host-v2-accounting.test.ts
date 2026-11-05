import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, fixtureRows, tokens } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createSessionState } from "../lib/state/state"
import { getCapacityThresholdPct } from "../lib/state/context-count"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import {
    bindCapacity, knownWindow, ensureAccountingFacts,
    observeAccountingCommit, creditAfterReading,
    observeStateOnlyAccountingCommit,
    pruneAccountingFacts, refreshAccountingFacts,
} from "../lib/host/v2/accounting-facts"
import type { Reading } from "../lib/host/v2/owner-contract"
import { resumeAccumulation } from "../lib/host/v2/state"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"

const reading = (seq: number, input: number, revision?: number): Reading => ({
    assistantMessageID: `msg_${seq}` as Reading["assistantMessageID"],
    seq, tokens: tokens(input), ...(revision === undefined ? {} : { revision }),
})
function slot() {
    const value = createIcmV2SessionState()
    value.policy = createSessionState()
    return value
}
test("T-ACC capacity: Core ceiling wins over both token and percent buffers", () => {
    const state = createSessionState()
    for (const buffer of [20_000, "20%"] as const) {
        bindCapacity(state, { ...facts().capacity, input: 90_000, ceiling: 67_000, buffer })
        assert.equal(state.contextAwareness.usableCapacity, 67_000)
        assert.equal(state.modelInputLimit, 90_000)
        assert.equal(getCapacityThresholdPct(state, 33_500), 50)
    }
})
test("T-ACC capacity: finite-positive rule, unknown ceiling never opens capacity", () => {
    const state = createSessionState()
    for (const unknown of [Infinity, NaN, 0, -1]) {
        assert.equal(knownWindow(unknown), false)
        bindCapacity(state, { ...facts().capacity, ceiling: unknown, input: unknown })
        assert.equal(state.modelInputLimit, facts().capacity.context)
        assert.equal(state.contextAwareness.usableCapacity, Infinity)
        assert.equal(getCapacityThresholdPct(state, 100_000), 0)
    }
    bindCapacity(state, { ...facts().capacity, context: 0, input: 50_000 })
    assert.equal(state.modelInputLimit, 50_000)
    bindCapacity(state, { ...facts().capacity, context: 0, input: 0, ceiling: Infinity })
    assert.equal(state.modelInputLimit, undefined)
    assert.equal(state.modelContextLimit, undefined)
})
test("T-ACC revision gate: one initial read, no ordinary read, one explained refresh", async () => {
    const core = createFake(fixtureRows().filter((row) => row.seq <= 25), { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const value = slot(), reads: unknown[] = [], logs: string[] = []
    const observed = {
        ...core.domain,
        view: async (...args: Parameters<typeof core.domain.view>) => {
            reads.push(args[1]); return core.domain.view(...args)
        },
    }
    await ensureAccountingFacts(observed, value, facts(base), (message) => logs.push(message))
    assert.equal(reads.length, 1)
    await ensureAccountingFacts(observed, value, facts(base), (message) => logs.push(message))
    assert.equal(reads.length, 1)
    const changed = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" }, records: [], delta: { total: 7, pre: 5, post: 2 },
    })
    assert.ok(changed.ok)
    await ensureAccountingFacts(observed, value, facts(changed.revision), (message) => logs.push(message))
    assert.equal(reads.length, 2)
    assert.deepEqual(reads[1], { presented: false, bodies: true, boundary: facts().model })
    assert.deepEqual(logs, ["ICM accounting revision refresh"])
    assert.equal(value.accounting!.commits.get(changed.revision)?.authorSeq, 24)
})
test("T-ACC reading binding: unbound fork/import reading earns no removal credit", () => {
    const value = slot()
    value.accounting = { expectedRevision: 0, commits: new Map(), carriers: new Map(), retired: new Set() }
    observeAccountingCommit(value, {
        base: 0, revision: 2, authorSeq: 10, deltaStale: false, delta: { total: 20, pre: 18, post: 2 },
    })
    assert.deepEqual(creditAfterReading(value.accounting, reading(10, 100)), { total: 0, pre: 0, post: 0 })
    assert.deepEqual(creditAfterReading(value.accounting, reading(10, 100, 1)), { total: 20, pre: 18, post: 2 })
    assert.deepEqual(creditAfterReading(value.accounting, reading(10, 100, 2)), { total: 0, pre: 0, post: 0 })
})
test("T-ACC corrections: correction replaces original, never earns a second credit", () => {
    const value = slot()
    value.accounting = { expectedRevision: 0, commits: new Map(), carriers: new Map(), retired: new Set() }
    observeAccountingCommit(value, {
        base: 0, revision: 2, authorSeq: 10, deltaStale: true, delta: { counter: "legacy-claude2", total: 99, pre: 90, post: 9 },
    })
    assert.equal(creditAfterReading(value.accounting, reading(10, 100, 1)).total, 0)
    observeAccountingCommit(value, {
        base: 2, revision: 3, authorSeq: 10, deltaStale: false,
        delta: { correctsRevision: 2, value: { counter: "legacy-claude2", total: 20, pre: 18, post: 2 } },
    })
    assert.deepEqual(creditAfterReading(value.accounting, reading(10, 100, 1)), { total: 20, pre: 18, post: 2 })
    assert.equal(creditAfterReading(value.accounting, reading(10, 100, 2)).total, 0)
})
test("T-ACC restart: token anchor rebuild is not a row-sequence accumulation", () => {
    assert.deepEqual(resumeAccumulation(75, 180), { counter: 105, anchor: 75 })
    assert.deepEqual(resumeAccumulation(200, 180), { counter: 0, anchor: 200 })
    assert.deepEqual(resumeAccumulation(null, 180), { counter: 0, anchor: 180 })
})

test("T-ACC own commit: a mismatched base cannot hide an intervening Core revision", () => {
    const value = slot()
    value.accounting = { expectedRevision: 1, commits: new Map(), carriers: new Map(), retired: new Set() }
    observeAccountingCommit(value, {
        base: 2, revision: 3, authorSeq: 10, deltaStale: false, delta: { total: 20, pre: 18, post: 2 },
    })
    assert.equal(value.accounting.expectedRevision, 1)
    assert.equal(value.accounting.commits.size, 0)
    observeAccountingCommit(value, {
        base: 1, revision: 2, authorSeq: 10, deltaStale: false, delta: { total: 20, pre: 18, post: 2 },
    })
    assert.equal(value.accounting.expectedRevision, 2)
    assert.equal(value.accounting.commits.size, 1)
})

test("T-ACC revision repair: a missed revert drops dead commit credits", async () => {
    const rows = fixtureRows().filter((row) => row.seq <= 25)
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const commit = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" }, records: [], delta: { total: 20, pre: 18, post: 2 },
    })
    assert.ok(commit.ok)
    const value = slot()
    await ensureAccountingFacts(core.domain, value, facts(commit.revision), () => {})
    assert.equal(creditAfterReading(value.accounting!, reading(1, 100, 0)).total, 20)
    await core.drive.revert(24) // No lifecycle observer attached to the draft.
    const current = (await core.domain.view(SESSION, { presented: false })).revision
    await ensureAccountingFacts(core.domain, value, facts(current), () => {})
    assert.equal(value.accounting!.commits.has(commit.revision), false)
    assert.equal(creditAfterReading(value.accounting!, reading(1, 100, 0)).total, 0)
})

test("T-ACC context phase write: explained revision changes neither credit nor carrier facts", async () => {
    const value = slot()
    value.accounting = { expectedRevision: 1, commits: new Map(), carriers: new Map(), retired: new Set() }
    observeAccountingCommit(value, {
        base: 1, revision: 2, authorSeq: 10, deltaStale: false, delta: { total: 20, pre: 18, post: 2 },
    }, [{ id: "carrier", anchorSeq: 1, revision: 2 }])
    const credits = creditAfterReading(value.accounting, reading(10, 100, 1))
    assert.equal(observeStateOnlyAccountingCommit(value, 2, { ok: true, revision: 3 }), true)
    assert.equal(value.accounting.expectedRevision, 3)
    assert.equal(value.accounting.commits.size, 1)
    assert.deepEqual([...value.accounting.carriers.keys()], ["carrier"])
    assert.deepEqual(creditAfterReading(value.accounting, reading(10, 100, 1)), credits)
    assert.equal(observeStateOnlyAccountingCommit(value, 3, {
        ok: false, rejected: [{ code: "stale-base" }],
    }), false)
    assert.equal(observeStateOnlyAccountingCommit(value, 4, { ok: true, revision: 5 }), false)
    assert.equal(value.accounting.expectedRevision, 3)
    assert.equal(observeStateOnlyAccountingCommit(slot(), 0, { ok: true, revision: 1 }), false)
    // No Core read is hidden in the observer. Its caller's next gate remains quiet.
    // AccountingCore now also carries `bodies` (the handover-boundary mark read of a refresh). A quiet
    // gate must not reach it either, so every stub here refuses a raw read.
    const noBodies = async () => { throw new Error("unexpected raw body read") }
    await ensureAccountingFacts({
        view: async () => { throw new Error("state-only write was not explained") },
        readings: async () => { throw new Error("unexpected re-derivation") },
        bodies: noBodies,
    }, value, facts(3), () => {})
    await ensureAccountingFacts({
        view: async () => { throw new Error("the sent load was incorrectly advanced to the state-only head") },
        readings: async () => { throw new Error("unexpected re-derivation") },
        bodies: noBodies,
    }, value, facts(2), () => {})
    assert.equal(value.accounting.presentationRevision, 2)
    await assert.rejects(ensureAccountingFacts({
        view: async () => { throw new Error("older presentation needs refresh") },
        readings: async () => [],
        bodies: noBodies,
    }, value, facts(1), () => {}), /older presentation needs refresh/)
})

test("T-ACC pending facts: queries are read-only; explicit pruning guards a reading regression", () => {
    const value = slot()
    value.accounting = { expectedRevision: 2, commits: new Map([[2, {
        revision: 2, authorSeq: 10, deltaStale: false, delta: { total: 20, pre: 18, post: 2 },
    }]]), carriers: new Map(), retired: new Set(), restorations: [{ revision: 2, targets: [], carriers: ["ctx_old"] }] }
    assert.equal(creditAfterReading(value.accounting, reading(10, 100, 2)).pre, 0)
    assert.equal(value.accounting.commits.size, 1)
    assert.equal(creditAfterReading(value.accounting, reading(10, 100, 1)).pre, 18)
    pruneAccountingFacts(value.accounting, reading(10, 100, 2))
    assert.equal(value.accounting.commits.size, 0)
    assert.deepEqual(value.accounting.restorations, [])
    assert.throws(() => creditAfterReading(value.accounting!, reading(10, 100, 1)), /lifecycle repair/)
    assert.throws(() => pruneAccountingFacts(value.accounting!, reading(10, 100, 1)), /lifecycle repair/)
    // Full replacement resets the monotonic boundary; restoration reconstruction
    // is separately required from the same lifecycle view when effects survive.
    const view = { revision: 1, rows: [], records: [], commits: [], template: null }
    refreshAccountingFacts(value, view)
    assert.equal(value.accounting!.prunedThrough, undefined)
    assert.deepEqual(value.accounting!.restorations, [])
    assert.doesNotThrow(() => creditAfterReading(value.accounting!, reading(10, 100, 1)))
})

test("T-ACC M2c consumer contract: pinned heads and all transitions replace the local event interface", async () => {
    const source = fixtureRows().find((row) => row.message.type === "assistant" &&
        row.message.content.some((item) => item.type === "tool" && !item.executed && item.state.status === "completed"))!
    assert.ok(source)
    if (source.message.type !== "assistant") throw new Error("fixture")
    const tool = source.message.content.find((item) => item.type === "tool" && !item.executed && item.state.status === "completed")!
    if (tool.type !== "tool") throw new Error("fixture")
    const core = createFake([source, fixtureRows().findLast((row) => row.seq > source.seq)!], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const placeholder = { value: "[applied]" }, target = { messageID: source.message.id, callID: tool.id }
    const first = await core.domain.commit(SESSION, { base, author: { kind: "operator" }, records: [
        { id: "input-1", kind: "replace", target, field: "tool.input", value: placeholder, meta: { kind: "applied-call" } },
    ] })
    assert.ok(first.ok)
    const restored = await core.domain.commit(SESSION, { base: first.revision, author: { kind: "operator" }, records: [],
        retire: ["input-1"], delta: { total: 0, pre: 0, post: 0 } })
    assert.ok(restored.ok)
    const hiddenAgain = await core.domain.commit(SESSION, { base: restored.revision, author: { kind: "operator" }, records: [
        { id: "input-2", kind: "replace", target, field: "tool.input", value: placeholder, meta: { kind: "applied-call" } },
    ] }) // Deliberately no supersede edge: a birth must still be visible to accounting.
    assert.ok(hiddenAgain.ok)
    const input = await readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: hiddenAgain.revision },
        { afterRevision: first.revision })
    assert.equal(input.revision, hiddenAgain.revision)
    assert.equal(input.afterRevision, first.revision)
    assert.equal(input.calls.length, 1)
    const call = input.calls[0]
    assert.equal(call.messageID, source.message.id)
    assert.equal(call.seq, source.seq)
    assert.equal(call.callID, tool.id)
    assert.deepEqual(call.full, tool.state.input)
    assert.deepEqual(call.atReading?.value, placeholder)
    assert.deepEqual(call.current?.value, placeholder)
    assert.equal(call.atReading?.recordID, "input-1")
    assert.equal(call.current?.recordID, "input-2")
    assert.deepEqual(call.transitions.map((transition) => [transition.revision, transition.hasDelta, transition.deltaStale]),
        [[restored.revision, true, false], [hiddenAgain.revision, false, false]])
    await assert.rejects(readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: restored.revision }), /revision/)
    // This checks the REAL pull contract, not a pricer, a valid numeric delta,
    // provider binding, or an end-to-end M2a request. Notifications are not used.
})

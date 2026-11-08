/**
 * Gap Phase 2 G4-A (design c5605ef section 2; review 47ecc86e section 5): a cold preparation's lifecycle restore
 * takes its restore selection's decoded records, once, when every decode argument is equal (the same physical raw
 * array D2 shares, the same scoped view, handover, companions, high-water and record lists), and decodes as today
 * otherwise. The products are private clones taken before the derive uses its own; test mode decodes afresh.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { coldDecodeKey, matchColdDecode, plantColdDecodeOfferForTests, setColdDecodeShareForTests, type ColdDecodeOffer } from "../lib/host/v2/cold-decode"
import { harness, id, type ServicesFixture } from "./host-v2-services-fixture"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { compressed, rows } from "./host-v2-costfix-s2-scene"

type Arm = "shared" | "updated" | "retired"
/** A session with records, then a cold restart of its owner entry (D2's scenario). */
async function coldRestart(arm: Arm, before?: (h: ServicesFixture, sid: string) => Promise<void>) {
    setHostToolBinding(V2_HOST_BINDING)
    let handoff = false
    let h!: ServicesFixture
    h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true,
        wrapChanges: (next) => (async (input: any) => {
            // The restore's handoff pull: an old row updated between the shared read and the restore.
            if (handoff && input.after !== undefined) {
                handoff = false
                if (arm === "updated") {
                    const target = h.core.drive.snapshot().rows.findLast((entry) => (entry.message as any).content?.some((part: any) => part.type === "tool" && part.name === "read"))!
                    const content = (target.message as any).content.map((item: any) => item.type === "tool" && item.name === "read"
                        ? { ...item, state: { ...item.state, input: { ...item.state.input, path: "g4a-updated.ts" } } } : item)
                    ;(target as any).message = { ...target.message, content }
                }
            }
            return next(input)
        }) as typeof next,
    })
    const sid = await compressed(h)
    if (arm === "retired") {
        // Another writer retires a live management record: the history's applicable sets then differ.
        const view = await h.context.view(sid as never, { presented: false })
        const victim = view.records.find((entry: any) => !entry.retired && entry.kind === "carrier") ?? view.records.find((entry: any) => !entry.retired)
        assert.ok(victim, "a record to retire")
        const result = await h.context.commit(sid as never, { base: view.revision, author: { kind: "preparation" }, records: [], retire: [victim!.id], state: view.state } as any)
        assert.ok((result as any).ok, JSON.stringify(result))
    }
    await before?.(h, sid)
    h.services.forget(sid as never)
    h.owner.sessions.clear()
    h.clearCalls()
    const seen: Array<{ text: string; data: any }> = []
    const debug = h.logger.debug
    h.logger.debug = (text: string, data: any) => { seen.push({ text, data }); return debug(text, data) }
    handoff = true
    try { await h.prepare() } finally { h.logger.debug = debug }
    const decode = seen.find((entry) => /^ICM cold decode (shared|not shared)$/.test(entry.text))
    return { h, sid, decode, seen }
}
const restored = (h: ServicesFixture, sid: string) => {
    const state = h.services.getState(sid), entry = h.owner.sessions.get(sid as never)
    return structuredClone({ graph: state.outputAuthority, regions: state.manage.regionRevisions, evidence: state.manage.regionEvidence,
        latest: entry?.latestViewRevision, tools: [...state.toolParameters.values()].map((tool: any) => tool.parameters?.path).filter(Boolean).sort() })
}
async function control(arm: Arm) {
    setColdDecodeShareForTests(false)
    try { const c = await coldRestart(arm); try { return { decode: c.decode, state: restored(c.h, c.sid) } } finally { await c.h.close() } }
    finally { setColdDecodeShareForTests(true) }
}

test("gap G4-A: the lifecycle restore takes the cold derive's decode, and restores exactly what its own decode restores", async () => {
    const r = await coldRestart("shared")
    try {
        assert.equal(r.decode?.text, "ICM cold decode shared", JSON.stringify(r.decode))
        assert.equal(r.decode?.data.graph, true)
        assert.equal(r.h.calls.allBodies, 1, "D2: one full read")
        const c = await control("shared")
        assert.equal(c.decode, undefined, "calibration: the control (G4-A off: no copy, no offer) decodes in the restore")
        assert.deepEqual(restored(r.h, r.sid), c.state, "the same restored graph, regions, evidence, revision and tool cache")
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G4-A: an old row updated between the shared read and the restore gives another raw array, so the restore decodes", async () => {
    const r = await coldRestart("updated")
    try {
        assert.equal(r.decode?.text, "ICM cold decode not shared")
        assert.equal(r.decode?.data.reason, "raw rows")
        const c = await control("updated")
        assert.deepEqual(restored(r.h, r.sid), c.state)
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G4-A: a retired record makes the history's applicable sets differ: only the graph is shared, history decodes", async () => {
    const r = await coldRestart("retired")
    try {
        assert.equal(r.decode?.data.graph, true, JSON.stringify(r.decode))
        assert.equal(r.decode?.data.history, false)
        assert.equal(r.decode?.data.reason, "history applicable set")
        const c = await control("retired")
        assert.deepEqual(restored(r.h, r.sid), c.state)
    } finally { await r.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G4-A: the offer is a private clone taken before the derive uses its own products: nothing is lent", async () => {
    let seen: { original: any; offer: ColdDecodeOffer } | undefined
    plantColdDecodeOfferForTests((original, offer) => { seen = { original, offer } })
    let r: Awaited<ReturnType<typeof coldRestart>> | undefined
    try {
        r = await coldRestart("shared")
        assert.ok(seen, "the cold derive offered its decode")
        const { original, offer } = seen!
        assert.equal(r.decode?.text, "ICM cold decode shared")
        for (const key of ["graph", "regions", "evidence", "carriers"] as const) {
            assert.notEqual(offer.graph[key], original.graph[key], `graph.${key} is not lent`)
            assert.notEqual(offer.history[key], original.history[key], `history.${key} is not lent`)
        }
        // A later write into the restore's own products leaves the derive's untouched.
        const before = structuredClone(original.graph.regions)
        ;(offer.graph.regions as any).g4a_probe = []
        assert.deepEqual(original.graph.regions, before)
        // The restore installed its taken graph as live, shared-with-valuation state (test mode freezes that).
        assert.ok(Object.isFrozen(offer.graph.graph) || Object.isFrozen(r.h.services.getState(r.sid).outputAuthority), "premise: the taken products are in use")
        assert.equal(Object.isFrozen(original.graph.graph), false, "the derive's own graph is not the restore's")
    } finally { plantColdDecodeOfferForTests(undefined); await r?.h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G4-A: test mode decodes afresh, so a shared product that differs fails its restore", async () => {
    // A planted gap: the offer is corrupted after it is made, as a missed key input would leave it.
    plantColdDecodeOfferForTests((_original, offer) => { offer.graph.graph.nextCompressBlockId += 7 })
    try { await assert.rejects(coldRestart("shared"), /shared cold decode differs from a fresh decode/) }
    finally { plantColdDecodeOfferForTests(undefined); setHostToolBinding(V1_HOST_BINDING) }
})

test("gap G4-A unit: each decode argument is part of the key", () => {
    const view: any = { revision: 4, enrolledSeq: 1, owner: "icm", fork: undefined, template: null, population: { boundary: 1, skipped: [] },
        rows: [{ seq: 1, id: "m1", type: "user", keepOnly: false, ordinal: 1 }], records: [{ id: "r1", kind: "omit" }, { id: "r2", kind: "omit", retired: { reason: "owner", rev: 3 } }], commits: [] }
    const raw = [{ id: "m1" }], live = [{ id: "r1" }]
    const key = coldDecodeKey(view, null, [], 0, live, view.records)
    const offer: ColdDecodeOffer = { raw, key, graph: { tag: "graph" } as any, history: { tag: "history" } as any, decodeMs: { graph: 1, history: 1 }, cloneMs: 0 }
    assert.deepEqual(matchColdDecode(offer, raw, coldDecodeKey(structuredClone(view), null, [], 0, live, view.records)), { graph: offer.graph, history: offer.history },
        "equal by value, not by object")
    const reason = (raw2: unknown[], key2: ReturnType<typeof coldDecodeKey>) => matchColdDecode(offer, raw2, key2).reason
    assert.equal(reason([{ id: "m1" }], key), "raw rows", "the same rows in another array are not proved the same read")
    assert.equal(reason(raw, coldDecodeKey(view, 1, [], 0, live, view.records)), "handover")
    assert.equal(reason(raw, coldDecodeKey(view, null, [], 1, live, view.records)), "high-water")
    assert.equal(reason(raw, coldDecodeKey(view, null, [2], 0, live, view.records)), "companions")
    assert.equal(reason(raw, coldDecodeKey(view, null, [], 0, [], view.records)), "graph entries")
    for (const field of ["revision", "enrolledSeq", "owner", "template", "population", "rows", "records", "commits", "fork"] as const) {
        const other = structuredClone(view)
        other[field] = field === "revision" || field === "enrolledSeq" ? 9 : field === "owner" ? "other" : field === "template" ? { prefix: "x" }
            : field === "population" ? { boundary: 2, skipped: [] } : field === "fork" ? { parent: "p", through: 1 } : [...view[field], { seq: 9, id: "x" }]
        assert.equal(reason(raw, coldDecodeKey(other, null, [], 0, live, view.records)), "view", field)
    }
    const partial = matchColdDecode(offer, raw, coldDecodeKey(view, null, [], 0, live, live))
    assert.equal(partial.graph, offer.graph); assert.equal(partial.history, undefined); assert.equal(partial.reason, "history applicable set")
    assert.equal(matchColdDecode(undefined, raw, key).reason, "no offer")
})

/** Review c747e685 F1: G4-A's optional copy fails only for the new two-field `{graph, history}` product copy. */
function faultCopies(fail: boolean) {
    const original = globalThis.structuredClone
    const counted = { copies: 0 }
    globalThis.structuredClone = ((value: any, options?: any) => {
        if (value && typeof value === "object" && Object.keys(value).length === 2 && "graph" in value && "history" in value) {
            counted.copies++
            if (fail) throw new DOMException("review F1: optional G4 copy unavailable", "DataCloneError")
        }
        return original(value, options)
    }) as typeof structuredClone
    return { counted, restore: () => { globalThis.structuredClone = original } }
}

test("review F1: an optional G4-A copy fault discards the offer; the cold restore succeeds as without G4-A", async () => {
    let fault: ReturnType<typeof faultCopies> | undefined
    try {
        const r = await coldRestart("shared", async () => { fault = faultCopies(true) })
        try {
            fault!.restore()
            assert.equal(fault!.counted.copies, 1, "the optional copy was reached and failed")
            assert.ok(r.h.owner.sessions.get(r.sid as never)?.policy, "the cold restore succeeded")
            assert.ok(r.seen.some((entry) => entry.text === "ICM cold decode not offered; the restore decodes"), "discarded, with its reason")
            assert.equal(r.decode, undefined, "no offer reached the restore, which decoded itself")
            const c = await control("shared")
            assert.deepEqual(restored(r.h, r.sid), c.state, "the restore equals the decode-only control")
        } finally { await r.h.close() }
    } finally { fault?.restore(); setHostToolBinding(V1_HOST_BINDING) }
})

test("review F1: a fault while taking or matching the offer decodes afresh; the cold restore succeeds", async () => {
    plantColdDecodeOfferForTests((_original, offer) => {
        ;(offer as any).key = new Proxy({}, { get() { throw new Error("review F1: offer key unreadable") } })
    })
    try {
        const r = await coldRestart("shared")
        try {
            assert.ok(r.h.owner.sessions.get(r.sid as never)?.policy, "the cold restore succeeded")
            const line = r.seen.find((entry) => entry.text === "ICM cold decode not shared")
            assert.equal(line?.data?.reason, "offer unavailable")
            const c = await control("shared")
            assert.deepEqual(restored(r.h, r.sid), c.state)
        } finally { await r.h.close() }
    } finally { plantColdDecodeOfferForTests(undefined); setHostToolBinding(V1_HOST_BINDING) }
})

test("review F1: a genuine record-codec refusal still refuses (sharing on, with and without the copy fault)", async () => {
    for (const fail of [false, true]) {
        setHostToolBinding(V2_HOST_BINDING)
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true })
        const fault = faultCopies(fail)
        try {
            await h.prepare()
            const base = await h.core.domain.view(SESSION, { presented: false })
            // M1b rejects this Core-valid block-label collision during graph certification (host-v2-driver-services).
            const result = await h.core.domain.commit(SESSION, { base: base.revision, author: { kind: "operator" }, records: [
                { id: "older_carrier", kind: "carrier", anchor: id("body"), text: "Predecessor summary", meta: { v: 2, kind: "legacy-compress", blockId: 1 } },
                { id: "current_carrier", kind: "carrier", anchor: id("body"), text: "Successor summary", meta: { v: 2, kind: "legacy-compress", blockId: 2 } },
                { id: "colliding_carrier", kind: "carrier", anchor: id("body"), text: "Independent colliding summary", meta: { v: 2, kind: "legacy-compress", blockId: 3 } },
            ], supersede: [{ by: "current_carrier", ids: ["older_carrier"] }] } as any)
            assert.equal(result.ok, true, JSON.stringify(result))
            await assert.rejects(h.services.toolBridge.readPolicyView(SESSION), CoreRecordReadRefusal, `the full read's refusal propagates (fault ${fail})`)
            h.services.forget(SESSION)
            h.owner.sessions.clear()
            const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
            const f = { ...facts(revision), reading: h.reading, notices: { requestOnly: "allow" as const, source: "user" as const },
                capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } }
            await assert.rejects(h.services.prepareRestoreSelection(f as any), CoreRecordReadRefusal, `the derive's refusal propagates (fault ${fail})`)
            assert.equal(fault.counted.copies, 0, "the refusal precedes the optional copy")
        } finally { fault.restore(); await h.close(); setHostToolBinding(V1_HOST_BINDING) }
    }
})
test("review c747e685 S1: with G4-A off the derive copies and offers nothing (the pre-G4-A cost baseline)", async () => {
    let counter: ReturnType<typeof faultCopies> | undefined
    setColdDecodeShareForTests(false)
    try {
        const r = await coldRestart("shared", async () => { counter = faultCopies(false) })
        try {
            counter!.restore()
            assert.equal(counter!.counted.copies, 0, "no product copy")
            assert.equal(r.decode, undefined, "no offer")
        } finally { await r.h.close() }
    } finally { counter?.restore(); setColdDecodeShareForTests(true); setHostToolBinding(V1_HOST_BINDING) }
    // Control: on, the derive pays exactly one product copy.
    const on = await coldRestart("shared", async () => { counter = faultCopies(false) })
    try { counter!.restore(); assert.equal(counter!.counted.copies, 1) } finally { await on.h.close(); counter?.restore(); setHostToolBinding(V1_HOST_BINDING) }
})

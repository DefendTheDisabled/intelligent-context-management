/** CP-ctx-099 §8 items 1-5: the cache anchor service as pure functions over a synthetic request, sources and basis. */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    boundTable, createCacheAnchors, footprint, operationTargets, PENDING_DISPATCH_CAP, queueKey, selectAnchor, stagedBound,
} from "../lib/host/v2/cache-anchor"

// The request: msg1 (user, seq 1); msg2 (assistant, call c2) and its result; carrier ctx_k5 (block 5, anchorSeq 3,
// covering rows 3-4); msg6 (assistant, call c6) and its result; msg7 (user); msg8 (assistant, staging call s8) and its
// result. Row msg9 is a user `!` shell row the raw index maps to call sh9.
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const system = () => ({ role: "system", content: [{ type: "text", text: "update" }] }) as any
const assistant = (...calls: string[]) => ({ role: "assistant", content: [{ type: "text", text: "a" },
    ...calls.map((id) => ({ type: "tool-call", id, name: "read", input: {} }))] }) as any
const result = (id: string) => ({ role: "tool", content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: "r" } }] }) as any
const raw = (id: string, ...calls: string[]) => ({ info: { id, role: calls.length ? "assistant" : "user" },
    parts: calls.map((callID, index) => ({ id: `${id}_p${index}`, type: "tool", tool: callID.startsWith("sh") ? "shell" : "read", callID,
        state: { status: "completed", input: {}, output: "r" } })) })

function scene(extra: { carriers?: any[]; records?: any[]; commits?: any[]; missed?: boolean } = {}) {
    const m1 = user("task"), m2 = assistant("c2"), r2 = result("c2"), k5 = user("[Compressed conversation section]"),
        m6 = assistant("c6"), r6 = result("c6"), m7 = user("next"), m8 = assistant("s8"), r8 = result("s8"), m9 = user("$ ls")
    const messages = [m1, m2, r2, k5, m6, r6, m7, m8, r8, m9]
    const sources = new Map<any, any>([[m1, { row: "msg1" }], [m2, { row: "msg2", item: 1 }], [r2, { row: "msg2", item: 1 }],
        [k5, { row: "ctx_k5" }], [m6, { row: "msg6", item: 1 }], [r6, { row: "msg6", item: 1 }], [m7, { row: "msg7" }],
        [m8, { row: "msg8", item: 1 }], [r8, { row: "msg8", item: 1 }], [m9, { row: "msg9" }]])
    const basis = {
        view: {
            rows: [1, 2, 3, 4, 6, 7, 8, 9].map((seq) => ({ seq, id: `msg${seq}`, type: "assistant", keepOnly: false })),
            records: [{ id: "k5", kind: "carrier", anchorSeq: 3, targets: [], createdSeq: 10, supersedes: [], masked: false,
                meta: { kind: "exact-compress", blockId: 5 } }, ...(extra.carriers ?? []), ...(extra.records ?? [])],
            commits: [{ revision: 10, authorKind: "tool-call", authorMessageID: "msg5", authorSeq: 5, deltaStale: false }, ...(extra.commits ?? [])],
        },
        policyGraph: { carriers: new Map<number, string>([[5, "k5"], ...((extra.carriers ?? []).map((c: any) => [c.meta.blockId, c.id]) as [number, string][])]) },
        mapped: { messages: [raw("msg1"), raw("msg2", "c2"), raw("msg6", "c6"), raw("msg7"), raw("msg8", "s8"), raw("msg9", "sh9")] },
        ...(extra.missed !== undefined ? { indexed: { missed: () => extra.missed!, disable() {} } } : {}),
    } as any
    return { messages, sources, basis }
}
const staging = (messageId = "msg8") => ({ messageOrdinal: 8, messageCreatedAt: 0, messageId, partIndex: 1, partId: "p", callId: "s8" })
const compress = (seq: number, anchorMessageId: string, rows: string[], blocks: number[] = [], tools: string[] = []) =>
    ({ seq, tool: "compress", anchorMessageId, manageableMessageIds: rows, consumedBlockIds: blocks, manageableToolIds: tools, authoredKey: staging() }) as any
const prune = (seq: number, callIDs: string[]) => ({ seq, tool: "prune", callIDs, authoredKey: staging() }) as any
const blockPrune = (seq: number, blockId: number) => ({ seq, tool: "prune", blocks: [{ blockId, anchorMessageId: "msg3" }], authoredKey: staging() }) as any
const distill = (seq: number, callID: string) => ({ seq, tool: "extract-distill", callID, authoredKey: staging() }) as any
const regionDistill = (seq: number, parentMessageId: string) => ({ seq, tool: "extract-distill", region: { parentMessageId }, authoredKey: staging() }) as any

/** The anchor the full positioning path selects for a queue. */
function anchorFor(ops: any[], s = scene()) {
    const table = boundTable(s.basis)
    if (!table) return "index-miss"
    const earliest = stagedBound(ops, table)
    return earliest === "unbounded" ? earliest : selectAnchor(earliest, s.messages, s.sources, table.row)
}

describe("CP-ctx-099 cache anchor: positioning (§8 item 1)", () => {
    it("a compress over raw rows anchors on the last row before its range", () => {
        assert.deepEqual(anchorFor([compress(1, "msg6", ["msg6", "msg7"])]), { row: "ctx_k5", seq: 3 })
    })
    it("a compress whose range starts at a block anchors before the block's carrier", () => {
        // The range's anchor row msg3 is omitted inside block 5 and still has its seq in the raw read.
        assert.deepEqual(anchorFor([compress(1, "msg3", ["msg6"], [5])]), { row: "msg2", seq: 2 })
    })
    it("a compress row ID the read does not know is ignored inside the range, not a reason to decline", () => {
        assert.deepEqual(anchorFor([compress(1, "msg6", ["msg6", "msg_icm_summary_x"])]), { row: "ctx_k5", seq: 3 })
        assert.equal(anchorFor([compress(1, "msg_unknown", ["msg_also_unknown"])]), "unbounded", "no resolvable start")
    })
    it("tool-output prune and extract-distill are positioned by the compiler's raw call index, shell rows included", () => {
        assert.deepEqual(anchorFor([prune(1, ["c6"])]), { row: "ctx_k5", seq: 3 })
        assert.deepEqual(anchorFor([distill(1, "c6")]), { row: "ctx_k5", seq: 3 })
        // A real staging call comes after its targets; this one is later than the basis read, so it is ignored.
        const shell = { ...prune(1, ["sh9"]), authoredKey: staging("msg_later") }
        assert.deepEqual(anchorFor([shell]), { row: "msg8", seq: 8 }, "the shell call's row msg9 has no tool-call part in the request")
    })
    it("a block prune is positioned by its carrier; a region operation by its callback row", () => {
        assert.deepEqual(anchorFor([blockPrune(1, 5)]), { row: "msg2", seq: 2 })
        assert.deepEqual(anchorFor([regionDistill(1, "msg7")]), { row: "msg6", seq: 6 })
    })
    it("a queue takes its earliest operation", () => {
        assert.deepEqual(anchorFor([prune(1, ["c6"]), regionDistill(2, "msg7")]), { row: "ctx_k5", seq: 3 })
    })
    it("control: the target's own row is never chosen, though its assistant message precedes the tool result", () => {
        assert.deepEqual(anchorFor([prune(1, ["c6"])]), { row: "ctx_k5", seq: 3 })
        assert.notEqual((anchorFor([prune(1, ["c6"])]) as any).row, "msg6")
    })
    it("co-effects: an unadmitted overflow-created block before the targets lowers the bound; an admitted one does not", () => {
        const late = { id: "k6", kind: "carrier", anchorSeq: 2, targets: [], createdSeq: 11, supersedes: [], masked: false,
            meta: { kind: "exact-compress", blockId: 6 } }
        const overflow = scene({ carriers: [late], commits: [{ revision: 11, authorKind: "preparation", authorMessageID: "msg8", authorSeq: 8, deltaStale: false }] })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], overflow), { row: "msg1", seq: 1 }, "review M04's counterexample")
        const deliberate = scene({ carriers: [late], commits: [{ revision: 11, authorKind: "tool-call", authorMessageID: "msg8", authorSeq: 8, deltaStale: false }] })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], deliberate), { row: "ctx_k5", seq: 3 })
    })
    it("co-effects: a live withholding before the targets lowers the bound; a retired one does not", () => {
        const withheld = (retired?: object) => ({ id: "w1", kind: "replace", targets: ["msg2"], createdSeq: 12, supersedes: [], masked: false,
            meta: { kind: "withholding" }, ...(retired ? { retired } : {}) })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], scene({ records: [withheld()] })), { row: "msg1", seq: 1 })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], scene({ records: [withheld({ reason: "owner", rev: 13 })] })), { row: "ctx_k5", seq: 3 })
    })
    it("system-role messages are skipped; a change at the first user message declines; a newer row stops the walk", () => {
        // A stored system-role row (seq 5) sits immediately before the target: it is never the anchor, since a native
        // system update can be held past later messages on the wire (review M03).
        const s = scene(), update = system()
        s.basis.view.rows.push({ seq: 5, id: "msg5", type: "system", keepOnly: false })
        s.messages.splice(4, 0, update); s.sources.set(update, { row: "msg5" })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], s), { row: "ctx_k5", seq: 3 })
        const t = scene(); t.messages.splice(3, 1) // remove the carrier: the last message before msg6 is msg2's result
        assert.deepEqual(anchorFor([prune(1, ["c6"])], t), { row: "msg2", seq: 2 })
        assert.deepEqual(anchorFor([distill(1, "c2")]), { row: "msg1", seq: 1 }, "the first user message itself is a valid anchor")
        assert.equal(anchorFor([compress(1, "msg1", ["msg1"])]), "first-user")
        const u = scene(), newer = user("after the basis"); u.messages.splice(1, 0, newer); u.sources.set(newer, { row: "msg99" })
        assert.deepEqual(anchorFor([prune(1, ["c6"])], u), { row: "msg1", seq: 1 }, "a row the basis does not know ends the walk")
    })
    it("unbounded: an unresolvable prune call; an index miss makes the whole table unusable", () => {
        assert.equal(anchorFor([prune(1, ["c_missing"]), distill(2, "c6")]), "unbounded")
        assert.equal(anchorFor([prune(1, ["c6"])], scene({ missed: true })), "index-miss")
        assert.deepEqual(anchorFor([prune(1, ["c6"])], scene({ missed: false })), { row: "ctx_k5", seq: 3 })
    })
    it("the queue key changes with a partial supersession's targets", () => {
        assert.notEqual(queueKey([prune(1, ["c2", "c6"])]), queueKey([prune(1, ["c6"])]))
        assert.equal(queueKey([prune(1, ["c6"])]), queueKey([prune(1, ["c6"])]))
        assert.deepEqual(operationTargets(prune(1, ["c6"])), { rows: [], calls: ["c6"], blocks: [], staging: ["msg8"] })
    })
})

describe("CP-ctx-099 cache anchor: the accepted commit's footprint", () => {
    const view = { revision: 20, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })),
        records: [{ id: "k5", kind: "carrier", createdSeq: 10, anchorSeq: 3, targets: [] },
            { id: "r6", kind: "replace", createdSeq: 11, targets: ["msg6"] }] }
    const change = (records: any[], retire: string[] = [], closure: string[] = [], supersede: any[] = []) => ({ view, records, retire, closure, supersede })
    it("the lowest seq the commit touches: new records where they land, and records it retires or closes", () => {
        assert.equal(footprint(change([{ id: "o", kind: "omit", intervals: [{ lo: 6, hi: 7 }] }, { id: "c", kind: "carrier", anchor: "msg6" }])), 6)
        assert.equal(footprint(change([{ id: "p", kind: "replace", target: { messageID: "msg7" } }])), 7)
        assert.equal(footprint(change([{ id: "h", kind: "hideCarrier", carrier: "k5" }])), 3)
        assert.equal(footprint(change([{ id: "p", kind: "replace", target: { messageID: "msg8" } }], ["r6"])), 6)
        assert.equal(footprint(change([], [], ["k5"])), 3)
        assert.equal(footprint(change([], [], [], [{ by: "x", ids: ["r6"] }])), 6)
    })
    it("undefined when a landing position is unknown", () => {
        assert.equal(footprint(change([{ id: "p", kind: "replace", target: { messageID: "msg_unknown" } }])), undefined)
        assert.equal(footprint(change([], ["missing"])), undefined)
    })
})

describe("CP-ctx-099 cache anchor: staged, dispatched, pending (§8 items 3-5)", () => {
    const reading = (assistantMessageID: string, revision?: number) => ({ assistantMessageID, revision, seq: 0, tokens: {} }) as any
    const facts = (s: ReturnType<typeof scene>, id: string, revision: number, r?: any, attempt = 0) =>
        ({ assistantMessageID: id, attempt, revision, request: { messages: s.messages }, sources: s.sources, reading: r })
    it("staged while queued: reused at the same revision without a basis, recomputed at a new one", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        assert.equal(anchors.project(slot, facts(s, "a", 10), ops, s.basis), "ctx_k5")
        assert.equal(anchors.project(slot, facts(s, "b", 10), ops, null), "ctx_k5", "same queue and revision")
        assert.equal(anchors.project(slot, facts(s, "c", 11), ops, null), undefined, "a new revision needs a basis")
        assert.equal(anchors.project(slot, facts(s, "d", 11), [prune(1, ["c2"])], s.basis), "msg1", "a changed queue recomputes")
        assert.equal(anchors.project(slot, facts(s, "e", 11), [], s.basis), undefined, "the queue was discarded")
    })
    it("dispatch: only the attempt whose answer carried the anchor and was prepared", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10, undefined, 1))
        assert.equal(anchors.inspect(slot)!.dispatched, undefined, "another attempt")
        anchors.project(slot, facts(s, "b", 10), ops, s.basis)
        anchors.project(slot, facts(s, "b", 10), ops, s.basis) // a floor re-render's second answer replaces the first
        anchors.prepared(slot, facts(s, "b", 10))
        assert.equal(anchors.inspect(slot)!.dispatched?.row, "ctx_k5")
    })
    it("arming: dispatched and before the footprint arms; undispatched or a footprint at or before it does not", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const run = (dispatch: boolean, lowest: number | undefined) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            if (dispatch) anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, 12, lowest)
            return anchors.inspect(slot)!.pending
        }
        assert.equal(run(true, 6)?.anchor.row, "ctx_k5")
        assert.equal(run(true, 6)?.revision, 12)
        assert.equal(run(false, 6), undefined, "not dispatched")
        assert.equal(run(true, 3), undefined, "the commit changed the anchor's own row")
        assert.equal(run(true, 2), undefined, "a co-effect before the anchor")
        assert.equal(run(true, undefined), undefined, "unbounded footprint")
    })
    it("pending: declared after the application, across retries, until a reading prepared at or after it", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10, reading("r0", 9)), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6)
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10)), [], null), "ctx_k5", "first post-application request")
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10), 1), [], null), "ctx_k5", "its retry")
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [], null), undefined, "processed")
    })
    it("pending: dropped after the dispatch cap without a qualifying reading", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6)
        for (let attempt = 0; attempt < PENDING_DISPATCH_CAP; attempt++) {
            assert.equal(anchors.project(slot, facts(s, "b", 12, undefined, attempt), [], null), "ctx_k5")
            anchors.prepared(slot, facts(s, "b", 12, undefined, attempt))
        }
        assert.equal(anchors.project(slot, facts(s, "b", 12, undefined, 9), [], null), undefined)
    })
    it("pending and staged together: the earlier row; coalescing keeps the newest revision", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}
        anchors.project(slot, facts(s, "a", 10), [distill(1, "c2")], s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 2)
        assert.equal(anchors.project(slot, facts(s, "b", 12), [prune(2, ["c6"])], s.basis), "msg1", "pending msg1 precedes staged ctx_k5")
        anchors.prepared(slot, facts(s, "b", 12))
        assert.equal(anchors.project(slot, facts(s, "c", 12), [prune(2, ["c6"])], s.basis), "msg1")
        anchors.prepared(slot, facts(s, "c", 12))
        assert.equal(anchors.inspect(slot)!.dispatched, undefined, "the pending anchor was declared, not the staged one")
    })
    it("the tool bridge's installation: execute-management arms; the operator's sweep and a normalized batch do not", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const view = { revision: 20, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })), records: [] }
        const run = (extra: { operator?: boolean; normalized: boolean }) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.ownApplication(slot, { view, revision: 21, records: [{ id: "p", kind: "replace", target: { messageID: "msg6" } }],
                supersede: [], retire: [], closure: [], ...extra } as any)
            return anchors.inspect(slot)!.pending?.anchor.row
        }
        assert.equal(run({ normalized: false }), "ctx_k5", "execute-management")
        assert.equal(run({ operator: true, normalized: false }), undefined, "the operator's sweep")
        assert.equal(run({ normalized: true }), undefined, "Core normalized the batch: not the proposal's footprint")
        const anchors = createCacheAnchors<object>(), slot = {}
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.floorApplied(slot, 21, { view, records: [{ id: "o", kind: "omit", intervals: [{ lo: 6, hi: 7 }] }], supersede: [], retire: [], closure: [], normalized: false } as any)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "the floor's tier zero")
    })
    it("r2 M02: a prepared request of the same attempt but another render revision or message array is not the answered one", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        for (const prepared of [{ revision: 11 }, { request: { messages: [...s.messages] } }]) {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, { ...facts(s, "a", 10), ...prepared } as any)
            assert.equal(anchors.inspect(slot)!.dispatched, undefined, JSON.stringify(Object.keys(prepared)))
        }
    })
    it("r2 M03: dispatch evidence is dropped when the queue changes and consumed by an application that does not arm", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}
        anchors.project(slot, facts(s, "a", 10), [prune(1, ["c6"])], s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.project(slot, facts(s, "b", 10), [prune(1, ["c6"]), distill(2, "c6")], s.basis)
        assert.equal(anchors.inspect(slot)!.dispatched, undefined, "a new queue key")
        anchors.prepared(slot, facts(s, "b", 10))
        anchors.applied(slot, 12, undefined)
        assert.equal(anchors.inspect(slot)!.dispatched, undefined, "consumed though not armed")
        anchors.applied(slot, 13, 6)
        assert.equal(anchors.inspect(slot)!.pending, undefined, "a later application finds no stale evidence")
    })
    it("r2 M04/M06: an empty footprint, a partly placed retirement and a body-less hide are unbounded; a hide with its body is placed", () => {
        const view = { revision: 20, rows: [1, 2, 3, 6, 7].map((seq) => ({ id: `msg${seq}`, seq })),
            records: [{ id: "k5", kind: "carrier", createdSeq: 10, anchorSeq: 3, targets: ["msg3"] },
                { id: "o2", kind: "omit", createdSeq: 11, targets: ["msg6", "msg_gone"] },
                { id: "h1", kind: "hideCarrier", createdSeq: 12, targets: [] },
                { id: "h2", kind: "hideCarrier", createdSeq: 13, targets: [], record: { kind: "hideCarrier", carrier: "k5" } }] }
        const change = (retire: string[] = [], records: any[] = []) => ({ view, records, retire, closure: [], supersede: [] }) as any
        assert.equal(footprint(change()), undefined, "state only")
        assert.equal(footprint(change(["o2"])), undefined, "one of its targets is unknown")
        assert.equal(footprint(change(["h1"])), undefined, "a hide without its body names no row")
        assert.equal(footprint(change(["h2"], [{ id: "p", kind: "replace", target: { messageID: "msg7" } }])), 3, "restores carrier k5")
    })
    it("r2 M05: a compress start must resolve itself; unknown co-effect positions and a later index miss decline", () => {
        assert.equal(anchorFor([compress(1, "msg_unknown", ["msg6"], [5])]), "unbounded", "a known later block is not the start")
        const unplaced = { id: "k7", kind: "carrier", targets: [], createdSeq: 11, supersedes: [], masked: false, meta: { kind: "exact-compress", blockId: 7 } }
        assert.equal(anchorFor([prune(1, ["c6"])], scene({ carriers: [unplaced], commits: [{ revision: 11, authorKind: "preparation", authorMessageID: "msg8", authorSeq: 8, deltaStale: false }] })),
            "unbounded", "an unadmitted block with no anchor seq")
        const withheld = { id: "w1", kind: "replace", targets: ["msg_gone"], createdSeq: 12, supersedes: [], masked: false, meta: { kind: "withholding" } }
        assert.equal(anchorFor([prune(1, ["c6"])], scene({ records: [withheld] })), "unbounded", "a withheld output the read cannot place")
        let missed = false
        const s = scene({ missed: false }); s.basis.indexed = { missed: () => missed, disable() {} }
        const anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        assert.equal(anchors.project(slot, facts(s, "a", 10), ops, s.basis), "ctx_k5")
        missed = true
        assert.equal(anchors.project(slot, facts(s, "b", 10), ops, null), undefined, "the cached bound's basis missed a leaf later")
    })
    it("r2 M03: a record commit after the evidence discards a pending anchor and a dispatch; the application's own does not", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const armed = () => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis, undefined, 8)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, 12, 6)
            return { anchors, slot }
        }
        let { anchors, slot } = armed()
        assert.equal(anchors.project(slot, facts(s, "b", 12), [], null, undefined, 12), "ctx_k5", "the application's own commit is the watermark")
        ;({ anchors, slot } = armed())
        assert.equal(anchors.project(slot, facts(s, "b", 13), [], null, undefined, 13), undefined, "a later record commit (recovery, sweep, withholding)")
        const fresh = createCacheAnchors<object>(), other = {}
        fresh.project(other, facts(s, "a", 10), ops, s.basis, undefined, 8)
        fresh.prepared(other, facts(s, "a", 10))
        fresh.project(other, facts(s, "b", 10), ops, s.basis, undefined, 9)
        assert.equal(fresh.inspect(other)!.dispatched, undefined, "a record commit after the dispatch")
    })
    it("r3 M04: a late index miss refuses the cached table even when the same basis is supplied again", () => {
        let missed = false
        const s = scene(); s.basis.indexed = { missed: () => missed, disable() {} }
        const anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        assert.equal(anchors.project(slot, facts(s, "a", 10), ops, s.basis), "ctx_k5")
        missed = true
        assert.equal(anchors.project(slot, facts(s, "b", 11), ops, s.basis), undefined)
    })
    it("r3 M02: the operator's sweep discards pending and dispatch evidence; a later application at or before a pending row discards it", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const view = { revision: 20, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })), records: [] }
        const armed = () => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, 12, 6)
            assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "PREMISE: armed")
            return { anchors, slot }
        }
        let { anchors, slot } = armed()
        anchors.ownApplication(slot, { view, revision: 13, records: [], supersede: [], retire: [], closure: [], operator: true, normalized: false } as any)
        assert.equal(anchors.inspect(slot)!.pending, undefined, "the sweep")
        ;({ anchors, slot } = armed())
        anchors.applied(slot, 13, 2)
        assert.equal(anchors.inspect(slot)!.pending, undefined, "an application changing seq 2, before the pending anchor's seq 3")
        ;({ anchors, slot } = armed())
        anchors.applied(slot, 13, 7)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "control: a later application after the anchor keeps it")
    })
    it("an internal error yields no anchor and the answer path continues", () => {
        const anchors = createCacheAnchors<object>(), slot = {}
        const broken = { assistantMessageID: "a", attempt: 0, revision: 1, request: { messages: null as any }, sources: new Map() }
        assert.equal(anchors.project(slot, broken as any, [prune(1, ["c6"])], scene().basis), undefined)
    })
})

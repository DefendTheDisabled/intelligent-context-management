/** CP-ctx-099 §8 items 1-5: the cache anchor service as pure functions over a synthetic request, sources and basis. */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    boundTable, compressStartsAt, createCacheAnchors, footprint, heldDecline, isToolResultMissFollower, operationTargets, PENDING_DISPATCH_CAP,
    predictedCoreKey, queueKey, selectAnchor, servingMetadataKey, stagedBound, toolResultFollowerWalkBack, WALKBACK_TOOL_RESULT_FOLLOWER,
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
        revision: 10,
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
        ({ assistantMessageID: id, attempt, revision, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources, reading: r })
    /** A transition view with no record change after the scene's dispatch (revision 10). */
    const quiet = { revision: 12, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })), records: [] } as any
    it("staged while queued: the bound is reused for the same queue and basis; no basis declines; a changed queue recomputes", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        assert.equal(anchors.project(slot, facts(s, "a", 10), ops, s.basis), "ctx_k5")
        const bound = anchors.inspect(slot)!.bound
        assert.equal(anchors.project(slot, facts(s, "b", 11), ops, s.basis), "ctx_k5", "same queue and basis, a later render")
        assert.equal(anchors.inspect(slot)!.bound, bound, "the bound was reused, not recomputed")
        const withheld = { id: "w1", kind: "replace", targets: ["msg2"], createdSeq: 10, supersedes: [], masked: false, meta: { kind: "withholding" } }
        assert.equal(anchors.project(slot, facts(s, "b2", 11), ops, scene({ records: [withheld] }).basis), "msg1", "a new basis recomputes")
        assert.equal(anchors.project(slot, facts(s, "c", 11), ops, null), undefined, "no basis: nothing is proved current (r3 M04)")
        assert.equal(anchors.project(slot, facts(s, "d", 11), [prune(1, ["c2"])], s.basis), "msg1", "a changed queue recomputes")
        assert.equal(anchors.project(slot, facts(s, "e", 11), [], s.basis), undefined, "the queue was discarded")
    })
    it("one line per prepared request: dispatched for each request that carried a row, none with its reason otherwise", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        const lines: Array<[string, Record<string, unknown>]> = []
        const log = { debug: (message: string, data?: Record<string, unknown>) => {
            if (message === "ICM cache anchor dispatched" || message === "ICM cache anchor none") lines.push([message.slice("ICM cache anchor ".length), data ?? {}])
        } }
        const step = (id: string, queue: any[], basis: any = s.basis) => {
            anchors.project(slot, facts(s, id, 10), queue, basis, log)
            anchors.prepared(slot, facts(s, id, 10), log)
        }
        step("a", ops); step("b", ops)
        step("c", [compress(1, "msg1", ["msg1"])])
        step("d", ops, null)
        step("e", [])
        anchors.project(slot, facts(s, "f", 10), ops, s.basis, log)
        anchors.prepared(slot, facts(s, "f", 10, undefined, 1), log) // another attempt than the one answered
        anchors.project(slot, facts(s, "g", 10), ops, s.basis, log)
        anchors.reset(slot, log)
        anchors.prepared(slot, facts(s, "g", 10), log) // reset between project and preparation
        assert.deepEqual(lines.map(([message, data]) => [message, data.assistantMessageID, data.row ?? data.reason]), [
            ["dispatched", "a", "ctx_k5"], ["dispatched", "b", "ctx_k5"], ["none", "c", "first-user"],
            ["none", "d", "no-basis"], ["none", "e", "nothing-staged"], ["none", "f", "unmatched"], ["none", "g", "unmatched"]])
        assert.ok(lines.every(([, data]) => typeof data.attempt === "number"))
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
            anchors.applied(slot, 12, lowest, quiet)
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
        anchors.applied(slot, 12, 6, quiet)
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10)), [], null), "ctx_k5", "first post-application request")
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10), 1), [], null), "ctx_k5", "its retry")
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [], null), undefined, "processed")
    })
    it("pending: dropped after the dispatch cap without a qualifying reading", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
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
        anchors.applied(slot, 12, 2, quiet)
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
                supersede: [], retire: [], closure: [], opCount: 1, ...extra } as any)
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
        anchors.applied(slot, 12, undefined, quiet)
        assert.equal(anchors.inspect(slot)!.dispatched, undefined, "consumed though not armed")
        anchors.applied(slot, 13, 6, quiet)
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
            anchors.applied(slot, 12, 6, quiet)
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
            anchors.applied(slot, 12, 6, quiet)
            assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "PREMISE: armed")
            return { anchors, slot }
        }
        let { anchors, slot } = armed()
        anchors.ownApplication(slot, { view, revision: 13, records: [], supersede: [], retire: [], closure: [], operator: true, normalized: false } as any)
        assert.equal(anchors.inspect(slot)!.pending, undefined, "the sweep")
        ;({ anchors, slot } = armed())
        anchors.applied(slot, 13, 2, quiet)
        assert.equal(anchors.inspect(slot)!.pending, undefined, "an application changing seq 2, before the pending anchor's seq 3")
        ;({ anchors, slot } = armed())
        anchors.applied(slot, 13, 7, quiet)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "control: a later application after the anchor keeps it")
    })
    it("r3 M01: a late answer from a superseded render publishes nothing; an expired or another slot's ticket neither", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        const a = anchors.begin(slot), b = anchors.begin(slot)
        assert.equal(anchors.project(slot, facts(s, "b", 10), ops, s.basis, undefined, undefined, b), "ctx_k5", "the newer render B")
        const bound = anchors.inspect(slot)!.bound
        assert.equal(anchors.project(slot, facts(s, "a", 10), [prune(1, ["c2"])], s.basis, undefined, undefined, a), undefined, "A, late")
        assert.equal(anchors.inspect(slot)!.bound, bound, "A changed no anchor state")
        anchors.prepared(slot, facts(s, "b", 10))
        assert.equal(anchors.inspect(slot)!.dispatched?.row, "ctx_k5", "B's declaration survived A's late answer")
        const expired = anchors.begin(slot)
        anchors.prepared(slot, facts(s, "x", 10))
        assert.equal(anchors.project(slot, facts(s, "c", 10), ops, s.basis, undefined, undefined, expired), undefined, "a preparation expired it")
        assert.equal(anchors.project({}, facts(s, "d", 10), ops, s.basis, undefined, undefined, anchors.begin(slot)), undefined, "a replaced slot")
        assert.equal(anchors.project(slot, facts(s, "e", 10), ops, s.basis, undefined, undefined, anchors.begin(slot)), "ctx_k5", "control: a current ticket")
    })
    it("r3 M02: the sweep then execute, with no project between, arms nothing", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.ownApplication(slot, { view: quiet, revision: 11, records: [], supersede: [], retire: [], closure: [], operator: true, normalized: false } as any)
        anchors.ownApplication(slot, { view: quiet, revision: 12, records: [{ id: "p", kind: "replace", target: { messageID: "msg6" } }],
            supersede: [], retire: [], closure: [], normalized: false, opCount: 1 } as any)
        assert.equal(anchors.inspect(slot)!.pending, undefined)
    })
    it("r3 M02: a record change since the dispatch at or before the anchor, or unplaceable, refuses arming; after it, arms", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const run = (records: any[], revision = 12) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, revision, 6, { ...quiet, records })
            return anchors.inspect(slot)!.pending?.anchor.row
        }
        const change = (createdSeq: number, target: string, retired?: number) => ({ id: `x${createdSeq}${target}`, kind: "replace", createdSeq,
            targets: [target], ...(retired ? { retired: { rev: retired } } : {}) })
        assert.equal(run([]), "ctx_k5", "control: no change since")
        assert.equal(run([change(11, "msg7")]), "ctx_k5", "a change after the anchor")
        assert.equal(run([change(12, "msg2")]), "ctx_k5", "the commit's own record is its footprint, not a change since")
        assert.equal(run([change(10, "msg2")]), "ctx_k5", "a change the dispatched render already presented")
        assert.equal(run([change(11, "msg2")]), undefined, "a change before the anchor")
        assert.equal(run([change(11, "ctx_k5")]), undefined, "a change at the anchor's row")
        assert.equal(run([change(5, "msg1", 11)]), undefined, "a retirement before the anchor")
        assert.equal(run([change(11, "msg_gone")]), undefined, "a change the view cannot place")
        assert.equal(run([change(13, "msg1")]), undefined, "a newer change in the floor's receipt view (moved presentation)")
        assert.equal(run([change(13, "msg8")]), "ctx_k5", "a newer change after the anchor")
    })
    it("r3 M02: a later application clears an earlier pending anchor when a change since that anchor's application reaches it", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const after = (target: string) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, 12, 6, quiet)
            anchors.applied(slot, 14, 6, { ...quiet, records: [{ id: "x13", kind: "replace", createdSeq: 13, targets: [target] }] })
            return anchors.inspect(slot)!.pending?.anchor.row
        }
        assert.equal(after("msg7"), "ctx_k5", "control: the change since lies after the anchor")
        assert.equal(after("msg2"), undefined, "a change at revision 13, between the two applications, before the anchor")
    })
    it("a normalized application's footprint is unknown, so it clears an earlier pending anchor and arms nothing", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
        anchors.ownApplication(slot, { view: quiet, revision: 13, records: [{ id: "w", kind: "replace", target: { messageID: "msg7" } }],
            supersede: [], retire: [], closure: [], normalized: true, opCount: 1 } as any)
        assert.equal(anchors.inspect(slot)!.pending, undefined)
    })
    it("r3 M02: no pending anchor on a render older than its application; a row the request no longer carries clears it", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
        assert.equal(anchors.project(slot, facts(s, "late", 11), [], null), undefined, "a render older than the application")
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "kept")
        assert.equal(anchors.project(slot, facts(s, "b", 12), [], null), "ctx_k5", "control")
        const gone = scene(); gone.messages.splice(3, 1)
        assert.equal(anchors.project(slot, facts(gone, "c", 12), [], null), undefined, "its row left the request")
        assert.equal(anchors.inspect(slot)!.pending, undefined)
    })
    it("r3 M02: a preparation-time applied-call write at or before a pending anchor clears it; one after keeps it", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const after = (target: string) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.applied(slot, 12, 6, quiet)
            anchors.changed(slot, 13, { view: quiet, records: [{ id: "ap", kind: "replace", target: { messageID: target } }], retire: [], supersede: [], closure: [] } as any)
            return anchors.inspect(slot)!.pending?.anchor.row
        }
        assert.equal(after("msg7"), "ctx_k5")
        assert.equal(after("msg2"), undefined)
        assert.equal(after("msg_gone"), undefined, "an unplaceable write")
    })
    it("r3 M03: an execute whose queue all dropped arms nothing, though it placed a housekeeping record", () => {
        const s = scene(), ops = [prune(1, ["c6"])]
        const slotOf = (opCount: number | undefined) => {
            const anchors = createCacheAnchors<object>(), slot = {}
            anchors.project(slot, facts(s, "a", 10), ops, s.basis)
            anchors.prepared(slot, facts(s, "a", 10))
            anchors.ownApplication(slot, { view: quiet, revision: 12, records: [{ id: "w", kind: "replace", target: { messageID: "msg7" } }],
                supersede: [], retire: [], closure: [], normalized: false, ...(opCount === undefined ? {} : { opCount }) } as any)
            return anchors.inspect(slot)!.pending?.anchor.row
        }
        assert.equal(slotOf(1), "ctx_k5", "one queued operation applied")
        assert.equal(slotOf(0), undefined, "every queued operation dropped")
        assert.equal(slotOf(undefined), undefined, "no count: not proved")
        // A no-operation commit leaves an earlier pending anchor where it changed nothing at or before it.
        const anchors = createCacheAnchors<object>(), slot = {}
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
        anchors.ownApplication(slot, { view: { ...quiet, revision: 13 }, revision: 13, records: [{ id: "w", kind: "replace", target: { messageID: "msg7" } }],
            supersede: [], retire: [], closure: [], normalized: false, opCount: 0 } as any)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5")
    })
    it("r3 M04: a retained basis serves only while no record changed after it was read; a state-only advance keeps it", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        assert.equal(anchors.project(slot, facts(s, "a", 10), ops, s.basis, undefined, 10), "ctx_k5", "the basis is at the watermark")
        assert.equal(anchors.project(slot, facts(s, "b", 14), ops, s.basis, undefined, 10), "ctx_k5", "state-only commits since: the watermark stayed")
        assert.equal(anchors.project(slot, facts(s, "c", 14), ops, s.basis, undefined, 11), undefined, "a record changed after the read")
        assert.equal(anchors.project(slot, facts(s, "d", 14), ops, s.basis, undefined, Infinity), undefined, "no watermark: the driver's Infinity")
    })
    it("r4 M01: a lifecycle reset discards every anchor state and fences an in-flight render", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "PREMISE: armed")
        const ticket = anchors.begin(slot)
        anchors.reset(slot)
        assert.equal(anchors.inspect(slot), undefined, "nothing left")
        assert.equal(anchors.project(slot, facts(s, "b", 12), [], null, undefined, undefined, ticket), undefined, "the render begun before the reset")
        assert.equal(anchors.project(slot, facts(s, "c", 12), [], null), undefined, "no pending anchor")
    })
    it("r4 S01: an older render without the row leaves the pending anchor; a current render then carries it", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.applied(slot, 12, 6, quiet)
        const gone = scene(); gone.messages.splice(3, 1)
        assert.equal(anchors.project(slot, facts(gone, "late", 11), [], null), undefined, "an older render lacking the row")
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "kept")
        assert.equal(anchors.project(slot, facts(s, "b", 12), [], null), "ctx_k5")
    })
    it("r4 S01: an anchor armed past a later change is discarded by the next project once the watermark passes it", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}, ops = [prune(1, ["c6"])]
        anchors.project(slot, facts(s, "a", 10), ops, s.basis)
        anchors.prepared(slot, facts(s, "a", 10))
        anchors.floorApplied(slot, 12, { view: { ...quiet, records: [{ id: "x13", kind: "replace", createdSeq: 13, targets: ["msg8"] }] },
            records: [{ id: "o", kind: "omit", intervals: [{ lo: 6, hi: 7 }] }], supersede: [], retire: [], closure: [], normalized: false } as any)
        assert.equal(anchors.inspect(slot)!.pending?.anchor.row, "ctx_k5", "armed: the change at 13 lies after the anchor")
        assert.equal(anchors.project(slot, facts(s, "b", 13), [], null, undefined, 13), undefined, "conservative: the watermark passed 12")
    })
    it("r4 S02: the stored bound holds no closure over its basis", () => {
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}
        assert.equal(anchors.project(slot, facts(s, "a", 10), [prune(1, ["c6"])], s.basis), "ctx_k5")
        const bound = anchors.inspect(slot)!.bound as Record<string, unknown>
        assert.deepEqual(Object.keys(bound).sort(), ["basis", "earliest", "key"])
        assert.ok(Object.values(bound).every((value) => typeof value !== "function"))
    })
    it("an internal error yields no anchor and the answer path continues", () => {
        const anchors = createCacheAnchors<object>(), slot = {}
        const broken = { assistantMessageID: "a", attempt: 0, revision: 1, request: { messages: null as any }, sources: new Map() }
        assert.equal(anchors.project(slot, broken as any, [prune(1, ["c6"])], scene().basis), undefined)
    })
})

// CP-ctx-099 R13 (field report 2026-11-30T09-32_report_cache-anchor-tool-result-miss.md). The request:
// u1 user (seq 1); a2 [reasoning, call c2] and its result; u3 user; a4 assistant [reasoning, text] (seq 4, or a carrier
// ctx_k4, or a tool row); a5 [call s5] and its result: the previous management call, R; a6, the follower (seq 6), and
// its result when it carries a call; u7 user. The staged compress starts at a6.
describe("CP-ctx-099 R13: a tool_result anchor whose staged follower is [reasoning ... tool-call]", () => {
    // Signed, as Core passes a reasoning part from the serving model (review r7 M02).
    const reasoning = { type: "reasoning", text: "thinking", providerMetadata: { anthropic: { signature: "sig" } } }
    const call = (id: string) => ({ type: "tool-call", id, name: "read", input: {} })
    const said = (role: string, id: string | undefined, text: string) => ({ role, ...(id ? { id } : {}), content: [{ type: "text", text }] }) as any
    const said2 = (id: string, ...content: any[]) => ({ role: "assistant", id, content }) as any
    const done = (id: string) => ({ role: "tool", content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: "r" } }] }) as any
    type Follower = "reasoning+tool" | "tool" | "reasoning+text" | "user"
    type Target = "assistant-text" | "user" | "carrier"
    function r13(follower: Follower = "reasoning+tool", target: Target = "assistant-text", extra: { noId?: string; duplicateOf?: string } = {}) {
        const messages: any[] = [], sources = new Map<any, any>(), seqs = new Map<string, number>()
        const add = (row: string, seq: number, ...list: any[]) => { seqs.set(row, seq); for (const m of list) { messages.push(m); sources.set(m, { row }) } }
        add("u1", 1, said("user", "u1", "task"))
        add("a2", 2, said2("a2", reasoning, call("c2")), done("c2"))
        add("u3", 3, said("user", extra.noId === "u3" ? undefined : "u3", "note"))
        if (target === "assistant-text") add("a4", 4, said2(extra.noId === "a4" ? undefined as any : "a4", reasoning, { type: "text", text: "found it" }))
        else if (target === "carrier") add("ctx_k4", 4, said("user", "ctx_k4", "[Compressed conversation section]"))
        else add("a4", 4, said2("a4", reasoning, call("c4")), done("c4"))
        if (extra.duplicateOf) messages.at(-1).id = extra.duplicateOf
        add("a5", 5, said2("a5", call("s5")), done("s5"))
        if (follower === "user") add("a6", 6, said("user", "a6", "interjection"))
        else if (follower === "reasoning+text") add("a6", 6, said2("a6", reasoning, { type: "text", text: "answer" }))
        else if (follower === "tool") add("a6", 6, said2("a6", call("c6")), done("c6"))
        else add("a6", 6, said2("a6", reasoning, call("c6")), done("c6"))
        add("u7", 7, said("user", "u7", "more"))
        const table = { row: (id: string) => seqs.get(id), block: (_: number) => undefined }
        return { messages, sources, seqs, table }
    }
    const walk = (s: ReturnType<typeof r13>, ops: any[], earliest = 6) => {
        const selected = selectAnchor(earliest, s.messages, s.sources, s.table.row)
        assert.equal(typeof selected, "object", `PREMISE: an anchor is selected: ${selected}`)
        return toolResultFollowerWalkBack(selected as any, earliest, s.messages, s.sources, s.table.row,
            (row) => compressStartsAt(ops, row), "anthropic")
    }
    const compressFirst = [compress(1, "a6", ["a6", "u7"])]
    const pruneFirst = [prune(1, ["c6"])]

    it("the follower predicate: an assistant message whose first emitted block is signed thinking, with a local tool call", () => {
        assert.equal(isToolResultMissFollower(said2("x", reasoning, call("c")), "anthropic"), true)
        assert.equal(isToolResultMissFollower(said2("x", { type: "text", text: "  " }, reasoning, { type: "text", text: "t" }, call("c")), "anthropic"), true,
            "blank text emits no block")
        assert.equal(isToolResultMissFollower(said2("x", { type: "reasoning", text: "", encrypted: "sig" }, call("c")), "anthropic"), true, "a signature in encrypted")
        // Review r7 M02: shapes whose first wire block is not identified as signed thinking keep the original anchor.
        assert.equal(isToolResultMissFollower(said2("x", { type: "reasoning", text: "readable" }, call("c")), "anthropic"), false,
            "unsigned reasoning: dropped on a Claude route, so the wire can start with tool_use")
        assert.equal(isToolResultMissFollower(said2("x", { type: "reasoning", text: "", providerMetadata: { anthropic: { redactedData: "r" } } },
            call("c")), "anthropic"), false, "redacted thinking")
        assert.equal(isToolResultMissFollower(said2("x", { type: "compaction", provider: "anthropic", text: "c" }, reasoning, call("c")), "anthropic"), false,
            "native compaction emits first")
        assert.equal(isToolResultMissFollower(said2("x", reasoning, { ...call("c"), providerExecuted: true }), "anthropic"), false, "a hosted call only")
        assert.equal(isToolResultMissFollower(said2("x", reasoning, { ...call("h"), providerExecuted: true }, call("c")), "anthropic"), true,
            "a hosted call beside a local one")
        assert.equal(isToolResultMissFollower(said2("x", call("c")), "anthropic"), false, "no reasoning")
        assert.equal(isToolResultMissFollower(said2("x", reasoning, { type: "text", text: "t" }), "anthropic"), false, "no tool call")
        assert.equal(isToolResultMissFollower(said2("x", { type: "text", text: "t" }, reasoning, call("c")), "anthropic"), false, "does not start with reasoning")
        assert.equal(isToolResultMissFollower(said("user", "u", "t"), "anthropic"), false)
        assert.equal(isToolResultMissFollower(undefined, "anthropic"), false)
        // Review r7 fold check, M02: the signature Core's lowering reads.
        assert.equal(isToolResultMissFollower(said2("x", { type: "reasoning", text: "t", providerMetadata: { openai: { signature: "sig" } } },
            call("c")), "anthropic"), false, "a signature only under another key")
        assert.equal(isToolResultMissFollower(said2("x", { ...reasoning, encrypted: " " }, call("c")), "anthropic"), false,
            "a present blank encrypted wins over a valid metadata signature")
        assert.equal(isToolResultMissFollower(said2("x", reasoning, call("c")), undefined), false, "no serving key")
        assert.equal(isToolResultMissFollower(said2("x", { type: "reasoning", text: "", encrypted: "sig" }, call("c")), undefined), false,
            "no serving key: not even encrypted")
        assert.equal(servingMetadataKey({ model: { provider: "anthropic" } }), "anthropic")
        assert.equal(servingMetadataKey({ model: { provider: "anthropic", route: { providerMetadataKey: "claude" } } }), "claude")
        assert.equal(servingMetadataKey({}), undefined)
    })
    it("Core's key, as predicted: a tool message keys its result; a message with an ID and text keys the message", () => {
        const s = r13()
        assert.deepEqual(predictedCoreKey(s.messages, s.sources, "a5" as any), { kind: "tool-result", index: 6, id: "s5" })
        assert.deepEqual(predictedCoreKey(s.messages, s.sources, "a4" as any), { kind: "message", index: 4 })
        assert.deepEqual(predictedCoreKey(s.messages, s.sources, "u3" as any), { kind: "message", index: 3 })
        const noId = r13("reasoning+tool", "assistant-text", { noId: "u3" })
        assert.deepEqual(predictedCoreKey(noId.messages, noId.sources, "u3" as any), { kind: "tool-result", index: 2, id: "c2" }, "no ID: Core walks back")
        const later = r13(); later.messages[5].requestOnly = true
        assert.equal(predictedCoreKey(later.messages, later.sources, "a5" as any), undefined, "request-only content before the row: declined")
        const hosted = r13(); hosted.messages[6].content[0].providerExecuted = true
        assert.deepEqual(predictedCoreKey(hosted.messages, hosted.sources, "a5" as any), { kind: "message", index: 4 }, "a hosted result is not a marker")
        assert.equal(predictedCoreKey(s.messages, s.sources, "nowhere" as any), undefined)
    })
    it("compressStartsAt: only a compress range's own start row; not a row inside it, a consumed block, or a prune", () => {
        assert.equal(compressStartsAt(compressFirst, "a6"), true)
        assert.equal(compressStartsAt(compressFirst, "u7"), false, "inside the range")
        assert.equal(compressStartsAt(pruneFirst, "a6"), false)
        assert.equal(compressStartsAt([compress(1, "u3", ["a6"], [3])], "a6"), false, "a range starting earlier, or at a block")
    })
    // The table: a tool_result anchor with each staged follower, each with a compress-first and a prune-first queue.
    for (const follower of ["reasoning+tool", "tool", "reasoning+text", "user"] as const) {
        for (const [queue, ops] of [["compress-first", compressFirst], ["prune-first", pruneFirst]] as const) {
            const fires = follower === "reasoning+tool" && queue === "compress-first"
            it(`tool_result anchor, follower ${follower}, ${queue}: ${fires ? "walks back" : "unchanged"}`, () => {
                const s = r13(follower)
                const selected = selectAnchor(6, s.messages, s.sources, s.table.row) as any
                assert.equal(selected.row, "a5", "PREMISE: R is the previous management call")
                assert.equal(predictedCoreKey(s.messages, s.sources, "a5" as any)?.kind, "tool-result", "PREMISE: Core keys its tool_result")
                const result = walk(s, [...ops])
                if (fires) assert.deepEqual(result, { kind: "walked", anchor: { row: "a4", seq: 4, walkedFrom: "a5" } })
                else assert.deepEqual(result, { kind: "not-applicable" })
            })
        }
    }
    it("text anchors are unaffected, the same follower and change included", () => {
        const s = r13()
        s.messages[5].content.unshift(reasoning) // a5 becomes [reasoning, call s5]: the miss follower, after a4's text
        const selected = selectAnchor(5, s.messages, s.sources, s.table.row) as any
        assert.equal(selected.row, "a4")
        assert.deepEqual(toolResultFollowerWalkBack(selected, 5, s.messages, s.sources, s.table.row,
            (row) => compressStartsAt([compress(1, "a5", ["a5"])], row), "anthropic"), { kind: "not-applicable" })
    })
    it("walk-back targets: an assistant row ending in text, a user row, a carrier", () => {
        assert.deepEqual(walk(r13("reasoning+tool", "assistant-text"), compressFirst), { kind: "walked", anchor: { row: "a4", seq: 4, walkedFrom: "a5" } })
        assert.deepEqual(walk(r13("reasoning+tool", "user"), compressFirst), { kind: "walked", anchor: { row: "u3", seq: 3, walkedFrom: "a5" } },
            "a4 ends in a tool result: passed")
        assert.deepEqual(walk(r13("reasoning+tool", "carrier"), compressFirst), { kind: "walked", anchor: { row: "ctx_k4", seq: 4, walkedFrom: "a5" } })
    })
    it("fallbacks keep the selected anchor: no eligible row, a target Core would not key, a target before the first user message", () => {
        const bare = r13("reasoning+tool", "user")
        const keep = (s: ReturnType<typeof r13>, drop: string[]) => {
            const kept = s.messages.filter((m) => !drop.includes(s.sources.get(m).row))
            return { ...s, messages: kept }
        }
        const noRow = keep(bare, ["u1", "u3"])
        assert.deepEqual(toolResultFollowerWalkBack({ row: "a5" as any, seq: 5 }, 6, noRow.messages, noRow.sources, noRow.table.row,
            (row) => compressStartsAt(compressFirst, row), "anthropic"), { kind: "kept", reason: "no-eligible-row" })
        assert.deepEqual(walk(r13("reasoning+tool", "assistant-text", { noId: "a4" }), compressFirst), { kind: "kept", reason: "no-message-id" },
            "the nearest eligible row has no ID: kept, not walked further")
        assert.deepEqual(walk(r13("reasoning+tool", "assistant-text", { duplicateOf: "u1" }), compressFirst), { kind: "kept", reason: "ambiguous-id" })
        // Only an assistant row before the first user message is eligible.
        const early = r13("reasoning+tool", "user"), first = said2("a0", { type: "text", text: "hello" })
        early.messages.unshift(first); early.sources.set(first, { row: "a0" }); early.seqs.set("a0", 0)
        const late = keep(early, ["u1", "u3"]), lastUser = said("user", "u9", "after")
        late.messages.splice(late.messages.findIndex((m: any) => late.sources.get(m).row === "a5"), 0, lastUser)
        late.sources.set(lastUser, { row: "u9" }); late.seqs.set("u9", 4.5)
        assert.deepEqual(walk(late, compressFirst), { kind: "walked", anchor: { row: "u9", seq: 4.5, walkedFrom: "a5" } }, "control: a later user row")
        const before = keep(early, ["u1", "u3"])
        before.messages.splice(before.messages.findIndex((m: any) => before.sources.get(m).row === "a6") + 2, 0, lastUser)
        before.sources.set(lastUser, { row: "u9" }); before.seqs.set("u9", 8)
        assert.deepEqual(toolResultFollowerWalkBack({ row: "a5" as any, seq: 5 }, 6, before.messages, before.sources, before.table.row,
            (row) => compressStartsAt(compressFirst, row), "anthropic"), { kind: "kept", reason: "before-first-user" })
    })
    it("the change starting after the follower is not the pattern: the follower stays in the applying request", () => {
        const s = r13()
        s.seqs.delete("a6") // a6 has no stored seq, so the anchor before u7 is still a5
        const selected = selectAnchor(7, s.messages, s.sources, s.table.row) as any
        assert.equal(selected.row, "a5", "PREMISE")
        assert.deepEqual(toolResultFollowerWalkBack(selected, 7, s.messages, s.sources, s.table.row,
            (row) => compressStartsAt([compress(1, "u7", ["u7"])], row), "anthropic"), { kind: "not-applicable" })
    })
    it("review r7 M01: a carrier presented before the tool row at the same seq is the nearest row", () => {
        const s = r13("reasoning+tool", "user"), carrier = said("user", "ctx_c", "[Compressed conversation section]")
        s.messages.splice(s.messages.findIndex((m: any) => s.sources.get(m).row === "a5"), 0, carrier)
        s.sources.set(carrier, { row: "ctx_c" }); s.seqs.set("ctx_c", 5)
        assert.deepEqual(walk(s, compressFirst), { kind: "walked", anchor: { row: "ctx_c", seq: 5, walkedFrom: "a5" } })
    })
    it("review r7 S02: the original key must be the selected row's own last message, with a result ID the request carries once", () => {
        const twice = r13(), copy = done("s5")
        twice.messages.splice(2, 0, copy); twice.sources.set(copy, { row: "a2" })
        assert.deepEqual(walk(twice, compressFirst), { kind: "not-applicable" }, "Core's endpoint declines a repeated result ID")
        const trailing = r13(), blank = said2("a5", { type: "text", text: " " })
        trailing.messages.splice(trailing.messages.findIndex((m: any) => trailing.sources.get(m).row === "a6"), 0, blank)
        trailing.sources.set(blank, { row: "a5" })
        assert.equal(predictedCoreKey(trailing.messages, trailing.sources, "a5" as any)?.kind, "tool-result", "PREMISE: Core walks back to the result")
        assert.deepEqual(toolResultFollowerWalkBack({ row: "a5" as any, seq: 5 }, 6, trailing.messages, trailing.sources, trailing.table.row,
            (row) => compressStartsAt(compressFirst, row), "anthropic"), { kind: "not-applicable" }, "the row's last message is not the keyed one")
    })
    it("review r7 M02: an unsigned, redacted, compaction-first or hosted-only follower keeps the tool_result anchor", () => {
        for (const content of [[{ type: "reasoning", text: "readable" }, call("c6")],
            [{ type: "reasoning", text: "", providerMetadata: { anthropic: { redactedData: "r" } } }, call("c6")],
            [{ type: "compaction", provider: "anthropic", text: "c" }, reasoning, call("c6")],
            [reasoning, { ...call("c6"), providerExecuted: true }]]) {
            const s = r13()
            s.messages.find((m: any) => s.sources.get(m).row === "a6").content = content
            assert.deepEqual(walk(s, compressFirst), { kind: "not-applicable" }, JSON.stringify(content.map((part: any) => part.type)))
        }
    })
    it("the change must start at the follower's row: a change between them keeps the tool_result anchor", () => {
        // An unpresented change at 5.5 (a restored output, an unadmitted block's position) lies between msg a5 and a6.
        const s = r13()
        assert.deepEqual(toolResultFollowerWalkBack({ row: "a5" as any, seq: 5 }, 5.5, s.messages, s.sources, s.table.row,
            (row) => compressStartsAt(compressFirst, row), "anthropic"), { kind: "not-applicable" })
    })
    it("the selected row's last message must be the keyed one: a later ID-less message of that row keeps the anchor", () => {
        // Review r7 M02 key check: a5's row also sources an ID-less message after the follower. Core resolves a5 at that
        // last message and walks back to a5's result; ICM keeps the selected row rather than reason about that shape.
        const s = r13(), recovered = said("user", undefined, "recovered")
        s.messages.splice(s.messages.findIndex((m: any) => s.sources.get(m).row === "a6") + 1, 0, recovered)
        s.sources.set(recovered, { row: "a5" })
        assert.equal(predictedCoreKey(s.messages, s.sources, "a5" as any)?.id, "s5", "PREMISE: Core keys a5's own result")
        assert.deepEqual(walk(s, compressFirst), { kind: "not-applicable" })
    })
    it("a target whose row Core keys at a later message is kept, not walked to", () => {
        // u3's row also sources a message after the change; Core resolves a row at its last message.
        const s = r13("reasoning+tool", "user"), late = said("user", "u3b", "later part of u3")
        s.messages.push(late); s.sources.set(late, { row: "u3" })
        assert.deepEqual(walk(s, compressFirst), { kind: "kept", reason: "core-key" })
    })
    it("the walk passes a system row and rows ending in a tool result", () => {
        const s = r13("reasoning+tool", "user")
        const update = { role: "system", id: "sys", content: [{ type: "text", text: "update" }] }
        s.messages.splice(s.messages.findIndex((m: any) => s.sources.get(m)?.row === "a5"), 0, update); s.sources.set(update, { row: "sys" }); s.seqs.set("sys", 4.5)
        assert.deepEqual(walk(s, compressFirst), { kind: "walked", anchor: { row: "u3", seq: 3, walkedFrom: "a5" } })
    })

    // Through the service: staged and post-application declarations, and their dispatched lines.
    function r13Basis(follower: Follower = "reasoning+tool") {
        const s = r13(follower)
        const raw2 = (id: string, ...calls: string[]) => raw(id, ...calls)
        const basis = {
            revision: 10,
            view: { rows: [...s.seqs].map(([id, seq]) => ({ seq, id, type: "assistant", keepOnly: false })), records: [],
                commits: [{ revision: 10, authorKind: "tool-call", authorMessageID: "a5", authorSeq: 5, deltaStale: false }] },
            policyGraph: { carriers: new Map<number, string>() },
            mapped: { messages: [raw2("u1"), raw2("a2", "c2"), raw2("u3"), raw2("a4"), raw2("a5", "s5"), raw2("a6", "c6"), raw2("u7")] },
        } as any
        return { ...s, basis }
    }
    const quiet = (s: { seqs: Map<string, number> }) => ({ revision: 12, rows: [...s.seqs].map(([id, seq]) => ({ id, seq })), records: [] }) as any
    const line = (lines: any[], message: string) => lines.filter(([m]) => m === message).map(([, data]) => data)
    const logged = () => { const lines: any[] = []; return { lines, log: { debug: (message: string, data?: any) => lines.push([message, data]) } } }
    it("service: the staged and the first post-application request declare the walked-back row, and their lines say so", () => {
        const s = r13Basis(), anchors = createCacheAnchors<object>(), slot = {}, { lines, log } = logged()
        const at = (id: string, revision: number, r?: any) => ({ assistantMessageID: id, attempt: 0, revision, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources, reading: r })
        const ops = [{ ...compress(1, "a6", ["a6", "u7"]), authoredKey: staging("u7") }]
        assert.equal(anchors.project(slot, at("p1", 10), ops, s.basis, log), "a4")
        anchors.prepared(slot, at("p1", 10), log)
        assert.equal(anchors.project(slot, at("p2", 10), ops, s.basis, log), "a4")
        anchors.prepared(slot, at("p2", 10), log)
        anchors.applied(slot, 12, 6, quiet(s), "arm", log)
        assert.equal(anchors.project(slot, at("p3", 12), [], null, log), "a4", "the applying request")
        anchors.prepared(slot, at("p3", 12), log)
        assert.deepEqual(line(lines, "ICM cache anchor dispatched").map((d) => [d.assistantMessageID, d.row, d.source, d.walkback, d.from]), [
            ["p1", "a4", "staged", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"],
            ["p2", "a4", "staged", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"],
            ["p3", "a4", "pending", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"]])
        assert.deepEqual(Object.keys(line(lines, "ICM cache anchor dispatched")[0]),
            ["row", "attempt", "assistantMessageID", "seq", "source", "counted", "walkback", "from"], "the trial.1 fields, in order, then the two")
    })
    it("R14 service: the request after the applying one holds the walked-back row, and its line says so", () => {
        const s = r13Basis(), anchors = createCacheAnchors<object>(), slot = {}, { lines, log } = logged()
        const at = (id: string, revision: number, r?: any) => ({ assistantMessageID: id, attempt: 0, revision, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources, reading: r })
        const reading = (id: string, revision: number) => ({ assistantMessageID: id, revision, attempt: 0, seq: 0, tokens: {} }) as any
        const ops = [{ ...compress(1, "a6", ["a6", "u7"]), authoredKey: staging("u7") }]
        assert.equal(anchors.project(slot, at("p1", 10), ops, s.basis, log), "a4")
        anchors.prepared(slot, at("p1", 10), log)
        anchors.applied(slot, 12, 6, quiet(s), "arm", log)
        assert.equal(anchors.project(slot, at("p2", 12, reading("p1", 10)), [], null, log), "a4", "the applying request")
        anchors.prepared(slot, at("p2", 12), log)
        assert.equal(anchors.project(slot, at("p3", 12, reading("p2", 12)), [], null, log), "a4", "the request after it")
        anchors.prepared(slot, at("p3", 12), log)
        assert.deepEqual(line(lines, "ICM cache anchor dispatched").map((d) => [d.assistantMessageID, d.row, d.source, d.walkback, d.from]), [
            ["p1", "a4", "staged", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"],
            ["p2", "a4", "pending", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"],
            ["p3", "a4", "held", WALKBACK_TOOL_RESULT_FOLLOWER, "a5"]])
        // A walked-back row is held only where Core would still key its own text (R13): here a4 lost its ID.
        const other = r13Basis(), again = createCacheAnchors<object>(), slot2 = {}, quietLog = logged()
        const at2 = (id: string, revision: number, r?: any) => ({ ...at(id, revision, r), request: { messages: other.messages, model: { provider: "anthropic" } }, sources: other.sources })
        assert.equal(again.project(slot2, at2("p1", 10), ops, other.basis, quietLog.log), "a4")
        again.prepared(slot2, at2("p1", 10))
        again.applied(slot2, 12, 6, quiet(other))
        assert.equal(again.project(slot2, at2("p2", 12, reading("p1", 10)), [], null), "a4")
        again.prepared(slot2, at2("p2", 12))
        for (const m of other.messages) if (m.id === "a4") delete m.id
        assert.equal(again.project(slot2, at2("p3", 12, reading("p2", 12)), [], null, quietLog.log), undefined)
        assert.deepEqual(line(quietLog.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["core-key"])
    })
    it("service: an in-place prune at the same row keeps the tool_result anchor, and its line has no walk-back field", () => {
        const s = r13Basis(), anchors = createCacheAnchors<object>(), slot = {}, { lines, log } = logged()
        const at = (id: string) => ({ assistantMessageID: id, attempt: 0, revision: 10, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources })
        assert.equal(anchors.project(slot, at("p1"), [{ ...prune(1, ["c6"]), authoredKey: staging("u7") }], s.basis, log), "a5")
        anchors.prepared(slot, at("p1"), log)
        assert.deepEqual(Object.keys(line(lines, "ICM cache anchor dispatched")[0]), ["row", "attempt", "assistantMessageID", "seq", "source", "counted"])
    })
    it("service: a kept fallback logs why, and declares the selected row", () => {
        const s = r13Basis(), anchors = createCacheAnchors<object>(), slot = {}, { lines, log } = logged()
        for (const m of s.messages) if (m.id === "a4") delete m.id
        const at = { assistantMessageID: "p1", attempt: 0, revision: 10, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources }
        assert.equal(anchors.project(slot, at, [{ ...compress(1, "a6", ["a6", "u7"]), authoredKey: staging("u7") }], s.basis, log), "a5")
        assert.deepEqual(line(lines, "ICM cache anchor walk-back kept"), [{ reason: "no-message-id", row: "a5" }])
    })
})

describe("CP-ctx-099 R14: the applying request's row, held on the next request", () => {
    /** Core binds a reading to its request's final preparation: assistant message, render revision and attempt. */
    const reading = (assistantMessageID: string, revision?: number, attempt = 0) => ({ assistantMessageID, revision, attempt, seq: 0, tokens: {} }) as any
    const facts = (s: ReturnType<typeof scene>, id: string, revision: number, r?: any, attempt = 0) =>
        ({ assistantMessageID: id, attempt, revision, request: { messages: s.messages, model: { provider: "anthropic" } }, sources: s.sources, reading: r })
    const quiet = { revision: 12, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })), records: [] } as any
    const logged = () => { const lines: any[] = []; return { lines, log: { debug: (message: string, data?: any) => lines.push([message, data]) } } }
    const line = (lines: any[], message: string) => lines.filter(([m]) => m === message).map(([, data]) => data)
    /** Staged and dispatched on a; applied at revision 12; b, the applying request, carried the pending row ctx_k5. */
    function applying(log?: any, s = scene(), dispatch = true) {
        const anchors = createCacheAnchors<object>(), slot = {}
        anchors.project(slot, facts(s, "a", 10, reading("r0", 9)), [prune(1, ["c6"])], s.basis, log)
        anchors.prepared(slot, facts(s, "a", 10), log)
        anchors.applied(slot, 12, 6, quiet, "arm", log)
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10)), [], null, log), "ctx_k5", "PREMISE: the applying request")
        if (dispatch) anchors.prepared(slot, facts(s, "b", 12), log)
        return { anchors, slot, s }
    }
    /** As `applying`, then c, the request after it, holds ctx_k5 and is prepared. */
    function holding(log?: any) {
        const run = applying(log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12)), [], null, log), "ctx_k5", "PREMISE: held")
        run.anchors.prepared(run.slot, facts(run.s, "c", 12), log)
        return run
    }

    it("held on the first request after the applying request, its retry included, and on no later request", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = holding(log)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), 1), [], null, log), "ctx_k5", "its retry")
        anchors.prepared(slot, facts(s, "c", 12, undefined, 1), log)
        assert.equal(anchors.project(slot, facts(s, "d", 12, reading("c", 12)), [], null, log), undefined, "the request after it")
        anchors.prepared(slot, facts(s, "d", 12), log)
        assert.deepEqual(line(lines, "ICM cache anchor dispatched").map((d) => [d.assistantMessageID, d.attempt, d.source, d.counted]),
            [["a", 0, "staged", true], ["b", 0, "pending", true], ["c", 0, "held", true], ["c", 1, "held", true]])
        assert.deepEqual(Object.keys(line(lines, "ICM cache anchor dispatched")[2]), ["row", "attempt", "assistantMessageID", "seq", "source", "counted"])
        assert.deepEqual(line(lines, "ICM cache anchor none"), [{ reason: "nothing-staged", attempt: 0, assistantMessageID: "d" }])
        assert.deepEqual(line(lines, "ICM cache anchor cleared").map((d) => [d.reason, d.row]), [["newer-reading", "ctx_k5"], ["held-spent", "ctx_k5"]])
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped"), [])
        assert.equal(anchors.inspect(slot)!.held, undefined)
    })
    it("the dispatch cap bounds the held request's retries", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = applying(log)
        for (let attempt = 0; attempt < PENDING_DISPATCH_CAP; attempt++) {
            assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), attempt), [], null, log), "ctx_k5")
            anchors.prepared(slot, facts(s, "c", 12, undefined, attempt), log)
        }
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), 9), [], null, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor cleared").map((d) => d.reason), ["newer-reading", "cap"])
    })
    it("not held when the applying request did not carry the row", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = applying(log, scene(), false)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [], null, log), undefined)
        anchors.prepared(slot, facts(s, "c", 12), log)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped"), [{ reason: "not-dispatched", row: "ctx_k5", attempt: 0, assistantMessageID: "c" }])
        assert.deepEqual(line(lines, "ICM cache anchor none").map((d) => [d.reason, d.cleared]), [["nothing-staged", "newer-reading"]])
    })
    it("a new staged declaration supersedes the hold, though it lies later, and the hold does not return", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = applying(log)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [prune(2, ["s8"])], s.basis, log), "msg7", "the staged row")
        anchors.prepared(slot, facts(s, "c", 12), log)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), 1), [], null, log), undefined, "its retry, the queue gone")
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => [d.reason, d.row]), [["superseded", "ctx_k5"]])
        assert.deepEqual(line(lines, "ICM cache anchor dispatched").map((d) => d.source), ["staged", "pending", "staged"])
    })
    it("not held at or after a new change point, or where the staged change cannot be placed", () => {
        const at = logged(), unknown = logged()
        let run = applying(at.log)
        // A compress at msg1: bounded at seq 1, before ctx_k5 (seq 3); staging itself declines at the first user message.
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12)), [compress(2, "msg1", ["msg1"])], run.s.basis, at.log), undefined)
        assert.deepEqual(line(at.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["change-point"])
        run = applying(unknown.log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12)), [prune(2, ["c6"])], null, unknown.log), undefined)
        assert.deepEqual(line(unknown.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["change-unknown"])
    })
    it("not held for a row the request no longer presents, or one Core would not mark", () => {
        const gone = logged(), cut = logged()
        let run = applying(gone.log)
        const without = scene(); without.messages.splice(3, 1)
        assert.equal(run.anchors.project(run.slot, facts(without, "c", 12, reading("b", 12)), [], null, gone.log), undefined)
        assert.deepEqual(line(gone.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["absent"])
        run = applying(cut.log)
        run.s.messages[1].requestOnly = true
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12)), [], null, cut.log), undefined)
        assert.deepEqual(line(cut.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["core-key"])
    })
    it("a later application, a change at or before the row, the operator's sweep, a commit after it and a reset end the hold", () => {
        const view = { revision: 13, rows: [1, 2, 3, 4, 6, 7, 8].map((seq) => ({ id: `msg${seq}`, seq })), records: [] }
        const change = (target: string) => ({ view, records: [{ id: "p", kind: "replace", target: { messageID: target } }], retire: [], closure: [], supersede: [] }) as any
        const ends = (act: (run: ReturnType<typeof holding>, log: any) => void) => {
            const { lines, log } = logged()
            const run = holding(log)
            act(run, log)
            return { held: run.anchors.inspect(run.slot)?.held?.anchor.row, cleared: line(lines, "ICM cache anchor cleared").map((d) => d.reason).slice(1) }
        }
        assert.deepEqual(ends(() => {}), { held: "ctx_k5", cleared: [] }, "control")
        assert.deepEqual(ends(({ anchors, slot }, log) => anchors.applied(slot, 13, 7, quiet, "arm", log)), { held: undefined, cleared: ["later-application"] })
        assert.deepEqual(ends(({ anchors, slot }, log) => anchors.changed(slot, 13, change("msg2"), log)), { held: undefined, cleared: ["later-change"] })
        assert.deepEqual(ends(({ anchors, slot }, log) => anchors.changed(slot, 13, change("msg7"), log)), { held: "ctx_k5", cleared: [] }, "a change after it")
        assert.deepEqual(ends(({ anchors, slot }, log) => anchors.notArmed(slot, 13, "operator", log)).held, undefined)
        assert.deepEqual(ends(({ anchors, slot }, log) => anchors.reset(slot, log)), { held: undefined, cleared: ["lifecycle"] })
        const { lines, log } = logged()
        const { anchors, slot, s } = holding(log)
        assert.equal(anchors.project(slot, facts(s, "c", 13, reading("b", 12), 1), [], null, log, 13), undefined, "a record commit after the application")
        assert.deepEqual(line(lines, "ICM cache anchor cleared").map((d) => d.reason), ["newer-reading", "intervening-commit"])
        const reset = logged(), after = holding(reset.log)
        after.anchors.reset(after.slot, reset.log)
        assert.deepEqual(line(reset.lines, "ICM cache anchor cleared").at(-1), { reason: "lifecycle", row: "ctx_k5" })
    })
    it("heldDecline: the row's presence, the first user message, Core's key and its uniqueness; a walked-back row keeps its own text", () => {
        const said = (role: string, id: string | undefined, text: string) => ({ role, ...(id ? { id } : {}), content: [{ type: "text", text }] }) as any
        const calls = (id: string, call: string) => ({ role: "assistant", id, content: [{ type: "tool-call", id: call, name: "read", input: {} }] }) as any
        const done = (call: string) => ({ role: "tool", content: [{ type: "tool-result", id: call, name: "read", result: { type: "text", value: "r" } }] }) as any
        const build = (...rows: Array<[string, ...any[]]>) => {
            const messages: any[] = [], sources = new Map<any, any>()
            for (const [row, ...list] of rows) for (const m of list) { messages.push(m); sources.set(m, { row }) }
            return { messages, sources }
        }
        const plain = build(["u1", said("user", "u1", "task")], ["a2", said("assistant", "a2", "found")], ["t3", calls("t3", "c3"), done("c3")])
        assert.equal(heldDecline({ row: "a2", seq: 2 } as any, plain.messages, plain.sources), undefined)
        assert.equal(heldDecline({ row: "t3", seq: 3 } as any, plain.messages, plain.sources), undefined, "a tool result Core keys once")
        assert.equal(heldDecline({ row: "zz", seq: 9 } as any, plain.messages, plain.sources), "absent")
        const early = build(["a0", said("assistant", "a0", "before")], ["u1", said("user", "u1", "task")])
        assert.equal(heldDecline({ row: "a0", seq: 0 } as any, early.messages, early.sources), "first-user")
        assert.equal(heldDecline({ row: "u1", seq: 1 } as any, early.messages, early.sources), undefined, "the first user message itself")
        const noUser = build(["a0", said("assistant", "a0", "only")])
        assert.equal(heldDecline({ row: "a0", seq: 0 } as any, noUser.messages, noUser.sources), "first-user")
        const twice = build(["u1", said("user", "u1", "task")], ["a2", said("assistant", "a2", "found")], ["u3", said("user", "a2", "again")])
        assert.equal(heldDecline({ row: "a2", seq: 2 } as any, twice.messages, twice.sources), "ambiguous-id", "a message ID twice")
        const results = build(["u1", said("user", "u1", "task")], ["t2", calls("t2", "c2"), done("c2")], ["t3", calls("t3", "c2"), done("c2")])
        assert.equal(heldDecline({ row: "t3", seq: 3 } as any, results.messages, results.sources), "ambiguous-id", "a tool-result ID twice")
        assert.equal(heldDecline({ row: "t3", seq: 3, walkedFrom: "x" } as any, plain.messages, plain.sources), "core-key", "walked-back: Core keys a result")
        assert.equal(heldDecline({ row: "a2", seq: 2, walkedFrom: "t3" } as any, plain.messages, plain.sources), undefined, "walked-back: its own text")
        const idless = build(["u1", said("user", "u1", "task")], ["a2", said("assistant", undefined, "found")])
        assert.equal(heldDecline({ row: "a2", seq: 2, walkedFrom: "t3" } as any, idless.messages, idless.sources), "core-key", "walked-back: Core keys an earlier message")
        const cut = build(["u1", said("user", "u1", "task")], ["a2", said("assistant", "a2", "found")])
        cut.messages[1].requestOnly = true
        assert.equal(heldDecline({ row: "a2", seq: 2 } as any, cut.messages, cut.sources), "core-key", "past the request-only cutoff")
        // review r8 S02: as Core's endpoint lookup, a system message with the same ID and a provider-executed result with
        // the same ID are not second endpoints.
        const sys = build(["u1", said("user", "u1", "task")], ["a2", said("assistant", "a2", "found")], ["s3", said("system", "a2", "update")])
        assert.equal(heldDecline({ row: "a2", seq: 2 } as any, sys.messages, sys.sources), undefined, "a system message's ID")
        const hosted = { role: "tool", content: [{ type: "tool-result", id: "c2", name: "search", providerExecuted: true, result: { type: "text", value: "r" } }] } as any
        const served = build(["u1", said("user", "u1", "task")], ["t2", calls("t2", "c2"), done("c2")], ["t3", calls("t3", "c9"), hosted])
        assert.equal(heldDecline({ row: "t2", seq: 2 } as any, served.messages, served.sources), undefined, "a provider-executed result's ID")
    })
    it("review r8 M01: held only on the successor of the request that carried the row, known by that request's reading", () => {
        // B carried the row and was refused; its recovery C went out unanchored (no project answer); D reads C.
        let { lines, log } = logged()
        let run = applying(log)
        run.anchors.prepared(run.slot, facts(run.s, "c", 12), log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "d", 12, reading("c", 12)), [], null, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => [d.reason, d.assistantMessageID]), [["unwitnessed", "d"]])
        // B retried and its final attempt went out unanchored: B's reading is of that attempt, not the one that carried the row.
        ;({ lines, log } = logged())
        run = applying(log)
        run.anchors.prepared(run.slot, facts(run.s, "b", 12, undefined, 1), log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12, 1)), [], null, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["unwitnessed"])
        // A final preparation ICM never saw (its prepared callback missed): B's reading names attempt 1, the witness attempt 0.
        ;({ lines, log } = logged())
        run = applying(log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12, 1)), [], null, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["unwitnessed"])
        // A reading bound to another render of B, and a reading of B on B itself, are not the witness's successor either.
        for (const [id, binding] of [["c", reading("b", 13)], ["b", reading("b", 12)]] as const) {
            ;({ lines, log } = logged())
            run = applying(log)
            assert.equal(run.anchors.project(run.slot, facts(run.s, id, 13, binding, 2), [], null, log), undefined, id)
            assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["unwitnessed"], id)
        }
        // r8 fold check: B succeeded with the row; its successor C went out unanchored (no project answer) and was refused;
        // the recovery D still reads B. C was B's successor, so D holds nothing. Without C, D would hold the row.
        for (const intervening of [true, false]) {
            ;({ lines, log } = logged())
            run = applying(log)
            if (intervening) run.anchors.prepared(run.slot, facts(run.s, "c", 12), log)
            assert.equal(run.anchors.project(run.slot, facts(run.s, "d", 12, reading("b", 12)), [], null, log), intervening ? undefined : "ctx_k5")
            assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => d.reason), intervening ? ["unwitnessed"] : [], String(intervening))
        }
        // A final preparation that declared a staged row instead also ends the witness (C's reading has no bound revision,
        // so it starts nothing itself).
        ;({ lines, log } = logged())
        run = applying(log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b")), [prune(2, ["c2"])], run.s.basis, log), "msg1", "C declares an earlier staged row")
        run.anchors.prepared(run.slot, facts(run.s, "c", 12), log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "d", 12, reading("b", 12)), [], null, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["unwitnessed"])
        // Control: B's retry carried the row too; its successor holds it, and the retry took no follow-on slot.
        ;({ lines, log } = logged())
        run = applying(log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "b", 12, reading("a", 10), 1), [], null, log), "ctx_k5", "B's retry carries the pending row")
        run.anchors.prepared(run.slot, facts(run.s, "b", 12, undefined, 1), log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 12, reading("b", 12, 1)), [], null, log), "ctx_k5")
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped"), [])
    })
    it("review r8 S01: a render older than the application neither creates, carries nor spends a hold", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = holding(log)
        assert.equal(anchors.project(slot, facts(s, "x", 11, reading("b", 12)), [], null, log), undefined, "an older render of another request")
        assert.equal(anchors.inspect(slot)!.held?.anchor.row, "ctx_k5", "not spent")
        assert.equal(anchors.project(slot, facts(s, "c", 11, reading("b", 12), 1), [], null, log), undefined, "an older render of the held request")
        anchors.prepared(slot, facts(s, "c", 11, undefined, 1), log)
        assert.equal(line(lines, "ICM cache anchor none").at(-1)?.reason, "older-render")
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), 2), [], null, log), "ctx_k5", "control: a current render")
        const second = logged(), run = applying(second.log)
        assert.equal(run.anchors.project(run.slot, facts(run.s, "c", 11, reading("b", 12)), [], null, second.log), undefined)
        assert.deepEqual(line(second.lines, "ICM cache anchor held-skipped").map((d) => d.reason), ["older-render"])
    })
    it("review r8 S03: a staged change starting at the held row itself ends the hold", () => {
        const { lines, log } = logged()
        const s = scene(), anchors = createCacheAnchors<object>(), slot = {}
        // An extract-distill of c2 (seq 2) anchors at msg1, the first user message (seq 1).
        anchors.project(slot, facts(s, "a", 10, reading("r0", 9)), [distill(1, "c2")], s.basis, log)
        anchors.prepared(slot, facts(s, "a", 10), log)
        anchors.applied(slot, 12, 2, quiet, "arm", log)
        assert.equal(anchors.project(slot, facts(s, "b", 12, reading("a", 10)), [], null, log), "msg1", "PREMISE: the applying request")
        anchors.prepared(slot, facts(s, "b", 12), log)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [compress(2, "msg1", ["msg1"])], s.basis, log), undefined)
        assert.deepEqual(line(lines, "ICM cache anchor held-skipped").map((d) => [d.reason, d.row]), [["change-point", "msg1"]])
    })
    it("review r8 S03: the held request's re-render carries the hold, and only its prepared answer is counted", () => {
        const { log } = logged()
        const { anchors, slot, s } = applying(log)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12)), [], null, log), "ctx_k5")
        const rerender = { ...facts(s, "c", 12, reading("b", 12)), request: { messages: [...s.messages], model: { provider: "anthropic" } } }
        assert.equal(anchors.project(slot, rerender, [], null, log), "ctx_k5", "a floor re-render: same request and attempt, a new array")
        anchors.prepared(slot, rerender, log)
        assert.equal(anchors.inspect(slot)!.held?.dispatches, 1)
        assert.equal(anchors.project(slot, facts(s, "c", 12, reading("b", 12), 1), [], null, log), "ctx_k5", "a retry within the cap")
    })
    it("review r8 S03: an application after the hold is spent starts its own cycle from its own staged evidence", () => {
        const { lines, log } = logged()
        const { anchors, slot, s } = holding(log)
        assert.equal(anchors.project(slot, facts(s, "d", 12, reading("c", 12)), [prune(2, ["s8"])], s.basis, log), "msg7", "the hold's successor, staged")
        anchors.prepared(slot, facts(s, "d", 12), log)
        anchors.applied(slot, 13, 8, quiet, "arm", log)
        assert.equal(anchors.project(slot, facts(s, "e", 13, reading("d", 12)), [], null, log), "msg7", "the second applying request")
        anchors.prepared(slot, facts(s, "e", 13), log)
        assert.equal(anchors.project(slot, facts(s, "f", 13, reading("e", 13)), [], null, log), "msg7", "its successor holds the second row")
        anchors.prepared(slot, facts(s, "f", 13), log)
        assert.deepEqual(line(lines, "ICM cache anchor dispatched").map((d) => [d.assistantMessageID, d.source, d.row]).slice(2),
            [["c", "held", "ctx_k5"], ["d", "staged", "msg7"], ["e", "pending", "msg7"], ["f", "held", "msg7"]])
    })
})

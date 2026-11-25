/**
 * CP-ctx-090 unit tests: the note encoder and recognizer (C2, C7 / T-12), the v2 presenter's
 * qualification (C4 / T-1), deliberate admission (D4), one owner per call (C5 rule 5) and the
 * system-prompt fence (C3 / T-13's source side; the rendered side is CP-ctx-077's T-16).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { appliedCompressNote, encodeNoteTopic, isAppliedCompressNote } from "../lib/messages/applied-call-note"
import { isAppliedCallPlaceholder } from "../lib/tools/compress-utils"
import {
    admittedCompressBlocks, callKey, finalizeAppliedCallPlan, heldCalls, isHeld, ordinaryRecordCalls,
    presentAppliedCompress,
} from "../lib/host/v2/applied-call-display"
import { beforeCp090, CP090_CLAUSE, CP090_RENDERS } from "./cp090-prompt-fences"

const SUMMARY = "The evidence establishes the retry path and its two failure modes. ".repeat(6)
const INPUT = { topic: "findings", content: { startId: "msg0002", endId: "msg0009", summary: SUMMARY } }
const QUEUED = "Queued compress for message range msg0002 to msg0009: 8 message(s) planned for summary replacement."
const NOTE = "ICM · Applied as block b3. This call's summary became that block; ICM omits its arguments here (topic \"findings\", range msg0002 to msg0009)."
const chars = { kind: "chars", count: (t: string) => t.length, countBatch: (ts: string[]) => ts.reduce((n, t) => n + t.length, 0) }
const failing = { kind: "failing", count: (): number => { throw new Error("counter down") }, countBatch: (): number => { throw new Error("counter down") } }
const entry = (block?: number) => ({ compressBlockId: block, distillRevisionCount: 0, distillProducts: [] as string[] })
const part = (input: unknown = INPUT, output: unknown = QUEUED, over: Record<string, unknown> = {}) => ({
    type: "tool", tool: "compress", callID: "call_a", id: "prt_a", messageID: "msg_a", sessionID: "ses_a",
    state: { status: "completed", input, output, title: "", metadata: {}, time: { start: 1, end: 2 } }, ...over,
}) as any
const present = (p: any, e: any = entry(3), counter: any = chars, suppressed = new Set<number>(), admitted = new Set([3])) =>
    presentAppliedCompress(p, e, counter, suppressed, admitted)

describe("CP-ctx-090 C2 note encoder", () => {
    it("writes the exact note for a range, and one ref when the endpoints are equal", () => {
        assert.equal(appliedCompressNote(INPUT, 3), NOTE)
        assert.equal(appliedCompressNote({ ...INPUT, content: { ...INPUT.content, endId: "msg0002" } }, 3),
            "ICM · Applied as block b3. This call's summary became that block; ICM omits its arguments here (topic \"findings\", range msg0002).")
    })
    it("adds canonical preserve and replace refs; block endpoints are canonical too", () => {
        const input = { topic: "t", content: { startId: "b2", endId: "msg0009", summary: "s" },
            preserve: [" msg0004-01NFqK ", "msg0042-task_result"], replace: ["B2", " b5 "] }
        assert.equal(appliedCompressNote(input, 7),
            "ICM · Applied as block b7. This call's summary became that block; ICM omits its arguments here (topic \"t\", range b2 to msg0009, preserve msg0004-01NFqK, msg0042-task_result, replace b2, b5).")
    })
    it("renders the replay-only system-reminder variant around the same body", () => {
        assert.equal(appliedCompressNote(INPUT, 3, "system-reminder"), `<system-reminder>${NOTE.slice("ICM · ".length)}</system-reminder>`)
    })
    it("quotes the topic as inert data: trimmed, cut at 100 code points, JSON-escaped, angle brackets escaped", () => {
        assert.equal(encodeNoteTopic('  a<b>"c"\n '), String.raw`"a\u003cb\u003e\"c\""`)
        assert.equal(encodeNoteTopic("x".repeat(100)), JSON.stringify("x".repeat(100)))
        assert.equal(encodeNoteTopic("x".repeat(101)), JSON.stringify("x".repeat(100) + "…"))
        assert.equal(encodeNoteTopic("😀".repeat(101)), JSON.stringify("😀".repeat(100) + "…"), "code points, not UTF-16 units")
        assert.equal(encodeNoteTopic("   "), undefined)
        assert.equal(encodeNoteTopic(4), undefined)
    })
    it("writes no note when any part cannot be encoded", () => {
        const bad = [
            { ...INPUT, topic: " " },
            { ...INPUT, content: { ...INPUT.content, startId: "the start" } },
            { ...INPUT, content: "msg0002 to msg0009" },
            { ...INPUT, preserve: ["msg0004 and more"] },
            { ...INPUT, preserve: "msg0004" },
            { ...INPUT, replace: ["block two"] },
            null, [INPUT],
        ]
        for (const input of bad) assert.equal(appliedCompressNote(input, 3), undefined, JSON.stringify(input))
        assert.equal(appliedCompressNote(INPUT, 0), undefined)
        assert.equal(appliedCompressNote(INPUT, 1.5), undefined)
    })
})

describe("CP-ctx-090 C7 / T-12 the copy guard refuses the note's own form", () => {
    const longTopic = appliedCompressNote({ ...INPUT, topic: "<tag> " + "y".repeat(140), preserve: ["msg0004-01NFqK"], replace: ["b1"] }, 12)!
    const refused = [
        NOTE,
        NOTE.slice("ICM · ".length),
        `${NOTE} <icm-id>msg0042</icm-id>`,
        `${NOTE}\n<icm-id>msg0042</icm-id>`,
        NOTE.toUpperCase(),
        NOTE.replace(/ /g, "\n  "),
        appliedCompressNote(INPUT, 3, "system-reminder")!,
        longTopic,
        appliedCompressNote({ ...INPUT, topic: "another" }, 41)!,
    ]
    for (const value of refused)
        it(`refuses ${JSON.stringify(value.slice(0, 48))}… as a summary and as a distillation`, () => {
            assert.equal(isAppliedCompressNote(value), true)
            assert.equal(isAppliedCallPlaceholder(value), true)
        })
    const accepted = [
        `Context: an earlier call shows "${NOTE}" and the retry analysis below still holds.`,
        `${NOTE} The retry path also has a third failure mode under load.`,
        `${NOTE} Between them: the findings changed. ${NOTE}`,
        "The tests pass.",
        "ICM · Applied as block b3.",
        NOTE.replace('(topic "findings"', "(topic findings"),
    ]
    for (const value of accepted)
        it(`accepts ${JSON.stringify(value.slice(0, 48))}…`, () => {
            assert.equal(isAppliedCompressNote(value), false)
            assert.equal(isAppliedCallPlaceholder(value), false)
        })
})

describe("CP-ctx-090 C4 / T-1 presenter qualification", () => {
    it("a qualifying deliberately applied call shows {} and the exact note, on a token proof", () => {
        assert.deepEqual(present(part()), { input: {}, output: NOTE, basis: "token" })
    })
    it("a failed count leaves the character decision, marked as such", () => {
        assert.deepEqual(present(part(), entry(3), failing), { input: {}, output: NOTE, basis: "character" })
    })
    it("staged (no application), unadmitted, suppressed and invalid-block calls keep their display", () => {
        assert.equal(presentAppliedCompress(part(), undefined, chars, new Set(), new Set([3])), undefined,
            "no surviving application: staged or never applied")
        assert.equal(present(part(), entry(3), chars, new Set(), new Set()), undefined, "not deliberately applied (D4)")
        assert.equal(present(part(), entry(3), chars, new Set([3])), undefined, "block suppressed in this request")
        assert.equal(present(part(), entry(undefined)), undefined)
        assert.equal(present(part(), entry(0), chars, new Set(), new Set([0])), undefined)
    })
    it("only a completed compress call with a string summary and a string result qualifies", () => {
        assert.equal(present(part(INPUT, QUEUED, { tool: "extract-distill" })), undefined)
        assert.equal(present({ ...part(), state: { ...part().state, status: "running" } }), undefined)
        assert.equal(present(part({ topic: "findings", content: { startId: "msg0002", endId: "msg0009" } })), undefined)
        const withOutput = (output: unknown) => ({ ...part(), state: { ...part().state, output } })
        assert.equal(present(withOutput(undefined)), undefined)
        assert.equal(present(withOutput([{ type: "text", text: QUEUED }])), undefined)
        assert.equal(present(part({ ...INPUT, preserve: ["not a ref"] })), undefined, "unparseable ref: no note, no fold")
    })
    it("a pair that does not shrink in characters keeps its display, whatever the counter says", () => {
        const short = { topic: "findings", content: { startId: "msg0002", endId: "msg0009", summary: "s" } }
        const generous = { ...chars, count: (t: string) => (t === "{}" || t.startsWith("ICM · ") ? 0 : 1_000) }
        assert.equal(present(part(short, "ok"), entry(3), generous), undefined, "character disqualifier")
        assert.ok(present(part(INPUT, "ok"), entry(3), generous), "control: a long summary passes both tests")
    })
    it("a pair that shrinks in characters but not in tokens keeps its display", () => {
        const noteHeavy = { ...chars, count: (t: string) => (t.startsWith("ICM · ") ? 100_000 : t.length) }
        assert.equal(present(part(), entry(3), noteHeavy), undefined, "token disqualifier")
        assert.deepEqual(present(part(), entry(3), chars), { input: {}, output: NOTE, basis: "token" }, "control")
    })
})

const commit = (revision: number, authorKind: string) => ({ revision, authorKind, authorMessageID: `msg_${revision}`, authorSeq: revision, deltaStale: false })
const carrier = (createdSeq: number, blockId: number, kind = "exact-compress") =>
    ({ id: `c${blockId}`, kind: "carrier", targets: [], createdSeq, supersedes: [], masked: false, meta: { kind, blockId } })
const record = (id: string, createdSeq: number, meta?: unknown, extra: Record<string, unknown> = {}) =>
    ({ id, kind: "replace", targets: ["msg_x"], createdSeq, supersedes: [], masked: false, meta, ...extra })

describe("CP-ctx-090 D4 deliberate admission", () => {
    // Block 2 is the latest: created by overflow's preparation after the deliberate applications of blocks 1, 3 and 4.
    const base = {
        commits: [commit(1, "tool-call"), commit(2, "import"), commit(3, "operator"), commit(4, "preparation")],
        records: [carrier(1, 1), carrier(2, 3, "legacy-compress"), carrier(3, 4), carrier(4, 2)],
    } as any
    it("admits blocks created by execute-management, the operator or an import, not by overflow's preparation", () => {
        assert.deepEqual([...admittedCompressBlocks(base)].sort(), [1, 3, 4])
    })
    it("a later deliberate commit that created a management record admits earlier blocks", () => {
        for (const author of ["tool-call", "operator"]) {
            const later = { commits: [...base.commits, commit(6, author)], records: [...base.records, record("p", 6)] } as any
            assert.deepEqual([...admittedCompressBlocks(later)].sort(), [1, 2, 3, 4], author)
        }
    })
    it("a later commit that created only applied-call or withholding records, or was not deliberate, admits nothing", () => {
        for (const [author, meta] of [["tool-call", { kind: "applied-call" }], ["tool-call", { kind: "withholding" }], ["preparation", undefined]] as const) {
            const later = { commits: [...base.commits, commit(6, author)], records: [...base.records, record("p", 6, meta)] } as any
            assert.equal(admittedCompressBlocks(later).has(2), false, `${author} ${JSON.stringify(meta)}`)
        }
    })
    it("the application being planned admits its own blocks and, when deliberate, every earlier block", () => {
        assert.deepEqual([...admittedCompressBlocks(base, { blocks: [7], deliberate: true })].sort(), [1, 2, 3, 4, 7])
        const overflow = admittedCompressBlocks(base, { blocks: [7], deliberate: false })
        assert.equal(overflow.has(7), false)
        assert.equal(overflow.has(2), false)
    })
})

const AP = { v: 2, kind: "applied-call", counter: "chars", basis: "token" }
const onCall = (id: string, call: string, field: string, meta?: unknown, extra: Record<string, unknown> = {}): any =>
    record(id, 1, meta, { targets: [`msg_${call}`], record: { id, kind: "replace", field, target: { messageID: `msg_${call}`, callID: call }, value: field === "tool.input" ? {} : "x", meta }, ...extra })

describe("CP-ctx-090 C5 rule 5 one owner per call", () => {
    const view = {
        records: [
            onCall("apA1", "A", "tool.input", AP), onCall("apA2", "A", "tool.output", AP),
            onCall("pB", "B", "tool.output", { kind: "prune" }),
            onCall("wC", "C", "tool.output", { kind: "withholding" }),
            onCall("apD", "D", "tool.output", AP), onCall("oD", "D", "tool.output", undefined, { supersedes: ["apD"] }),
            record("rowE", 1, undefined, { targets: ["msg_E"], kind: "dropItem" }),
            record("textF", 1, undefined, { targets: ["msg_F"], record: { id: "textF", kind: "replace", field: "text", target: { messageID: "msg_F", ordinal: 0 }, value: "t" } }),
            onCall("oG", "G", "tool.output", undefined, { retired: { reason: "owner", rev: 2 } }),
            onCall("oH", "H", "tool.output", undefined, { masked: true }),
        ],
    } as any
    it("a live ordinary record or a superseder holds its call; text records, retired and masked records do not", () => {
        const held = heldCalls(view)
        assert.deepEqual([...held.calls].sort(), [callKey("msg_B", "B"), callKey("msg_C", "C"), callKey("msg_D", "D")].sort())
        assert.deepEqual([...held.pinned], ["apD"], "the superseded applied-call record is pinned")
        assert.deepEqual([...held.rows], ["msg_E"], "a body-less record holds its rows")
        assert.equal(isHeld(held, "msg_E", "any"), true)
        for (const call of ["A", "F", "G", "H"]) assert.equal(isHeld(held, `msg_${call}`, call), false, call)
    })
    it("finalize drops a taken-over call's planned records and retires its live applied-call history, never a pinned record", () => {
        const newA = onCall("newA", "A", "tool.input", AP).record, newB = onCall("newB", "B", "tool.output", AP).record
        const defC = onCall("defC", "C", "tool.output", AP).record, newD = onCall("newD", "D", "tool.input", AP).record
        const plan = { records: [newA, newB, newD], deferred: [defC], retire: ["old"], waiting: 1,
            supersede: [{ by: "newA", ids: ["apA1"] }, { by: "newB", ids: [] }], deferredSupersede: [{ by: "defC", ids: [] }] }
        const out = finalizeAppliedCallPlan(plan as any, view, new Set([callKey("msg_A", "A"), callKey("msg_C", "C"), callKey("msg_D", "D")]))
        assert.deepEqual(out.records.map((r: any) => r.id), ["newB"])
        assert.deepEqual(out.deferred, [])
        assert.deepEqual([...out.retire].sort(), ["apA1", "apA2", "old"], "apD stays: its superseder would be retired by closure")
        assert.deepEqual(out.supersede, [{ by: "newB", ids: [] }])
        assert.deepEqual(out.deferredSupersede, [])
        assert.equal(out.waiting, 0)
        assert.equal(finalizeAppliedCallPlan(plan as any, view, new Set()), plan, "no taken-over call: the plan is unchanged")
    })
    it("the ordinary-record census names calls written other than through applied-call or text records", () => {
        const records = [onCall("a", "A", "tool.input", AP).record, onCall("p", "P", "tool.output", { kind: "prune" }).record,
            { id: "d", kind: "dropItem", target: { messageID: "msg_Y", callID: "Y" } },
            { id: "t", kind: "replace", field: "text", target: { messageID: "msg_T", ordinal: 0 }, value: "x" }]
        assert.deepEqual([...ordinaryRecordCalls(records as any)].sort(), [callKey("msg_P", "P"), callKey("msg_Y", "Y")].sort())
    })
})

describe("CP-ctx-090 C3 system-prompt fence", () => {
    const source = readFileSync(new URL("../lib/prompts/system.md", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    it("system.md carries the proposed clause exactly once and not the current one", () => {
        assert.equal(source.split(CP090_CLAUSE.proposed).length, 2)
        assert.equal(source.includes(CP090_CLAUSE.current), false)
        assert.equal(beforeCp090(source).split(CP090_CLAUSE.current).length, 2)
    })
    it("the inverse is exact: a confusable clause or render is left as it is", () => {
        for (const render of CP090_RENDERS) {
            assert.equal(beforeCp090(`x${render.proposed}y`), `x${render.current}y`)
            const confusable = render.proposed.replace("A new call", "Each new call")
            assert.equal(beforeCp090(confusable), confusable)
        }
    })
})

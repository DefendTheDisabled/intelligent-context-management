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
    admittedCompressBlocks, callKey, displayFields, finalizeAppliedCallPlan, heldCalls, isHeld, isManagementMeta, ordinaryRecordCalls, takesOver,
    presentAppliedCompress,
} from "../lib/host/v2/applied-call-display"
import { beforeCp090, CP090_CLAUSE, CP090_RENDERS } from "./cp090-prompt-fences"
import { CP090_R8_CLAUSE, CP090_R8_RENDERS } from "./cp090-r8-prompt-fences"

const SUMMARY = "The evidence establishes the retry path and its two failure modes. ".repeat(6)
const INPUT = { topic: "findings", content: { startId: "msg0002", endId: "msg0009", summary: SUMMARY } }
const QUEUED = "Queued compress for message range msg0002 to msg0009: 8 message(s) planned for summary replacement."
const NOTE = "ICM · This call's summary became block b3, after which ICM pruned this call's arguments (topic \"findings\", range msg0002 to msg0009)."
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
            "ICM · This call's summary became block b3, after which ICM pruned this call's arguments (topic \"findings\", range msg0002).")
    })
    it("adds canonical preserve and replace refs; block endpoints are canonical too", () => {
        const input = { topic: "t", content: { startId: "b2", endId: "msg0009", summary: "s" },
            preserve: [" msg0004-01NFqK ", "msg0042-task_result"], replace: ["B2", " b5 "] }
        assert.equal(appliedCompressNote(input, 7),
            "ICM · This call's summary became block b7, after which ICM pruned this call's arguments (topic \"t\", range b2 to msg0009, preserve msg0004-01NFqK, msg0042-task_result, replace b2, b5).")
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
        "ICM · This call's summary became block b3.",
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
            onCall("apD0", "D", "tool.output", AP),
            onCall("apD", "D", "tool.output", AP, { supersedes: ["apD0"] }), onCall("oD", "D", "tool.output", undefined, { supersedes: ["apD"] }),
            record("rowE", 1, undefined, { targets: ["msg_E"], kind: "dropItem" }),
            record("textF", 1, undefined, { targets: ["msg_F"], record: { id: "textF", kind: "replace", field: "text", target: { messageID: "msg_F", ordinal: 0 }, value: "t" } }),
            onCall("oG", "G", "tool.output", undefined, { retired: { reason: "owner", rev: 2 } }),
            onCall("oH", "H", "tool.output", undefined, { masked: true }),
            onCall("dI", "I", "tool.input", undefined, { kind: "dropItem", record: { id: "dI", kind: "dropItem", target: { messageID: "msg_I", callID: "I" } } }),
        ],
    } as any
    it("a live ordinary record or a superseder holds the fields it writes; text, retired and masked records hold nothing", () => {
        const held = heldCalls(view)
        const fields = (key: string) => [...(held.calls.get(key) ?? [])].sort()
        assert.deepEqual([...held.calls.keys()].sort(), [callKey("msg_B", "B"), callKey("msg_C", "C"), callKey("msg_D", "D"), callKey("msg_I", "I")].sort())
        assert.deepEqual(fields(callKey("msg_B", "B")), ["tool.output"])
        assert.deepEqual(fields(callKey("msg_I", "I")), ["tool.input", "tool.output"], "a dropItem holds both fields")
        assert.deepEqual([...held.pinned].sort(), ["apD", "apD0"], "the superseded record is pinned, with every applied-call record it supersedes")
        assert.deepEqual([...held.rows], ["msg_E"], "a body-less record holds its rows")
        assert.equal(isHeld(held, "msg_E", "any"), true)
        for (const call of ["A", "F", "G", "H"]) assert.equal(isHeld(held, `msg_${call}`, call), false, call)
    })
    it("whether a call is held depends on its display: a compress pair is one unit, an extract-distill input stands alone", () => {
        const held = heldCalls(view)
        assert.deepEqual([...displayFields("compress")].sort(), ["tool.input", "tool.output"])
        assert.deepEqual([...displayFields("extract-distill")], ["tool.input"])
        assert.deepEqual([...displayFields(undefined, ["tool.output"])].sort(), ["tool.input", "tool.output"], "a result record means a pair")
        assert.equal(isHeld(held, "msg_B", "B", displayFields("compress")), true, "a prune of a compress result holds the pair")
        assert.equal(isHeld(held, "msg_B", "B", displayFields("extract-distill")), false, "a prune of an extract-distill result leaves its input placeholder")
        assert.equal(takesOver(new Map([[callKey("msg_B", "B"), new Set(["tool.output"] as const)]]), callKey("msg_B", "B"), displayFields("extract-distill")), false)
        assert.equal(takesOver(new Map([[callKey("msg_B", "B"), new Set(["tool.input"] as const)]]), callKey("msg_B", "B"), displayFields("extract-distill")), true)
    })
    it("finalize drops a taken-over call's planned records and retires its live applied-call history, never a pinned record", () => {
        const newA = onCall("newA", "A", "tool.input", AP).record, newB = onCall("newB", "B", "tool.output", AP).record
        const defC = onCall("defC", "C", "tool.output", AP).record, newD = onCall("newD", "D", "tool.input", AP).record
        const newX = onCall("newX", "X", "tool.input", AP).record
        const plan = { records: [newA, newB, newD, newX], deferred: [defC], retire: ["old"], waiting: 1,
            supersede: [{ by: "newA", ids: ["apA1"] }, { by: "newB", ids: [] }], deferredSupersede: [{ by: "defC", ids: [] }] }
        const out = finalizeAppliedCallPlan(plan as any, view, new Map<string, ReadonlySet<"tool.input" | "tool.output">>([
            [callKey("msg_A", "A"), new Set(["tool.input"] as const)], [callKey("msg_C", "C"), new Set(["tool.output"] as const)],
            [callKey("msg_D", "D"), new Set(["tool.output"] as const)],
            // X plans an input-only (extract-distill) record; a withholding of its result does not take it.
            [callKey("msg_X", "X"), new Set(["tool.output"] as const)],
        ]))
        assert.deepEqual(out.records.map((r: any) => r.id), ["newB", "newX"])
        assert.deepEqual(out.deferred, [])
        assert.deepEqual([...out.retire].sort(), ["apA1", "apA2", "old"], "apD and apD0 stay: their dependent would be retired by closure")
        assert.deepEqual(out.supersede, [{ by: "newB", ids: [] }])
        assert.deepEqual(out.deferredSupersede, [])
        assert.equal(out.waiting, 0)
        assert.equal(finalizeAppliedCallPlan(plan as any, view, new Map()), plan, "no taken-over call: the plan is unchanged")
    })
    it("the ordinary-record census names calls written other than through applied-call or text records, with their fields", () => {
        const records = [onCall("a", "A", "tool.input", AP).record, onCall("p", "P", "tool.output", { kind: "prune" }).record,
            { id: "d", kind: "dropItem", target: { messageID: "msg_Y", callID: "Y" } },
            { id: "t", kind: "replace", field: "text", target: { messageID: "msg_T", ordinal: 0 }, value: "x" }]
        const calls = ordinaryRecordCalls(records as any)
        assert.deepEqual([...calls.keys()].sort(), [callKey("msg_P", "P"), callKey("msg_Y", "Y")].sort())
        assert.deepEqual([...calls.get(callKey("msg_P", "P"))!], ["tool.output"])
        assert.deepEqual([...calls.get(callKey("msg_Y", "Y"))!].sort(), ["tool.input", "tool.output"])
    })
})

describe("CP-ctx-090 code review M07: ICM shows only a note its guard refuses", () => {
    const refs = (n: number, fragment = "abc") => Array.from({ length: n }, (_, i) => `msg${String(i + 10).padStart(4, "0")}-${fragment}${i}`)
    const args = (preserve: string[]) => ({ ...INPUT, preserve })
    it("64 preserve refs encode, and the exact note (with or without Core's label) is refused as a summary", () => {
        const note = appliedCompressNote(args(refs(64)), 3)!
        assert.ok(note)
        for (const copy of [note, `${note}\n<icm-id>msg0042</icm-id>`, `${note} <icm-id>msg0042</icm-id>`])
            assert.equal(isAppliedCallPlaceholder(copy), true, copy.slice(-40))
        assert.equal(isAppliedCallPlaceholder(`The earlier call read: ${note} It established the retry path.`), false, "a synthesis quoting it stays legal")
    })
    it("65 refs, or a note over 6,000 characters, do not encode: the call keeps its display", () => {
        assert.equal(appliedCompressNote(args(refs(65)), 3), undefined)
        assert.equal(appliedCompressNote({ ...INPUT, replace: Array.from({ length: 65 }, (_, i) => `b${i + 1}`) }, 3), undefined)
        assert.equal(appliedCompressNote(args(refs(40, "f".repeat(150))), 3), undefined, "long fragments exceed the total bound")
        assert.ok(appliedCompressNote(args(refs(40, "f".repeat(100))), 3), "the same refs under the bound encode")
    })
    it("re-review R3-M3: a near-limit note is refused bare and with Core's label; the bound is the note's, not the label's", () => {
        // The longest note 86-character fragments allow, as the reviewer's counterexample built it.
        let n = 1
        while (n < 64 && appliedCompressNote(args(refs(n + 1, "f".repeat(80))), 3)) n++
        const note = appliedCompressNote(args(refs(n, "f".repeat(80))), 3)!
        assert.ok(note.length > 5900 && note.length <= 6000, String(note.length))
        for (const copy of [note, `${note} <icm-id>msg0042</icm-id>`, `${note}\n<icm-id>msg12345</icm-id>`])
            assert.equal(isAppliedCallPlaceholder(copy), true, `${copy.length}: ${copy.slice(-30)}`)
        assert.equal(isAppliedCallPlaceholder(`${note} <icm-id>msg0042</icm-id> <icm-id>msg0043</icm-id>`), false, "one label only")
        assert.equal(isAppliedCallPlaceholder(`${note} and the test run passed`), false, "suffix prose is not stripped")
        assert.equal(isAppliedCallPlaceholder(`The earlier call read: ${note} It established the retry path.`), false, "quotation stays legal")
        // A body over the bound is not a note ICM can show, labelled or not.
        const over = note.replace(/\)\.$/, `, ${"msg0001-" + "f".repeat(80)}).`)
        assert.ok(over.length > 6000)
        assert.equal(isAppliedCallPlaceholder(over), false)
        assert.equal(isAppliedCallPlaceholder(`${over} <icm-id>msg0042</icm-id>`), false)
    })
})
describe("CP-ctx-090 re-review R3-S3: pins follow closure through ordinary predecessors", () => {
    const AP = { kind: "applied-call" }
    const row = (id: string, supersedes: string[] = [], meta: object | undefined = AP, extra: object = {}) => ({
        id, kind: "replace", createdSeq: 1, targets: ["msg_P"], supersedes, masked: false, retired: undefined, meta,
        record: { id, kind: "replace", field: "tool.output", target: { messageID: "msg_P", callID: "P" }, value: "v" }, ...extra,
    })
    it("a live ordinary record above a retired ordinary one pins the applied-call record beneath", () => {
        const view = { records: [
            row("ap"),
            row("o1", ["ap"], { kind: "prune" }, { retired: { reason: "owner", rev: 3 } }),
            row("o2", ["o1"], { kind: "prune" }),
        ] } as any
        assert.deepEqual([...heldCalls(view).pinned], ["ap"])
    })
    it("control: with no live record above it, nothing is pinned", () => {
        const view = { records: [row("ap"), row("o1", ["ap"], { kind: "prune" }, { retired: { reason: "owner", rev: 3 } })] } as any
        assert.deepEqual([...heldCalls(view).pinned], [])
    })
})
describe("CP-ctx-090 re-review R3-M1: one test of what a record proves", () => {
    it("applied-call upkeep and withholding (a rebind included) are not management records; every other kind is", () => {
        for (const kind of ["applied-call", "withholding"]) assert.equal(isManagementMeta({ v: 2, kind }), false, kind)
        for (const kind of ["tool", "exact-compress", "floor", "journal-prune", undefined]) assert.equal(isManagementMeta({ v: 2, kind }), true, String(kind))
    })
})
describe("CP-ctx-090 C3 system-prompt fence", () => {
    const source = readFileSync(new URL("../lib/prompts/system.md", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    it("system.md carries Revision 8's clause exactly once, and neither the Revision 2-7 clause nor the one before", () => {
        assert.equal(source.split(CP090_R8_CLAUSE.proposed).length, 2)
        assert.equal(source.includes(CP090_CLAUSE.proposed), false)
        assert.equal(source.includes(CP090_CLAUSE.current), false)
        assert.equal(beforeCp090(source).split(CP090_CLAUSE.current).length, 2)
    })
    it("the inverse is exact: a confusable clause or render is left as it is", () => {
        for (const render of CP090_R8_RENDERS) {
            const r7 = CP090_RENDERS.find((candidate) => candidate.proposed === render.current)!
            assert.equal(beforeCp090(`x${render.proposed}y`), `x${r7.current}y`, "Revision 8 inverts through Revision 7 to the text before")
            const confusable = render.proposed.replace("arguments pruned", "arguments trimmed")
            assert.equal(beforeCp090(confusable), confusable)
        }
        for (const render of CP090_RENDERS) {
            assert.equal(beforeCp090(`x${render.proposed}y`), `x${render.current}y`)
            const confusable = render.proposed.replace("A new call", "Each new call")
            assert.equal(beforeCp090(confusable), confusable)
        }
    })
})

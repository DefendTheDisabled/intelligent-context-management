// Author: Partner-Opus 2026-11-30T12:40-06:00
// CP-ctx-101 (ICM's side of OpenCode's v2.4.3 merge), the units that need no C0 export:
//   C1  refused rows: the mirror, the host flag and model-view membership (T1 unit half);
//   C4  the snapshot record keeps the top-level generation settings (T4), in their declared shapes (S5);
//   B2  a refused step still counts on the step clock, without its outputs;
//   S3  the presented view drops reasoning Core drops (C8);
//   T6  a scheduled (automation) prompt maps as an ordinary protected user row and a turn;
//   T7  the upstream fork notice maps as a notice;
//   C7  the anchor walk-back declines a tool-change marker held across the tool result.
// Revision 3 (2026-11-30): S5, B2, S3 and the held-marker C7 case added after the cross-family review.
// The Core-certified halves (A1-R, A1-G) and the assembled-host halves (T1, T2) are tests/cp101-v243-merge.test.ts.
import assert from "node:assert/strict"
import { test } from "node:test"
import { mapSourceRow, type StoredRow } from "../lib/host/v2/evidence"
import { replayExcluded } from "../lib/host/v2/replay"
import { v2Turn } from "../lib/host/v2/source"
import { encodeSnapshot, projectRequest } from "../lib/host/v2/snapshot-record"
import { predictedCoreKey, selectAnchor, toolResultFollowerWalkBack } from "../lib/host/v2/cache-anchor"
import { isMessageOutsideModelView, isReplayExcluded } from "../lib/shared-utils"
import { createSessionState } from "../lib/state/state"
import type { WithParts } from "../lib/state/types"
import { isStepProtected, stepChronology } from "../lib/state/utils"
import { cleanSources } from "../lib/host/v2/policy-view"

const SID = "ses_cp101"
const GPT = { providerID: "openai", id: "gpt-6.2-sol" }
const ENC = "gAAAAABencrypted-reasoning-payload".repeat(10)

const assistantRow = (id: string, fields: Record<string, unknown> = {}, content?: any[]): StoredRow => ({
    id,
    type: "assistant",
    agent: "build",
    model: GPT,
    time: { created: 1_000, completed: 1_001 },
    finish: "stop",
    tokens: { input: 10, output: 5, reasoning: 1_000, cache: { read: 0, write: 0 } },
    content: content ?? [
        { type: "reasoning", text: "", native: { itemId: `rs_${id}`, reasoningEncryptedContent: ENC }, time: { created: 1_000, completed: 1_000 } },
        { type: "text", text: "answer text" },
        { type: "tool", id: `call_${id}`, name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "body" }] },
            time: { created: 1_000, completed: 1_001 } },
    ],
    ...fields,
})
const mapped = (row: StoredRow) => {
    const message = mapSourceRow(SID, row)
    assert.ok(message, `PREMISE: ${row.id} maps`)
    return message as WithParts
}
const refusedFinish = () => assistantRow("msg_refused_finish", { finish: "content-filter" })
const refusedError = () => assistantRow("msg_refused_error", {
    finish: "error", error: { type: "provider.content-filter", message: "blocked by the content filter" } })
const failedControl = () => assistantRow("msg_failed", {
    finish: "error", error: { type: "provider.error", message: "upstream 500" } })

// ---- C1 --------------------------------------------------------------------------------------------------------
test("C1: both stored forms of a refused response are replay-excluded; a failed row and ordinary rows are not", () => {
    assert.equal(replayExcluded(refusedFinish()), true, "content-filter finish")
    assert.equal(replayExcluded(refusedError()), true, "provider.content-filter error")
    assert.equal(replayExcluded(failedControl()), false, "CONTROL: another provider failure replays its text and calls")
    assert.equal(replayExcluded(assistantRow("msg_ok")), false, "CONTROL: an ordinary row")
    assert.equal(replayExcluded({ id: "msg_user", type: "user", finish: "content-filter" } as StoredRow), false,
        "CONTROL: only assistant rows are refused responses")
    assert.equal(replayExcluded(assistantRow("msg_length", { finish: "length" })), false, "CONTROL: a length finish replays")
})

test("C1: the host flag is set only on refused rows, and only refused rows leave the model view", () => {
    const state = createSessionState()
    const empty = new Set<string>()
    for (const [row, excluded] of [[refusedFinish(), true], [refusedError(), true], [failedControl(), false],
        [assistantRow("msg_ok"), false]] as const) {
        const message = mapped(row)
        assert.equal(message.host!.row.replayExcluded, excluded ? true : undefined, `${row.id}: host flag`)
        assert.equal("replayExcluded" in message.host!.row, excluded, `${row.id}: the key is absent unless true`)
        assert.equal(isReplayExcluded(message), excluded, `${row.id}: isReplayExcluded`)
        assert.equal(isMessageOutsideModelView(state, message, empty), excluded, `${row.id}: model-view membership`)
    }
    // A v1-shaped message (no host) is never replay-excluded, whatever its finish says.
    const v1 = { info: { id: "msg_v1", role: "assistant", finish: "content-filter", time: { created: 1 } }, parts: [] } as any
    assert.equal(isReplayExcluded(v1), false)
})

// ---- C4 --------------------------------------------------------------------------------------------------------
test("C4 T4: the merged request's top-level generation settings are kept; its transport fields stay omitted", () => {
    const MARKER = "ZZPLANTEDSECRETZZ"
    const request = {
        model: { id: "gpt-6.2-sol", provider: "openai" },
        system: [{ type: "text", text: "system" }],
        messages: [],
        tools: [],
        maxTokens: 1024,
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        frequencyPenalty: 0.1,
        presencePenalty: 0.2,
        seed: 7,
        stop: ["END"],
        headers: { authorization: `Bearer ${MARKER}` },
        timeout: 1000,
        id: `req-${MARKER}`,
        includeRaw: true,
    }
    const projected = projectRequest(request, null)
    for (const key of ["maxTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "stop"])
        assert.deepEqual(projected[key], (request as any)[key], `${key} kept exactly`)
    for (const key of ["headers", "timeout", "id", "includeRaw"])
        assert.deepEqual(projected[key], { icm: "omitted" }, `${key} omitted`)
    assert.doesNotMatch(JSON.stringify(projected), new RegExp(MARKER), "no transport value reaches the record")
    // A host that still sends the older `generation` object keeps it too.
    assert.deepEqual(projectRequest({ ...request, generation: { maxTokens: 9 } }, null).generation, { maxTokens: 9 })
})

test("C4 S5 (review R3-S4): a newly kept knob in another shape is written as omitted, checked through the encoded record", () => {
    const MARKER = "ZZPLANTEDSECRETZZ"
    const encode = (request: Record<string, unknown>) =>
        JSON.parse(encodeSnapshot({ header: {} as any, facts: null, sources: undefined }, request)).request as Record<string, unknown>
    const sparse = new Array(2)
    sparse[1] = "END"
    const serializing = Object.assign(["END"], { toJSON: () => ({ planted: MARKER }) })
    // Review R4-S3: an index read twice could answer differently; an accessor is omitted, whatever it returns.
    let reads = 0
    const shifting: string[] = []
    Object.defineProperty(shifting, 0, { enumerable: true, get: () => (reads++ === 0 ? "END" : ({ planted: MARKER } as any)) })
    const steady: string[] = []
    Object.defineProperty(steady, 0, { enumerable: true, get: () => "END" })
    const cases: [string, Record<string, unknown>, unknown][] = [
        ["stop object", { stop: { authorization: `Bearer ${MARKER}` } }, { icm: "omitted" }],
        ["stop scalar", { stop: `END-${MARKER}` }, { icm: "omitted" }],
        ["stop with a hole", { stop: sparse }, { icm: "omitted" }],
        ["stop array with its own serialization", { stop: serializing }, ["END"]],
        ["stop index that changes between reads", { stop: shifting }, { icm: "omitted" }],
        ["stop index behind an accessor", { stop: steady }, { icm: "omitted" }],
        ["temperature string", { temperature: `t-${MARKER}` }, { icm: "omitted" }],
        ["seed NaN", { seed: Number.NaN }, { icm: "omitted" }],
        ["maxTokens Infinity", { maxTokens: Infinity }, { icm: "omitted" }],
        ["topP array", { topP: [MARKER] }, { icm: "omitted" }],
        ["topK object", { topK: { value: 3 } }, { icm: "omitted" }],
    ]
    for (const [name, fields, expected] of cases) {
        const record = encode({ model: { id: "gpt-6.2-sol", provider: "openai" }, messages: [], ...fields })
        const [key] = Object.keys(fields)
        assert.deepEqual(record[key], expected, name)
        assert.doesNotMatch(JSON.stringify(record), new RegExp(MARKER), `${name}: the planted value never reaches the record`)
    }
    // CONTROL: the declared shapes are kept exactly, zeros included.
    const kept = encode({ model: { id: "m", provider: "p" }, stop: ["END", "STOP"], seed: 0, temperature: 0 })
    assert.deepEqual([kept.stop, kept.seed, kept.temperature], [["END", "STOP"], 0, 0])
})

// ---- B2 / S3: the step clock and the presented reasoning --------------------------------------------------------
test("B2: a refused step still ages earlier outputs across the four-step hold; its own output stays out of the clock", () => {
    const rows = [assistantRow("msg_a1"), assistantRow("msg_r2", { finish: "content-filter" }), assistantRow("msg_a3"),
        assistantRow("msg_a4"), assistantRow("msg_a5")]
    const config = { contextAwareness: { enabled: true, stepProtection: 4 } } as any
    for (const refused of [true, false]) {
        const messages = rows.map((row) => mapped(refused || row.id !== "msg_r2" ? row : { ...row, finish: "stop" }))
        const state = createSessionState()
        const clock = stepChronology(state, messages, new Set(), { includeToolParts: true })
        assert.equal(clock.total, 5, `${refused ? "refused" : "CONTROL ordinary"}: every step that ran counts`)
        assert.equal(clock.stepAtMessage.get("msg_r2"), 1)
        const calls = clock.toolOccurrences.map((occurrence) => occurrence.part.callID)
        assert.equal(calls.includes("call_msg_r2"), !refused, "a refused step's own output is no tool occurrence")
        const first = clock.toolOccurrences.find((occurrence) => occurrence.part.callID === "call_msg_a1")!.step
        state.currentStep = clock.total
        assert.equal(isStepProtected(state, config, first), false, "the first output is four steps old: released")
        state.currentStep = clock.total - 1
        assert.equal(isStepProtected(state, config, first), true, "one step earlier it is still held")
    }
})

test("S3: the presented view drops the reasoning Core drops from a failed row, and keeps an ordinary row's", () => {
    const failed = mapped(failedControl()), ordinary = mapped(assistantRow("msg_ok"))
    assert.equal(failed.host!.row.reasoningDropped, true, "PREMISE: a failed row's reasoning is dropped")
    for (const enabled of [true, false]) {
        const [cleanFailed, cleanOrdinary] = cleanSources([failed, ordinary], enabled)
        assert.equal(cleanFailed.parts.some((part) => part.type === "reasoning"), false, `templates ${enabled}: no reasoning`)
        assert.equal(cleanFailed.parts.some((part) => part.type === "text"), true, "its text stays")
        assert.equal(failed.parts.some((part) => part.type === "reasoning"), true, "the raw row keeps its reasoning")
        assert.equal(cleanOrdinary.parts.some((part) => part.type === "reasoning"), true, "CONTROL: an ordinary row keeps it")
    }
})

// ---- T6 / T7 ---------------------------------------------------------------------------------------------------
test("T6: a scheduled (automation) prompt maps as an ordinary user row: a turn, not a notice", () => {
    const row = { id: "msg_auto", type: "user", text: "Run the nightly check.", time: { created: 2_000 },
        delivery: "steer", metadata: { automation: { id: "aut_1", name: "nightly", run: 3, dueAt: 2_000, late: false } } } as StoredRow
    const message = mapped(row)
    assert.equal(message.info.role, "user")
    assert.equal((message.info as any).notice, undefined, "not a notice")
    assert.equal(v2Turn(message), true, "a turn boundary")
    assert.equal(message.parts.some((part: any) => part.type === "text" && part.text === "Run the nightly check." && !part.synthetic), true,
        "its text is ordinary user text, which ICM protects by default (protectedUserMessages)")
})

test("T7: the upstream fork notice (a stored event notice) maps as a notice", () => {
    const row = { id: "msg_fork", type: "synthetic", text: "<fork-notice>This session was forked.</fork-notice>", time: { created: 3_000 },
        metadata: { stored_notice: { producer: "opencode.fork-notice", key: "fork:ses_parent", kind: "event" } } } as StoredRow
    const message = mapped(row)
    assert.equal(message.info.role, "user")
    assert.ok((message.info as any).notice, "info.notice marks it as a notice")
})

// ---- C7: the CP-099 walk-back's mirror at b418ce8acc ---------------------------------------------------------------
// At b418ce8acc Core's Anthropic lowering holds a tool-change marker (a system message carrying `tools`) and releases it
// just before the next assistant message (`anthropic-messages.ts` releaseHeld), so a marker anywhere between the anchor's
// tool CALL and the follower lands between the tool result and the follower on the wire: not the field miss shape. A
// marker before the call is released before the call's own message and leaves the result next to the follower.
const toolsMarker = () => ({ role: "system", content: [], tools: { add: [{ name: "late_tool" }], remove: [] } }) as any
test("C7 (review S6): a tool-change marker held across the result leaves the walk-back not applicable; one before the call does not", () => {
    const reasoning = { type: "reasoning", text: "thinking", providerMetadata: { anthropic: { signature: "sig" } } }
    const call = (id: string) => ({ type: "tool-call", id, name: "read", input: {} })
    const said = (role: string, id: string, text: string) => ({ role, id, content: [{ type: "text", text }] }) as any
    const said2 = (id: string, ...content: any[]) => ({ role: "assistant", id, content }) as any
    const done = (id: string) => ({ role: "tool", content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: "r" } }] }) as any
    const build = (place: "before-call" | "across-result") => {
        const messages: any[] = [], sources = new Map<any, any>(), seqs = new Map<string, number>()
        const add = (row: string, seq: number, ...list: any[]) => { seqs.set(row, seq); for (const m of list) { messages.push(m); sources.set(m, { row }) } }
        add("u1", 1, said("user", "u1", "task"))
        add("a4", 4, said2("a4", reasoning, { type: "text", text: "found it" }))
        if (place === "before-call") messages.push(toolsMarker())
        add("a5", 5, said2("a5", call("s5")))
        if (place === "across-result") messages.push(toolsMarker())
        add("a5", 5, done("s5"))
        add("a6", 6, said2("a6", reasoning, call("c6")), done("c6"))
        add("u7", 7, said("user", "u7", "more"))
        return { messages, sources, row: (id: string) => seqs.get(id) }
    }
    for (const place of ["before-call", "across-result"] as const) {
        const s = build(place)
        const selected = selectAnchor(6, s.messages, s.sources, s.row) as any
        assert.equal(selected?.row, "a5", `${place}: PREMISE: the anchor is the previous call's row`)
        assert.equal(predictedCoreKey(s.messages, s.sources, "a5" as any)?.kind, "tool-result", `${place}: PREMISE: Core keys its tool_result`)
        const walk = toolResultFollowerWalkBack(selected, 6, s.messages, s.sources, s.row, (row) => row === "a6", "anthropic")
        if (place === "across-result") assert.deepEqual(walk, { kind: "not-applicable" }, "held across the result: not the miss shape")
        else assert.deepEqual(walk, { kind: "walked", anchor: { row: "a4", seq: 4, walkedFrom: "a5" } }, "CONTROL: released before the call")
    }
})

test("C7: a system message between the tool result and its follower leaves the walk-back not applicable", () => {
    const reasoning = { type: "reasoning", text: "thinking", providerMetadata: { anthropic: { signature: "sig" } } }
    const call = (id: string) => ({ type: "tool-call", id, name: "read", input: {} })
    const said = (role: string, id: string, text: string) => ({ role, id, content: [{ type: "text", text }] }) as any
    const said2 = (id: string, ...content: any[]) => ({ role: "assistant", id, content }) as any
    const done = (id: string) => ({ role: "tool", content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: "r" } }] }) as any
    const build = (marker: boolean) => {
        const messages: any[] = [], sources = new Map<any, any>(), seqs = new Map<string, number>()
        const add = (row: string, seq: number, ...list: any[]) => { seqs.set(row, seq); for (const m of list) { messages.push(m); sources.set(m, { row }) } }
        add("u1", 1, said("user", "u1", "task"))
        add("a4", 4, said2("a4", reasoning, { type: "text", text: "found it" }))
        add("a5", 5, said2("a5", call("s5")), done("s5"))
        if (marker) messages.push({ role: "system", content: [{ type: "text", text: "Tools changed." }] })
        add("a6", 6, said2("a6", reasoning, call("c6")), done("c6"))
        add("u7", 7, said("user", "u7", "more"))
        return { messages, sources, row: (id: string) => seqs.get(id) }
    }
    for (const marker of [false, true]) {
        const s = build(marker)
        const selected = selectAnchor(6, s.messages, s.sources, s.row) as any
        assert.equal(selected?.row, "a5", "PREMISE: the anchor is the previous call's row")
        assert.equal(predictedCoreKey(s.messages, s.sources, "a5" as any)?.kind, "tool-result", "PREMISE: Core keys its tool_result")
        const walk = toolResultFollowerWalkBack(selected, 6, s.messages, s.sources, s.row, (row) => row === "a6", "anthropic")
        if (marker) assert.deepEqual(walk, { kind: "not-applicable" }, "a marker between them: not the miss shape")
        else assert.deepEqual(walk, { kind: "walked", anchor: { row: "a4", seq: 4, walkedFrom: "a5" } }, "CONTROL: the follower right after the result")
    }
})

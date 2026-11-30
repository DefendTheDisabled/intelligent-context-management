// Author: Partner-Opus 2026-11-30T12:40-06:00
// CP-ctx-101 (ICM's side of OpenCode's v2.4.3 merge), the units that need no C0 export:
//   C1  refused rows: the mirror, the host flag and model-view membership (T1 unit half);
//   C4  the snapshot record keeps the top-level generation settings (T4);
//   T6  a scheduled (automation) prompt maps as an ordinary protected user row and a turn;
//   T7  the upstream fork notice maps as a notice.
// The Core-certified halves (A1-R, A1-G) and the assembled-host halves (T1, T2) are tests/cp101-v243-merge.test.ts.
import assert from "node:assert/strict"
import { test } from "node:test"
import { mapSourceRow, type StoredRow } from "../lib/host/v2/evidence"
import { replayExcluded } from "../lib/host/v2/replay"
import { v2Turn } from "../lib/host/v2/source"
import { projectRequest } from "../lib/host/v2/snapshot-record"
import { isMessageOutsideModelView, isReplayExcluded } from "../lib/shared-utils"
import { createSessionState } from "../lib/state/state"
import type { WithParts } from "../lib/state/types"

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

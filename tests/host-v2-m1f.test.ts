// Author: Partner-GPT 2026-10-31T20:48-05:00
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, template } from "../.c0/packages/core/test/acf/context/suite"
import { ordinals, plan } from "../.c0/packages/core/src/acf/context/labels"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { v1N1Oracle } from "./host-v2-m1f-v1"
import { collectRemovedMass } from "../lib/tools/compress"
import { isSummaryCompaction } from "../lib/host/v2/source"
import { isProtectedUserMessage } from "../lib/messages/utils"
import { isUnfinishedCompactionSummary } from "../lib/state/compaction-timestamp"
import pin from "../c0-pin.json"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
const MODEL = { providerID: "test", id: "model" }
const row = (seq: number, name: string, type: string, extra = {}): StoredRow => ({
    seq,
    message: decodeRow({
        id: `msg_${name}`,
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model: MODEL, content: [] } : {}),
        ...extra,
    }),
})
function slot(): RecordsSession {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.agentName = "build"
    return value
}
async function setup(rows: StoredRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: template, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    return core
}
const parts = (shape: string) => (shape === "itemless" ? [] : [{ type: shape, text: "" }])
function nativeAssistant(
    shape: string,
    error: string | undefined,
    finish: string | undefined,
): any {
    return {
        info: {
            id: "msg_n1",
            sessionID: SESSION,
            role: "assistant",
            parentID: "msg_goal",
            agent: "build",
            mode: "build",
            modelID: MODEL.id,
            providerID: MODEL.providerID,
            path: { cwd: "", root: "" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, completed: 2 },
            ...(finish ? { finish } : {}),
            ...(error
                ? {
                      error: {
                          name: error === "aborted" ? "MessageAbortedError" : "APIError",
                          data: { message: "fixture" },
                      },
                  }
                : {}),
        },
        parts: parts(shape).map((part, index) => ({
            ...part,
            id: `prt_n1_${index}`,
            messageID: "msg_n1",
            sessionID: SESSION,
        })),
    }
}

for (const shape of ["itemless", "text", "reasoning"])
    for (const error of [undefined, "provider.internal", "aborted"])
        for (const finish of [undefined, "stop", "error"])
            test(`N-1 v1/Core label-only and ICM-row equality ${shape}, error=${error}, finish=${finish}`, async () => {
                const oracle = await v1N1Oracle()
                const expected = error === undefined || error === "aborted"
                const native = oracle.observe([nativeAssistant(shape, error, finish)])
                assert.equal(
                    native.kept.length === 1,
                    expected,
                    "actual v1 tagger plus pinned host gates",
                )
                const core = await setup([
                    row(0, "goal", "user", { text: "Goal" }),
                    row(1, "n1", "assistant", {
                        content: parts(shape),
                        ...(error ? { error: { type: error, message: "fixture" } } : {}),
                        ...(finish ? { finish } : {}),
                    }),
                    row(2, "next", "user", { text: "Continue" }),
                ])
                const state = slot()
                const result = await readPolicyView(
                    core.domain,
                    SESSION,
                    state,
                    structuredClone(defaultConfig),
                    logger,
                )
                assert.equal(
                    result.messages.some((message) => message.info.id === "msg_n1"),
                    true,
                    "the presented diagnostic row is not the converter's delivered turn",
                )
                assert.equal(
                    state.policy!.messageRefs.byRawId.get("msg_n1"),
                    "msg0001",
                    "the row keeps its ordinal even without a turn",
                )
                assert.equal(
                    state.policy!.messageRefs.byRawId.get("msg_next"),
                    "msg0002",
                    "the next ordinal does not shift",
                )
                const raw = result.rawMessages.find((message) => message.info.id === "msg_n1")!
                if (error === "aborted" && raw.info.role === "assistant")
                    assert.equal(
                        raw.info.error?.name,
                        "MessageAbortedError",
                        "preserve the v1 abort classifier",
                    )
                const view = await core.domain.view(SESSION, {
                    presented: true,
                    boundary: "latest",
                })
                const bodies = await core.domain.bodies(SESSION, undefined, {
                    presented: true,
                    boundary: "latest",
                })
                const presented = bodies.map((message) => ({
                    seq: view.rows.find((entry) => entry.id === message.id)!.seq,
                    message,
                })) as StoredRow[]
                const coreLabels = plan(presented, ordinals(presented), template)
                assert.deepEqual(
                    result.messages.map((message) => message.info.id),
                    bodies.map((message) => message.id),
                    "ICM view matches Core presented rows, including an unseen error row",
                )
                assert.equal(
                    coreLabels.some((label) => label.messageID === "msg_n1"),
                    expected,
                    "Core label plan agrees with the actual v1 tagger and host gates",
                )
            })

test(
    "N-1 Core errored-row equality (v0.26 dependency)",
    {
        skip:
            pin.commit === "bde7b0ec4b38e5f07806c8e2f33fd1b3be5dd88e"
                ? "accepted v0.25 still labels the errored empty row; director's v0.26 hash pending"
                : false,
    },
    () => {
        for (const shape of ["itemless", "text", "reasoning"])
            for (const finish of [undefined, "stop", "error"]) {
                const rows = [
                    row(1, "error", "assistant", {
                        content: parts(shape),
                        error: { type: "provider.internal", message: "fixture" },
                        ...(finish ? { finish } : {}),
                    }),
                ]
                assert.equal(plan(rows, ordinals(rows), template).length, 0)
            }
    },
)

test("N-1 actual v1 gates are finish-independent; tagger makes an aborted empty row visible", async (t) => {
    const oracle = await v1N1Oracle()
    assert.equal(
        oracle.observe([nativeAssistant("itemless", "aborted", "error")], true).kept.length,
        1,
    )
    assert.equal(
        oracle.observe([nativeAssistant("itemless", "aborted", "error")], false).kept.length,
        0,
    )
    assert.equal(
        oracle.observe([nativeAssistant("itemless", "provider.internal", "stop")]).kept.length,
        0,
    )
    t.diagnostic(JSON.stringify(oracle.evidence))
})

test("R68 mapper: one unprotected finished As, Core ordinal once, no phantom marker or step, no frame credit", async () => {
    const core = await setup([
        row(0, "goal", "user", { text: "Goal" }),
        row(1, "checkpoint", "compaction", {
            status: "completed",
            reason: "manual",
            summary: "SUMMARY",
        }),
        row(2, "r", "assistant", { content: [{ type: "text", text: "R" }] }),
        row(3, "next", "user", { text: "Continue" }),
    ])
    const state = slot()
    const result = await readPolicyView(
        core.domain,
        SESSION,
        state,
        structuredClone(defaultConfig),
        logger,
    )
    const summary = result.rawMessages.find((message) => message.info.id === "msg_checkpoint")!
    assert.equal(summary.info.role, "assistant")
    assert.equal(isSummaryCompaction(summary), true)
    assert.equal(isProtectedUserMessage(summary), false)
    assert.equal(isUnfinishedCompactionSummary(summary), false)
    assert.deepEqual(
        summary.parts.map((part) => part.type),
        ["text"],
    )
    assert.equal(
        result.rawMessages.some((message) =>
            message.parts.some((part) => part.type === "compaction"),
        ),
        false,
    )
    assert.equal(state.policy!.messageRefs.byRawId.get("msg_checkpoint"), "msg0001")
    assert.equal(state.policy!.messageRefs.byRawId.get("msg_r"), "msg0002")
    const mass = collectRemovedMass(
        state.policy!,
        new Set([summary.info.id]),
        [summary],
        new Set(),
        undefined,
        null,
    )
    assert.deepEqual(mass.contents, ["SUMMARY"], "only the summary body is removal mass")
    assert.equal(mass.msgCount, 0, "the wrapper's physical frame stays present")
    const ordinary = result.rawMessages.find((message) => message.info.id === "msg_r")!
    const control = collectRemovedMass(
        state.policy!,
        new Set([ordinary.info.id]),
        [ordinary],
        new Set(),
        undefined,
        null,
    )
    assert.equal(isSummaryCompaction(ordinary), false)
    assert.equal(control.msgCount, 1, "an ordinary omitted message still earns its frame credit")
})

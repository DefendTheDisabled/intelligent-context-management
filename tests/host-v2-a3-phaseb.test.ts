/** A3 Phase B: real assembly + factory, C0 presentation/transactions, M2a, real tools.
 * Provider/runner/inbox scheduling is a CONTRACT SIMULATION, not SessionRunner/Native/A6.
 * The external v1 oracle executes its real accounting/mode/phase/notice producers.
 * R70 quantitative presentation differences are reported, never supplied as expectations. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { loadA3V1, hostSource, A3_V1_PIN } from "./host-v2-a3-v1"
import { createA3Fixture, initialInputs, v1Input, phaseTrace } from "./host-v2-a3-phaseb-fixture"
import { v1PhaseOracle, v1OracleSkip } from "./v1-phase-oracle"
import { afterCp091Notice } from "./cp091-prompt-fences"

// REQUIRED, no skip or local fallback: the configured pinned oracle (tests/v1-phase-oracle.ts), proved untouched
// by loadA3V1's own git diff - never the canonical path, which has moved past the pin.
const requiredOracle = () => loadA3V1(v1PhaseOracle())

/** Different ID/notice accounting currencies are intentional R70 changes. Only the status
 * figure and quantitative topology body are excluded from semantic-notice comparison. The
 * actual topology/region producer is exercised separately below, not a supplied string. */
function semantic(text: string) {
    return text.replace(/<context-topology>[\s\S]*?<\/context-topology>/g, "<context-topology>R70 quantities</context-topology>")
        .replace(/ICM · \[context:[^\n]*/g, "ICM · [context: R70 actual-byte figure]")
}

/** CP-ctx-091 C7's exact forward map on the pinned-v1 side (v1 never carries it); counts prove both directives mapped. */
const cp091 = { checkpoint: 0, entry: 0 }
const forward = (text: string) => { const r = afterCp091Notice(text); cp091.checkpoint += r.checkpoint; cp091.entry += r.entry; return r.text }

function expectedState(oracle: Awaited<ReturnType<typeof loadA3V1>>) {
    const state = oracle.factory.createSessionState()
    Object.assign(state, { sessionId: v1Input(initialInputs()[0]).info.sessionID, agentName: "build", modelId: "model",
        modelContextLimit: 1_000_000, modelInputLimit: 1_000_000,
        modelLimitsFor: { providerId: "test", modelId: "model", apiModelId: "model" } })
    state.contextAwareness.usableCapacity = 1_000_000
    return state
}

test("A3 actual source path: native converter result/id/source ordinal; second preRender makes no presentation commit", async (t) => {
    const h = await createA3Fixture()
    try {
        const first = await h.prepare("msg_warm")
        assert.equal(h.state().contextAwareness.lastTokenCount, 10000)
        assert.ok(first.projection.figure >= 10000)
        const result = first.request.messages.find((message) => message.role === "tool" && message.content.some((part) =>
            part.type === "tool-result" && part.id === "call_body"))!
        assert.ok(result)
        assert.equal(result.id, undefined, "the native non-hosted result has no row ID")
        const part = result.content[0]
        assert.equal(part.type, "tool-result")
        assert.ok("result" in part && !("output" in part), "canonical result is not the old fixture's output field")
        assert.deepEqual(first.sources.get(result), { row: "msg_body", item: 1 }, "absolute RAW ordinal after the text item")
        const before = h.core.drive.snapshot(), count = h.calls.reconcile
        const retry = await h.prepare("msg_warm", 1)
        const after = h.core.drive.snapshot()
        assert.equal(h.calls.reconcile, count)
        assert.deepEqual(after.entries, before.entries)
        assert.deepEqual(after.commits, before.commits)
        assert.deepEqual(retry.event.tail, first.event.tail)
        assert.equal(h.calls.afterFloor, 0)
        t.diagnostic(JSON.stringify({ actual: "assembly/services/M2a/C0+source-executed converter", ...h.host.evidence,
            figure: first.projection.figure, reading: h.state().contextAwareness.lastTokenCount }))
    } finally { await h.close() }
})

test("A3 real M2a differential: all modes/carriers, genuine usage growth/checkpoint/capacity/terminal exit", { skip: v1OracleSkip() }, async (t) => {
    const oracle = await requiredOracle()
    let compared = 0, attempts = 0
    const quantitative: any[] = []
    for (const mode of ["optimize", "cyclic", "compact"] as const)
        for (const carrier of ["allow", "refuse"] as const)
            await t.test(`${mode}/${carrier}`, async () => {
                const h = await createA3Fixture({ mode, carrier })
                const config = oracle.configuration.deepCloneConfig(h.config), expected = expectedState(oracle)
                const v1log: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => v1log }
                const history = initialInputs().map(v1Input), waiting = new Map<string, any>(), expectedWrites: any[] = []
                await oracle.prepared(expected, "msg_reading")
                const write = async (input: any) => {
                    expectedWrites.push({ key: input.key, text: input.text })
                    if (waiting.has(input.key)) return "existing" as const
                    waiting.set(input.key, { id: `msg_a3_notice_${waiting.size}`, text: input.text, promoted: false })
                    return "stored" as const
                }
                const traces: any[] = []
                try {
                    for (let index = 0; index < 9; index++) {
                        const id = `msg_diff_${index}`
                        for (const [key, notice] of waiting) if (!notice.promoted) {
                            notice.promoted = true
                            history.push(v1Input({ id: notice.id, type: "synthetic", text: notice.text,
                                time: { created: 450 + index * 100 }, metadata: { stored_notice: { producer: "icm", key, kind: "event" } } }))
                        }
                        const v1 = await oracle.prepareHistory(expected, config, v1log, history, id, carrier, write)
                        const actual = await h.prepare(id)
                        await oracle.prepared(expected, id)
                        assert.deepEqual(phaseTrace(h.state()), phaseTrace(expected), `${mode}/${carrier}/${index}`)
                        assert.deepEqual(h.writes.map(({ key, text }) => ({ key, text: semantic(text) })),
                            expectedWrites.map(({ key, text }) => ({ key, text: semantic(forward(text)) })), "real stored producer cadence/content (CP-ctx-091 C7 applied)")
                        assert.deepEqual(actual.tail.map(semantic), v1.tail.map((text: string) => semantic(forward(text))), "real allow producer semantic bytes (CP-ctx-091 C7 applied)")
                        quantitative.push({ mode, carrier, row: id, actual: actual.projection.figure,
                            v1: v1.projection?.projected, actualTopology: actual.tail.some((text) => text.includes("context-topology")) })
                        const before = phaseTrace(h.state()), writes = [...h.writes]
                        const retry = await h.prepare(id, 1)
                        assert.deepEqual(phaseTrace(h.state()), before)
                        assert.deepEqual(h.writes, writes)
                        assert.deepEqual(retry.tail, actual.tail)
                        traces.push(before)
                        compared++; attempts += 2
                        const nextTotal = index === 0 ? 14000 : index === 3 ? 900000 : index >= 4 ? 14000 : 14000
                        const output = await h.complete(id, nextTotal, [{ type: "text", text: `findings ${index}` }],
                            index === 4 || index === 7 ? { finish: "stop" } : {})
                        history.push(v1Input(output))
                    }
                    assert.ok(traces.some((trace) => trace.management), "actual capacity entry occurred")
                    assert.ok(traces.some((trace, index) => index > 0 && traces[index - 1].management && !trace.management),
                        "actual terminal closure occurred (injection clears lastExitTier at settlement)")
                    if (mode !== "cyclic") assert.ok(traces.some((trace) => trace.checkpoint), "usage growth opened an actual checkpoint")
                    assert.equal(traces[0].mode, mode === "compact" && carrier === "allow" ? "optimize" : mode)
                } finally { await h.close() }
            })
    assert.equal(compared, 54)
    assert.equal(attempts, 108)
    assert.equal(oracle.comparisons(), 54, "no missing/zero-comparison oracle rows")
    assert.ok(cp091.checkpoint > 0 && cp091.entry > 0, `CP-ctx-091 C7 map exercised on both directives: ${JSON.stringify(cp091)}`)
    t.diagnostic(JSON.stringify({ pin: A3_V1_PIN, policyRows: compared, attempts, quantitative,
        allowance: "R70 status/topology numeric bytes excluded; exact phase/counter/lifetime/key and non-quantitative notice text compared" }))
})

class SnapshotError extends Error { readonly _tag = "Snapshot.Error" }
class ProviderRetry extends Error {}

test("A3 runner-contract outcomes: snapshot throw/rejection/no-output/RecoverFull same-ID; Continue/OutputLimit/Refused new IDs", async (t) => {
    const runner = hostSource("packages/core/src/session/runner/llm.ts")
    const step = hostSource("packages/core/src/session/runner/step.ts")
    const snapshot = hostSource("packages/core/src/session/snapshot-coverage.ts")
    assert.match(snapshot, /Effect\.catchTag\("Snapshot\.Error"/)
    assert.match(step, /publisher\.startAssistant\(\)[\s\S]*return Outcome\.Retry/)
    for (const name of ["Continue", "OutputLimit", "Refused"]) assert.match(runner,
        new RegExp(`${name}:[\\s\\S]*?assistantMessageID = SessionMessage\\.ID\\.create\\(\\)`))
    assert.match(runner, /RecoverFull:[\s\S]*?recoverContinuation = false/)
    assert.match(runner, /!\(reused && SessionNotice\.policy\(serving\.served\)\.requestOnly === "refuse"\)/)
    const trace: string[] = []
    for (const carrier of ["allow", "refuse"] as const) {
        const h = await createA3Fixture({ carrier })
        try {
            let calls = 0
            for (let attempt = 0; attempt < 4; attempt++) {
                const row = await h.prepare("msg_retry", attempt)
                const snapshotWriter = async () => { if (!attempt) throw new SnapshotError("typed start snapshot failure"); return "tree" }
                const captured = await snapshotWriter().catch((error) => {
                    assert.ok(error instanceof SnapshotError); trace.push("snapshot-failed"); return "uncovered"
                })
                const provider = async () => { calls++; trace.push(`dispatch:${carrier}:msg_retry:${attempt}:${captured}`)
                    if (attempt < 2) throw new ProviderRetry(attempt ? "no-output" : "provider rejection")
                    return attempt === 2 ? "RecoverFull" : "success" }
                try { trace.push(await provider()) } catch (error) {
                    assert.ok(error instanceof ProviderRetry)
                    if (!h.core.drive.snapshot().rows.some((item) => item.message.id === "msg_retry"))
                        await h.complete("msg_retry", undefined, [], { time: { created: 500 } })
                }
                assert.equal(h.calls.reconcile, 1, "same row never ticks, including RecoverFull")
                assert.ok(row.prepared)
            }
            assert.equal(calls, 4)
            for (const outcome of ["Continue", "OutputLimit", "Refused"] as const) {
                const before = h.calls.reconcile
                const old = `msg_${outcome}_blocked`, next = `msg_${outcome}_new`
                await h.prepare(old)
                await h.complete(old, undefined, [{ type: "text", text: outcome === "Refused" ? "blocked answer" : "partial output" }],
                    outcome === "Refused" ? { finish: "content-filter" } : { finish: outcome === "OutputLimit" ? "length" : "error" })
                const record = h.append({ id: `msg_${outcome}_record`, type: "synthetic", text: `native ${outcome} recovery record` })
                const prepared = await h.prepare(next)
                assert.equal(h.calls.reconcile, before + 2, "host-created NEW ID earns its own real policy tick (R39)")
                assert.ok(prepared.request.messages.some((message) => message.id === record.message.id))
                if (outcome === "Refused") {
                    const raw = h.core.drive.snapshot().rows
                    assert.ok(raw.findIndex((item) => item.message.id === old) < raw.findIndex((item) => item.message.id === record.message.id))
                    assert.equal(prepared.request.messages.some((message) => message.id === old), false, "source converter excludes refused output")
                    trace.push(`[${old},${record.message.id},${next}]`)
                }
                trace.push(`${carrier}:${outcome}:${old}->${next}`)
            }
        } finally { await h.close() }
    }
    t.diagnostic(JSON.stringify({ trace, qualification: "throwing fake provider/snapshot functions; source-bounded scheduling, NOT native runner" }))
})

test("A3 first sight: actual final identity/row/attempt, terminal first-sight rejection, no ack/ghost proof", async (t) => {
    for (const variant of ["positive-terminal", "removed", "copied", "wrong-attempt", "wrong-row"] as const)
        await t.test(variant, async () => {
            const h = await createA3Fixture({ carrier: "refuse" })
            try {
                await h.prepare("msg_base")
                await h.complete("msg_base", 14000)
                const opener = await h.prepare("msg_open")
                const notice = h.inbox.get("prep:msg_open")!
                assert.ok(notice)
                assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID, null)
                assert.equal(opener.request.messages.some((message) => message.id === notice.id), false)
                await h.prepare("msg_open", 1)
                assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID, null, "same-ID retry cannot promote its waiting opener")
                const seen = await h.prepare("msg_seen", 0, {
                    ...(variant === "wrong-row" ? { preparedIdentity: { row: "msg_unrelated" } } : {}),
                    ...(variant === "wrong-attempt" ? { preparedIdentity: { attempt: 1 } } : {}),
                    mutate: (request) => {
                        if (variant === "removed") request.messages = request.messages.filter((message) => message.id !== notice.id)
                        if (variant === "copied") request.messages = request.messages.map((message) =>
                            message.id === notice.id ? structuredClone(message) : message)
                    },
                })
                assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID,
                    variant === "positive-terminal" ? "msg_seen" : null)
                if (variant === "removed" || variant === "copied")
                    assert.equal([...seen.sources.keys()].some((message) => message.id === notice.id), false, "Core's final sources contain no ghosts")
                if (variant !== "positive-terminal") {
                    await h.prepare("msg_sighted")
                    assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID, "msg_sighted")
                } else {
                    await h.complete("msg_seen", undefined, [], { finish: "error", error: { type: "api", message: "terminal provider rejection" } })
                }
                await h.prepare("msg_later")
                assert.equal(h.state().noticeDelivery.checkpointEvidence, true,
                    "a later actual ID supplies evidence even after terminal rejection on first sight")
                assert.equal(h.writes.filter((write) => write.key === "prep:msg_open").length, 1)
            } finally { await h.close() }
        })
})

test("A3 P10: failed/refused stores consumed once in every mode, no request-only fallback", async (t) => {
    for (const mode of ["optimize", "cyclic", "compact"] as const)
        for (const writeFault of ["throw", "refuse"] as const)
            await t.test(`${mode}/${writeFault}`, async () => {
                const h = await createA3Fixture({ mode, carrier: "refuse", writeFault })
                try {
                    await h.prepare("msg_p10_base")
                    await h.complete("msg_p10_base", mode === "cyclic" ? 900000 : 14000)
                    const opener = await h.prepare("msg_p10_open")
                    const writes = [...h.writes]
                    assert.ok(writes.some((write) => write.key === "prep:msg_p10_open"))
                    await h.prepare("msg_p10_open", 1)
                    await h.prepare("msg_p10_open", 2)
                    assert.deepEqual(h.writes, writes)
                    assert.deepEqual(opener.event.tail, [])
                    assert.equal(h.inbox.size, 0)
                    assert.equal(h.state().noticeDelivery.checkpoint?.firstResponseID ??
                        h.state().noticeDelivery.management?.firstResponseID ?? null, null)
                } finally { await h.close() }
            })
})

test("A3 synthetic dedup: existing stored key returns its real row, never another carrier or first-sight ack", async () => {
    const h = await createA3Fixture()
    try {
        await h.prepare("msg_dedup_base")
        await h.complete("msg_dedup_base", 14000)
        h.inbox.set("prep:msg_dedup", { id: "msg_existing", text: "existing stored opener", promoted: true })
        h.append({ id: "msg_existing", type: "synthetic", text: "existing stored opener",
            metadata: { stored_notice: { producer: "icm", key: "prep:msg_dedup", kind: "event" } } })
        const captured = await h.prepare("msg_dedup", 0, { finish: false })
        assert.equal(h.inbox.size, 1)
        assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID, null, "dedup ack alone does not prove sight")
        await h.core.drive.prepared(captured.preparedInput)
        assert.equal(h.state().noticeDelivery.checkpoint!.firstResponseID, "msg_dedup")
        assert.equal(h.runtime.driver.receipts(h.sid)[0].id, "msg_existing")
        await h.prepare("msg_dedup", 1)
        assert.equal(h.writes.filter((write) => write.key === "prep:msg_dedup").length, 1)
    } finally { await h.close() }
})

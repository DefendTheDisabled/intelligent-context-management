// Author: Partner-Opus 2026-11-30T12:50-06:00
// CP-ctx-101 (ICM's side of OpenCode's v2.4.3 merge), the halves that need Core:
//   A1-R / A1-G  ICM's replay mirrors agree with the merged host's REAL converter and OpenAI Responses lowering
//                (tests/instruments/icm3-a1-replay.ts, Core b418ce8acc through the A1 install);
//   T1           refused rows on the assembled A3 host: absent from the request, the manageable map, staging,
//                promote (also with a stale cache entry) and compress selection, keeping their ordinal; a failed
//                row is the confusable control; T1-d compares selection, planned and installed removal; B1 refuses
//                a refused-only range and walks a refused boundary inward;
//   T2           staging and execution value replayed encrypted reasoning alike (CP-ctx-101 D3: on v2 both are
//                inert today; this pins their agreement so activating one side alone fails).
// Independent expectations are written per case before either side runs; Core and ICM must each meet them.
import assert from "node:assert/strict"
import { test } from "node:test"
import { replayWithV2 } from "./instruments/icm3-a1-replay"
import { createA3Fixture, model, tool, usage } from "./host-v2-a3-phaseb-fixture"
import { mapSourceRow, type StoredRow } from "../lib/host/v2/evidence"
import { replayExcluded } from "../lib/host/v2/replay"
import { replaysEncrypted } from "../lib/messages/replayed-reasoning"
import { createCompressTool } from "../lib/tools/compress"
import { createPruneTool } from "../lib/tools/prune"
import { handlePromote } from "../lib/commands/promote"
import { decodeAccountingDelta, type AccountingDelta } from "../lib/host/v2/accounting-facts"
import { countingForm } from "../lib/host/v2/application-accounting"
import { cleanSources } from "../lib/host/v2/policy-view"

const GPT = { providerID: "openai", id: "gpt-6.2-sol" }
const OTHER = { providerID: "openai", id: "gpt-6.1-sol" }
const ENC = "gAAAAABencrypted-reasoning-payload".repeat(10)

const row = (id: string, fields: Record<string, unknown> = {}, content?: any[]): StoredRow => ({
    id, type: "assistant", agent: "build", model: GPT, time: { created: 1_000, completed: 1_001 }, finish: "stop",
    tokens: usage(5_000, 1_000),
    content: content ?? [
        { type: "reasoning", text: "", native: { itemId: `rs_${id}`, reasoningEncryptedContent: ENC }, time: { created: 1_000, completed: 1_000 } },
        { type: "text", text: `answer from ${id}` },
        tool(`call_${id}`, `output of ${id}`),
    ],
    ...fields,
})
const user = (id: string): StoredRow => ({ id, type: "user", text: `question before ${id}`, time: { created: 900 } })

// ---- A1-R ------------------------------------------------------------------------------------------------------
const A1R: { name: string; row: StoredRow; sent: boolean }[] = [
    { name: "refused (content-filter finish)", row: row("msg_r_finish", { finish: "content-filter" }), sent: false },
    { name: "refused (provider.content-filter error)", row: row("msg_r_error", { finish: "error",
        error: { type: "provider.content-filter", message: "blocked" } }), sent: false },
    { name: "failed (provider.error) CONTROL", row: row("msg_r_failed", { finish: "error",
        error: { type: "provider.error", message: "upstream 500" } }), sent: true },
    { name: "ordinary CONTROL", row: row("msg_r_ok"), sent: true },
]

test("A1-R: ICM's replayExcluded agrees with the merged host's converter on every refused and failed form", () => {
    const answers = replayWithV2(A1R.map(({ name, row }) => ({ name, rows: [user(`u_${row.id}`), row], model: GPT })))
    A1R.forEach(({ name, row, sent }, index) => {
        const core = answers[index].sources.includes(row.id)
        assert.equal(core, sent, `${name}: Core ${core ? "sends" : "omits"} the row`)
        assert.equal(!replayExcluded(row), sent, `${name}: ICM's mirror`)
        assert.equal(mapSourceRow("ses_a1r", row)?.host?.row.replayExcluded === true, !sent, `${name}: the mapped host flag`)
    })
    // The failed control sends its text and call, never its reasoning (row-wide drop, E2).
    const failed = answers[2]
    assert.deepEqual(failed.reasoning.filter((entry) => entry.source === "msg_r_failed").flatMap((entry) => entry.encrypted), [],
        "a failed row's reasoning is dropped")
    assert.ok(failed.texts[failed.sources.indexOf("msg_r_failed")]?.includes("answer from msg_r_failed"), "its text is sent")
})

// Review S3: the two other shapes where a row's own content is not what the request carries.
test("A1-R (review S3): a failed reasoning-only row sends nothing and ICM presents nothing of it; a refused row's snapshot recovery note is Core's own item", () => {
    const reasoningOnly = row("msg_r_thought", { finish: "error", error: { type: "provider.error", message: "upstream 500" } }, [
        { type: "reasoning", text: "thinking aloud", native: { itemId: "rs_t", reasoningEncryptedContent: ENC }, time: { created: 1_000, completed: 1_000 } },
    ])
    const resumed = row("msg_r_resumed", { finish: "content-filter", snapshotNotice: { resumed: true } })
    const [thought, recovered] = replayWithV2([
        { name: "failed reasoning-only", rows: [user("u_t"), reasoningOnly], model: GPT },
        { name: "refused with a snapshot recovery note", rows: [user("u_s"), resumed], model: GPT },
    ])
    assert.ok(!thought.sources.includes("msg_r_thought"), "Core sends nothing from a failed reasoning-only row")
    assert.equal(replayExcluded(reasoningOnly), false, "it is not a refusal: ICM keeps its stored row in view")
    const [presented] = cleanSources([mapSourceRow("ses_a1r", reasoningOnly)!], true)
    assert.deepEqual(presented.parts.filter((part) => part.type !== "step-start" && part.type !== "step-finish"), [],
        "ICM's presented form carries none of its content either (S3)")
    // The recovery note is sourced to the refused row but is none of its content: ICM leaves it unmodelled, as for
    // every row that carries one, and the row stays outside the model view (CP-ctx-101 §10).
    const own = recovered.sources.flatMap((source, index) => (source === "msg_r_resumed" ? [recovered.texts[index]] : []))
    assert.deepEqual(own, ["[Snapshot] Capture is working again."], "Core sends only its recovery note from the refused row")
    assert.equal(replayExcluded(resumed), true)
})

// ---- A1-G ------------------------------------------------------------------------------------------------------
const A1G: { name: string; row: StoredRow; replays: boolean }[] = [
    { name: "same model, finished", row: row("msg_g_same"), replays: true },
    { name: "aborted with text (v1's exception shape)", row: row("msg_g_aborted", { finish: "error",
        error: { type: "aborted", message: "interrupted by user" } }), replays: false },
    { name: "failed (provider.error)", row: row("msg_g_failed", { finish: "error",
        error: { type: "provider.error", message: "upstream 500" } }), replays: false },
    { name: "interrupted reasoning", row: row("msg_g_interrupted", {}, [
        { type: "reasoning", text: "", native: { itemId: "rs_i", reasoningEncryptedContent: ENC }, time: { created: 1_000 } },
        { type: "text", text: "partial answer" },
    ]), replays: false },
    { name: "another model", row: row("msg_g_other", { model: OTHER }), replays: false },
]

test("A1-G: ICM's replaysEncrypted, on the application views' own counting form, agrees with the encrypted reasoning items in the merged host's GPT body", () => {
    const answers = replayWithV2(A1G.map(({ name, row }) => ({ name, rows: [user(`u_${row.id}`), row], model: GPT, lower: true })))
    const requestModel = { providerID: GPT.providerID, modelID: GPT.id }
    A1G.forEach(({ name, row, replays }, index) => {
        // Review S4: a negative must be the reasoning's absence, not the whole row's.
        assert.ok(answers[index].sources.includes(row.id), `${name}: PREMISE: Core sends the row's text`)
        const items = answers[index].lowered!.filter((entry) => entry.source === row.id).flatMap((entry) => entry.encrypted)
        const core = items.includes(ENC)
        assert.equal(core, replays, `${name}: the GPT body ${core ? "carries" : "lacks"} this row's encrypted reasoning item`)
        const mapped = mapSourceRow("ses_a1g", row)
        assert.ok(mapped, `PREMISE: ${row.id} maps`)
        // `countingForm` is the function the application views run (application-accounting.ts), not a restatement.
        assert.equal(replaysEncrypted(countingForm(mapped, true), requestModel), replays, `${name}: ICM's detector on the execution basis`)
        assert.equal(replaysEncrypted(mapped, requestModel), false, `${name}: the staging form carries no visible payload (D3)`)
    })
})

// ---- T1 --------------------------------------------------------------------------------------------------------
const now = (h: Awaited<ReturnType<typeof createA3Fixture>>) => (h.core.drive.snapshot().clock + 1) * 100

async function refusedScene(withRefused: boolean) {
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200, captureWaitMs: 40 })
    h.window(20000)
    h.append({ id: "msg_fail", type: "assistant", agent: "build", model, finish: "error",
        error: { type: "provider.error", message: "upstream 500" },
        content: [{ type: "text", text: "failed turn text" }, tool("call_fail", "output of the failed turn")],
        time: { created: now(h), completed: now(h) + 1 } })
    if (withRefused)
        h.append({ id: "msg_ref", type: "assistant", agent: "build", model, finish: "content-filter",
            content: [{ type: "text", text: "refused turn text ".repeat(200) }, tool("call_ref", "output of the refused turn ".repeat(100))],
            time: { created: now(h), completed: now(h) + 1 } })
    h.append({ id: "msg_ok", type: "assistant", agent: "build", model, finish: "tool-calls",
        content: [tool("call_ok", "ordinary output")], time: { created: now(h), completed: now(h) + 1 } })
    return h
}

test("T1: a refused row is absent from the request, the manageable map and staging, and keeps its ordinal; a failed row stays manageable", async (t) => {
    const h = await refusedScene(true)
    try {
        const step = await h.prepare("msg_entry")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: capacity management entered")
        const results = step.request.messages.flatMap((message: any) => message.content)
            .filter((part: any) => part.type === "tool-result").map((part: any) => part.id)
        assert.ok(!results.includes("call_ref"), "PREMISE: Core sends nothing from the refused row")
        assert.ok(results.includes("call_fail") && results.includes("call_ok"), "PREMISE: Core sends the failed and ordinary rows' outputs")
        const map = [...h.state().manageableIdMap]
        assert.ok(!map.some(([, call]) => call === "call_ref"), "T1-a: the refused output is not offered")
        const failRef = map.find(([, call]) => call === "call_fail")?.[0]
        assert.ok(failRef, "T1-b CONTROL: the failed row's output is offered")
        // T1-a: the policy view's presented set (topology census, compress's view) and its active table follow Core.
        // The tool bridge types the read narrowly; the full policy read carries `messages` (presented) and `active`.
        const view = (await h.services.toolBridge.readPolicyView(h.sid)) as any
        assert.ok(view.rawMessages.some((message: any) => message.info.id === "msg_ref"), "PREMISE: the stored row is read")
        assert.ok(!view.messages.some((message: any) => message.info.id === "msg_ref"), "the presented set excludes the refused row")
        assert.ok(view.messages.some((message: any) => message.info.id === "msg_fail"), "CONTROL: the failed row is presented")
        const active = view.active.get("call_ref") as any
        assert.deepEqual({ kind: active?.kind, reason: active?.reason }, { kind: "external-bodyless", reason: "storage-only" },
            "the refused output is classified storage-only: stored, with no live body")
        assert.notEqual((view.active.get("call_fail") as any)?.kind, "external-bodyless", "CONTROL: the failed row's output is live")
        // T1-c: the refused row keeps its ordinal between its neighbours.
        const refs = h.state().messageRefs.byRawId
        const ordinal = (id: string) => Number(/msg(\d+)/.exec(refs.get(id) ?? "")?.[1])
        assert.ok(refs.get("msg_ref"), "the refused row is numbered")
        assert.equal(ordinal("msg_ref"), ordinal("msg_fail") + 1)
        assert.equal(ordinal("msg_ok"), ordinal("msg_ref") + 1)
        // T1-a: a ref to the refused output, built the way refs are minted, is not staged.
        const fabricated = `${refs.get("msg_ref")}-ref`
        await h.complete("msg_entry", undefined, [tool("call_prune_ref", "staging", "prune", { ids: [fabricated] })])
        await h.runtime.driver.beforeTool(h.sid)
        // A prune whose every target fails throws its refusal (prune-shared.ts); either form is a refusal here.
        const pruned = String(await Promise.resolve(createPruneTool(h.toolContext).execute({ ids: [fabricated] }, h.invocation("msg_entry", "call_prune_ref")))
            .catch((error: unknown) => String(error)))
        assert.match(pruned, /no matching tool output|storage-only/, pruned.split("\n")[0])
        assert.doesNotMatch(pruned, /^Queued prune/, `T1-a: not staged (${pruned.split("\n")[0]})`)
        assert.equal(h.state().stagedOps.length, 0)
        // T1-a (review S1): promote answers that no tool part matches, before the tool cache or the active form, so it
        // neither points to compress nor admits the output; the same holds with a stale cache entry under a configured
        // compress hold, where the compress-only branch would otherwise mint a grant.
        const promote = async () => (await handlePromote({ client: {}, state: h.state(), config: h.config, logger: h.toolContext.logger,
            sessionId: h.sid, messages: (await h.services.toolBridge.readPolicyView(h.sid)).rawMessages, args: [fabricated] } as any)).message
        const promoted = await promote()
        t.diagnostic(`promote: ${promoted.replace(/\n/g, " | ")}`)
        assert.match(promoted, /no matching tool part in the conversation/, promoted)
        assert.ok(![...h.state().manageableIdMap.values()].includes("call_ref"), `T1-a: promote admits nothing (${promoted.split("\n")[0]})`)
        const compressHolds = (h.config.tools.compress as any).protectedTools
        h.state().toolParameters.set("call_ref", { tool: "read", parameters: {}, status: "completed", step: 0 } as any)
        ;(h.config.tools.compress as any).protectedTools = [...(compressHolds ?? []), "read"]
        try {
            const cached = await promote()
            assert.match(cached, /no matching tool part in the conversation/, `stale cache: ${cached}`)
            assert.ok(!h.state().promotedCallIds.has("call_ref"), "stale cache: no grant is minted")
            assert.ok(![...h.state().manageableIdMap.values()].includes("call_ref"), "stale cache: no ref is admitted")
        } finally {
            ;(h.config.tools.compress as any).protectedTools = compressHolds
            h.state().toolParameters.delete("call_ref")
        }
        // T1-a: compress cannot preserve the refused row, which the model does not see.
        const preserve = { topic: "evidence", content: { startId: refs.get("msg_fail")!, endId: refs.get("msg_ok")!, summary: "The failed and ordinary turns." },
            preserve: [refs.get("msg_ref")!] }
        await h.prepare("msg_cp1")
        h.append({ id: "msg_cp1", type: "assistant", agent: "build", model, time: { created: now(h), completed: now(h) + 1 },
            content: [tool("call_cp1", "staged", "compress", preserve)], finish: "tool-calls" })
        const refused = String(await Promise.resolve(createCompressTool(h.toolContext).execute(preserve, h.invocation("msg_cp1", "call_cp1")))
            .catch((error: unknown) => String(error)))
        assert.match(refused, /not available in the current conversation context/, refused.split("\n")[0])
        assert.equal(h.state().stagedOps.length, 0)
    } finally { await h.close() }
})

/** Stage one compress over [start..end] in a fresh step of `h`; returns the tool's answer (a refusal is caught). */
async function stageCompress(h: Awaited<ReturnType<typeof refusedScene>>, id: string, startId: string, endId: string) {
    const args = { topic: "evidence", content: { startId, endId, summary: "The failed and ordinary turns." } }
    await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model, time: { created: now(h), completed: now(h) + 1 },
        content: [tool(`call_${id}`, "staged", "compress", args)], finish: "tool-calls" })
    return String(await Promise.resolve(createCompressTool(h.toolContext).execute(args, h.invocation(id, `call_${id}`)))
        .catch((error: unknown) => String(error)))
}

test("T1-d: a compress range spanning a refused row selects only what Core sends, and stages and installs the same as without it", async () => {
    const planned: number[] = [], installed: unknown[] = []
    for (const withRefused of [true, false]) {
        const h = await refusedScene(withRefused)
        try {
            await h.prepare("msg_entry")
            await h.complete("msg_entry", 18200)
            const refs = h.state().messageRefs.byRawId
            const staged = await stageCompress(h, "msg_cp2", refs.get("msg_fail")!, refs.get("msg_ok")!)
            assert.equal(h.state().stagedOps.length, 1, `staged (${staged.split("\n")[0]})`)
            const op = h.state().stagedOps[0] as any
            // Review B1: the selection itself, not only its price, leaves the refused row and its output alone.
            assert.deepEqual([...op.manageableMessageIds].sort(), ["msg_fail", "msg_ok"], "the range's selected messages")
            assert.deepEqual([...op.manageableToolIds].sort(), ["call_fail", "call_ok"], "the range's selected outputs")
            planned.push(op.plannedTokens as number)
            const executed = String(await h.execute("_t1d"))
            assert.match(executed, /^Executed: 1 op/, executed.split("\n")[0])
            // Review S2: what execution installs, not only what staging planned.
            const view = await h.core.domain.view(h.sid, { presented: false })
            const commit = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
            const removal = decodeAccountingDelta(commit!.delta)!.scopes?.find((scope) => scope.removal)?.removal
            assert.ok(removal, "PREMISE: the application stored its removal scope")
            installed.push(removal)
        } finally { await h.close() }
    }
    assert.equal(planned[0], planned[1], "the refused row's text adds nothing to the planned removal")
    assert.deepEqual(installed[0], installed[1], "nor to the removal execution installs")
})

test("B1: a compress range holding only a refused row is refused before the queue changes; a boundary naming one moves inward", async () => {
    const h = await refusedScene(true)
    try {
        await h.prepare("msg_entry")
        await h.complete("msg_entry", 18200)
        const refs = h.state().messageRefs.byRawId
        const only = await stageCompress(h, "msg_cp3", refs.get("msg_ref")!, refs.get("msg_ref")!)
        assert.match(only, /none of the messages from msg\d+ to msg\d+ is shown to you/, only)
        assert.equal(h.state().stagedOps.length, 0, "the queue is unchanged")
        const inward = await stageCompress(h, "msg_cp4", refs.get("msg_ref")!, refs.get("msg_ok")!)
        assert.equal(h.state().stagedOps.length, 1, `staged (${inward.split("\n")[0]})`)
        const op = h.state().stagedOps[0] as any
        assert.equal(op.anchorMessageId, "msg_ok", "the start moved inward past the refused row")
        assert.deepEqual([...op.manageableMessageIds], ["msg_ok"])
    } finally { await h.close() }
})

// ---- T2 --------------------------------------------------------------------------------------------------------
const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" }
async function reasoningRow(model: { providerID: string; id: string }) {
    const h = await createA3Fixture({ model: model as any, initialTotal: 15_000 })
    h.window(15_000, 1_000_000)
    await h.prepare("msg_think")
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "PREMISE: the capacity phase is open")
    await h.complete("msg_think", undefined, [
        { type: "reasoning", text: "", native: { itemId: "rs_think", reasoningEncryptedContent: ENC }, time: { created: 1, completed: 1 } },
        { type: "text", text: "the conclusion carried forward with its rationale ".repeat(60) },
    ], { tokens: usage(15_000, 2_000) })
    await h.prepare("msg_anchor")
    await h.complete("msg_anchor", 15_000, [{ type: "text", text: "anchor reply" }])
    const ref = h.state().messageRefs.byRawId.get("msg_think")
    assert.ok(ref)
    return { h, ref }
}

for (const [route, model] of [["GPT", GPT], ["Anthropic CONTROL", CLAUDE]] as const)
    test(`T2 ${route}: ${route === "GPT" ? "staging and execution value replayed encrypted reasoning alike" : "no reasoning credit is installed"}`, async (t) => {
        const { h, ref } = await reasoningRow(model)
        try {
            const { operation } = await h.stage("The deliberation concluded.", ref, "_t2")
            const staged = (operation as any).removedComponents?.reasoning ?? 0
            const executed = String(await h.execute("_t2"))
            assert.match(executed, /^Executed: 1 op/, executed.split("\n")[0])
            const view = await h.core.domain.view(h.sid, { presented: false })
            const commit = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
            const removal = decodeAccountingDelta(commit!.delta)!.scopes?.find((scope) => scope.removal)?.removal
            assert.ok(removal, "PREMISE: the application stored its removal scope")
            const delta = decodeAccountingDelta(commit!.delta)!
            t.diagnostic(JSON.stringify({ route, staged, executed: removal.pre.removed.reasoning, pre: delta.pre }))
            if (model === GPT)
                assert.equal(staged, removal.pre.removed.reasoning, "the planned relief carries the reasoning credit execution installs")
            else assert.equal(delta.pre, removal.pre.removed.ordinary + removal.pre.removed.framing - removal.pre.added,
                "CONTROL: the Anthropic route installs no reasoning credit")
        } finally { await h.close() }
    })

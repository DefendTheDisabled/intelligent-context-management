// Author: Partner-Opus 2026-11-30T12:50-06:00
// CP-ctx-101 (ICM's side of OpenCode's v2.4.3 merge), the halves that need Core:
//   A1-R / A1-G  ICM's replay mirrors agree with the merged host's REAL converter and OpenAI Responses lowering
//                (tests/instruments/icm3-a1-replay.ts, Core 09a6cf0d73 through the A1 install);
//   T1           refused rows on the assembled A3 host: absent from the request, the manageable map, staging,
//                promote (also with a stale cache entry) and compress selection, keeping their ordinal; a failed
//                row is the confusable control; T1-d compares selection, planned and installed removal; B1 refuses
//                a refused-only range and walks a refused boundary inward;
//   T2           staging and execution value replayed encrypted reasoning alike (CP-ctx-101 D3: on v2 both are
//                inert today; this pins their agreement so activating one side alone fails);
//   C9 (A1-S)    ICM's user-shell parse takes the exact text Core's real userNotification writes.
// Independent expectations are written per case before either side runs; Core and ICM must each meet them.
import assert from "node:assert/strict"
import { test } from "node:test"
import { replayWithV2, snapshotOfV2Request, userShellNotificationsWithV2, type ShellResultInput } from "./instruments/icm3-a1-replay"
import { shellCallID, shellResultSpan } from "../lib/host/v2/shell-rows"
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

// Reviews S3, R3-B2, R4: a failed row with nothing left to send. Core's label plan (labels.ts `plan`) gives a failed,
// non-abort row with no tool and no non-empty text no label, and its converter sends nothing of it; Core still PRESENTS
// it, and ICM's view mirrors Core's presented rows by design (host-v2-m1f N-1), so ICM keeps it in view (Revision 5).
// Each case runs Core's real converter AND its real label plan, so a change to either rule fails here first.
const failedFamily: { name: string; row: StoredRow; unlabelled: boolean }[] = [
    { name: "failed, reasoning only", unlabelled: true, row: row("msg_f_thought", { finish: "error", error: { type: "provider.error", message: "upstream 500" } }, [
        { type: "reasoning", text: "thinking aloud", native: { itemId: "rs_t", reasoningEncryptedContent: ENC }, time: { created: 1_000, completed: 1_000 } }]) },
    { name: "failed, empty text", unlabelled: true, row: row("msg_f_empty", { finish: "error", error: { type: "provider.error", message: "upstream 500" } }, [
        { type: "text", text: "" }]) },
    { name: "aborted, reasoning only CONTROL", unlabelled: false, row: row("msg_f_aborted", { finish: "error", error: { type: "aborted", message: "interrupted" } }, [
        { type: "reasoning", text: "thinking aloud", time: { created: 1_000 } }]) },
    { name: "failed, with text CONTROL", unlabelled: false, row: row("msg_f_text", { finish: "error", error: { type: "provider.error", message: "upstream 500" } }, [
        { type: "reasoning", text: "thinking", time: { created: 1_000, completed: 1_000 } }, { type: "text", text: "partial answer" }]) },
    { name: "failed, with a tool CONTROL", unlabelled: false, row: row("msg_f_tool", { finish: "error", error: { type: "provider.error", message: "upstream 500" } }, [
        tool("call_f_tool", "a result")]) },
]

test("A1-R (reviews R3-B2, R4): Core's label rule for failed rows is pinned; ICM keeps those rows in view (N-1) and values none of their dropped reasoning", () => {
    const answers = replayWithV2(failedFamily.map(({ name, row }) => ({ name, rows: [user(`u_${row.id}`), row], model: GPT })))
    failedFamily.forEach(({ name, row, unlabelled }, index) => {
        const answer = answers[index]
        assert.equal(answer.labelled[row.id], !unlabelled, `${name}: Core's label plan ${unlabelled ? "suppresses" : "gives"} a label`)
        if (unlabelled) assert.ok(!answer.sources.includes(row.id), `${name}: Core converts nothing of it`)
        assert.equal(replayExcluded(row), false, `${name}: not a refusal, so ICM keeps the presented row (N-1)`)
        const mapped = mapSourceRow("ses_a1r", row)!
        assert.equal(mapped.host?.row.replayExcluded, undefined, `${name}: no host flag`)
        const [presented] = cleanSources([mapped], true)
        assert.equal(presented.parts.some((part) => part.type === "reasoning"), false, `${name}: no reasoning is valued`)
    })
})

test("A1-R (review S3): a refused row's snapshot recovery note is Core's own item, not the row's content", () => {
    const resumed = row("msg_r_resumed", { finish: "content-filter", snapshotNotice: { resumed: true } })
    const [recovered] = replayWithV2([{ name: "refused with a snapshot recovery note", rows: [user("u_s"), resumed], model: GPT }])
    // The note is sourced to the refused row but is none of its content: ICM leaves it unmodelled, as for every row that
    // carries one, and the row stays outside the model view (CP-ctx-101 §10).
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
        // T1-a: compress cannot preserve an output of the refused row, which the model does not see.
        const compound = await stageCompress(h, "msg_cp1", refs.get("msg_fail")!, refs.get("msg_ok")!, { preserve: [fabricated] })
        assert.match(compound, /not available in the current conversation context/, compound.split("\n")[0])
        assert.equal(h.state().stagedOps.length, 0)
        // Fourth review B1: a message-level preserve of the refused row is accepted, as before the merge: it keeps the row
        // unomitted (Core then still shows its recovery note) and reaches nothing hidden; the selection is unchanged.
        const kept = await stageCompress(h, "msg_cp1b", refs.get("msg_fail")!, refs.get("msg_ok")!, { preserve: [refs.get("msg_ref")!] })
        assert.equal(h.state().stagedOps.length, 1, `message-level preserve stages (${kept.split("\n")[0]})`)
        const op = h.state().stagedOps[0] as any
        assert.deepEqual([...op.manageableMessageIds].sort(), ["msg_fail", "msg_ok"], "the selection is unchanged")
        assert.deepEqual([...op.manageableToolIds].sort(), ["call_fail", "call_ok"], "no output of the refused row is reached")
    } finally { await h.close() }
})

/** The text the request's messages carry as text, not as tool-call input (review four: a summary also appears inside
 * the compress call's own arguments). */
const requestTexts = (request: any): string[] => request.messages.flatMap((message: any) =>
    typeof message.content === "string" ? [message.content]
        : message.content.filter((part: any) => part.type === "text").map((part: any) => String(part.text)))

/** Stage one compress over [start..end] in a fresh step of `h`; returns the tool's answer (a refusal is caught). */
async function stageCompress(h: Awaited<ReturnType<typeof refusedScene>>, id: string, startId: string, endId: string,
    extra: Record<string, unknown> = {}, summary = "The failed and ordinary turns.") {
    const args = { topic: "evidence", content: { startId, endId, summary }, ...extra }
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
            // Review R3-S3: the queued estimate is `plannedDelta` (`plannedTokens` is only a log field).
            assert.equal(op.tool, "compress")
            assert.ok(Number.isFinite(op.plannedDelta) && op.plannedDelta > 0, `PREMISE: a valued plan (${op.plannedDelta})`)
            planned.push(op.plannedDelta as number)
            const executed = String(await h.execute("_t1d"))
            assert.match(executed, /^Executed: 1 op/, executed.split("\n")[0])
            // Review S2 / R3-S2: what execution installs, not only what staging planned. `beforePost` is the application's
            // absolute post-reading price: a refused row the views kept would be re-appended there beside Core's frame.
            const view = await h.core.domain.view(h.sid, { presented: false })
            const commit = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
            const scope = decodeAccountingDelta(commit!.delta)!.scopes?.find((entry) => entry.removal)
            assert.ok(scope?.removal, "PREMISE: the application stored its removal scope")
            installed.push({ removal: scope.removal, beforePost: scope.beforePost })
        } finally { await h.close() }
    }
    assert.equal(planned[0], planned[1], "the refused row's text adds nothing to the planned removal")
    assert.deepEqual(installed[0], installed[1], "nor to the removal execution installs, nor to its post-reading price")
})

test("C8 (review R3-B2): reasoning Core drops from a failed row adds nothing to what compress plans or installs", async () => {
    const answers: { planned: number; line: string | null; removal: unknown }[] = []
    for (const withReasoning of [false, true]) {
        const h = await refusedScene(false)
        try {
            if (withReasoning) await h.complete("msg_fail", undefined, [
                { type: "reasoning", text: "a long deliberation the provider never saw again ".repeat(120), time: { created: 1, completed: 1 } },
                { type: "text", text: "failed turn text" }, tool("call_fail", "output of the failed turn"),
            ], { finish: "error", error: { type: "provider.error", message: "upstream 500" } })
            await h.prepare("msg_entry")
            await h.complete("msg_entry", 18200)
            const refs = h.state().messageRefs.byRawId
            const staged = await stageCompress(h, "msg_cp7", refs.get("msg_fail")!, refs.get("msg_ok")!)
            const op = h.state().stagedOps[0] as any
            assert.ok(op && Number.isFinite(op.plannedDelta), `staged (${staged.split("\n")[0]})`)
            assert.match(String(await h.execute("_c8")), /^Executed: 1 op/)
            const view = await h.core.domain.view(h.sid, { presented: false })
            const commit = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
            answers.push({ planned: op.plannedDelta, line: /Planned reduction: [^\n.]*/.exec(staged)?.[0] ?? null,
                removal: decodeAccountingDelta(commit!.delta)!.scopes?.find((scope) => scope.removal)?.removal })
        } finally { await h.close() }
    }
    assert.equal(answers[1].planned, answers[0].planned, "the planned removal is the same with and without the dropped reasoning")
    assert.equal(answers[1].line, answers[0].line, "so is the answer the agent reads")
    assert.deepEqual(answers[1].removal, answers[0].removal, "and the removal execution installs")
})

test("T1 (review R3-S1): promote answers a refused message ref and a colliding refused pair without describing hidden outputs", async () => {
    const h = await refusedScene(true)
    try {
        await h.complete("msg_ref", undefined, [{ type: "text", text: "refused turn text" },
            tool("call_refaaa1", "first hidden output"), tool("call_refaaa2", "second hidden output")], { finish: "content-filter" })
        await h.prepare("msg_entry")
        const refs = h.state().messageRefs.byRawId
        const promote = async (args: string[]) => (await handlePromote({ client: {}, state: h.state(), config: h.config,
            logger: h.toolContext.logger, sessionId: h.sid, messages: (await h.services.toolBridge.readPolicyView(h.sid)).rawMessages, args } as any)).message
        const colliding = await promote([`${refs.get("msg_ref")}-refaaa`])
        assert.match(colliding, /no matching tool part in the conversation/, colliding)
        assert.doesNotMatch(colliding, /ambiguous|candidates/, "no hidden siblings are described")
        const compressHolds = (h.config.tools.compress as any).protectedTools
        for (const hold of [false, true]) {
            ;(h.config.tools.compress as any).protectedTools = hold ? [...(compressHolds ?? []), "read"] : compressHolds
            const message = await promote([refs.get("msg_ref")!])
            assert.match(message, /nothing in this message has protection that promotion lifts/, `hold ${hold}: ${message}`)
            assert.doesNotMatch(message, /refaaa/, `hold ${hold}: no hidden output is named`)
            if (hold) {
                // CONTROL, under the same hold: the visible failed row's message ref expands to its held `read` output.
                const control = await promote([refs.get("msg_fail")!])
                assert.doesNotMatch(control, /nothing in this message has protection/, control)
                assert.match(control, /msg\d+-fail/, `the expansion names the visible output (${control})`)
            }
        }
        ;(h.config.tools.compress as any).protectedTools = compressHolds
    } finally { await h.close() }
})

test("B1 (review R3-B1): a visible block anchored on a row that became unsent can still be rewritten by itself", async () => {
    const h = await refusedScene(false)
    try {
        await h.prepare("msg_entry")
        await h.complete("msg_entry", 18200)
        // An older build could anchor a block on such a row: compress [msg_fail..msg_ok] while msg_fail is still sent.
        const refs = h.state().messageRefs.byRawId
        const seeded = await stageCompress(h, "msg_cp5", refs.get("msg_fail")!, refs.get("msg_ok")!)
        assert.equal(h.state().stagedOps.length, 1, `seed staged (${seeded.split("\n")[0]})`)
        assert.match(String(await h.execute("_seed")), /^Executed: 1 op/)
        // The block's anchor row now reads as Core sends nothing of it (a refused response). It keeps its tool output,
        // so a selection that took the unsent anchor's outputs would show (mutation r4's survivor).
        await h.complete("msg_fail", undefined, [{ type: "text", text: "failed turn text" }, tool("call_fail", "output of the failed turn")],
            { finish: "content-filter" })
        const args = { topic: "evidence", content: { startId: "b1", endId: "b1", summary: "The rewritten account of the failed and ordinary turns." }, replace: ["b1"] }
        await h.prepare("msg_cp6")
        h.append({ id: "msg_cp6", type: "assistant", agent: "build", model, time: { created: now(h), completed: now(h) + 1 },
            content: [tool("call_msg_cp6", "staged", "compress", args)], finish: "tool-calls" })
        const view = (await h.services.toolBridge.readPolicyView(h.sid)) as any
        assert.ok(view.rawMessages.find((message: any) => message.info.id === "msg_fail")?.host?.row.replayExcluded, "PREMISE: the anchor is unsent")
        const rewritten = String(await Promise.resolve(createCompressTool(h.toolContext).execute(args, h.invocation("msg_cp6", "call_msg_cp6")))
            .catch((error: unknown) => String(error)))
        assert.equal(h.state().stagedOps.length, 1, `the rewrite stages (${rewritten.split("\n")[0]})`)
        const op = h.state().stagedOps[0] as any
        assert.deepEqual(op.consumedBlockIds, [1], "it consumes the block")
        assert.deepEqual(op.manageableToolIds, [], "it takes no output of the unsent row")
        assert.match(String(await h.execute("_rewrite")), /^Executed: 1 op/)
        const next = await h.prepare("msg_next")
        const texts = requestTexts(next.request)
        assert.ok(texts.some((text) => text.includes("The rewritten account of the failed and ordinary turns")),
            "the next request carries the rewritten block as text, not only inside the compress call's arguments")
        assert.ok(!texts.some((text) => text.includes("failed turn text")), "and still nothing of the unsent row")
    } finally { await h.close() }
})

test("B1 (fourth review): a rewrite that consumes a block anchored on a refused row can keep that row with a message-level preserve", async () => {
    const outcomes: { keep: boolean; staged: string; omitted: boolean; carried: boolean }[] = []
    for (const keep of [false, true]) {
        const h = await refusedScene(false)
        const execute = h.execute.bind(h)
        ;(h as any).execute = async (suffix: string) => {
            try { return await execute(suffix) } catch (error) {
                throw new Error(`execute ${suffix} (keep ${keep}): ${(error as Error).message} | ${String((error as any).detail ?? "")}`)
            }
        }
        try {
            await h.prepare("msg_entry")
            await h.complete("msg_entry", 18200)
            const refs = h.state().messageRefs.byRawId
            // b1 over [msg_fail..msg_ok], keeping msg_fail (still a sent failed row then) by an explicit preserve.
            const seeded = await stageCompress(h, "msg_cp8", refs.get("msg_fail")!, refs.get("msg_ok")!, { preserve: [refs.get("msg_fail")!] },
                "The first account of the ordinary turn.")
            assert.equal(h.state().stagedOps.length, 1, `seed staged (${seeded.split("\n")[0]})`)
            assert.match(String(await h.execute("_seed8")), /^Executed: 1 op/)
            // The applying row settles (the fixture leaves its call running); the extended range below spans it.
            await h.complete("msg_execute_seed8", undefined, [tool("call_execute_seed8", "Executed: 1 op", "execute-management", {})])
            // The kept anchor then reads as refused; a later reply follows.
            await h.complete("msg_fail", undefined, [{ type: "text", text: "failed turn text" }], { finish: "content-filter" })
            h.append({ id: "msg_later", type: "assistant", agent: "build", model, finish: "tool-calls",
                content: [{ type: "text", text: "later reply" }, tool("call_later", "later output")], time: { created: now(h), completed: now(h) + 1 } })
            await h.prepare("msg_after")
            await h.complete("msg_after", 18200)
            const before = (await h.services.toolBridge.readPolicyView(h.sid)) as any
            assert.ok(before.rawMessages.find((message: any) => message.info.id === "msg_fail")?.host?.row.replayExcluded, "PREMISE: the anchor is refused")
            assert.equal(before.snapshot.view.omittedMessageIds.has("msg_fail"), false, "PREMISE: the earlier call kept it")
            const ref = (id: string) => h.state().messageRefs.byRawId.get(id)!
            assert.ok(ref("msg_later"), "PREMISE: the later reply is numbered")
            const staged = await stageCompress(h, "msg_cp9", "b1", ref("msg_later"),
                { replace: ["b1"], ...(keep ? { preserve: [ref("msg_fail")] } : {}) }, "The rewritten account through the later reply.")
            assert.equal(h.state().stagedOps.length, 1, `keep ${keep}: the extend-and-rewrite stages (${staged.split("\n")[0]})`)
            const op = h.state().stagedOps[0] as any
            assert.deepEqual(op.consumedBlockIds, [1], "it consumes the block")
            assert.ok(!op.manageableToolIds.includes("call_fail"), "it takes no output of the refused row")
            assert.match(String(await h.execute(`_rewrite9${keep}`)), /^Executed: 1 op/)
            const after = (await h.services.toolBridge.readPolicyView(h.sid)) as any
            const next = await h.prepare(`msg_next9${keep}`)
            const texts = requestTexts(next.request)
            outcomes.push({ keep, staged: staged.split("\n")[0], omitted: after.snapshot.view.omittedMessageIds.has("msg_fail"),
                carried: texts.some((text) => text.includes("The rewritten account through the later reply")) })
            assert.ok(!texts.some((text) => text.includes("failed turn text")), `keep ${keep}: nothing of the refused row is sent`)
            if (!keep) {
                // CONFUSABLE: once a rewrite has omitted the refused anchor, a keep cannot bring it back (as at dfead96c,
                // where an omitted row is outside the view): the keep covers only a refused row that is still unomitted.
                const block = `b${Math.max(...after.snapshot.view.activeBlocks.keys())}`
                const revived = await stageCompress(h, "msg_cp10", block, block, { replace: [block], preserve: [ref("msg_fail")] }, "Again.")
                assert.match(revived, /not available in the current conversation context/, revived.split("\n")[0])
                assert.equal(h.state().stagedOps.length, 0)
            }
        } finally { await h.close() }
    }
    const [plain, kept] = outcomes
    assert.ok(plain.carried && kept.carried, `both rewrites are sent as text (${JSON.stringify(outcomes)})`)
    assert.equal(plain.omitted, true, "without preserve the rewrite omits the anchor (as at dfead96c: rewrites do not inherit keeps)")
    assert.equal(kept.omitted, false, "with a message-level preserve the anchor stays unomitted, so Core keeps showing its recovery note")
})

test("B1 (fifth review): a kept refused row is not a stale target for a later, disjoint compress in the same queue", async () => {
    for (const keep of [false, true]) {
        const h = await refusedScene(true)
        try {
            h.append({ id: "msg_more", type: "assistant", agent: "build", model, finish: "tool-calls",
                content: [{ type: "text", text: "a separate reply" }, tool("call_more", "separate output ".repeat(40))],
                time: { created: now(h), completed: now(h) + 1 } })
            await h.prepare("msg_entry")
            await h.complete("msg_entry", 18200)
            const refs = h.state().messageRefs.byRawId
            const first = await stageCompress(h, "msg_q1", refs.get("msg_fail")!, refs.get("msg_ok")!,
                keep ? { preserve: [refs.get("msg_ref")!] } : {})
            assert.equal(h.state().stagedOps.length, 1, `keep ${keep}: the first compress stages (${first.split("\n")[0]})`)
            // The queue check a later compress makes reads the first operation's keep with the predicate admission and
            // execution use (`isKeptMessageCurrent`); the full model-view gate would call the refused row stale.
            const second = await stageCompress(h, "msg_q2", refs.get("msg_more")!, refs.get("msg_more")!, {}, "The separate reply.")
            assert.equal(h.state().stagedOps.length, 2, `keep ${keep}: the second, disjoint compress stages (${second.split("\n")[0]})`)
            assert.match(String(await h.execute(`_q${keep}`)), /^Executed: 2 op/, `keep ${keep}: both apply in one plan`)
            const after = (await h.services.toolBridge.readPolicyView(h.sid)) as any
            assert.equal(after.snapshot.view.omittedMessageIds.has("msg_ref"), false, `keep ${keep}: the refused row stays unomitted`)
            assert.equal(after.snapshot.view.omittedMessageIds.has("msg_more"), true, `keep ${keep}: the second range applied`)
        } finally { await h.close() }
    }
})

test("B1 (fifth review S1): a keep of a refused row that the range's inward trim left outside the selection is already satisfied", async () => {
    const h = await refusedScene(true)
    try {
        await h.prepare("msg_entry")
        await h.complete("msg_entry", 18200)
        const refs = h.state().messageRefs.byRawId
        // Named msg_ref..msg_ok: the start trims inward to msg_ok; keeping msg_ref is satisfied, not refused.
        const trimmed = await stageCompress(h, "msg_s1", refs.get("msg_ref")!, refs.get("msg_ok")!, { preserve: [refs.get("msg_ref")!] })
        assert.equal(h.state().stagedOps.length, 1, `staged (${trimmed.split("\n")[0]})`)
        const op = h.state().stagedOps[0] as any
        assert.equal(op.anchorMessageId, "msg_ok", "the start moved inward past the refused row")
        assert.deepEqual([...op.manageableMessageIds], ["msg_ok"], "the refused row is neither a boundary nor selected")
        assert.deepEqual([...(op.outputAuthorityEvidence?.messagePreserveIds ?? [])], [], "the keep needs no record")
    } finally { await h.close() }
    // CONFUSABLE: a refused row outside the NAMED interval is still outside the range.
    const g = await refusedScene(true)
    try {
        await g.prepare("msg_entry")
        await g.complete("msg_entry", 18200)
        const refs = g.state().messageRefs.byRawId
        const outside = await stageCompress(g, "msg_s2", refs.get("msg_ok")!, refs.get("msg_ok")!, { preserve: [refs.get("msg_ref")!] })
        assert.match(outside, /its message is outside the range/, outside.split("\n")[0])
        assert.equal(g.state().stagedOps.length, 0)
    } finally { await g.close() }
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

// ---- C9 (early A6 on b418): ICM parses the text Core's own producer writes -------------------------------------
test("C9 (A1-S) every user ! result Core's real userNotification writes parses as an exact body span", () => {
    const base = { id: "sh_a1s", command: "npm test", file: "C:/tmp/sh_a1s.log" }
    const cases: { name: string; input: ShellResultInput; body: string }[] = [
        { name: "exit 0", input: { info: { ...base, status: "exited", exit: 0 }, capture: { output: "all green", truncated: false } }, body: "all green" },
        { name: "exit 7", input: { info: { ...base, status: "exited", exit: 7 }, capture: { output: "1 failed", truncated: false } }, body: "1 failed\n\nExit code: 7" },
        { name: "killed", input: { info: { ...base, status: "killed" }, capture: { output: "partial", truncated: false } }, body: "partial\n\nCancelled" },
        { name: "no capture", input: { info: { ...base, status: "exited", exit: 0 } }, body: "Shell command output is no longer available." },
        { name: "command with a quote", input: { info: { ...base, command: 'echo "hi"', status: "exited", exit: 0 }, capture: { output: "hi", truncated: false } }, body: "hi" },
    ]
    const written = userShellNotificationsWithV2(cases.map((item) => item.input))
    for (const [index, item] of cases.entries()) {
        const { text, metadata } = written[index]!
        assert.ok(text.includes(`<background-result kind="shell" id="${base.id}"`), `${item.name}: PREMISE, Core's merged wrapper (${text.slice(0, 120)})`)
        const result: StoredRow = { id: "msg_a1s", type: "synthetic", text, metadata }
        const shell: StoredRow = { id: "msg_a1s_shell", type: "shell", shellID: base.id, command: item.input.info.command }
        for (const rows of [[shell], []]) {
            const span = shellResultSpan(result, rows)
            assert.ok(span, `${item.name}: ICM parses Core's text (${rows.length ? "with" : "without"} the shell row)`)
            assert.equal(text.slice(span.bodyStart, span.bodyEnd), item.body, `${item.name}: the body is exactly Core's body`)
            assert.equal(span.callID, shellCallID(base.id))
            assert.equal(span.command, item.input.info.command)
        }
    }
})
// ---- C4 / C4b (early A6 on b418): the allowlist over the merged host's REAL request object -----------------------
test("C4 (A1-Q) ICM's snapshot keeps the merged request's generation settings and transport names, and none of their secret values", () => {
    const MARKER = "ZZPLANTEDSECRETZZ"
    const { keys, record, bytes, transport } = snapshotOfV2Request({
        id: `req-${MARKER}`,
        model: { id: "gpt-6.2-sol", provider: "openai", route: { id: "openai-responses", protocol: "open-responses" } },
        maxTokens: 2048, temperature: 0.3, topP: 0.9, topK: 20, frequencyPenalty: 0.1, presencePenalty: 0.2, seed: 11, stop: ["END"],
        headers: { "x-opencode-session-id": `ses_${MARKER}`, Authorization: `Bearer ${MARKER}` },
        timeout: { total: 60_000, chunk: 900_000 },
        http: { tls: { cert: `CERT-${MARKER}`, key: `KEY-${MARKER}`, passphrase: MARKER }, encoding: "zstd", query: { key: MARKER } },
        includeRaw: true,
        promptCacheKey: "cache-key",
    })
    // PREMISE: Core's request carries the merged shape (top-level generation and transport fields) and the plants.
    for (const key of ["maxTokens", "stop", "headers", "timeout", "http", "includeRaw", "id"]) assert.ok(keys.includes(key), `PREMISE: Core keeps ${key} (${keys})`)
    assert.equal(keys.includes("generation"), false, "PREMISE: no generation object at the pinned host (V2_PIN)")
    // Fourth review O2: the plants are present in Core's own object before ICM projects it, so an upstream scrub
    // cannot make the negative below pass by itself.
    for (const plant of [`Bearer ${MARKER}`, `KEY-${MARKER}`, `req-${MARKER}`])
        assert.ok(transport.includes(plant), `PREMISE: Core's request holds ${plant.split("-")[0]}…`)
    assert.deepEqual(
        [record.maxTokens, record.temperature, record.topP, record.topK, record.frequencyPenalty, record.presencePenalty, record.seed, record.stop],
        [2048, 0.3, 0.9, 20, 0.1, 0.2, 11, ["END"]], "generation settings kept exactly")
    assert.deepEqual(record.headers, { icm: "names", names: ["x-opencode-session-id", "Authorization"] })
    for (const key of ["timeout", "includeRaw", "id"]) assert.deepEqual(record[key], { icm: "omitted" }, `${key} omitted`)
    const http = record.http as { icm: string; headers: string[]; query: string[]; body: string[]; other: string[] }
    assert.deepEqual([http.icm, http.headers, http.query, http.body], ["names", [], ["key"], []], "http: names only")
    assert.deepEqual([...http.other].sort(), ["encoding", "tls"], "http: TLS appears only as a name")
    assert.equal(bytes.includes(MARKER), false, "no planted value reaches the record")
})
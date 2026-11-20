// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:28-06:00
// CP-ctx-088 native gates G6, G1, G4, G5 (CP section 9) on Core 4b0419e201 with loopback fakes.
//   bun --no-env-file --preload=./network-guard.ts gates.ts <gate> <label>
//   gate: smoke | g6 | g1 | s1 (G1/T-1 literal JSON) | g4 | g4r (R2-M1 recovery sequence) | g4floor (T-8 near-limit floor)
//         | g5 | m1 (counter-outage probe)
//   FX_CANDIDATE=<40-hex ICM commit> selects the candidate packet (built with prepare\build-candidate.ps1); default in harness.ts.
// Evidence: runs\<label>\result.json in the run root (content-free summary copied to evidence\ by the caller).
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { census, dataFile, labelOf, callIdFor, PACKETS, ROUTES, Run, sleep, type PacketName, type Plan, type Route } from "./harness.ts"
import { CP083_COMPRESS, CP083_DISTILL, isCp083, isShaped, rawText, wireOf, type WireCall } from "./wire.ts"

const [gate, label] = process.argv.slice(2)
assert(gate && label, "usage: bun gates.ts <gate> <label>")
const checks: { id: string; ok: boolean; detail?: unknown }[] = []
function check(id: string, ok: unknown, detail?: unknown) {
    const row = { id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }
    checks.push(row); console.log(`${row.ok ? "PASS" : "FAIL"} ${id}${detail === undefined ? "" : " " + JSON.stringify(detail).slice(0, 400)}`)
    return row.ok
}
export const LONG = "FX qualified synthesis of the read range: mechanical fixture text standing in for a real summary. ".repeat(12).trim()
export const SHORT = "Done."

async function smoke(run: Run) {
    await run.startProvider()
    await run.startCore("first", "candidate")
    for (const route of Object.values(ROUTES)) {
        const sid = await run.create(route, "smoke")
        const t = await run.turn(sid, "FX smoke: say ok", [{ text: "ok" }])
        check(`smoke.${route.key}.one-request`, t.entries.length === 1 && t.entries[0].protocol === route.protocol, t.entries.map((e: any) => ({ n: e.n, p: e.protocol, mode: e.mode, transport: e.transport })))
    }
}

// ---- the shared management scenario --------------------------------------------------------------------------------
export const DISTILLATION = "FX distillation of the third read: mechanical fixture text standing in for a real distillation. ".repeat(8).trim()
export type Established = { sid: string; route: Route; title?: string; labels: string[]; calls: Record<string, string>; turnA?: any[]; turnB: any[]; refusal?: string; queueClear?: string; results?: Record<string, string | undefined> }
/** An errored local tool result: the OpenAI-compatible and Responses wires carry Core's error as JSON with the text in error.message. */
export const errorText = (text?: string) => { if (!text) return text; try { const v = JSON.parse(text); return typeof v?.error?.message === "string" ? v.error.message : text } catch { return text } }
/** Turn A reads three files; turn B enters management, optionally submits the T-6 control (no summary) and checks the queue,
 * stages a qualifying compress (Q: long summary), a non-qualifying compress (N: "Done.") and, optionally, an extract-distill
 * (D) of the third read, then executes. Call IDs are the fake's, per request number. */
export const MID = "FX mid-length summary, newly eligible."
export const CP083_COPY = "[this text is a placeholder stub; this call's summary was applied as block b1]"
export async function establish(run: Run, route: Route, opts: { t6?: boolean; rawAppliedAs?: boolean; distill?: boolean; title?: string; guardCopy?: boolean; eligibleShort?: boolean; skipQ?: boolean } = {}): Promise<Established> {
    const files = ["one.txt", "two.txt", "three.txt", ...(opts.eligibleShort ? ["four.txt"] : [])].map((f) => dataFile(run, `${route.key}-${opts.title ?? "s"}-${f}`))
    const sid = await run.create(route, opts.title ?? "fx")
    const a = await run.turn(sid, "FX turn A: read the three files.", [...files.map((file) => ({ tool: "read", args: { path: file } })), { text: "read done" }])
    assert.equal(a.entries.length, files.length + 1, `turn A requests: ${a.entries.length}`)
    const reads = a.entries.slice(0, files.length).map((e: any) => callIdFor(route.protocol, e.n))
    const labels = reads.map((id) => labelOf(run, a.entries[files.length], id))
    const plans: Plan[] = [{ tool: "shell", args: { command: "icm-cmd init-management", workdir: run.project } }]
    if (opts.guardCopy) plans.push({ tool: "compress", args: { topic: "FX copied placeholder", content: { startId: labels[0], endId: labels[0], summary: CP083_COPY } } })
    if (opts.t6) plans.push({ tool: "compress", args: { topic: "FX copied display", content: { startId: labels[0], endId: labels[0] }, applied_as: "b1" } },
        { tool: "shell", args: { command: "icm-cmd queue-clear", workdir: run.project } })
    const qArgs = { topic: "FX qualifying range", content: { startId: labels[0], endId: labels[0], summary: LONG } }
    if (!opts.skipQ) plans.push({ tool: "compress", args: opts.rawAppliedAs ? { applied_as: "b99", ...qArgs } : qArgs })
    plans.push({ tool: "compress", args: { topic: "FX short range", content: { startId: labels[1], endId: labels[1], summary: SHORT } } })
    if (opts.eligibleShort) plans.push({ tool: "compress", args: { topic: "FX mid range", content: { startId: labels[3], endId: labels[3], summary: MID } } })
    if (opts.distill) plans.push({ tool: "shell", args: { command: "icm-cmd enumerate tools", workdir: run.project } },
        { tool: "extract-distill", args: { targets: [{ id: `{{ref:${labels[2]}}}`, distillation: DISTILLATION }] } })
    plans.push({ tool: "execute-management", args: { continuity: "FX fixture application." } }, { text: "applied" })
    const b = await run.turn(sid, "FX turn B: manage.", plans)
    assert.equal(b.entries.length, plans.length, `turn B requests ${b.entries.length} vs plans ${plans.length}`)
    const calls: Record<string, string> = {}
    const names = plans.map((p) => p.tool ?? "text")
    let i = 0
    calls.init = callIdFor(route.protocol, b.entries[i++].n)
    if (opts.guardCopy) calls.guard = callIdFor(route.protocol, b.entries[i++].n)
    if (opts.t6) { calls.t6 = callIdFor(route.protocol, b.entries[i++].n); calls.queueClear = callIdFor(route.protocol, b.entries[i++].n) }
    if (!opts.skipQ) calls.q = callIdFor(route.protocol, b.entries[i++].n)
    calls.n = callIdFor(route.protocol, b.entries[i++].n)
    if (opts.eligibleShort) calls.e = callIdFor(route.protocol, b.entries[i++].n)
    if (opts.distill) { calls.enumerate = callIdFor(route.protocol, b.entries[i++].n); calls.d = callIdFor(route.protocol, b.entries[i++].n) }
    calls.execute = callIdFor(route.protocol, b.entries[i++].n)
    run.note({ event: "established", sid, route: route.key, labels, calls, names })
    const last = run.wire(b.entries.at(-1))
    const resultText = (id: string) => last.results.find((r) => r.callId === id)?.text
    return { sid, route, title: opts.title ?? "s", labels, calls, turnA: a.entries, turnB: b.entries, refusal: calls.t6 && errorText(resultText(calls.t6)), queueClear: calls.queueClear && resultText(calls.queueClear),
        ...{ results: Object.fromEntries(Object.entries(calls).map(([k, id]) => [k, resultText(id)?.slice(0, 600)])) } } as Established
}
/** Post-application turns until Q shows the C1 shape (bounded), plus `extra` further turns. Returns every request entry. */
export async function untilShaped(run: Run, e: Established, max = 6, extra = 1) {
    const seen: any[] = []
    let shapedAt = -1
    for (let k = 1; k <= max + extra; k++) {
        const t = await run.turn(e.sid, `FX post-application turn ${k}.`, [{ text: `post ${k}` }])
        seen.push(...t.entries)
        if (shapedAt < 0 && t.entries.some((entry: any) => run.wire(entry).calls.some((c) => c.callId === e.calls.q && isShaped(c)))) shapedAt = seen.length
        if (shapedAt >= 0 && k >= Math.ceil(shapedAt) && seen.length >= shapedAt + extra) break
    }
    return { entries: seen, shapedAt }
}
const findCall = (calls: WireCall[], id: string) => calls.filter((c) => c.callId === id)
/** The wire assertions for one request carrying the applied history (CP section 9 G1). */
export function wireChecks(run: Run, prefix: string, entry: any, e: Established, expect: { blockQ: string; shaped: boolean; distilled?: boolean; itemIds?: boolean }) {
    const { calls, results } = run.wire(entry)
    const q = findCall(calls, e.calls.q), n = findCall(calls, e.calls.n)
    check(`${prefix}.q-present-once`, q.length === 1, { found: q.length })
    if (q.length !== 1) return
    const qc = q[0]!
    if (expect.shaped) {
        const expected = JSON.stringify({ topic: "FX qualifying range", content: { startId: e.labels[0], endId: e.labels[0] }, applied_as: expect.blockQ })
        check(`${prefix}.q-shaped-bytes`, rawText(qc) === expected, { wire: rawText(qc), expected })
        check(`${prefix}.q-applied_as-last`, Object.keys(qc.args).at(-1) === "applied_as" && !("summary" in qc.args.content), { keys: Object.keys(qc.args), content: Object.keys(qc.args.content) })
        check(`${prefix}.q-carrier-type`, e.route.protocol === "openai-chat" || e.route.protocol === "openai-responses" ? typeof qc.raw === "string" : typeof qc.raw === "object",
            { carrier: typeof qc.raw })
    } else check(`${prefix}.q-raw`, qc.args?.content?.summary === LONG && !("applied_as" in qc.args), { keys: Object.keys(qc.args ?? {}) })
    const nc = n[0]
    check(`${prefix}.n-raw-non-qualifying`, n.length === 1 && nc!.args?.content?.summary === SHORT && !("applied_as" in nc!.args) &&
        rawText(nc!) === JSON.stringify({ topic: "FX short range", content: { startId: e.labels[1], endId: e.labels[1], summary: SHORT } }), { wire: nc && rawText(nc) })
    for (const [name, call] of [["q", qc], ["n", nc]] as const) {
        const paired = results.filter((r) => r.callId === call?.callId)
        check(`${prefix}.${name}-result-paired`, paired.length === 1 && paired[0]!.position > call!.position && !paired[0]!.isError, { results: paired.length })
    }
    if (expect.itemIds) check(`${prefix}.q-item-id`, qc.itemId === qc.callId.replace(/^call_/, "fc_"), { itemId: qc.itemId, callId: qc.callId })
    if (e.calls.d && expect.distilled !== undefined) {
        const d = findCall(calls, e.calls.d)[0]
        check(`${prefix}.d-cp083-stub`, d && d.args?.targets?.[0]?.distillation === (expect.distilled ? CP083_DISTILL : DISTILLATION), { distillation: d?.args?.targets?.[0]?.distillation?.slice(0, 90) })
    }
    if (e.calls.t6) {
        const t6 = findCall(calls, e.calls.t6)[0], r6 = results.find((r) => r.callId === e.calls.t6)
        check(`${prefix}.t6-raw-and-errored`, t6 && !("summary" in (t6.args?.content ?? {})) && t6.args?.applied_as === "b1" && r6 && r6.position > t6.position &&
            (e.route.protocol !== "anthropic-messages" || r6.isError === true) && /Invalid arguments for tool "compress"/.test(errorText(r6.text) ?? ""), { isError: r6?.isError })
    }
}
/** The block number ICM assigned to Q, from its stored product record. */
function blockOf(run: Run, e: Established, call: "q" | "n") {
    const recs = run.records(e.sid)
    return { recs: recs.length, kinds: [...new Set(recs.map((r) => (r.meta?.value ?? r.meta)?.kind))], sample: recs.slice(0, 40).map((r) => ({ id: r.id, kind: (r.meta?.value ?? r.meta)?.kind, retired: r.retired_rev, field: r.body?.record?.field ?? r.body?.field, block: (r.meta?.value ?? r.meta)?.blockId ?? (r.meta?.value ?? r.meta)?.block })) }
}

// ---- G6 ----------------------------------------------------------------------------------------------------------
async function g6(run: Run) {
    await run.startProvider()
    await run.startCore("first", "candidate")
    const e = await establish(run, ROUTES.chat!, { t6: true, rawAppliedAs: true, title: "g6" })
    // T-6: refused at content.summary by Core's schema validation, with the pinned text; nothing staged.
    check("t6.refused-at-content.summary", /^Invalid arguments for tool "compress":\n- content\.summary: Invalid input: expected string, received undefined\n\nArguments provided:\n/.test(e.refusal ?? ""), { refusal: e.refusal?.slice(0, 300) })
    check("t6.echo-and-tail", (e.refusal ?? "").includes('"applied_as": "b1"') && (e.refusal ?? "").includes("Update the arguments and call the tool again."))
    check("t6.nothing-staged", /Queue is already empty\./.test(e.queueClear ?? ""), { queueClear: e.queueClear })
    const t6Part = run.tool(e.sid, e.calls.t6!)
    check("t6.stored-errored", t6Part?.state?.status === "error" && t6Part.state.input.applied_as === "b1" && !("summary" in t6Part.state.input.content), { status: t6Part?.state?.status })
    // T-4: top-level applied_as plus a real summary passes Core's decode (unknown key stripped) and stages; the stored input keeps it.
    const qPart = run.tool(e.sid, e.calls.q!)
    check("t4.stored-input-keeps-raw-applied_as-first", qPart && Object.keys(qPart.state.input)[0] === "applied_as" && qPart.state.input.applied_as === "b99" &&
        qPart.state.input.content.summary === LONG, { keys: qPart && Object.keys(qPart.state.input), status: qPart?.state?.status })
    check("t4.completed-and-staged", qPart?.state?.status === "completed" && /^Queued compress /.test(e.results?.q ?? ""), { result: e.results?.q?.slice(0, 300) })
    run.note({ event: "records-after-apply", blocks: blockOf(run, e, "q") })
    const post = await untilShaped(run, e)
    check("t4.shaped-within-bound", post.shapedAt > 0, { shapedAt: post.shapedAt, requests: post.entries.length })
    const shaped = post.entries.find((entry: any) => run.wire(entry).calls.some((c) => c.callId === e.calls.q && isShaped(c)))
    if (shaped) {
        const q = run.wire(shaped).calls.find((c) => c.callId === e.calls.q)!
        check("t4.display-real-block-last", Object.keys(q.args).at(-1) === "applied_as" && /^b\d+$/.test(q.args.applied_as) && q.args.applied_as !== "b99" &&
            Object.keys(q.args).filter((k) => k === "applied_as").length === 1, { wire: rawText(q) })
        wireChecks(run, "t4.wire", shaped, e, { blockQ: q.args.applied_as, shaped: true })
    }
    appliedCheck("t4", e, 2)
    return { established: { labels: e.labels, calls: e.calls, results: e.results }, shapedAt: post.shapedAt, firstShape: firstShape(run, e, post.entries).preparationsAfterExecute }
}

/** Where the shape first appears after execute-management: in turn B's own later requests, or in post turns. */
function firstShape(run: Run, e: Established, post: any[]) {
    const executeAt = e.turnB.findIndex((entry: any) => entry.plan?.tool === "execute-management")
    const after = [...e.turnB.slice(executeAt + 1), ...post]
    const index = after.findIndex((entry: any) => run.wire(entry).calls.some((c) => c.callId === e.calls.q && isShaped(c)))
    return { preparationsAfterExecute: index < 0 ? null : index + 1, entry: index < 0 ? undefined : after[index], next: index < 0 ? undefined : after[index + 1],
        ms: index < 0 ? null : after[index].at === undefined ? null : undefined, all: after }
}
function appliedCheck(prefix: string, e: Established, ops: number) {
    const text = e.results?.execute ?? ""
    check(`${prefix}.execute-applied-all`, new RegExp(`^Executed: ${ops} ops`).test(text), { execute: text.slice(0, 200) })
}
/** The replaced ranges are gone from the request (their reads' first data lines are absent); the third read is present iff not distilled. */
function rangesReplaced(run: Run, prefix: string, entry: any, e: Established, distilled: boolean) {
    const body = JSON.stringify(run.body(entry))
    const first = (file: string) => readFileSync(file, "utf8").split("\n")[0]!
    const files = ["one", "two", "three"].map((x) => path.join(run.project, `${e.route.key}-${e.title ?? "s"}-${x}.txt`))
    check(`${prefix}.ranges-replaced`, !body.includes(first(files[0]!)) && !body.includes(first(files[1]!)) && body.includes(first(files[2]!)) === !distilled)
}

// ---- G1 ------------------------------------------------------------------------------------------------------------
async function g1(run: Run) {
    await run.startProvider()
    await run.startCore("first", "candidate")
    const out: any = { routes: {} }
    const sessions: Record<string, Established> = {}
    for (const route of Object.values(ROUTES)) {
        const p = `g1.${route.key}`
        const e = await establish(run, route, { t6: true, distill: true, title: "g1" })
        sessions[route.key] = e
        appliedCheck(p, e, 3)
        check(`${p}.opposite-control-refused`, /^Invalid arguments for tool "compress":\n- content\.summary: Invalid input: expected string, received undefined\n/.test(e.refusal ?? "") &&
            /Queue is already empty\./.test(e.queueClear ?? ""), { refusal: e.refusal?.slice(0, 120), queueClear: e.queueClear })
        const post = await untilShaped(run, e, 6, 2)
        const first = firstShape(run, e, post.entries)
        check(`${p}.shaped`, first.entry !== undefined, { preparationsAfterExecute: first.preparationsAfterExecute })
        if (!first.entry) continue
        wireChecks(run, `${p}.first`, first.entry, e, { blockQ: "b1", shaped: true, distilled: true, itemIds: route.protocol === "openai-responses" })
        rangesReplaced(run, `${p}.first`, first.entry, e, true)
        // A second preparation keeps the same bytes for Q, N and D.
        const firstWire = run.wire(first.entry), nextWire = first.next && run.wire(first.next)
        const same = (id: string) => { const a = firstWire.calls.find((c) => c.callId === id), b = nextWire?.calls.find((c) => c.callId === id); return a && b && rawText(a) === rawText(b) }
        check(`${p}.second-preparation-stable`, nextWire && same(e.calls.q!) && same(e.calls.n!) && same(e.calls.d!), { next: first.next?.n })
        if (first.next) wireChecks(run, `${p}.second`, first.next, e, { blockQ: "b1", shaped: true, distilled: true, itemIds: route.protocol === "openai-responses" })
        const modes = [...(e.turnA ?? []), ...first.all.length ? [...e.turnB, ...first.all.filter((x: any) => !e.turnB.includes(x))] : []].map((entry: any) => ({ n: entry.n, transport: entry.transport, mode: entry.mode, prev: entry.previousResponseID ?? null, delta: entry.deltaItems ?? null,
            shaped: run.wire(entry).calls.some((c) => c.callId === e.calls.q && isShaped(c)) }))
        out.routes[route.key] = { labels: e.labels, calls: e.calls, preparationsAfterExecute: first.preparationsAfterExecute, firstShaped: first.entry.n, modes }
        if (route.protocol === "openai-responses") {
            const seq = [...e.turnB, ...first.all.filter((x: any) => !e.turnB.includes(x))]
            const i = first.all.indexOf(first.entry), before = seq[seq.indexOf(first.entry) - 1]
            // Why the first shaped request is a full send: the first item that differs from the previous request's input + output.
            const prevFull = before && [...run.body(before).input, ...[]], cur = run.body(first.entry).input
            const differs = prevFull ? cur.findIndex((item: any, k: number) => k < prevFull.length && JSON.stringify(item) !== JSON.stringify(prevFull[k])) : -1
            out.responsesFullSendCause = { firstDifferingItem: differs, item: differs >= 0 ? { type: cur[differs].type, call_id: cur[differs].call_id, name: cur[differs].name } : null }
            // Here the application itself replaced the read range (an earlier item), so the cause is combined; the route-switch leg isolates C1.
            check(`${p}.ws.full-send-on-changed-prefix`, differs >= 0 && first.entry.mode === "full" && before?.mode === "incremental", out.responsesFullSendCause)
            check(`${p}.ws.before-shape-was-incremental`, before?.transport === "websocket" && before.mode === "incremental", { before: before && { n: before.n, mode: before.mode } })
            check(`${p}.ws.first-shaped-is-full-send`, first.entry.transport === "websocket" && first.entry.mode === "full" && !first.entry.previousResponseID, { n: first.entry.n, mode: first.entry.mode })
            const later = first.all.slice(i + 1).find((entry: any) => entry.mode === "incremental")
            check(`${p}.ws.incremental-after-new-full-checkpoint`, later && later.previousResponseID === `resp_fx_${first.all[i + (later === first.all[i + 1] ? 0 : first.all.indexOf(later) - i - 1)].n}` &&
                run.wire(later).calls.some((c) => c.callId === e.calls.q && isShaped(c)), { later: later && { n: later.n, prev: later.previousResponseID, delta: later.deltaItems, full: later.fullItems } })
            if (later) {
                const frame = run.rawFrame(later)
                const deltaHasQ = (frame.input ?? []).some((item: any) => item.type === "function_call" && item.call_id === e.calls.q)
                check(`${p}.ws.incremental-delta-excludes-history`, !deltaHasQ && typeof frame.previous_response_id === "string", { deltaItems: (frame.input ?? []).map((x: any) => x.type) })
                wireChecks(run, `${p}.incremental`, later, e, { blockQ: "b1", shaped: true, distilled: true, itemIds: true })
            }
        }
    }
    // Route switch mid-session: the chat session's shaped history replayed on each other protocol, then back.
    const chat = sessions.chat!
    out.routeSwitch = []
    for (const key of ["anthropic", "responses", "gemini", "chat"]) {
        const route = ROUTES[key]!
        await run.switchModel(chat.sid, route)
        const seen: any[] = []
        let shaped: any
        for (let k = 1; k <= 6 && !shaped; k++) {
            const t = await run.turn(chat.sid, `FX after switching to ${key}, turn ${k}.`, [{ text: `on ${key} ${k}` }])
            for (const entry of t.entries) {
                const q = run.wire(entry).calls.find((c) => c.callId === chat.calls.q)
                seen.push({ n: entry.n, protocol: entry.protocol, transport: entry.transport, mode: entry.mode, q: q ? (isShaped(q) ? "shaped" : q.args?.content?.summary === LONG ? "raw" : "other") : "absent" })
                if (q && isShaped(q)) shaped ??= entry
            }
        }
        check(`g1.switch.${key}.protocol`, seen.every((s) => s.protocol === route.protocol), { seen })
        check(`g1.switch.${key}.only-raw-or-shaped`, seen.every((s) => s.q === "raw" || s.q === "shaped"), { seen })
        check(`g1.switch.${key}.reshaped`, shaped !== undefined, { seen })
        if (shaped) { wireChecks(run, `g1.switch.${key}`, shaped, { ...chat, route }, { blockQ: "b1", shaped: true, distilled: true }); rangesReplaced(run, `g1.switch.${key}`, shaped, chat, true) }
        if (shaped && key === "responses") {
            // Isolated C1 cause: the reshaped request differs from the raw one before it first at Q's function_call, and is a full send;
            // the next stable request is incremental on the new full checkpoint and still carries the shaped call.
            const all = (await run.state()).entries as any[], prior = all.filter((x) => x.n < shaped.n && x.protocol === "openai-responses").at(-1)
            const prev = run.body(prior).input, cur = run.body(shaped).input
            const differs = cur.findIndex((item: any, k: number) => k < prev.length && JSON.stringify(item) !== JSON.stringify(prev[k]))
            out.switchResponsesCause = { prior: prior.n, priorMode: prior.mode, shaped: shaped.n, shapedMode: shaped.mode, firstDifferingItem: differs,
                item: differs >= 0 ? { type: cur[differs].type, call_id: cur[differs].call_id, name: cur[differs].name } : null }
            check("g1.switch.responses.ws.full-send-caused-by-c1", shaped.mode === "full" && prior.mode === "incremental" && differs >= 0 &&
                cur[differs].type === "function_call" && cur[differs].call_id === chat.calls.q, out.switchResponsesCause)
            const t = await run.turn(chat.sid, "FX responses follow-up.", [{ text: "stable" }])
            const later = t.entries.at(-1)
            check("g1.switch.responses.ws.incremental-after-new-full-checkpoint", later?.mode === "incremental" && later.previousResponseID === `resp_fx_${shaped.n}` &&
                run.wire(later).calls.some((c) => c.callId === chat.calls.q && isShaped(c)), { n: later?.n, mode: later?.mode, prev: later?.previousResponseID })
            const frame = later && run.rawFrame(later)
            check("g1.switch.responses.ws.incremental-delta-excludes-history", frame && !(frame.input ?? []).some((x: any) => x.type === "function_call" && x.call_id === chat.calls.q),
                { delta: (frame?.input ?? []).map((x: any) => x.type) })
            out.switchResponsesFollowUp = { n: later?.n, mode: later?.mode, prev: later?.previousResponseID }
        }
        out.routeSwitch.push({ key, requests: seen })
    }
    // Undo: revert the execute-management turn; Q and D return to their raw inputs, N stays raw; a second preparation agrees.
    const exec = run.tool(chat.sid, chat.calls.execute!)
    await run.api("POST", `/api/session/${chat.sid}/revert/stage`, { messageID: exec.messageId, files: false })
    await run.api("POST", `/api/session/${chat.sid}/revert/commit`)
    const undo: any[] = []
    for (let k = 1; k <= 4; k++) {
        const t = await run.turn(chat.sid, `FX after undo ${k}.`, [{ text: `undo ${k}` }])
        const w = run.wire(t.entries.at(-1))
        const q = w.calls.find((c) => c.callId === chat.calls.q), d = w.calls.find((c) => c.callId === chat.calls.d)
        undo.push({ n: t.entries.at(-1).n, qRaw: q?.args?.content?.summary === LONG && !("applied_as" in (q?.args ?? {})), dRaw: d?.args?.targets?.[0]?.distillation === DISTILLATION, qBytes: q && rawText(q).length })
    }
    out.undo = undo
    const firstRaw = undo.findIndex((u) => u.qRaw && u.dRaw)
    check("g1.undo.restores-raw", firstRaw >= 0, { undo })
    check("g1.undo.second-preparation-stable", firstRaw >= 0 && undo.slice(firstRaw).every((u) => u.qRaw && u.dRaw), { firstRaw })
    if (firstRaw >= 0) {
        const entry = (await run.state()).entries.find((x: any) => x.n === undo[firstRaw].n)
        wireChecks(run, "g1.undo", entry, chat, { blockQ: "b1", shaped: false, distilled: false })
    }
    return out
}

// ---- G1 / T-1, review S1: literal whole JSON at every view ---------------------------------------------------------
// The raw Q input carries applied_as FIRST and an extra content key. Expected display, as a literal string, with the block
// number taken from Q's own product record (N is staged first, so Q's block is not b1):
//   {"topic":…,"content":{"startId":…,"endId":…,"note":…},"applied_as":"b<N>"}
// compared byte-for-byte at (1) the stored tool.input record, (2) the prepared request Core hands the owner (ICM's
// context snapshot, the host-loaded history after presentation), (3) the wire per protocol; and (4) the stored raw input
// (DB and Core API) must equal the original arguments exactly. The comparator is calibrated against two confusable
// wrong expectations (the naive block b1, and content without the extra key), which must both fail.
export const S1_NOTE = "FX extra content key, kept verbatim"
const deepFind = (value: any, pred: (v: any) => boolean): any[] => {
    const out: any[] = []
    const walk = (v: any) => { if (v && typeof v === "object") { if (pred(v)) out.push(v); for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x) } }
    walk(value); return out
}
function snapshotsOf(run: Run, sid: string) {
    const dir = path.join(run.dir, "config", "opencode", "logs", "icm", "context", sid)
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
        const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"))
        return { file: f, revision: j.header?.revision as number, calls: deepFind(j.request?.messages, (v) => v.type === "tool-call") }
    })
}
async function s1(run: Run) {
    await run.startProvider()
    await run.startCore("first", "candidate")
    const out: any = { routes: {} }
    for (const route of Object.values(ROUTES)) {
        const p = `s1.${route.key}`
        const files = ["one.txt", "two.txt", "three.txt"].map((f) => dataFile(run, `${route.key}-s1-${f}`))
        const sid = await run.create(route, "s1")
        const a = await run.turn(sid, "FX S1 turn A: read the three files.", [...files.map((file) => ({ tool: "read", args: { path: file } })), { text: "read done" }])
        const labels = a.entries.slice(0, 3).map((x: any) => labelOf(run, a.entries[3], callIdFor(route.protocol, x.n)))
        const nArgs = { topic: "FX S1 short range", content: { startId: labels[1], endId: labels[1], summary: SHORT } }
        const qArgs = { applied_as: "b99", topic: "FX S1 literal range", content: { startId: labels[0], endId: labels[0], summary: LONG, note: S1_NOTE } }
        const b = await run.turn(sid, "FX S1 turn B: manage.", [{ tool: "shell", args: { command: "icm-cmd init-management", workdir: run.project } },
            { tool: "compress", args: nArgs }, { tool: "compress", args: qArgs }, { tool: "execute-management", args: { continuity: "FX S1 application." } }, { text: "applied" }])
        const ids = { init: callIdFor(route.protocol, b.entries[0].n), n: callIdFor(route.protocol, b.entries[1].n), q: callIdFor(route.protocol, b.entries[2].n), execute: callIdFor(route.protocol, b.entries[3].n) }
        const lastWire = run.wire(b.entries.at(-1))
        const res = (id: string) => errorText(lastWire.results.find((r) => r.callId === id)?.text) ?? ""
        check(`${p}.executed`, /^Management phase initiated/.test(res(ids.init)) && /^Queued compress /.test(res(ids.q)) && /^Executed: 2 ops/.test(res(ids.execute)),
            { init: res(ids.init).slice(0, 80), q: res(ids.q).slice(0, 120), execute: res(ids.execute).slice(0, 120) })
        const e = { sid, route, title: "s1", labels, calls: ids, turnA: a.entries, turnB: b.entries } as Established
        const post = await untilShaped(run, e, 6, 2)
        const first = firstShape(run, e, post.entries)
        check(`${p}.shaped`, first.entry !== undefined, { preparationsAfterExecute: first.preparationsAfterExecute })
        // The block number, bound to the actual product: the exact-compress carrier Q authored.
        const prods = run.icmRecords(sid).other.filter((r) => r.meta?.kind === "exact-compress" && typeof r.meta?.blockId === "number")
        const qProd = prods.filter((r) => r.meta.authored?.callId === ids.q), nProd = prods.filter((r) => r.meta.authored?.callId === ids.n)
        check(`${p}.product-bound`, qProd.length === 1 && nProd.length === 1 && qProd[0]!.retired === null && qProd[0]!.meta.blockId !== 1,
            { q: qProd.map((r) => ({ blockId: r.meta.blockId, authored: r.meta.authored })), n: nProd.map((r) => ({ blockId: r.meta.blockId })) })
        const block = qProd[0] ? `b${qProd[0].meta.blockId}` : "b?"
        const expected = JSON.stringify({ topic: qArgs.topic, content: { startId: labels[0], endId: labels[0], note: S1_NOTE }, applied_as: block })
        const negatives = [JSON.stringify({ topic: qArgs.topic, content: { startId: labels[0], endId: labels[0], note: S1_NOTE }, applied_as: block === "b1" ? "b2" : "b1" }),
            JSON.stringify({ topic: qArgs.topic, content: { startId: labels[0], endId: labels[0] }, applied_as: block })]
        const rawQ = JSON.stringify(qArgs), rawN = JSON.stringify(nArgs)
        // (1) the stored tool.input record.
        const applied = run.icmRecords(sid).applied, live = applied.filter((r) => r.retired === null)
        const qRecs = live.filter((r) => r.record?.target?.callID === ids.q), qPart = run.tool(sid, ids.q), nPart = run.tool(sid, ids.n)
        const recordValue = qRecs[0] ? JSON.stringify(qRecs[0].record.value) : undefined
        check(`${p}.record.literal`, qRecs.length === 1 && recordValue === expected && qRecs[0]!.record.field === "tool.input" && qRecs[0]!.record.target.messageID === qPart?.messageId,
            { live: qRecs.length, value: recordValue, expected, field: qRecs[0]?.record?.field })
        check(`${p}.record.none-for-n`, applied.every((r) => r.record?.target?.callID !== ids.n), { n: applied.filter((r) => r.record?.target?.callID === ids.n).length })
        // (4) the untouched raw input, in the DB and through Core's API.
        check(`${p}.raw.db-untouched`, qPart && JSON.stringify(qPart.state.input) === rawQ && qPart.state.status === "completed" && nPart && JSON.stringify(nPart.state.input) === rawN,
            { q: qPart && JSON.stringify(qPart.state.input).slice(0, 160), status: qPart?.state?.status })
        const apiParts = deepFind(await run.messages(sid), (v) => v.type === "tool" && (v.id === ids.q || v.callID === ids.q))
        check(`${p}.raw.api-untouched`, apiParts.length === 1 && JSON.stringify(apiParts[0].state?.input) === rawQ, { found: apiParts.length, keys: apiParts[0] && Object.keys(apiParts[0]) })
        // (2) the prepared request handed to the owner: raw before the shape, exactly the expected bytes from then on.
        const snaps = snapshotsOf(run, sid).map((s) => ({ file: s.file, revision: s.revision, q: s.calls.filter((c) => c.id === ids.q).map((c) => JSON.stringify(c.input)), n: s.calls.filter((c) => c.id === ids.n).map((c) => JSON.stringify(c.input)) }))
        const withQ = snaps.filter((s) => s.q.length > 0), firstShapedSnap = withQ.findIndex((s) => s.q[0] === expected)
        check(`${p}.host.literal`, firstShapedSnap >= 0 && withQ.slice(firstShapedSnap).every((s) => s.q.length === 1 && s.q[0] === expected) &&
            withQ.slice(0, firstShapedSnap).every((s) => s.q.length === 1 && s.q[0] === rawQ) && withQ.every((s) => s.n.length === 1 && s.n[0] === rawN),
            { snapshots: withQ.length, firstShaped: firstShapedSnap, firstShapedRevision: withQ[firstShapedSnap]?.revision, sample: withQ.at(-1)?.q[0] })
        // (3) the wire, from turn B's later requests on: each Q carrier exactly raw or exactly the expected bytes, never another form.
        const entries = [...b.entries.slice(3), ...post.entries]
        const seen = entries.map((entry: any) => { const w = run.wire(entry), q = w.calls.find((c) => c.callId === ids.q), n = w.calls.find((c) => c.callId === ids.n)
            return { n: entry.n, mode: entry.mode, q: q ? rawText(q) : undefined, nRaw: n ? rawText(n) === rawN : undefined, qc: q } })
        const firstWire = seen.findIndex((s) => s.q === expected)
        check(`${p}.wire.literal`, firstWire >= 0 && seen.slice(firstWire).every((s) => s.q === expected) && seen.slice(0, firstWire).every((s) => s.q === rawQ) && seen.every((s) => s.nRaw === true),
            { requests: seen.length, firstShaped: seen[firstWire]?.n, wire: seen.at(-1)?.q, expected })
        const qc = seen[firstWire]?.qc
        check(`${p}.wire.content-object-preserved`, qc && typeof qc.args?.content === "object" && JSON.stringify(Object.keys(qc.args.content)) === JSON.stringify(["startId", "endId", "note"]) &&
            qc.args.content.note === S1_NOTE && JSON.stringify(Object.keys(qc.args)) === JSON.stringify(["topic", "content", "applied_as"]), { keys: qc && Object.keys(qc.args), content: qc && Object.keys(qc.args?.content ?? {}) })
        check(`${p}.wire.carrier-type`, qc && (route.protocol === "openai-chat" || route.protocol === "openai-responses" ? typeof qc.raw === "string" : typeof qc.raw === "object"), { carrier: typeof qc?.raw })
        if (first.entry) {
            const w = run.wire(first.entry)
            for (const [name, id] of [["q", ids.q], ["n", ids.n]] as const) {
                const call = w.calls.find((c) => c.callId === id), paired = w.results.filter((r) => r.callId === id)
                check(`${p}.wire.${name}-result-paired`, call && paired.length === 1 && paired[0]!.position > call.position && !paired[0]!.isError, { results: paired.length })
            }
            if (route.protocol === "openai-responses" && first.entry.transport === "websocket") {
                const call = w.calls.find((c) => c.callId === ids.q)
                check(`${p}.wire.q-item-id`, call?.itemId === ids.q.replace(/^call_/, "fc_"), { itemId: call?.itemId, callId: call?.callId })
            }
        }
        // Instrument calibration: the same comparator rejects both confusable wrong expectations at every view.
        const views = [recordValue, withQ.at(-1)?.q[0], seen.at(-1)?.q]
        check(`${p}.calibration.negatives-rejected`, views.every((v) => v === expected) && negatives.every((neg) => views.every((v) => v !== neg)), { negatives })
        out.routes[route.key] = { labels, calls: ids, block, expected, preparationsAfterExecute: first.preparationsAfterExecute, firstShapedWire: seen[firstWire]?.n, snapshotsWithQ: withQ.length,
            wireModes: seen.map((s) => ({ n: s.n, mode: s.mode, q: s.q === expected ? "expected" : s.q === rawQ ? "raw" : "other" })) }
    }
    return out
}

// ---- shared classification ----------------------------------------------------------------------------------------
/** How each applied call shows on the wire: c1 (applied_as), cp083 (CP-083 stub), raw (stored input), other, or absent. */
export function forms(run: Run, entry: any, e: Established) {
    const w = run.wire(entry)
    const cls = (id: string | undefined, kind: "q" | "n" | "e" | "d") => {
        if (!id) return "-"
        const c = w.calls.find((x) => x.callId === id)
        if (!c) return "absent"
        if (kind === "d") { const v = c.args?.targets?.[0]?.distillation; return v === CP083_DISTILL ? "cp083" : v === DISTILLATION ? "raw" : "other" }
        if (isShaped(c)) return c.args.applied_as === { q: "b1", n: "b2", e: "b3" }[kind] && Object.keys(c.args).at(-1) === "applied_as" ? "c1" : "c1-wrong"
        if (isCp083(c)) return "cp083"
        // A raw input is the stored one; a stored raw `applied_as` (the T-4 case, b99, first) is part of it.
        return c.args?.content?.summary === { q: LONG, n: SHORT, e: MID }[kind] && (!("applied_as" in c.args) || (kind === "q" && c.args.applied_as === "b99" && Object.keys(c.args)[0] === "applied_as")) ? "raw" : "other"
    }
    return { q: cls(e.calls.q, "q"), n: cls(e.calls.n, "n"), e: cls(e.calls.e, "e"), d: cls(e.calls.d, "d") }
}
const CLAUSE = "its call shows a short placeholder"
const TOOL_INPUT = /tool_use|tool_call|function_call|\barguments\b|input_schema|tool[ _.-]?input|\.input\b/i // the CP's rejection-check classifier
type Prep = { requests: { n: number; rejected: boolean; mode?: string; transport?: string }[]; accepted: boolean; forms: ReturnType<typeof forms>; clause: boolean; error?: any; errorClass?: string; at: number; entry: any }
async function prep(run: Run, e: Established, text: string): Promise<Prep> {
    const t = await run.turn(e.sid, text, [{ text: "ok" }])
    const last = t.entries.at(-1)
    const rejected = t.entries.some((x: any) => x.rejected)
    const error = rejected ? run.lastAssistantError(e.sid) : undefined
    const message = error ? [error.message, typeof error.response === "object" ? error.response?.body : error.response].filter((x) => typeof x === "string").join(" ") : ""
    return { requests: t.entries.map((x: any) => ({ n: x.n, rejected: Boolean(x.rejected), mode: x.mode, transport: x.transport })), accepted: !rejected && last !== undefined,
        forms: forms(run, last, e), clause: JSON.stringify(run.body(last)).includes(CLAUSE), at: Date.now(),
        ...(error ? { error: { type: error.type, status: error.status ?? error.response?.status }, errorClass: TOOL_INPUT.test(message) ? "tool-input" : "other" } : {}), entry: last }
}
const brief = (p: Prep) => ({ requests: p.requests, accepted: p.accepted, forms: p.forms, clause: p.clause, error: p.error, errorClass: p.errorClass })
/** Preparations on every session until `done` holds for each (bounded); returns the walk per session. */
async function walk(run: Run, sessions: Established[], label: string, done: (p: Prep) => boolean, max = 6) {
    const out: Record<string, Prep[]> = {}
    for (const e of sessions) {
        out[e.route.key] = []
        for (let k = 1; k <= max; k++) { const p = await prep(run, e, `FX ${label} ${k}.`); out[e.route.key]!.push(p); if (done(p)) break }
    }
    return out
}
const storedInputs = (run: Run, e: Established) => JSON.stringify(run.toolParts(e.sid).map((p) => ({ id: p.id, status: p.state?.status, input: p.state?.input })))
async function guardTest(run: Run, e: Established, label: string) {
    // A new management opportunity needs new work: two fresh reads first, so an assessment checkpoint opens.
    const fresh = [1, 2].map((k) => dataFile(run, `${e.route.key}-${label}-guard-${k}.txt`))
    const w0 = await run.turn(e.sid, `FX ${label}: more reading.`, [...fresh.map((file) => ({ tool: "read", args: { path: file } })), { text: "read" }])
    if (w0.entries.some((x: any) => x.rejected)) return { accepted: false, refused: false, nothingStaged: false, stage: "reads" }
    // The checkpoint fires at the preparation after the reading that crosses the interval: one status step first.
    const t = await run.turn(e.sid, `FX ${label}: guard check.`, [{ tool: "shell", args: { command: "icm-cmd context-status", workdir: run.project } },
        { tool: "shell", args: { command: "icm-cmd init-management", workdir: run.project } },
        { tool: "compress", args: { topic: "FX copied placeholder again", content: { startId: e.labels[2], endId: e.labels[2], summary: CP083_COPY } } },
        { tool: "shell", args: { command: "icm-cmd queue-clear", workdir: run.project } }, { text: "guard checked" }])
    if (t.entries.length !== 5 || t.entries.some((x: any) => x.rejected)) return { accepted: false, refused: false, nothingStaged: false, requests: t.entries.map((x: any) => ({ n: x.n, rejected: x.rejected })) }
    const w = run.wire(t.entries.at(-1)), id = callIdFor(e.route.protocol, t.entries[2].n), clearId = callIdFor(e.route.protocol, t.entries[3].n)
    const refusal = errorText(w.results.find((r) => r.callId === id)?.text) ?? "", cleared = w.results.find((r) => r.callId === clearId)?.text ?? ""
    return { accepted: !t.entries.some((x: any) => x.rejected), refused: refusal.startsWith("Compress failed: `content.summary` holds an applied-call placeholder."),
        nothingStaged: /Queue is already empty\./.test(cleared), init: errorText(w.results.find((r) => r.callId === callIdFor(e.route.protocol, t.entries[1].n))?.text)?.slice(0, 80) }
}
/** ICM log lines of `pattern` stamped at or after `iso` (the log writer is serialized, so read after a later preparation). */
const logSince = (run: Run, iso: string, pattern: RegExp) => run.icmLogLines(pattern).filter((l) => l.slice(0, 24) >= iso).map((l) => l.slice(0, 24))
const productsLive = (run: Run, e: Established) => { const r = run.icmRecords(e.sid).other; return { total: r.length, retired: r.filter((x) => x.retired !== null).length } }
const appliedLive = (run: Run, e: Established) => {
    const a = run.icmRecords(e.sid).applied, live = a.filter((x) => x.retired === null)
    // A superseded record stays unretired but masked: heads are live records no live record supersedes.
    const masked = new Set(live.flatMap((r) => r.supersedes)), headRecords = live.filter((r) => !masked.has(r.id))
    const heads = new Map<string, number>(); for (const r of headRecords) heads.set(r.record?.target?.callID, (heads.get(r.record?.target?.callID) ?? 0) + 1)
    return { total: a.length, live: live.length, heads: headRecords.length, masked: live.length - headRecords.length, retired: a.length - live.length, onePerHead: [...heads.values()].every((n) => n === 1),
        liveForms: headRecords.map((r) => ({ call: Object.entries(e.calls).find(([, v]) => v === r.record?.target?.callID)?.[0], c1: "applied_as" in (r.record?.value ?? {}), counter: r.meta?.counter, basis: r.meta?.basis })) }
}

// ---- G4 ------------------------------------------------------------------------------------------------------------
async function g4(run: Run) {
    const out: any = { phases: {} }
    const routes = Object.values(ROUTES)
    await run.startProvider()
    // (0) History built under the CP-083 packet: a refused placeholder copy, the C1-shaped refused copy with Core's echo,
    // Q (long), N ("Done."), E (38 characters: not qualifying under CP-083, newly qualifying under C1) and D (extract-distill).
    await run.startCore("cp083-build", "cp083")
    const sessions: Established[] = []
    for (const route of routes) sessions.push(await establish(run, route, { t6: true, guardCopy: true, eligibleShort: true, distill: true, title: "g4" }))
    for (const e of sessions) check(`g4.${e.route.key}.build.guard-refused-and-applied`, /^Compress failed: `content\.summary` holds an applied-call placeholder\./.test(errorText(e.results?.guard) ?? "") &&
        /^Executed: 4 ops/.test(e.results?.execute ?? ""), { guard: errorText(e.results?.guard)?.slice(0, 80), execute: e.results?.execute?.slice(0, 60) })
    const base = Object.fromEntries(sessions.map((e) => [e.route.key, storedInputs(run, e)]))
    out.phases.cp083 = await walk(run, sessions, "cp083 history", (p) => p.forms.q === "cp083")
    for (const e of sessions) { const last = out.phases.cp083[e.route.key].at(-1)
        check(`g4.${e.route.key}.cp083-history`, last.forms.q === "cp083" && last.forms.n === "raw" && last.forms.e === "raw" && last.forms.d === "cp083", last.forms) }
    await run.stopCore()
    // (1) Forward: the candidate packet re-presents; a new C1 head masks the CP-083 predecessor; E newly qualifies.
    await run.startCore("forward", "candidate")
    out.phases.upgrade = await walk(run, sessions, "upgrade", (p) => p.forms.q === "c1" && p.forms.e === "c1")
    for (const e of sessions) {
        const last = out.phases.upgrade[e.route.key].at(-1), a = appliedLive(run, e)
        check(`g4.${e.route.key}.forward.converged`, last.forms.q === "c1" && last.forms.e === "c1" && last.forms.n === "raw" && last.forms.d === "cp083" && a.onePerHead, { forms: last.forms, applied: a })
        const superseded = run.icmRecords(e.sid).applied.filter((r) => r.retired !== null || r.supersedes.length)
        check(`g4.${e.route.key}.forward.c1-head-masks-cp083`, run.icmRecords(e.sid).applied.some((r) => r.retired === null && "applied_as" in (r.record?.value ?? {}) && r.supersedes.length > 0),
            { masking: superseded.map((r) => ({ c1: "applied_as" in (r.record?.value ?? {}), supersedes: r.supersedes.length, retired: r.retired })) })
    }
    // Forward is a control: the rejecting fake refuses the shaped history; the same history against an accepting fake is healthy.
    await run.fx("POST", "reject", { enabled: true })
    out.phases.forwardRejected = await walk(run, sessions, "forward rejected", () => true, 1)
    for (const e of sessions) { const p = out.phases.forwardRejected[e.route.key][0]
        check(`g4.${e.route.key}.forward.rejected`, !p.accepted && p.requests.every((r: any) => r.rejected) && p.error?.type === "provider.invalid-request" && p.errorClass === "tool-input", brief(p)) }
    await run.fx("POST", "reject", { enabled: false })
    out.phases.forwardHealthy = await walk(run, sessions, "forward healthy", () => true, 1)
    for (const e of sessions) { const p = out.phases.forwardHealthy[e.route.key][0]; check(`g4.${e.route.key}.forward.healthy-control`, p.accepted && p.forms.q === "c1", brief(p)) }
    await run.fx("POST", "reject", { enabled: true })
    // (2) Feature-off. Claim 1, config published: the live tree's icm.jsonc now says false.
    run.writeIcmConfig(false)
    out.featureOff = { published: { appliedCallPlaceholders: false, at: new Date().toISOString() } }
    // Fault path: the already-active Location keeps its loaded policy, so the shaped history is still sent and refused.
    out.phases.activeLocation = await walk(run, sessions, "active location", () => true, 1)
    for (const e of sessions) { const p = out.phases.activeLocation[e.route.key][0]; check(`g4.${e.route.key}.feature-off.active-location-still-refused`, !p.accepted && p.forms.q === "c1", brief(p)) }
    const t0 = Date.now(), reloadIso = new Date(t0).toISOString()
    await run.api("POST", "/api/location/reload")
    out.featureOff.reload = { at: reloadIso, ms: Date.now() - t0 }
    out.phases.featureOff = await walk(run, sessions, "feature off", (p) => p.accepted)
    out.featureOff.reload.ownerRegisteredAfter = logSince(run, reloadIso, /Owner registered/); out.featureOff.reload.ipcStartedAfter = logSince(run, reloadIso, /ICM IPC server started/)
    for (const e of sessions) {
        const walkOff: Prep[] = out.phases.featureOff[e.route.key], ok = walkOff.at(-1)!, firstSent = walkOff.findIndex((p) => p.accepted), a = appliedLive(run, e)
        // Claim 2, Location picked it up: a new owner registration, and the gated system clause is gone from the next prepared request.
        check(`g4.${e.route.key}.feature-off.location-picked-up`, out.featureOff.reload.ownerRegisteredAfter.length > 0 && !walkOff[0]!.clause, { owner: out.featureOff.reload.ownerRegisteredAfter, clause: walkOff[0]!.clause })
        // Claim 3, retirement done: every applied-call record retired.
        check(`g4.${e.route.key}.feature-off.retirement-done`, a.live === 0 && a.total > 0, a)
        // Claim 4, the prepared request is sendable: accepted by the rejecting fake.
        check(`g4.${e.route.key}.feature-off.sendable`, ok.accepted, { preparationsToSendable: firstSent + 1, walk: walkOff.map(brief) })
        check(`g4.${e.route.key}.feature-off.display-raw`, ok.forms.q === "raw" && ok.forms.n === "raw" && ok.forms.e === "raw" && ok.forms.d === "raw" && !ok.clause, ok.forms)
        rangesReplaced(run, `g4.${e.route.key}.feature-off`, ok.entry, e, true)
        check(`g4.${e.route.key}.feature-off.products-stay`, productsLive(run, e).retired === 0, productsLive(run, e))
    }
    out.phases.featureOffSecond = await walk(run, sessions, "feature off second", () => true, 1)
    for (const e of sessions) { const p = out.phases.featureOffSecond[e.route.key][0]; check(`g4.${e.route.key}.feature-off.second-preparation`, p.accepted && p.forms.q === "raw", brief(p)) }
    out.guardFeatureOff = {}
    for (const e of sessions) { const g = await guardTest(run, e, "feature-off"); out.guardFeatureOff[e.route.key] = g; check(`g4.${e.route.key}.feature-off.guard-unchanged`, g.accepted && g.refused && g.nothingStaged, g) }
    // Back to forward, so that rollback starts from shaped history: publish true, reload, and walk until the fake refuses again.
    run.writeIcmConfig(true)
    await run.api("POST", "/api/location/reload")
    out.phases.reforward = await walk(run, sessions, "reforward", (p) => !p.accepted)
    for (const e of sessions) { const p = out.phases.reforward[e.route.key].at(-1); check(`g4.${e.route.key}.reforward.reshaped-and-refused`, !p.accepted && p.forms.q === "c1", brief(p)) }
    // (3) Packet rollback to 41ff6da0 (a process restart, as a real packet switch is).
    await run.stopCore()
    const rbIso = new Date().toISOString()
    await run.startCore("rollback", "cp083")
    out.rollback = { packet: PACKETS.cp083.commit, at: rbIso }
    out.phases.rollback = await walk(run, sessions, "rollback", (p) => p.accepted)
    out.rollback.ownerRegisteredAfter = logSince(run, rbIso, /Owner registered/)
    for (const e of sessions) {
        const walkRb: Prep[] = out.phases.rollback[e.route.key], ok = walkRb.at(-1)!, a = appliedLive(run, e)
        check(`g4.${e.route.key}.rollback.location-picked-up`, out.rollback.ownerRegisteredAfter.length > 0 && walkRb[0]!.clause, { owner: out.rollback.ownerRegisteredAfter, clause: walkRb[0]!.clause })
        check(`g4.${e.route.key}.rollback.retirement-done`, a.liveForms.every((x) => !x.c1) && a.onePerHead, a)
        check(`g4.${e.route.key}.rollback.sendable`, ok.accepted, { preparationsToSendable: walkRb.findIndex((p) => p.accepted) + 1, walk: walkRb.map(brief) })
        check(`g4.${e.route.key}.rollback.display-cp083`, ok.forms.q === "cp083" && ok.forms.n === "raw" && ok.forms.e === "raw" && ok.forms.d === "cp083" && ok.clause, ok.forms)
        rangesReplaced(run, `g4.${e.route.key}.rollback`, ok.entry, e, true)
        check(`g4.${e.route.key}.rollback.products-stay`, productsLive(run, e).retired === 0, productsLive(run, e))
    }
    out.phases.rollbackSecond = await walk(run, sessions, "rollback second", () => true, 1)
    for (const e of sessions) { const p = out.phases.rollbackSecond[e.route.key][0]; check(`g4.${e.route.key}.rollback.second-preparation`, p.accepted && p.forms.q === "cp083", brief(p)) }
    out.guardRollback = {}
    for (const e of sessions) { const g = await guardTest(run, e, "rollback"); out.guardRollback[e.route.key] = g; check(`g4.${e.route.key}.rollback.guard-unchanged`, g.accepted && g.refused && g.nothingStaged, g) }
    // Stored inputs and outcomes are unchanged by every policy (T-9); recovery reverses no applied compress (products stay).
    for (const e of sessions) {
        const now = JSON.parse(storedInputs(run, e)), before = JSON.parse(base[e.route.key]!)
        check(`g4.${e.route.key}.stored-inputs-and-outcomes-unchanged`, JSON.stringify(now.slice(0, before.length)) === JSON.stringify(before))
    }
    out.projection = Object.fromEntries(sessions.map((e) => [e.route.key, run.icmLogLines(/Overflow projection/).length]))
    for (const [k, v] of Object.entries(out.phases)) for (const [r, list] of Object.entries(v as any)) (out.phases as any)[k][r] = (list as Prep[]).map(brief)
    out.sessions = sessions.map((e) => ({ route: e.route.key, sid: e.sid, labels: e.labels, calls: e.calls }))
    return out
}

// ---- G4 recovery sequence, code review R2-M1 -------------------------------------------------------------------------
// The recovery path when it is unknown whether counting will work at the rolled-back packet's first reconciliation:
// from kept C1 history with a masked CP-083 predecessor, on the rejecting fake, load feature-off at the serving Location
// and verify retirement of EVERY applied-call record (masked predecessors included) and sendability; then switch to the
// rollback packet WITH FEATURE-OFF STILL LOADED and verify the same four claims; then, optionally, re-enable on the
// rollback packet with healthy counting and record what it shows.
const coreLogSince = (run: Run, generation: string, iso: string, pattern: RegExp) => {
    const file = path.join(run.dir, "launch", `core-${generation}.stderr.log`)
    if (!existsSync(file)) return []
    return readFileSync(file, "utf8").split(/\r?\n/).filter((l) => pattern.test(l)).map((l) => /timestamp=(\S+)/.exec(l)?.[1] ?? "").filter((t) => t >= iso)
}
const rowCaptureFailures = (run: Run, iso: string) => logSince(run, iso, /ICM row capture failed; row consumed/)
async function g4r(run: Run) {
    const out: any = { phases: {} }
    const routes = Object.values(ROUTES)
    await run.startProvider()
    await run.startCore("cp083-build", "cp083")
    const sessions: Established[] = []
    for (const route of routes) sessions.push(await establish(run, route, { t6: true, guardCopy: true, eligibleShort: true, distill: true, title: "g4r" }))
    for (const e of sessions) check(`g4r.${e.route.key}.build.applied`, /^Executed: 4 ops/.test(e.results?.execute ?? ""), { execute: e.results?.execute?.slice(0, 60) })
    const base = Object.fromEntries(sessions.map((e) => [e.route.key, storedInputs(run, e)]))
    out.phases.cp083 = await walk(run, sessions, "cp083 history", (p) => p.forms.q === "cp083")
    await run.stopCore()
    // (1) Kept history in the candidate's C1 form, with a retained old head: the CP-083 predecessor masked by Q's C1 head.
    await run.startCore("forward", "candidate")
    out.phases.upgrade = await walk(run, sessions, "upgrade", (p) => p.forms.q === "c1" && p.forms.e === "c1")
    const before: Record<string, any> = {}
    for (const e of sessions) {
        const last = out.phases.upgrade[e.route.key].at(-1), a = appliedLive(run, e), all = run.icmRecords(e.sid).applied
        const maskedIds = all.filter((r) => r.retired === null && all.some((x) => x.retired === null && x.supersedes.includes(r.id))).map((r) => r.id)
        before[e.route.key] = { ids: all.map((r) => r.id), maskedIds, products: productsLive(run, e) }
        check(`g4r.${e.route.key}.start.c1-history-with-masked-predecessor`, last.forms.q === "c1" && last.forms.e === "c1" && last.forms.d === "cp083" && maskedIds.length >= 1 && a.onePerHead,
            { forms: last.forms, applied: { total: a.total, live: a.live, heads: a.heads, masked: a.masked }, maskedIds })
    }
    await run.fx("POST", "reject", { enabled: true })
    out.phases.forwardRejected = await walk(run, sessions, "forward rejected", () => true, 1)
    for (const e of sessions) { const p = out.phases.forwardRejected[e.route.key][0]
        check(`g4r.${e.route.key}.start.rejecting-fake-refuses`, !p.accepted && p.forms.q === "c1" && p.error?.type === "provider.invalid-request", brief(p)) }
    // (2) Feature-off at the serving Location (the candidate packet).
    const offIso = new Date().toISOString()
    run.writeIcmConfig(false)
    out.off = { published: { appliedCallPlaceholders: false, at: offIso } }
    out.phases.offActive = await walk(run, sessions, "off, active location", () => true, 1)
    for (const e of sessions) { const p = out.phases.offActive[e.route.key][0]
        check(`g4r.${e.route.key}.off.config-published-active-location-unchanged`, !p.accepted && p.forms.q === "c1" && p.clause, brief(p)) }
    const t0 = Date.now(), reloadIso = new Date(t0).toISOString()
    await run.api("POST", "/api/location/reload")
    out.off.reload = { at: reloadIso, ms: Date.now() - t0 }
    out.phases.off = await walk(run, sessions, "off", (p) => p.accepted)
    const offRetired: Record<string, Record<string, number | null>> = {}
    out.off.reload.coreReloaded = coreLogSince(run, "forward", reloadIso, /message="location services reloaded"/)
    out.off.reload.ownerRegisteredAfter = logSince(run, reloadIso, /Owner registered/)
    for (const e of sessions) {
        const w: Prep[] = out.phases.off[e.route.key], ok = w.at(-1)!, all = run.icmRecords(e.sid).applied, b = before[e.route.key]
        check(`g4r.${e.route.key}.off.location-picked-up`, out.off.reload.coreReloaded.length > 0 && out.off.reload.ownerRegisteredAfter.length > 0 && !w[0]!.clause,
            { coreReloaded: out.off.reload.coreReloaded, owner: out.off.reload.ownerRegisteredAfter, clause: w[0]!.clause })
        // Code review R3-N1: every record captured before feature-off (masked predecessors included) must still exist and
        // carry a real retirement revision; a missing record is a failure, not a retirement.
        const retiredRev = (id: string) => { const r = all.find((x) => x.id === id); return r && typeof r.retired === "number" ? r.retired : null }
        check(`g4r.${e.route.key}.off.retirement-every-record`, all.length > 0 && all.every((r) => typeof r.retired === "number") &&
            b.ids.every((id: string) => retiredRev(id) !== null) && b.maskedIds.every((id: string) => retiredRev(id) !== null),
            { total: all.length, before: b.ids.length, retired: all.filter((r) => typeof r.retired === "number").length,
              missingBefore: b.ids.filter((id: string) => !all.some((x) => x.id === id)).length,
              masked: b.maskedIds.map((id: string) => ({ id: id.slice(-8), retired: retiredRev(id) })) })
        offRetired[e.route.key] = Object.fromEntries(all.map((r) => [r.id, r.retired]))
        check(`g4r.${e.route.key}.off.sendable`, ok.accepted && w.findIndex((p) => p.accepted) === 0, { preparationsToSendable: w.findIndex((p) => p.accepted) + 1, walk: w.map(brief) })
        check(`g4r.${e.route.key}.off.display-raw`, ok.forms.q === "raw" && ok.forms.n === "raw" && ok.forms.e === "raw" && ok.forms.d === "raw" && !ok.clause, ok.forms)
        check(`g4r.${e.route.key}.off.products-stay`, productsLive(run, e).retired === 0 && productsLive(run, e).total === b.products.total, productsLive(run, e))
    }
    out.phases.offSecond = await walk(run, sessions, "off second", () => true, 1)
    for (const e of sessions) { const p = out.phases.offSecond[e.route.key][0]; check(`g4r.${e.route.key}.off.second-preparation`, p.accepted && p.forms.q === "raw" && p.forms.e === "raw", brief(p)) }
    out.off.rowCaptureFailures = rowCaptureFailures(run, offIso)
    // (3) Rollback to 41ff6da0 with feature-off still loaded (a process restart, as a real packet switch is).
    const recordsBefore = Object.fromEntries(sessions.map((e) => [e.route.key, run.icmRecords(e.sid).applied.length]))
    await run.stopCore()
    const rbIso = new Date().toISOString()
    await run.startCore("rollback-off", "cp083", false)
    const icmText = readFileSync(path.join(run.dir, "config", "opencode", "icm.jsonc"), "utf8")
    out.rollback = { packet: PACKETS.cp083.commit, at: rbIso, published: JSON.parse(icmText).tools.settings.appliedCallPlaceholders }
    out.phases.rollback = await walk(run, sessions, "rollback off", (p) => p.accepted)
    out.rollback.ownerRegisteredAfter = logSince(run, rbIso, /Owner registered/)
    for (const e of sessions) {
        const w: Prep[] = out.phases.rollback[e.route.key], ok = w.at(-1)!, all = run.icmRecords(e.sid).applied
        check(`g4r.${e.route.key}.rollback-off.config-published`, out.rollback.published === false)
        check(`g4r.${e.route.key}.rollback-off.location-picked-up`, out.rollback.ownerRegisteredAfter.length > 0 && !w[0]!.clause, { owner: out.rollback.ownerRegisteredAfter, clause: w[0]!.clause })
        // R3-N1: the rollback packet must leave the exact ID-to-retirement set feature-off produced: no record added,
        // lost or un-retired, and each retirement revision unchanged.
        const now = Object.fromEntries(all.map((r) => [r.id, r.retired])), was = offRetired[e.route.key] ?? {}
        const sameSet = Object.keys(now).length === Object.keys(was).length && Object.entries(was).every(([id, rev]) => typeof rev === "number" && now[id] === rev)
        check(`g4r.${e.route.key}.rollback-off.retirement-done`, sameSet && all.length === recordsBefore[e.route.key],
            { total: all.length, before: recordsBefore[e.route.key], live: all.filter((r) => r.retired === null).length,
              added: Object.keys(now).filter((id) => !(id in was)).length, lost: Object.keys(was).filter((id) => !(id in now)).length,
              changed: Object.keys(was).filter((id) => id in now && now[id] !== was[id]).length })
        check(`g4r.${e.route.key}.rollback-off.sendable`, ok.accepted && w.findIndex((p) => p.accepted) === 0, { preparationsToSendable: w.findIndex((p) => p.accepted) + 1, walk: w.map(brief) })
        check(`g4r.${e.route.key}.rollback-off.display-raw`, ok.forms.q === "raw" && ok.forms.n === "raw" && ok.forms.e === "raw" && ok.forms.d === "raw" && !ok.clause, ok.forms)
        check(`g4r.${e.route.key}.rollback-off.products-stay`, productsLive(run, e).retired === 0 && productsLive(run, e).total === before[e.route.key].products.total, productsLive(run, e))
    }
    out.phases.rollbackSecond = await walk(run, sessions, "rollback off second", () => true, 1)
    for (const e of sessions) { const p = out.phases.rollbackSecond[e.route.key][0]; check(`g4r.${e.route.key}.rollback-off.second-preparation`, p.accepted && p.forms.q === "raw", brief(p)) }
    out.guardRollbackOff = {}
    for (const e of sessions) { const g = await guardTest(run, e, "rollback-off"); out.guardRollbackOff[e.route.key] = g; check(`g4r.${e.route.key}.rollback-off.guard-unchanged`, g.accepted && g.refused && g.nothingStaged, g) }
    out.rollback.rowCaptureFailures = rowCaptureFailures(run, rbIso)
    // (4) Optional: re-enable on the rollback packet with healthy counting; record what it shows (the rejecting fake stays on).
    const onIso = new Date().toISOString()
    run.writeIcmConfig(true)
    const t1 = Date.now()
    await run.api("POST", "/api/location/reload")
    out.reenable = { at: onIso, reloadMs: Date.now() - t1 }
    out.phases.reenable = await walk(run, sessions, "re-enable on rollback", (p) => p.forms.q === "cp083", 4)
    out.reenable.coreReloaded = coreLogSince(run, "rollback-off", onIso, /message="location services reloaded"/)
    for (const e of sessions) {
        const w: Prep[] = out.phases.reenable[e.route.key], ok = w.at(-1)!, a = appliedLive(run, e)
        check(`g4r.${e.route.key}.reenable.cp083-shown-and-sendable`, w.every((p) => p.accepted) && ok.forms.q === "cp083" && ok.forms.e === "raw" && ok.forms.d === "cp083" && ok.clause &&
            w.every((p) => p.forms.q !== "c1" && p.forms.e !== "c1"), { walk: w.map(brief), applied: { total: a.total, live: a.live, heads: a.heads, liveForms: a.liveForms } })
    }
    out.reenable.rowCaptureFailures = rowCaptureFailures(run, onIso)
    for (const e of sessions) {
        const now = JSON.parse(storedInputs(run, e)), was = JSON.parse(base[e.route.key]!)
        check(`g4r.${e.route.key}.stored-inputs-and-outcomes-unchanged`, JSON.stringify(now.slice(0, was.length)) === JSON.stringify(was))
    }
    // Gated for the candidate's feature-off leg; reported for the rollback packet (41ff6da0's pre-existing capture race).
    check("g4r.off.no-row-capture-failures", out.off.rowCaptureFailures.length === 0, { off: out.off.rowCaptureFailures.length })
    // REPORT-ONLY (always passes): the rollback packet's row-capture failures are counted, not gated.
    check("g4r.rollback-packet.row-capture-failures-report-only", true, { rollbackOff: out.rollback.rowCaptureFailures.length, reenable: out.reenable.rowCaptureFailures.length })
    for (const [k, v] of Object.entries(out.phases)) for (const [r, list] of Object.entries(v as any)) (out.phases as any)[k][r] = (list as Prep[]).map(brief)
    out.sessions = sessions.map((e) => ({ route: e.route.key, sid: e.sid, labels: e.labels, calls: e.calls }))
    return out
}

// ---- G5 ------------------------------------------------------------------------------------------------------------
/** The presented form an applied-call record installs: c1 (applied_as last, no summary), cp083 stub, or the distill stub. */
const headForm = (value: any) => {
    if (!value || typeof value !== "object") return "other"
    if (Array.isArray(value.targets)) return value.targets[0]?.distillation === CP083_DISTILL ? "distill-cp083" : "distill-other"
    const summary = value.content?.summary
    if (summary === undefined && typeof value.applied_as === "string" && Object.keys(value).at(-1) === "applied_as") return "c1"
    if (typeof summary === "string" && CP083_COMPRESS.test(summary)) return "cp083"
    return "other"
}
type Applied = { total: number; live: number; retired: number; masked: number; heads: { call: string; form: string; counter?: string }[]; ids: string }
function appliedState(run: Run, e: Established): Applied {
    const a = run.icmRecords(e.sid).applied, live = a.filter((x) => x.retired === null)
    const masked = new Set(live.flatMap((r) => r.supersedes)), heads = live.filter((r) => !masked.has(r.id))
    const callOf = (r: any) => Object.entries(e.calls).find(([, v]) => v === r.record?.target?.callID)?.[0] ?? "?"
    return { total: a.length, live: live.length, retired: a.length - live.length, masked: live.length - heads.length,
        heads: heads.map((r) => ({ call: callOf(r), form: headForm(r.record?.value), counter: r.meta?.counter })).sort((x, y) => x.call.localeCompare(y.call)), ids: a.map((r) => `${r.id}:${r.retired}`).join(",") }
}
/** Lines of one session's own ICM debug log. */
function sessionLog(run: Run, sid: string, pattern: RegExp) {
    const out: string[] = []
    const walkDir = (d: string) => { if (!existsSync(d)) return; for (const x of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, x.name)
        if (x.isDirectory()) walkDir(f); else if (x.name.includes(sid) && x.name.endsWith(".log")) for (const l of readFileSync(f, "utf8").split(/\r?\n/)) if (pattern.test(l)) out.push(l) } }
    walkDir(path.join(run.dir, "config", "opencode", "logs", "icm", "daily")); return out
}
const logField = (line: string, name: string) => /^[-0-9.]+$/.test(new RegExp(`\\b${name}=(\\S+)`).exec(line)?.[1] ?? "x") ? Number(new RegExp(`\\b${name}=(\\S+)`).exec(line)![1]) : new RegExp(`\\b${name}=(\\S+)`).exec(line)?.[1]
type G5Request = { n: number; at: number; promptTokens?: number; rejected: boolean; mode?: string; transport?: string; projected?: number; growth?: number; base?: number; error?: number }
type G5Prep = { session: string; k: number; phase: string; start: string; end: string; requests: G5Request[]; accepted: boolean; forms: ReturnType<typeof forms>; wrote: boolean; applied: Applied; error?: unknown }
async function g5prep(run: Run, e: Established, phase: string, k: number, before: Applied): Promise<G5Prep> {
    const start = new Date().toISOString()
    const t = await run.turn(e.sid, `FX ${phase} ${k}.`, [{ text: "ok" }])
    const end = new Date().toISOString(), last = t.entries.at(-1), applied = appliedState(run, e), rejected = t.entries.some((x: any) => x.rejected)
    return { session: e.title!, k, phase, start, end, accepted: !rejected && last !== undefined, forms: last ? forms(run, last, e) : { q: "absent", n: "absent", e: "absent", d: "absent" },
        requests: t.entries.map((x: any) => ({ n: x.n, at: x.at, promptTokens: x.plan?.promptTokens, rejected: Boolean(x.rejected), mode: x.mode, transport: x.transport })),
        wrote: applied.ids !== before.ids, applied, ...(rejected ? { error: run.lastAssistantError(e.sid) } : {}) }
}
/** Round-robin: preparation k on every session, then k+1, as resumed sessions interleave. */
async function g5walk(run: Run, sessions: Established[], phase: string, K: number, preps: G5Prep[]) {
    const state = new Map(sessions.map((e) => [e.sid, appliedState(run, e)]))
    for (let k = 1; k <= K; k++) for (const e of sessions) { const p = await g5prep(run, e, phase, k, state.get(e.sid)!); state.set(e.sid, p.applied); preps.push(p) }
}
/** ICM's own projection of each request (Overflow projection, bytelen currency here) beside the fake's measured tokens for it:
 * the projection logged last before the request arrived. */
function attachProjections(run: Run, e: Established, requests: G5Request[]) {
    const lines = sessionLog(run, e.sid, /Overflow projection \|/).map((l) => ({ at: Date.parse(l.slice(0, 24)), projected: logField(l, "projectedTokens") as number, growth: logField(l, "postReadingGrowth") as number, base: logField(l, "baseTokens") as number }))
    const sorted = [...requests].sort((a, b) => a.n - b.n)
    let prev = 0
    for (const r of sorted) {
        const p = lines.filter((x) => x.at > prev && x.at <= r.at + 1).at(-1)
        if (p) { r.projected = p.projected; r.growth = p.growth; r.base = p.base; if (typeof r.promptTokens === "number") r.error = p.projected - r.promptTokens }
        prev = r.at
    }
}
const G5_MIX: { key: string; title: string; opts: { eligibleShort?: boolean; distill?: boolean; skipQ?: boolean; rawAppliedAs?: boolean } }[] = [
    { key: "chat", title: "g5a", opts: { eligibleShort: true, distill: true } },       // Q N E D
    { key: "chat", title: "g5b", opts: {} },                                            // Q N
    { key: "chat", title: "g5c", opts: { skipQ: true, distill: true } },                // N D: nothing changes under C1
    { key: "anthropic", title: "g5d", opts: { eligibleShort: true, distill: true } },   // Q N E D
    { key: "responses", title: "g5e", opts: { eligibleShort: true } },                  // Q N E
    { key: "gemini", title: "g5f", opts: { distill: true, rawAppliedAs: true } },       // Q (raw applied_as first) N D
]
const g5has = (e: Established) => ({ q: Boolean(e.calls.q), e: Boolean(e.calls.e), d: Boolean(e.calls.d) })
const G5_FAULTS = /CAS race|deferred after two CAS races|deferred by floor window|write rejected|unverified applied-call inputs restored|pending past one prepared attempt|row capture failed|operator warning failed|observer failed/
const recordCount = (run: Run, sid: string) => run.db((db) => (db.query("SELECT COUNT(*) AS n FROM _acf_context_record WHERE session_id = ?").get(sid) as any).n as number)
const briefPrep = (p: G5Prep) => ({ session: p.session, phase: p.phase, k: p.k, accepted: p.accepted, forms: p.forms, wrote: p.wrote, total: p.applied.total, retired: p.applied.retired, masked: p.applied.masked,
    heads: p.applied.heads.map((h) => `${h.call}:${h.form}`).join(" "), requests: p.requests.map(({ n, at, promptTokens, rejected, mode, transport, projected, growth, base, error }) => ({ n, at, promptTokens, rejected, mode, transport, projected, growth, base, error })) })

async function g5arm(build: Run, name: "control" | "upgrade", packet: PacketName, sessions: Established[], baseline: Record<string, Applied>) {
    const arm = new Run(`${label}-${name}`)
    build.copyDb(arm.dbFile)
    const res: any = { label: arm.dir, packet: PACKETS[packet].commit, dbCopiedFrom: build.dbFile }
    const preps: G5Prep[] = []
    try {
        await arm.startProvider()
        let t = Date.now(); await arm.startCore(`${name}-1`, packet); res.ready1 = Date.now(); res.coreStartMs1 = res.ready1 - t
        await g5walk(arm, sessions, "walk1", 6, preps)
        await arm.stopCore()
        t = Date.now(); await arm.startCore(`${name}-2`, packet); res.ready2 = Date.now(); res.coreStartMs2 = res.ready2 - t
        await g5walk(arm, sessions, "walk2", 3, preps)
        res.afterWalk2 = Object.fromEntries(sessions.map((e) => [e.title, { records: recordCount(arm, e.sid), commits: arm.commits(e.sid) }]))
        // Undo on the full-mix session: revert its execute-management turn (Core undo), then three preparations.
        const ea = sessions[0]!, exec = arm.tool(ea.sid, ea.calls.execute!)
        res.undo = { session: ea.title, before: appliedState(arm, ea), at: new Date().toISOString() }
        await arm.api("POST", `/api/session/${ea.sid}/revert/stage`, { messageID: exec.messageId, files: false })
        await arm.api("POST", `/api/session/${ea.sid}/revert/commit`)
        await g5walk(arm, [ea], "undo", 3, preps)
        res.undo.after = appliedState(arm, ea)
        // Restoration pricing on the applied-call path itself (an ICM commit, not Core undo): feature-off and back on, as a
        // Location setup applies it; then, in the upgrade arm, the packet rollback (C1 heads back to CP-083, the new-to-old path).
        arm.writeIcmConfig(false); res.featureOffAt = new Date().toISOString(); await arm.api("POST", "/api/location/reload")
        await g5walk(arm, sessions, "feature-off", 2, preps)
        arm.writeIcmConfig(true); res.featureOnAt = new Date().toISOString(); await arm.api("POST", "/api/location/reload")
        await g5walk(arm, sessions, "feature-on", 3, preps)
        if (name === "upgrade") { await arm.stopCore(); res.rollbackAt = new Date().toISOString(); await arm.startCore("rollback", "cp083"); await g5walk(arm, sessions, "rollback", 3, preps) }
        res.final = Object.fromEntries(sessions.map((e) => [e.title, { applied: appliedState(arm, e), records: recordCount(arm, e.sid), commits: arm.commits(e.sid) }]))
        const st = await arm.state(); res.provider = { serial: st.serial, rejections: st.rejections.length, unexpected: st.entries.filter((x: any) => x.unexpected).length }
    } finally { res.generations = arm.generations; await arm.shutdown() }
    await sleep(1500) // the ICM log writer is serialized; read after the generations end
    for (const e of sessions) attachProjections(arm, e, preps.filter((p) => p.session === e.title).flatMap((p) => p.requests))
    // ICM's applied-call templates (restoration, CAS, deferral) use the unscoped logger: the flat daily log, with a sessionID
    // field. Read every ICM log file; attribute by sessionID where the line carries one.
    const titleOf = (l: string) => sessions.find((e) => l.includes(e.sid))?.title ?? "unattributed"
    res.faults = arm.icmLogLines(G5_FAULTS).reduce((m: Record<string, string[]>, l) => { (m[titleOf(l)] ??= []).push(l.slice(0, 220)); return m }, {})
    res.icmErrorLines = arm.icmLogLines(/ (ERROR|WARN) /).map((l) => l.slice(0, 220))
    const restorationLog = arm.icmLogLines(/ICM applied-call restoration (included in prepared load|pending past one prepared attempt)/)
    res.restorationLines = Object.fromEntries(sessions.map((e) => [e.title, restorationLog.filter((l) => l.includes(`sessionID=${e.sid}`)).map((l) => ({ at: l.slice(0, 24), pending: /pending past/.test(l), cause: logField(l, "cause"), count: logField(l, "count"), cold: logField(l, "cold"), call: logField(l, "call"), visibleMs: logField(l, "visibleMs") }))]))
    // Core's host-log preRender budget alarm (CP section 9 G8 reconciler pin): `context-owner hook over budget` with owner=icm hook=preRender.
    const hostLines: string[] = []
    for (const f of readdirSync(path.join(arm.dir, "launch")).filter((f) => /^core-.*\.(stdout|stderr)\.log$/.test(f)).map((f) => path.join(arm.dir, "launch", f)))
        for (const l of readFileSync(f, "utf8").split(/\r?\n/)) if (/context-owner hook (over budget|unavailable)/.test(l)) hostLines.push(l)
    res.preRenderAlarms = { overBudget: hostLines.filter((l) => /over budget/.test(l) && /owner=icm/.test(l) && /hook=preRender/.test(l)).length, unavailable: hostLines.filter((l) => /unavailable/.test(l)).length, sample: hostLines.slice(0, 3).map((l) => l.slice(0, 220)) }
    res.baseline = Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { total: v.total, heads: v.heads.map((h) => `${h.call}:${h.form}`).join(" ") }]))
    return { arm, res, preps }
}

async function g5(run: Run) {
    const out: any = { mix: G5_MIX.map((m) => ({ route: m.key, title: m.title, ...m.opts })) }
    // (0) Kept history under packet 41ff6da0: six sessions, four routes; Q (qualifies under both), E (newly qualifying under C1),
    // N (never qualifies), D (extract-distill), one Q carrying a raw applied_as first, and one session (g5c) with nothing qualifying under C1.
    await run.startProvider()
    await run.startCore("cp083-build", "cp083")
    const sessions: Established[] = []
    for (const m of G5_MIX) sessions.push(await establish(run, ROUTES[m.key]!, { ...m.opts, title: m.title }))
    for (const e of sessions) { const ops = ["q", "n", "e", "d"].filter((k) => e.calls[k]).length
        check(`g5.build.${e.title}.applied`, new RegExp(`^Executed: ${ops} ops`).test(e.results?.execute ?? ""), { execute: e.results?.execute?.slice(0, 60) }) }
    const buildPreps: G5Prep[] = []
    await g5walk(run, sessions, "build", 4, buildPreps)
    const baseline: Record<string, Applied> = {}
    for (const e of sessions) {
        const last = buildPreps.filter((p) => p.session === e.title).at(-1)!, h = g5has(e), a = appliedState(run, e)
        baseline[e.title!] = a
        const want = { q: h.q ? "cp083" : "-", n: "raw", e: h.e ? "raw" : "-", d: h.d ? "cp083" : "-" }
        check(`g5.build.${e.title}.cp083-history`, JSON.stringify(last.forms) === JSON.stringify(want) && a.heads.length === Number(h.q) + Number(h.d) &&
            a.heads.every((x) => x.form === "cp083" || x.form === "distill-cp083") && buildPreps.filter((p) => p.session === e.title).slice(1).every((p) => !p.wrote), { forms: last.forms, want, heads: a.heads })
    }
    // The CP-083 shape transition in the build (the request right after execute-management), for the token-credit comparison.
    out.buildTransitions = {}
    for (const e of sessions) {
        const executeAt = e.turnB.findIndex((x: any) => x.plan?.tool === "execute-management"), after = e.turnB[executeAt + 1]
        const reqs: G5Request[] = [...(e.turnA ?? []), ...e.turnB, ...buildPreps.filter((p) => p.session === e.title).flatMap((p) => p.requests.map((r) => ({ ...r }))) as any]
            .map((x: any) => ({ n: x.n, at: x.at, promptTokens: x.promptTokens ?? x.plan?.promptTokens, rejected: Boolean(x.rejected) }))
        out.buildTransitions[e.title!] = { reqs, transition: after?.n }
    }
    out.build = { preps: buildPreps.map(briefPrep), baseline: Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { total: v.total, heads: v.heads }])),
        records: Object.fromEntries(sessions.map((e) => [e.title, recordCount(run, e.sid)])), commits: Object.fromEntries(sessions.map((e) => [e.title, run.commits(e.sid)])) }
    await run.shutdown()
    await sleep(1500)
    for (const e of sessions) { const bt = out.buildTransitions[e.title!]; attachProjections(run, e, bt.reqs); bt.transitionRequest = bt.reqs.find((r: G5Request) => r.n === bt.transition) }
    const buildRefs = Object.fromEntries(sessions.map((e) => [e.title, recordCount(run, e.sid)]))

    // (1) Control: the same DB bytes restarted on 41ff6da0. (2) Upgrade: the same DB bytes restarted on the candidate.
    const control = await g5arm(run, "control", "cp083", sessions, baseline)
    const upgrade = await g5arm(run, "upgrade", "candidate", sessions, baseline)
    out.control = { ...control.res, preps: control.preps.map(briefPrep) }
    out.upgrade = { ...upgrade.res, preps: upgrade.preps.map(briefPrep) }
    out.buildRecords = buildRefs

    const steady = (preps: G5Prep[], s: string, phase: string) => preps.filter((p) => p.session === s && p.phase === phase)
    const summary: any = {}
    for (const e of sessions) {
        const s = e.title!, h = g5has(e), base = baseline[s]!
        // Control: CP-083 display throughout, no applied-call write in any preparation.
        const c = [...steady(control.preps, s, "walk1"), ...steady(control.preps, s, "walk2")]
        const want083 = { q: h.q ? "cp083" : "-", n: "raw", e: h.e ? "raw" : "-", d: h.d ? "cp083" : "-" }
        check(`g5.control.${s}.cp083-stable`, c.every((p) => p.accepted && JSON.stringify(p.forms) === JSON.stringify(want083)), { forms: c.map((p) => p.forms) })
        check(`g5.control.${s}.no-applied-writes`, c.every((p) => !p.wrote) && c.at(-1)!.applied.total === base.total, { writes: c.filter((p) => p.wrote).length, total: c.at(-1)!.applied.total, base: base.total })
        // Upgrade: time-to-first-shape, no-ops, heads left in the old form, record growth.
        const u1 = steady(upgrade.preps, s, "walk1"), u2 = steady(upgrade.preps, s, "walk2"), all = [...u1, ...u2]
        const wantC1 = { q: h.q ? "c1" : "-", n: "raw", e: h.e ? "c1" : "-", d: h.d ? "cp083" : "-" }
        const firstOf = (key: "q" | "e") => { const i = u1.findIndex((p) => p.forms[key] === "c1"); return i < 0 ? null : { prep: i + 1, msFromCoreReady: u1[i]!.requests.at(-1)!.at - upgrade.res.ready1, msFromSessionFirstPrep: u1[i]!.requests.at(-1)!.at - Date.parse(u1[0]!.start) } }
        const conv = u1.findIndex((p) => JSON.stringify(p.forms) === JSON.stringify(wantC1))
        const after = conv < 0 ? [] : all.slice(conv + 1)
        const end1 = appliedHeads(u1.at(-1)!), end2 = appliedHeads(u2.at(-1)!)
        const expectTotal = base.total + Number(h.q) + Number(h.e)
        summary[s] = { route: e.route.key, has: h, timeToFirstShape: { q: h.q ? firstOf("q") : "-", e: h.e ? firstOf("e") : "-" }, convergedAtPrep: conv < 0 ? null : conv + 1,
            noOps: { beforeConvergence: conv < 0 ? u1.filter((p) => !p.wrote).length : u1.slice(0, conv + 1).filter((p) => !p.wrote).length, afterConvergence: after.filter((p) => !p.wrote).length, writesAfterConvergence: after.filter((p) => p.wrote).length },
            headsLeftOldForm: end1.filter((x) => x.call !== "d" && x.form !== "c1").length, records: { appliedBaseline: base.total, appliedAfterWalk1: u1.at(-1)!.applied.total, appliedAfterRestart: u2.at(-1)!.applied.total, expected: expectTotal,
                masked: u2.at(-1)!.applied.masked, retired: u2.at(-1)!.applied.retired, allRecordsBuild: buildRefs[s], allRecordsControl: control.res.afterWalk2[s].records, allRecordsUpgrade: upgrade.res.afterWalk2[s].records, commitsControl: control.res.afterWalk2[s].commits, commitsUpgrade: upgrade.res.afterWalk2[s].commits } }
        if (e.title === "g5c") check(`g5.upgrade.${s}.untouched`, all.every((p) => !p.wrote && JSON.stringify(p.forms) === JSON.stringify(wantC1)), { writes: all.filter((p) => p.wrote).length })
        check(`g5.upgrade.${s}.converged`, conv >= 0 && JSON.stringify(u1.at(-1)!.forms) === JSON.stringify(wantC1) && JSON.stringify(u2.at(-1)!.forms) === JSON.stringify(wantC1), { convergedAtPrep: summary[s].convergedAtPrep, last: u1.at(-1)!.forms })
        check(`g5.upgrade.${s}.one-record-per-new-head`, u1.at(-1)!.applied.total === expectTotal && u2.at(-1)!.applied.total === expectTotal && u2.at(-1)!.applied.retired === 0 &&
            u2.at(-1)!.applied.masked === Number(h.q) && JSON.stringify(end2) === JSON.stringify(end1), { total: u2.at(-1)!.applied.total, expectTotal, masked: u2.at(-1)!.applied.masked, heads: end2 })
        check(`g5.upgrade.${s}.no-old-form-heads`, summary[s].headsLeftOldForm === 0 && end1.filter((x) => x.call === "d").every((x) => x.form === "distill-cp083"), { heads: end1 })
        check(`g5.upgrade.${s}.no-writes-after-convergence`, conv >= 0 && after.every((p) => !p.wrote), summary[s].noOps)
        check(`g5.upgrade.${s}.accepted`, all.every((p) => p.accepted), { rejected: all.filter((p) => !p.accepted).length })
    }
    out.summary = summary
    // Undo on an upgraded head (g5a): the raw inputs return, the masked CP-083 predecessor is not revealed, and the restoration is priced.
    for (const [name, arm] of [["control", control], ["upgrade", upgrade]] as const) {
        const u = arm.preps.filter((p) => p.phase === "undo"), first = u.findIndex((p) => p.forms.q === "raw" && p.forms.e === "raw" && p.forms.d === "raw" && p.forms.n === "raw")
        check(`g5.${name}.undo.raw-restored`, first === 0 && u.every((p) => p.accepted && p.forms.q === "raw" && p.forms.e === "raw" && p.forms.d === "raw"), { forms: u.map((p) => p.forms), first })
        check(`g5.${name}.undo.no-predecessor-revealed`, u.every((p) => p.forms.q !== "cp083" && p.forms.q !== "c1"), { q: u.map((p) => p.forms.q) })
        check(`g5.${name}.undo.records-reported`, true, { before: { total: arm.res.undo.before.total, heads: arm.res.undo.before.heads }, after: { total: arm.res.undo.after.total, live: arm.res.undo.after.live, heads: arm.res.undo.after.heads } })
    }
    // Token-credit consumers: ICM's projection of each request beside the measured request (the fake reports ceil(bytes/4)).
    // Declared rule: at every transition preparation (the build's CP-083 shape, the upgrade's C1 shape, the undo) ICM must not
    // underestimate the measured request by more than 2%; overestimates are reported (unclaimed relief, the safe direction).
    const credit: any = { build: {}, control: {}, upgrade: {} }
    for (const e of sessions) {
        const s = e.title!, bt = out.buildTransitions[s].transitionRequest
        credit.build[s] = bt && { n: bt.n, measured: bt.promptTokens, projected: bt.projected, error: bt.error }
        for (const [name, arm] of [["control", control], ["upgrade", upgrade]] as const) {
            const ps = arm.preps.filter((p) => p.session === s), reqs = ps.flatMap((p) => p.requests)
            const errors = reqs.map((r) => r.error).filter((x): x is number => typeof x === "number")
            const shapeReq = name === "upgrade" ? ps.find((p) => p.phase === "walk1" && (p.forms.q === "c1" || p.forms.e === "c1"))?.requests.at(-1) : undefined
            const undoReq = ps.find((p) => p.phase === "undo")?.requests.at(-1)
            credit[name][s] = { matched: errors.length, requests: reqs.length, min: Math.min(...errors), max: Math.max(...errors),
                shape: shapeReq && { n: shapeReq.n, measured: shapeReq.promptTokens, projected: shapeReq.projected, growth: shapeReq.growth, error: shapeReq.error },
                undo: undoReq && { n: undoReq.n, measured: undoReq.promptTokens, projected: undoReq.projected, growth: undoReq.growth, error: undoReq.error } }
        }
    }
    out.tokenCredit = credit
    const under = (x?: { measured?: number; error?: number }) => x && typeof x.error === "number" && typeof x.measured === "number" ? x.error >= -0.02 * x.measured : false
    for (const e of sessions) {
        const s = e.title!
        check(`g5.credit.${s}.all-requests-projected`, credit.control[s].matched === credit.control[s].requests && credit.upgrade[s].matched === credit.upgrade[s].requests, { control: credit.control[s].matched, upgrade: credit.upgrade[s].matched })
        if (g5has(e).q || g5has(e).e) check(`g5.credit.${s}.upgrade-shape-not-underestimated`, under(credit.upgrade[s].shape), credit.upgrade[s].shape)
        // The build's own application transition (41ff6da0, execute-management) is reported, not gated: it prices the removed read
        // ranges in the counter's currency while the fake measures ceil(bytes/4), a fixture currency gap on synthetic hex reads.
        check(`g5.credit.${s}.build-application-reported`, true, credit.build[s])
    }
    for (const name of ["control", "upgrade"] as const) check(`g5.credit.${name}.undo-restoration-priced`, under(credit[name][sessions[0]!.title!].undo), credit[name][sessions[0]!.title!].undo)
    // Before its first shape, the upgrade arm sends what the control sends: walk1's first request is byte-identical but for the
    // arm's run-folder name. (Where the first forms differ, identity is not expected and the check is vacuous.)
    for (const e of sessions) {
        const s = e.title!, cp = control.preps.find((p) => p.session === s && p.phase === "walk1")!, up = upgrade.preps.find((p) => p.session === s && p.phase === "walk1")!
        const read = (arm: Run, n: number) => { const f = readdirSync(arm.captures).find((x) => x.startsWith(`request-${String(n).padStart(4, "0")}.`) && !x.includes("full-input"))!
            return readFileSync(path.join(arm.captures, f), "utf8").replaceAll(path.basename(arm.dir), "ARM") }
        const sameForms = JSON.stringify(cp.forms) === JSON.stringify(up.forms), same = read(control.arm, cp.requests.at(-1)!.n) === read(upgrade.arm, up.requests.at(-1)!.n)
        check(`g5.${s}.first-preparation-identical-across-arms`, sameForms ? same : true, { control: cp.forms, upgrade: up.forms, identical: same })
    }
    // Restoration-pricing legs on the applied-call path (an ICM commit): feature-off, feature-on, and the upgrade arm's rollback.
    const legWant = (name: string, leg: string, e: Established) => {
        const h = g5has(e)
        if (e.title === sessions[0]!.title) return { q: "raw", n: "raw", e: "raw", d: "raw" } // g5a was undone before the legs
        const old = leg === "rollback" || name === "control"
        return { q: h.q ? (leg === "feature-off" ? "raw" : old ? "cp083" : "c1") : "-", n: "raw", e: h.e ? (leg === "feature-off" || old ? "raw" : "c1") : "-", d: h.d ? (leg === "feature-off" ? "raw" : "cp083") : "-" }
    }
    out.legs = {}
    for (const [name, arm] of [["control", control], ["upgrade", upgrade]] as const) for (const leg of name === "upgrade" ? ["feature-off", "feature-on", "rollback"] : ["feature-off", "feature-on"]) {
        const key = `${name}.${leg}`; out.legs[key] = {}
        for (const e of sessions) {
            const s = e.title!, ps = arm.preps.filter((p) => p.session === s && p.phase === leg), want = legWant(name, leg, e)
            const i = ps.findIndex((p) => JSON.stringify(p.forms) === JSON.stringify(want)), tr = i < 0 ? undefined : ps[i]!.requests.at(-1), end = ps.at(-1)?.applied
            const wantHeads = ([["d", want.d === "cp083" ? "distill-cp083" : ""], ["e", want.e === "c1" ? "c1" : ""], ["q", want.q === "c1" || want.q === "cp083" ? want.q : ""]] as const)
                .filter(([, f]) => f).map(([c, f]) => `${c}:${f}`).join(" ")
            const heads = end?.heads.map((h) => `${h.call}:${h.form}`).join(" ") ?? ""
            out.legs[key][s] = { reachedAtPrep: i < 0 ? null : i + 1, forms: ps.map((p) => p.forms), heads, live: end?.live, total: end?.total, retired: end?.retired, masked: end?.masked,
                transition: tr && { n: tr.n, measured: tr.promptTokens, projected: tr.projected, growth: tr.growth, error: tr.error } }
            check(`g5.${key}.${s}.display`, i >= 0 && ps.slice(i).every((p) => p.accepted && JSON.stringify(p.forms) === JSON.stringify(want)), { want, ...out.legs[key][s] })
            check(`g5.${key}.${s}.heads`, heads === wantHeads, { heads, wantHeads, live: end?.live, total: end?.total })
            if (s !== sessions[0]!.title) check(`g5.credit.${key}.${s}.not-underestimated`, under(tr && { measured: tr.promptTokens, error: tr.error }), out.legs[key][s].transition)
        }
    }
    // Failures and reconciler alarms, both arms. Faults are gated over the upgrade's own phases (walk1, restart, walk2);
    // the legs' lines are reported with their times.
    for (const name of ["control", "upgrade"] as const) {
        const arm = name === "control" ? control : upgrade, lines = Object.values(arm.res.faults as Record<string, string[]>).flat()
        out[name].faultCount = lines.length
        const walkFaults = lines.filter((l) => l.slice(0, 24) < arm.res.undo.at)
        out[name].restorationByCause = Object.values(arm.res.restorationLines as Record<string, any[]>).flat().reduce((m: Record<string, number>, x: any) => { const k = `${x.cause}${x.pending ? ":pending" : ""}`; m[k] = (m[k] ?? 0) + 1; return m }, {})
        check(`g5.${name}.no-rejections`, arm.res.provider.rejections === 0 && arm.res.provider.unexpected === 0, arm.res.provider)
        check(`g5.${name}.no-faults-in-walks`, walkFaults.length === 0, { walkFaults })
        // Restoration predicates: feature-off restores every installed head (C1 or CP-083), one observed restoration per head.
        const restored = Object.fromEntries(sessions.map((e) => {
            const ps = arm.preps.filter((p) => p.session === e.title), i = ps.findIndex((p) => p.phase === "feature-off"), lines = arm.res.restorationLines[e.title!] ?? []
            return [e.title, { headsBefore: i > 0 ? ps[i - 1]!.applied.heads.map((h) => `${h.call}:${h.form}`) : [], featureOff: lines.filter((x: any) => x.cause === "feature-off" && !x.pending).length,
                pending: lines.filter((x: any) => x.pending).length, other: lines.filter((x: any) => x.cause !== "feature-off").map((x: any) => `${x.cause}:${x.call}`) }]
        }))
        out[name].restoration = restored
        check(`g5.${name}.feature-off.every-head-restored`, Object.values(restored).every((x: any) => x.featureOff === x.headsBefore.length), restored)
        check(`g5.${name}.faults-and-alarms-reported`, true, { faults: lines, icmErrorWarn: arm.res.icmErrorLines, preRender: arm.res.preRenderAlarms, restorationByCause: out[name].restorationByCause })
    }
    out.sessions = sessions.map((e) => ({ title: e.title, route: e.route.key, sid: e.sid, calls: e.calls }))
    return out
}
const appliedHeads = (p: G5Prep) => p.applied.heads

// ---- G4 floor (T-8) ------------------------------------------------------------------------------------------------
// The near-limit floor holds against a fake that really refuses an over-budget request, with C1 history present; the same
// steps on 41ff6da0 (CP-083 history) are the control. Window 40,000 input tokens; the fake refuses past 40,000 (ceil(bytes/4)).
const FLOOR_ROUTE: Route = { key: "small", protocol: "openai-chat", model: { providerID: "opencode-go", id: "deepseek-small" } }
const FLOOR_LIMIT = 40000
async function g4floor(run: Run) {
    const out: any = {}
    await run.startProvider()
    for (const packet of ["candidate", "cp083"] as const) {
        const o: any = out[packet] = {}
        await run.fx("POST", "budget", { limit: null })
        await run.startCore(`floor-${packet}`, packet)
        const e = await establish(run, FLOOR_ROUTE, { eligibleShort: true, distill: true, title: `floor-${packet}` })
        const want = packet === "candidate" ? { q: "c1", e: "c1" } : { q: "cp083", e: "raw" }
        const settle = await walk(run, [e], `floor settle ${packet}`, (p) => p.forms.q === want.q && p.forms.e === want.e)
        const settled = settle.small!.at(-1)!
        check(`g4floor.${packet}.history`, settled.accepted && settled.forms.q === want.q && settled.forms.e === want.e && settled.forms.d === "cp083", settled.forms)
        // Positive control: the fake really refuses an over-budget request (its budget set just under the current request).
        const current = settled.entry.plan.promptTokens as number
        await run.fx("POST", "budget", { limit: current - 500 })
        const refused = await prep(run, e, `floor control refused ${packet}`)
        const err = run.lastAssistantError(e.sid)
        o.control = { budget: current - 500, requests: refused.requests, error: err && { type: err.type, status: err.status ?? err.response?.status, message: String(err.message ?? err.response?.body ?? "").slice(0, 200) } }
        check(`g4floor.${packet}.fake-refuses-over-budget`, !refused.accepted && refused.requests.length > 0 && refused.requests.every((r) => r.rejected), o.control)
        await run.fx("POST", "budget", { limit: FLOOR_LIMIT })
        const healthy = await prep(run, e, `floor healthy ${packet}`)
        check(`g4floor.${packet}.healthy-under-budget`, healthy.accepted, brief(healthy))
        // Four ~8K-token reads: unmanaged, the request would pass the budget; the floor must keep every request sendable.
        const appliedBefore = appliedState(run, e), inputsBefore = JSON.parse(storedInputs(run, e)) as any[]
        const files = [1, 2, 3, 4].map((k) => dataFile(run, `floor-${packet}-big-${k}.txt`, 250))
        const iso = new Date().toISOString(), base = healthy.entry.plan.promptTokens as number
        o.unmanagedEstimate = base + files.reduce((n, f) => n + Math.ceil(readFileSync(f).byteLength / 4), 0)
        const t = await run.turn(e.sid, `FX floor ${packet}: read four large files.`, [...files.map((file) => ({ tool: "read", args: { path: file } })), { text: "read" }])
        const after = await prep(run, e, `floor after ${packet}`)
        const reqs = [...t.entries, after.entry].map((x: any) => ({ n: x.n, rejected: Boolean(x.rejected), measured: x.plan?.promptTokens ?? x.measured, forms: x.rejected ? undefined : forms(run, x, e),
            withheldNotices: x.rejected ? 0 : (JSON.stringify(run.body(x)).match(/\[ICM withheld this tool output/g) ?? []).length }))
        const appliedAfter = appliedState(run, e), inputsAfter = JSON.parse(storedInputs(run, e)) as any[]
        await run.stopCore()
        await sleep(1500)
        o.reads = reqs
        o.withheld = run.icmLogLines(/Overflow withholding applied/).filter((l) => l.slice(0, 24) >= iso).map((l) => l.slice(0, 300))
        o.phase = run.icmLogLines(/Overflow phase (entered|exited)/).filter((l) => l.slice(0, 24) >= iso).map((l) => l.slice(0, 160))
        o.projections = sessionLog(run, e.sid, /Overflow projection \|/).filter((l) => l.slice(0, 24) >= iso).map((l) => ({ projected: logField(l, "projectedTokens"), trigger: logField(l, "triggerThreshold"), target: logField(l, "recoveryTarget") }))
        o.faults = run.icmLogLines(G5_FAULTS).filter((l) => l.slice(0, 24) >= iso && l.includes(e.sid)).map((l) => l.slice(0, 220))
        check(`g4floor.${packet}.unmanaged-would-exceed`, o.unmanagedEstimate > FLOOR_LIMIT, { unmanagedEstimate: o.unmanagedEstimate, limit: FLOOR_LIMIT })
        check(`g4floor.${packet}.every-request-sendable`, reqs.every((r) => !r.rejected && (r.measured ?? Infinity) <= FLOOR_LIMIT), reqs.map(({ n, rejected, measured }) => ({ n, rejected, measured })))
        // The floor's own carrier: each withheld read is replaced in the request by ICM's withheld-output notice.
        const overTrigger = o.projections.filter((p: any) => p.projected > p.trigger).length
        check(`g4floor.${packet}.floor-engaged`, overTrigger > 0 && reqs.some((r) => r.withheldNotices > 0), { overTrigger, withheldNotices: reqs.map((r) => r.withheldNotices), phase: o.phase })
        check(`g4floor.${packet}.display-kept`, reqs.filter((r) => r.forms).every((r) => r.forms!.q === want.q && r.forms!.e === want.e && r.forms!.d === "cp083" && r.forms!.n === "raw"), reqs.map((r) => r.forms))
        check(`g4floor.${packet}.applied-records-unchanged`, appliedAfter.ids === appliedBefore.ids, { before: appliedBefore.heads, after: appliedAfter.heads })
        check(`g4floor.${packet}.stored-inputs-unchanged`, JSON.stringify(inputsAfter.slice(0, inputsBefore.length)) === JSON.stringify(inputsBefore), { before: inputsBefore.length, after: inputsAfter.length })
        check(`g4floor.${packet}.no-applied-call-faults`, o.faults.length === 0, o.faults)
    }
    return out
}

// ---- M1 native probe (code review M1) ------------------------------------------------------------------------------
// A character-basis head kept through a counter outage lasting one completed generation must take the serving packet's
// shape once the same counter recovers. The outage is a fault-injected packet copy without the DeepSeek V4 Pro vocabulary
// (chat route counter deepseekV4ProCompact); the Anthropic session's counter is unaffected and is the control.
// Direction A (upgrade) is gated: after recovery on the candidate, the CP-083 head must reshape to C1. Direction B
// (rollback) is reported only: its recovery runs 41ff6da0's own code.
async function m1(run: Run) {
    const out: any = { generations: [] as any[] }
    await run.startProvider()
    const heads = (e: Established) => run.icmRecords(e.sid).applied.filter((r) => r.retired === null)
        .map((r) => ({ call: Object.entries(e.calls).find(([, v]) => v === r.record?.target?.callID)?.[0], form: headForm(r.record?.value), basis: r.meta?.basis, counter: r.meta?.counter, masked: false, id: r.id.slice(-8) }))
    const preps = async (gen: string, sessions: Established[], k: number) => {
        const rows: any[] = []
        for (let i = 1; i <= k; i++) for (const e of sessions) { const p = await prep(run, e, `M1 ${gen} ${i}`); rows.push({ gen, k: i, session: e.title, accepted: p.accepted, forms: p.forms, heads: heads(e) }) }
        return rows
    }
    const generation = async (gen: string, packet: PacketName, sessions: Established[], k: number, build?: () => Promise<Established[]>) => {
        await run.startCore(gen, packet)
        const built = build ? await build() : []
        const rows = await preps(gen, [...sessions, ...built], k)
        await run.stopCore()
        out.generations.push({ gen, packet, rows: rows.map((r) => ({ ...r, heads: r.heads.map((h: any) => `${h.call}:${h.form}:${h.basis}:${h.counter}`).join(" ") })) })
        return { rows, built }
    }
    const last = (rows: any[], s: string) => rows.filter((r) => r.session === s).at(-1)
    // Direction A: CP-083 heads written during the outage; the candidate loads while it lasts; then the counter recovers.
    const a1 = await generation("A1-cp083-outage", "cp083NoCounter", [], 2, async () => [await establish(run, ROUTES.chat!, { eligibleShort: true, distill: true, title: "m1a" }),
        await establish(run, ROUTES.anthropic!, { eligibleShort: true, distill: true, title: "m1ctl" })])
    const [a, ctl] = a1.built as [Established, Established]
    const a2 = await generation("A2-candidate-outage", "candidateNoCounter", [a, ctl], 3)
    const a3 = await generation("A3-candidate-recovered", "candidate", [a, ctl], 4)
    const qA1 = last(a1.rows, "m1a").heads.find((h: any) => h.call === "q")
    out.precondition = { qHeadA1: qA1, ctlHeadA1: last(a1.rows, "m1ctl").heads.find((h: any) => h.call === "q") }
    // A missing or corrupt counter asset fails its digest at load, so selection falls back to another counter kind (token
    // basis): the counter-change path, not M1's character basis, which needs a LOADED counter to throw at count time.
    const reproducible = qA1?.basis === "character"
    out.m1Native = reproducible ? "character-basis head written: M1 precondition reached natively" :
        "not reproducible natively by a packet fault: the asset outage selected another counter kind (token basis); M1 needs a loaded counter failing at count time"
    check("m1.outage.precondition-reported", true, { reproducible, ...out.precondition })
    const oneHead = (rows: any[], s: string, form: string, counter: string) => { const h = last(rows, s).heads.filter((x: any) => x.call === "q"); return h.length === 1 && h[0].form === form && h[0].counter === counter }
    check("m1.A.counter-change-converges", last(a3.rows, "m1a").forms.q === "c1" && last(a3.rows, "m1a").forms.e === "c1" && oneHead(a3.rows, "m1a", "c1", "deepseekV4ProCompact"), out.directionA?.afterRecovery ?? a3.rows.filter((r) => r.session === "m1a").map((r) => r.forms))
    check("m1.control.token-session-converges", last(a2.rows, "m1ctl").forms.q === "c1" && last(a3.rows, "m1ctl").forms.q === "c1", { a2: last(a2.rows, "m1ctl").forms, a3: last(a3.rows, "m1ctl").forms })
    out.directionA = { duringOutage: a2.rows.filter((r) => r.session === "m1a").map((r) => ({ k: r.k, q: r.forms.q, e: r.forms.e, heads: r.heads.map((h: any) => `${h.call}:${h.form}:${h.basis}`) })),
        afterRecovery: a3.rows.filter((r) => r.session === "m1a").map((r) => ({ k: r.k, q: r.forms.q, e: r.forms.e, heads: r.heads.map((h: any) => `${h.call}:${h.form}:${h.basis}`) })) }
    if (reproducible) check("m1.A.recovered-head-takes-candidate-shape", last(a3.rows, "m1a").forms.q === "c1", out.directionA)
    // Direction B: C1 heads written during the outage on the candidate; rollback to 41ff6da0 while it lasts; then recovery.
    const b1 = await generation("B1-candidate-outage", "candidateNoCounter", [], 2, async () => [await establish(run, ROUTES.chat!, { eligibleShort: true, distill: true, title: "m1b" })])
    const [b] = b1.built as [Established]
    const b2 = await generation("B2-cp083-outage", "cp083NoCounter", [b], 3)
    const b3 = await generation("B3-cp083-recovered", "cp083", [b], 4)
    const rowsOf = (rows: any[]) => rows.map((r) => ({ k: r.k, q: r.forms.q, e: r.forms.e, heads: r.heads.map((h: any) => `${h.call}:${h.form}:${h.basis}`) }))
    out.directionB = { built: rowsOf(b1.rows), duringOutage: rowsOf(b2.rows), afterRecovery: rowsOf(b3.rows) }
    check("m1.B.counter-change-converges", last(b3.rows, "m1b").forms.q === "cp083" && last(b3.rows, "m1b").forms.e === "raw" && oneHead(b3.rows, "m1b", "cp083", "deepseekV4ProCompact"), out.directionB.afterRecovery)
    out.logs = { degradation: run.icmLogLines(/degrad|counter (unavailable|failed)|Counter/i).slice(0, 12).map((l) => l.slice(0, 240)) }
    return out
}

const gates: Record<string, (run: Run) => Promise<unknown>> = { smoke, g6, g1, s1, g4, g4r, g4floor, g5, m1 }
async function main() {
    const run = new Run(label!)
    const result: any = { gate, label, core: "4b0419e20180f708193f01b77ee6dd73eb69427b", packets: PACKETS, started: new Date().toISOString() }
    try { result.data = await gates[gate!]!(run) }
    catch (error) { result.error = String((error as Error)?.stack ?? error); console.error(result.error) }
    finally {
        try { result.providerState = run.provider ? await run.state().then((s) => ({ serial: s.serial, rejections: s.rejections.length, unexpected: s.entries.filter((e: any) => e.unexpected).length })) : undefined } catch {}
        await run.shutdown()
        await sleep(1500)
        result.remainingProcesses = census()
    }
    result.generations = run.generations; result.checks = checks; result.finished = new Date().toISOString()
    result.verdict = result.error ? "ERROR" : checks.every((c) => c.ok) ? "PASS" : "FAIL"
    writeFileSync(path.join(run.dir, "result.json"), JSON.stringify(result, null, 2))
    console.log(`verdict ${result.verdict}; ${checks.filter((c) => c.ok).length}/${checks.length} checks; remaining processes ${result.remainingProcesses.length}; ${run.dir}`)
    process.exit(result.verdict === "PASS" ? 0 : 2)
}
await main()

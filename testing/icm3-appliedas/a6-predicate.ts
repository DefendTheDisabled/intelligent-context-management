// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T09:33-06:00
// Runs the A6 walk-driver's `cp077.later-wire-placeholder` predicate (dd644c6c testing/icm3-a6/walk-driver.ts:430-446,
// helpers :130-135 copied verbatim) against recorded CP-ctx-088 native chat-route bodies and the run's DB. Read-only.
//   bun --no-env-file a6-predicate.ts <run dir> <session id> <Q call id> <D call id> <request n> [<request n> ...]
// The last listed body is also mutated three ways (another block, content without its range, content missing); all must fail.
import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import path from "node:path"
const [runDir, sid, qCall, dCall, ...ns] = process.argv.slice(2)
// ---- verbatim helpers (walk-driver.ts:130-135) ----
const meta = (r: any) => r.meta?.value ?? r.body?.record?.meta
const activeProducts = (snapshot: any) => snapshot.records.filter((r: any) => r.retired_rev === null &&
    ["tool", "exact-compress", "legacy-compress", "region", "block-removal"].includes(meta(r)?.kind))
const calls = (body: any, name: string) => (body.messages ?? []).flatMap((m: any) => m.role === "assistant" ? m.tool_calls ?? [] : [])
    .filter((call: any) => call.function?.name === name)
const argsOf = (call: any) => typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments
// ---- adapters: A6's db() shape for records; inputItem's shape built from where Core 4b0419e201 stores tool parts ----
const db = new Database(path.join(runDir!, "opencode.db"), { readonly: true })
// A read-only connection open at exit checkpoints and holds the DB's write lock (Bun #48317); close it first.
process.on("exit", () => db.close(true))
const parse = (row: any) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, ["data", "body", "meta", "targets", "supersedes"].includes(k) && typeof v === "string" ? JSON.parse(v as string) : v]))
const applied = { records: (db.query("SELECT * FROM _acf_context_record WHERE session_id = ? ORDER BY commit_rev, ordinal").all(sid!) as any[]).map(parse) }
const partRows = (db.query("SELECT COUNT(*) AS n FROM session_part WHERE session_id = ?").get(sid!) as any).n
const toolPart = (callId: string) => (db.query("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq").all(sid!) as any[])
    .flatMap((r) => JSON.parse(r.data).content ?? []).find((c: any) => c?.type === "tool" && c.id === callId)
const originalC = { call_id: qCall, data: { state: toolPart(qCall!).state } }
const originalD = { call_id: dCall }
const predicate = (body: any) => {
    // ---- verbatim (walk-driver.ts:430-446, the loop body's predicate) ----
    const productC = activeProducts(applied).find((r: any) => meta(r)?.kind === "exact-compress" &&
        (meta(r)?.authored?.callId ?? r.body?.record?.meta?.authored?.callId) === originalC.call_id)
    const blockC = productC && meta(productC)?.blockId
    const rawC = originalC.data.state.input
    const dc = calls(body, "extract-distill").find((call: any) => call.id === originalD.call_id)
    const cc = calls(body, "compress").find((call: any) => call.id === originalC.call_id)
    const shownC = cc && argsOf(cc)
    const okay = dc && cc && argsOf(dc).targets[0].distillation === "[this text is a placeholder stub; the distillation was applied to this target]" &&
        typeof shownC.content === "object" && shownC.content !== null && !("summary" in shownC.content) &&
        shownC.content.startId === rawC.content.startId && shownC.content.endId === rawC.content.endId &&
        Number.isSafeInteger(blockC) && shownC.applied_as === `b${blockC}` && Object.keys(shownC).at(-1) === "applied_as"
    return { okay: Boolean(okay), blockC, shown: cc && cc.function.arguments }
}
const body = (n: string) => JSON.parse(readFileSync(path.join(runDir!, "captures", `request-${n.padStart(4, "0")}.openai-chat.json`), "utf8"))
const out: any = { sessionPartRows: partRows, cases: [] }
for (const n of ns) out.cases.push({ case: `recorded n${n}`, ...predicate(body(n)) })
// Confusable negatives on the first listed shaped body: another block, and `content` without its range.
const mutate = (n: string, edit: (a: any) => any) => { const b = body(n); const cc = calls(b, "compress").find((c: any) => c.id === qCall); cc.function.arguments = JSON.stringify(edit(argsOf(cc))); return b }
const shaped = ns.at(-1)!
out.cases.push({ case: `n${shaped} applied_as b2`, ...predicate(mutate(shaped, (a) => ({ ...a, applied_as: "b2" }))) })
out.cases.push({ case: `n${shaped} content without range`, ...predicate(mutate(shaped, (a) => { const { applied_as, ...rest } = a; return { ...rest, content: {}, applied_as } })) })
out.cases.push({ case: `n${shaped} content missing`, ...predicate(mutate(shaped, (a) => { const { content: _c, ...rest } = a; return rest })) })
console.log(JSON.stringify(out, null, 1))

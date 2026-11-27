/**
 * Q-AT (CP-ocp-097 v0.73 §17.32): user-only notes (ICM's receipts) in a session. Core keeps a note
 * out of model input, ordinals, targets, anchors and authors; ICM must keep it out of its own model
 * view, turn and author logic. Expected values are Core's: its presentation, ordinals and binding
 * on the C0 fake (pin e492e68c65), never ICM's own output.
 */
import assert from "node:assert/strict"
import test from "node:test"
import type { Session } from "@opencode/schema/session"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { operatorBoundSeq } from "../lib/host/v2/records/compile"
import { scopeHandoverBodies, scopeToHandover } from "../lib/host/v2/handover"
import { createIcmV2Observation } from "../lib/host/v2/observation"
import { formatMessageRef } from "../lib/ref-grammar"
import type { WithParts } from "../lib/state/types"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { createCompressTool } from "../lib/tools/compress"
import { sendCompressNotification, sendDistillNotification, sendExecuteNotification, sendPruneNotification } from "../lib/ui/notification"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { v1OracleSkip } from "./v1-phase-oracle"

const logger: any = { forSession() { return logger }, debug() {}, info() {}, warn() {}, error() {} }
const model = facts().model

export const note = (name: string, seq: number, title = `ICM · Queued compress (receipt ${name})`) => ({ seq,
    message: decodeRow({ id: name, type: "synthetic", description: title, text: `▣ ICM | receipt ${name}`,
        metadata: { acf: { userOnly: true } }, time: { created: seq * 100 } }) })
const user = (name: string, seq: number, text = "goal") => ({ seq,
    message: decodeRow({ id: name, type: "user", text, time: { created: seq * 100 } }) })
const assistant = (name: string, seq: number, content: unknown[], completed = true) => ({ seq,
    message: decodeRow({ id: name, type: "assistant", agent: "build", model, content,
        time: completed ? { created: seq * 100, completed: seq * 100 + 1 } : { created: seq * 100 } }) })
const readTool = (call: string, text: string) => ({ type: "tool", id: call, name: "read",
    state: { status: "completed", input: { path: call }, content: [{ type: "text", text }] },
    time: { created: 100, completed: 101 } })

/** The same model-visible projection as the existing T-PV-1 comparisons. */
const canonical = (messages: readonly WithParts[]) => messages.map((message) => ({ id: message.info.id,
    role: message.info.role, parts: message.parts
        .filter((part) => part.type !== "step-start" && part.type !== "step-finish" && part.type !== "compaction")
        .map((part: any) => part.type === "tool"
            ? { type: "tool", callID: part.callID, tool: part.tool, state: { ...part.state, time: undefined } }
            : part.type === "text" || part.type === "reasoning" ? { type: part.type, text: part.text } : part) }))

type FakeRow = Parameters<typeof createFake>[0][number]

async function enrolledSession(rows: FakeRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    slot.policy.contextAwareness.managementPhaseActive = true
    const config = deepCloneConfig(defaultConfig)
    return { core, slot, config }
}

/** Core's presentation of this session, as the model would receive it. */
async function presented(core: ReturnType<typeof createFake>) {
    const view = await core.domain.view(SESSION, { presented: true, boundary: "latest" })
    const bodies = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    return canonical(mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages)
}

// Receipt between rows, a step's receipt after its completed reply, and one newest of all.
const session = () => [
    user("msg_goal", 1),
    assistant("msg_body", 2, [readTool("call_body", "body evidence ".repeat(20))]),
    note("msg_receipt_mid", 3),
    assistant("msg_reply", 4, [{ type: "text", text: "answer" }]),
    note("msg_receipt_tail", 5),
] as FakeRow[]

test("Q-AT seam: model rows and their bodies drop notes together, with and without a handover cut", () => {
    const rows = [
        { seq: 1, id: "msg_goal", type: "user", keepOnly: false },
        { seq: 2, id: "msg_note", type: "synthetic", keepOnly: false, userOnly: true },
        { seq: 3, id: "msg_reply", type: "assistant", keepOnly: false },
    ] as any[]
    // Core's view lists a note an omit covers among its targets; the scoped records never name it.
    const covering = { id: "r_omit", kind: "omit", targets: ["msg_goal", "msg_note", "msg_reply"], createdSeq: 4 }
    const other = { id: "r_replace", kind: "replace", targets: ["msg_reply"], createdSeq: 4 }
    const view = { revision: 7, rows, records: [covering, other], commits: [] } as any
    const bodies = [{ id: "msg_goal", type: "user" }, { id: "msg_note", type: "synthetic" },
        { id: "msg_reply", type: "assistant" }, { id: "msg_stray", type: "user" }]
    const plain = { ...view, rows: rows.filter((row) => !row.userOnly) }
    assert.strictEqual(scopeToHandover(plain, null), plain, "no note, no cut: the view object is unchanged")
    assert.strictEqual(scopeHandoverBodies(plain, bodies, null), bodies, "no note, no cut: the bodies are unchanged")
    assert.deepEqual(scopeToHandover(view, null).rows.map((row: any) => row.id), ["msg_goal", "msg_reply"])
    for (const boundary of [null, 2]) {
        const records = scopeToHandover(view, boundary).records as any[]
        assert.deepEqual(records.map((record) => record.targets), [["msg_goal", "msg_reply"], ["msg_reply"]], `records at ${boundary}`)
        assert.strictEqual(records[1], other, "a record naming no note is the same object")
    }
    assert.deepEqual(covering.targets, ["msg_goal", "msg_note", "msg_reply"], "Core's record is not mutated")
    // Only the note leaves without a cut; a body the view does not hold keeps its old treatment.
    assert.deepEqual(scopeHandoverBodies(view, bodies, null).map((body) => body.id), ["msg_goal", "msg_reply", "msg_stray"])
    assert.deepEqual(scopeToHandover(view, 2).rows.map((row: any) => row.id), ["msg_reply"])
    assert.deepEqual(scopeHandoverBodies(view, bodies, 2).map((body) => body.id), ["msg_reply"])
    // The pairing mapRows requires: every scoped body has its scoped row and no note is mapped.
    const stored = [user("msg_goal", 1), note("msg_note", 2), assistant("msg_reply", 3, [{ type: "text", text: "a" }])]
        .map((entry) => entry.message) as unknown as StoredRow[]
    const mapped = mapRows(SESSION, scopeHandoverBodies(view, stored as any, null) as unknown as StoredRow[], scopeToHandover(view, null).rows)
    assert.deepEqual(mapped.messages.map((message) => message.info.id), ["msg_goal", "msg_reply"])
})

test("Q-AT policy view with receipts equals Core's presentation before and after an omit spanning a note; notes take no ref", async () => {
    const { core, slot, config } = await enrolledSession(session())
    const readonly = { ...core.domain, commit: async (): Promise<never> => { throw new Error("a reader must not write") } }
    const before = await readPolicyView(readonly, SESSION, slot, config, logger, "latest")
    assert.deepEqual(canonical(before.messages), await presented(core), "T-PV-1 with notes: ICM's view is Core's model input")
    assert.ok(!before.messages.some((message) => message.info.id.startsWith("msg_receipt")), "no note is in ICM's view")
    // Ordinals are Core's: a note takes none, and every later row keeps Core's number.
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    for (const row of view.rows) {
        if (row.userOnly) {
            assert.equal(row.ordinal, undefined, `${row.id}: Core gives a note no ordinal`)
            assert.equal(slot.policy!.messageRefs.byRawId.has(row.id), false, `${row.id}: ICM gives a note no ref`)
        } else if (row.ordinal !== undefined)
            assert.equal(slot.policy!.messageRefs.byRawId.get(row.id), formatMessageRef(row.ordinal), row.id)
    }
    // The operator bound ignores the tail note; Core binds an operator commit to the same row.
    assert.equal(operatorBoundSeq(before.basis), 4, "the newest model row, not the newest raw row")
    const committed = await core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" },
        records: [{ id: "q_omit", kind: "omit", intervals: [{ lo: 2, hi: 3 }], meta: { v: 2, kind: "floor" } }] } as any)
    assert.ok(committed.ok, JSON.stringify(committed))
    assert.deepEqual(committed.normalized ?? [], [], "an omit spanning a note is accepted unchanged")
    const commit = (await core.domain.view(SESSION, { presented: false, boundary: "latest" })).commits.at(-1)!
    assert.equal(commit.authorSeq, operatorBoundSeq(before.basis), "Core's operator binding equals ICM's bound")
    const after = await readPolicyView(readonly, SESSION, slot, config, logger, "latest")
    assert.deepEqual(canonical(after.messages), await presented(core), "T-PV-1 after management with notes")
    assert.ok(!after.messages.some((message) => message.info.id === "msg_body"), "the omit applied")
})

test("Q-AT cold observation: a receipt after the last user turn never becomes the turn", async () => {
    const rows = [...session(), user("msg_second", 6, "next"), assistant("msg_step", 7, [], false), note("msg_receipt_step", 8)] as FakeRow[]
    const { core } = await enrolledSession(rows)
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.policy = createSessionState(); entry.policy.sessionId = SESSION
    const observation = createIcmV2Observation(core.domain, logger)
    await observation.seed(SESSION as Session.ID, entry, await core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    const event = { sessionID: SESSION, agent: "build", model, messages: [] } as unknown as IcmV2ContextEvent
    await observation.observe(event, entry)
    assert.equal(entry.policy!.lastUserMessageId, "msg_second", "the turn is the last user row, not a later note")
})

for (const covered of [true, false]) test(`Q-AT compress ${covered ? "spanning a receipt" : "control, no receipt in range"}: ICM's real stage and execute write mid-step receipts as notes; Core accepts the omit unnormalized and ICM reads it back exact`, async () => {
    const h = await createA3Fixture({ change: (config) => { config.manageNotification = "detailed" } })
    try {
        // ICM's own notification path writes each receipt; this stands in for Core's ctx.session.note.
        const notes: Array<{ id: string; title: string; body: string; after: string | undefined }> = []
        ;(h.toolContext.client as any).session.note = async (input: { sessionID: string; title: string; body: string }) => {
            const after = h.core.drive.snapshot().rows.at(-1)?.message.id
            const id = `msg_receipt_${notes.length}`
            h.append({ id, type: "synthetic", description: input.title, text: input.body, metadata: { acf: { userOnly: true } } })
            notes.push({ id, title: input.title, body: input.body, after })
            return { id }
        }
        // An earlier receipt between the two rows the compress covers (the control has none).
        if (covered) h.append({ id: "msg_receipt_old", type: "synthetic", description: "ICM · Earlier receipt", text: "earlier",
            metadata: { acf: { userOnly: true } } })
        const created = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: "msg_more", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [tool("call_more", "more recoverable evidence ".repeat(300))], time: { created, completed: created + 1 } })
        h.window(12000, 1_000_000) // capacity phase opens; the input limit keeps overflow out of this test
        await h.prepare("msg_stage")
        assert.equal(h.state().contextAwareness.managementPhaseActive, true, "premise: a management phase")
        // The agent addresses rows by Core's labels; the receipt between them takes no ordinal.
        const raw = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
        const ordinal = (id: string) => raw.rows.find((row) => row.id === id)!.ordinal!
        assert.equal(ordinal("msg_more"), ordinal("msg_reading") + 1, "no ordinal between them, with or without the receipt")
        const args = { topic: "evidence", content: { startId: formatMessageRef(ordinal("msg_reading")),
            endId: formatMessageRef(ordinal("msg_more")), summary: "The evidence establishes the needed facts." } }
        const at = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: "msg_stage", type: "assistant", agent: "build", model, finish: "tool-calls",
            content: [tool("call_stage", "staged", "compress", args)], time: { created: at, completed: at + 1 } })
        const staged = await createCompressTool(h.toolContext).execute(args, h.invocation("msg_stage", "call_stage"))
        assert.equal(h.state().stagedOps.length, 1, String(staged))
        assert.equal(notes.length, 1, "the stage receipt is a note")
        assert.match(notes[0].title, /^ICM · Queued compress \(/)
        assert.equal(notes[0].after, "msg_stage", "written mid-step, after the invoking row")
        // The chat row shows the title above the body, so the body starts after the headline the title states.
        assert.match(notes[0].body, /^▣ Queued compress \(~/)
        assert.ok(!notes[0].body.includes("▣ ICM | Queued compress"), "the body does not repeat the title's headline")

        const results: any[] = [], domain = h.core.domain as { commit: typeof h.core.domain.commit }, commit = domain.commit
        domain.commit = async (...input: Parameters<typeof commit>) => { const result = await commit(...input); results.push(result); return result }
        // execute() prepares its own row with the stage receipt newest of all: the turn and step ignore it.
        const executed = await h.execute()
        domain.commit = commit
        assert.match(String(executed), /^Executed: 1 op, /)
        assert.equal(notes.length, 2, "the execute receipt is a note")
        assert.match(notes[1].title, /^ICM · Executed management queue: 1 op(, (~\S+ tokens recovered|no capacity recovered))?$/)
        assert.equal(notes[1].after, "msg_execute", "written after the in-progress execute row")
        const applied = results.filter((result) => result.ok)
        assert.ok(applied.length >= 1, JSON.stringify(results))
        for (const result of applied) assert.deepEqual(result.normalized ?? [], [], "Core normalized nothing")

        const after = await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })
        const omit = after.records.find((record: any) => record.kind === "omit" && record.meta?.kind === "exact-compress") as any
        assert.ok(omit, "an exact-compress omit was committed")
        // Core's view lists the rows the omit covers: the receipt inside the range is covered, not named.
        assert.deepEqual(omit.targets, covered ? ["msg_reading", "msg_receipt_old", "msg_more"] : ["msg_reading", "msg_more"], "the omit spans the receipt")
        const policy = await readPolicyView(h.context, h.sid, h.entry() as RecordsSession, h.config, h.toolContext.logger, "latest")
        // ICM names its summary product by anchor and Core presents the carrier by record: the known
        // representation difference host-v2-cold-legacy-domain.test.ts:313 maps the same way.
        const carrier = after.records.find((record: any) => record.kind === "carrier")!
        const corePresented = await presented(h.core)
        assert.equal(corePresented.filter((message) => message.id === `ctx_${carrier.id}`).length, 1, "Core presents the carrier")
        const products = policy.messages.filter((message) => message.info.id.startsWith("msg_icm_summary"))
        assert.equal(products.length, 1, "ICM presents one summary product")
        assert.deepEqual(canonical(policy.messages).map((message) => message.id === products[0].info.id ? { ...message, id: `ctx_${carrier.id}` } : message),
            corePresented, "T-PV-1 after the compress with receipts")
        assert.ok(!policy.messages.some((message) => ["msg_reading", "msg_more"].includes(message.info.id)), "the range is compressed")
        // Read back as the exact record ICM wrote, never R-79's legacy projection: Core's covered note is
        // not one of the record's omitted rows.
        const records = policy.basis.policyGraph.graph.records
        assert.deepEqual(records.map((record: any) => record.kind), ["exact-compress"], "the compress reads back exact")
        assert.deepEqual((records[0] as any).omittedMessageIds, ["msg_reading", "msg_more"], "no note is an omitted row")
        assert.deepEqual(policy.basis.policyGraph.graph.legacyCompressedMessageIds, [], "no legacy floor")
        const step = await h.prepare("msg_after")
        assert.equal(h.entry().policy!.lastUserMessageId, "msg_goal", "no receipt became a turn")
        for (const id of [...(covered ? ["msg_receipt_old"] : []), ...notes.map((note) => note.id)]) {
            assert.equal(h.entry().policy!.messageRefs.byRawId.has(id), false, `${id}: no ref`)
            assert.ok(!step.rows.some((row: any) => row.message.id === id), `${id}: not in Core's model rows`)
            assert.ok(h.core.drive.snapshot().rows.some((row) => row.message.id === id), `${id}: still stored`)
        }
    } finally { await h.close() }
})
/** Pinned v1's own producers (ICM_V1_PHASE_ORACLE), never strings written here. */
const V1_PIN = "8881b757daf91247a065de2bf4f61535c7893c4b"
async function v1Producers() {
    const root = process.env.ICM_V1_PHASE_ORACLE
    assert.ok(root, "REQUIRED: ICM_V1_PHASE_ORACLE must name pinned canonical v1; no skip or local fallback")
    assert.equal(execFileSync("git", ["diff", V1_PIN, "--", "lib"], { cwd: root, encoding: "utf8" }).trim(), "", "the oracle's source is pinned v1")
    const load = (path: string) => import(pathToFileURL(`${root}/${path}`).href)
    const [notification, state, config] = await Promise.all([load("lib/ui/notification.ts"), load("lib/state/state.ts"), load("lib/config.ts")])
    return { notification, state, config }
}

test("Q-AT stage and execute receipts: each producer writes one titled note with pinned v1's chat text; without a writer, v1's chat path", { skip: v1OracleSkip() }, async () => {
    const v1 = await v1Producers()
    const metadata = () => new Map([["call_a", { tool: "read", parameters: { filePath: "src/a.ts" }, step: 1 }]])
    // CP-ctx-094 C-5: v2's receipt states the installed count's credited change; v1's, its raw total. Equal here.
    const applied = { opCount: 2, totalDelta: 1900, creditedRelief: 1900, perOpSummaries: [
        { tool: "prune", beforeTokens: 1200, afterTokens: 0 }, { tool: "compress", beforeTokens: 900, afterTokens: 200 }] }
    const producers = (lib: any, config: any, state: any) => ({
        prune: (client: any) => lib.sendPruneNotification(client, logger, config, state, SESSION, ["call_a"], metadata(), 2100, undefined, {}, process.cwd()),
        "extract-distill": (client: any) => lib.sendDistillNotification(client, logger, config, state, SESSION, [{ ref: "msg0001-call_a",
            callID: "call_a", description: "read src/a.ts", tokensSaved: 1800, originalTokens: 2000, replacementTokens: 200 }], metadata(), process.cwd(), {}),
        compress: (client: any) => lib.sendCompressNotification(client, logger, config, state, SESSION, ["call_a"], ["msg_x", "msg_y"],
            "evidence", "The evidence establishes the facts.", { messageIndex: 2 }, { messageIndex: 5 }, 10, 120, 0, 2400, {}),
        execute: (client: any) => lib.sendExecuteNotification(client, logger, config, state, SESSION, applied, {}, false, null),
    })
    const ours = producers({ sendPruneNotification, sendDistillNotification, sendCompressNotification, sendExecuteNotification },
        deepCloneConfig(defaultConfig), createSessionState())
    const theirs = producers(v1.notification, v1.config.deepCloneConfig(v1.config.defaultConfig), v1.state.createSessionState())
    const prompted = (sent: string[]) => ({ session: { prompt: async ({ body }: any) => { sent.push(body.parts.map((part: any) => part.text).join("\n")) } },
        tui: { showToast: async () => { throw new Error("a chat receipt is not a toast") } } })
    for (const name of Object.keys(ours) as Array<keyof typeof ours>) {
        const expected: string[] = []
        await theirs[name](prompted(expected))
        assert.equal(expected.length, 1, `${name}: v1 wrote one chat line`)
        const notes: any[] = []
        await ours[name]({ session: { note: async (input: any) => { notes.push(input); return { id: "msg_note" } },
            prompt: async () => { throw new Error("a note-aware host never gets the prompt") } },
            tui: { showToast: async () => { throw new Error("a chat receipt is not a toast") } } })
        assert.equal(notes.length, 1, `${name}: one note`)
        assert.equal(notes[0].sessionID, SESSION)
        // CP-ctx-085, CP-ctx-094: the execute receipt's one intended difference from pinned v1 is its total, now
        // what the application recovered as ICM credits it (here equal to v1's raw total). Every other byte, and
        // every other producer, keeps v1's text.
        const recovered = /total ~(\S+) recovered;/g
        const spans = name === "execute" ? [...expected[0].matchAll(recovered)] : []
        if (name === "execute") assert.equal(spans.length, 1, "pinned v1's execute body states its total once")
        const body = name === "execute" ? expected[0].replace(recovered, "~$1 tokens recovered;") : expected[0]
        // ICM 3.0.1: a note titled by its receipt's headline leaves that line, and the blank lines after it,
        // out of its body, since the chat row shows the title above the body. The execute note has its own
        // title and keeps its whole body; the chat and toast channels keep v1's whole text.
        const noteBody = name === "execute" ? body : body.replace(/^[^\n]*\n(?:[ \t]*\n)*/, "")
        assert.notEqual(noteBody, "", `${name}: premise: the detailed receipt has a body under its headline`)
        assert.equal(notes[0].body, noteBody, `${name}: the body is v1's chat text${name === "execute" ? ", with the recovered phrase" : ", after its headline"}`)
        const headline = expected[0].split("\n")[0]
        const title = name === "execute"
            ? `ICM · Executed management queue: ${applied.opCount} ops, ~${spans[0][1]} tokens recovered`
            : `ICM · ${headline.replace(/^▣ ICM \| /, "")}`
        assert.equal(notes[0].title, title, `${name}: the title is the receipt's own headline`)
        assert.ok(!notes[0].title.includes("\n") && notes[0].title.trim() === notes[0].title, `${name}: one line`)
        if (name !== "execute") assert.ok(!notes[0].body.includes(headline), `${name}: the body does not repeat the title's headline`)
        const fallback: string[] = []
        await ours[name](prompted(fallback))
        assert.deepEqual(fallback, [body], `${name}: without a note writer, v1's chat path and text`)
    }
})
test("CP-ctx-094 (CP-ctx-085 T-R1): the execute receipt states what the application recovered as ICM credits it, on the note, chat and toast channels", async () => {
    const guard = (preDelta: number, postDelta: number) => ({ preDelta, postDelta, preCount: 0, postCount: 0, count: 0, withheldCredit: false, degraded: false })
    const cases: { totalDelta: number; creditedRelief?: number; removalGuard?: object; phrase: string | null }[] = [
        { totalDelta: 1900, creditedRelief: 1900, phrase: "~1.9K tokens recovered" },
        { totalDelta: 1900, creditedRelief: 0, phrase: "no capacity recovered" },
        { totalDelta: -31, creditedRelief: -31, phrase: "no capacity recovered" },
        // The installed count's credit, not the raw total: here it credits less than the raw removal, or nothing.
        { totalDelta: 1900, creditedRelief: 500, removalGuard: guard(450, 1450), phrase: "~500 tokens recovered" },
        { totalDelta: 2057, creditedRelief: -38, removalGuard: guard(-38, 2095), phrase: "no capacity recovered" },
        // Unknown (no count installed from the valuation, or not a number): no amount, the rest unchanged; the
        // installed adjustment's raw partition and the raw total never stand in for it (r10 review B2).
        { totalDelta: 1900, phrase: null },
        { totalDelta: 2057, removalGuard: guard(-38, 2095), phrase: null },
        { totalDelta: 1900, creditedRelief: Number.NaN, phrase: null },
    ]
    for (const { totalDelta, creditedRelief, removalGuard, phrase } of cases) {
        const applied = { opCount: 1, totalDelta, ...(creditedRelief === undefined ? {} : { creditedRelief }), ...(removalGuard ? { removalGuard } : {}),
            perOpSummaries: [{ tool: "compress", beforeTokens: 0, afterTokens: 31 }] } as any
        const config = deepCloneConfig(defaultConfig)
        const notes: any[] = [], prompts: string[] = [], toasts: any[] = []
        await sendExecuteNotification({ session: { note: async (input: any) => { notes.push(input); return { id: "msg_note" } } } },
            logger, config, createSessionState(), SESSION, applied, {}, false, null)
        await sendExecuteNotification({ session: { prompt: async ({ body }: any) => { prompts.push(body.parts.map((part: any) => part.text).join("\n")) } } },
            logger, config, createSessionState(), SESSION, applied, {}, false, null)
        config.manageNotificationType = "toast"
        await sendExecuteNotification({ tui: { showToast: async ({ body }: any) => { toasts.push(body) } } },
            logger, config, createSessionState(), SESSION, applied, {}, false, null)
        assert.equal(notes[0].title, `ICM · Executed management queue: 1 op${phrase ? `, ${phrase}` : ""}`, `${totalDelta}: title`)
        for (const [channel, text] of [["note", notes[0].body], ["chat", prompts[0]], ["toast", toasts[0].message]] as const) {
            if (phrase) assert.ok(text.includes(` — ${phrase}; session total `), `${totalDelta} ${channel}: ${text}`)
            else assert.ok(text.includes("(~0→~31); session total ") && !/recovered/.test(text), `${totalDelta} ${channel}: no amount: ${text}`)
            assert.doesNotMatch(text, /\bnet (removed|added)\b|no net change|~-|NaN/, `${totalDelta} ${channel}: no net phrase or bare sign`)
        }
    }
})

test("Q-AT failure: a rejected receipt write never fails or replays the management action", async () => {
    const h = await createA3Fixture({ change: (config) => { config.manageNotification = "detailed" } })
    try {
        let attempts = 0
        ;(h.toolContext.client as any).session.note = async () => { attempts++; throw new Error("injected note store failure") }
        const results: any[] = [], domain = h.core.domain as { commit: typeof h.core.domain.commit }, commit = domain.commit
        domain.commit = async (...input: Parameters<typeof commit>) => { const result = await commit(...input); results.push(result); return result }
        h.window(12000, 1_000_000)
        const { result: staged } = await h.stage()
        assert.match(String(staged), /^Queued compress/, "staging succeeds although its receipt failed")
        const executed = await h.execute()
        domain.commit = commit
        assert.match(String(executed), /^Executed: 1 op, /, "the execute result is unchanged")
        assert.equal(attempts, 2, "one write per receipt, never retried")
        assert.ok(results.length >= 1 && results.every((result) => result.ok), `every Core commit succeeded: ${JSON.stringify(results)}`)
        const applied = (await h.core.domain.view(h.sid, { presented: false, boundary: "latest" })).records
            .filter((record: any) => record.meta?.kind === "exact-compress" && record.kind === "carrier")
        assert.equal(applied.length, 1, "the queue applied exactly once")
        assert.equal(h.state().stagedOps.length, 0, "nothing is left to replay")
        const failures = h.logs.filter((entry) => entry.level === "error" && entry.message === "Failed to send notification")
        assert.equal(failures.length, 2, "each failed receipt is logged")
        assert.match(String(failures[0].data.error), /injected note store failure/)
        assert.ok(!h.core.drive.snapshot().rows.some((row) => (row.message as any).metadata?.acf?.userOnly), "no note was stored")
    } finally { await h.close() }
})
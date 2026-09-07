/**
 * A compress carrying a compound-ref `preserve` must COMMIT.
 *
 * THE DEFECT (live 2026-08-28 → 2026-09-06, 14 failed executes across 6 sessions, two of them
 * overflow auto-applies that fell back to withholding): `compress.ts` builds
 * `manageableMessageIds` as the REMOVAL set — a message holding a preserved output is excluded at
 * `hasProtectedPart`, because the preserve keeps its whole containing message. `compressDraftFor`
 * then derived `retainedMessageIds` as *preserve parents ∩ manageableMessageIds* — empty by
 * construction — while `preserveEvidence` named the parent unconditionally. CJ-4.3 ("preserve
 * evidence names retained parents") therefore threw on EVERY commit of a queue holding such a
 * compress: `preserve evidence names <parent>, which is not retained (block bN)`.
 *
 * WHY THE SUITE WAS GREEN: `compile-queue.test.ts`'s CJ-4.1 case fed `compressDraftFor` a fixture
 * with the preserved parent INSIDE `manageableMessageIds` — a shape the tool never produces. No
 * test drove the real `compress` tool with a compound-ref `preserve` through compile → bind →
 * validate. This file is that test, entering at the production caller (`createExecuteTool`).
 *
 * Calibration: the "commits" case failed RED against the pre-fix draft with exactly the production
 * message; the no-preserve control was green before and after.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createRawSessionState,
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
    TEST_EXACT_READING,
} from "./ordinary-epoch-fixture.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"

// STORAGE ISOLATION — the physical writer is stubbed below; the env is defence in depth so no
// path that bypasses the injected writer can reach the operator's live corpus.
const TEST_XDG = join(tmpdir(), `icm-preserve-commit-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_preserve_commit"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    return config
}

// Call IDs carry the `call_` prefix so `extractFragment` yields the six characters after it —
// the compound refs below are therefore the exact spelling the agent would type.
const KEEP = "call_keep00aaaaaa" // the preserved output → ref msg0001-keep00
const SIB = "call_sib000bbbbbb" // its sibling in the same message (manageable)
const GONE = "call_gone00cccccc" // an output in a removable message
const KEEP_OUTPUT = "KEEP THIS OUTPUT ".repeat(40)
const SIB_OUTPUT = "SIBLING OUTPUT ".repeat(40)
const GONE_OUTPUT = "GONE OUTPUT ".repeat(40)

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

const readPart = (callID: string, output: string, messageID: string): any => ({
    type: "tool",
    id: `p-${callID}`,
    callID,
    tool: "read",
    messageID,
    sessionID: SES,
    state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
})

/**
 * msg0000 u_first (authored)   — range start; anchored under `protectedUserMessages`
 * msg0001 a1                   — holds KEEP (preserved) and SIB (manageable sibling)
 * msg0002 a2                   — holds GONE; removable
 * msg0003 a3                   — the authoring message: compress + execute-management parts
 * msg0004 u_current (authored) — the instruction being executed, OUTSIDE the range
 */
function conversation(): any[] {
    return [
        {
            info: { id: "u_first", sessionID: SES, role: "user", time: { created: 100 }, ...PROMPT_FIELDS },
            parts: [{ type: "text", text: "EARLIER INSTRUCTION ".repeat(40), id: "u_first_p", messageID: "u_first", sessionID: SES }],
        },
        {
            info: { id: "a1", sessionID: SES, role: "assistant", time: { created: 200 } },
            parts: [
                { type: "text", text: "FIRST REPLY ".repeat(40), id: "a1_t", messageID: "a1", sessionID: SES },
                readPart(KEEP, KEEP_OUTPUT, "a1"),
                readPart(SIB, SIB_OUTPUT, "a1"),
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
            ],
        },
        {
            info: { id: "a2", sessionID: SES, role: "assistant", time: { created: 300 } },
            parts: [
                { type: "text", text: "SECOND REPLY ".repeat(40), id: "a2_t", messageID: "a2", sessionID: SES },
                readPart(GONE, GONE_OUTPUT, "a2"),
                { type: "step-finish", id: "sf2", messageID: "a2", sessionID: SES },
            ],
        },
        {
            info: { id: "a3", sessionID: SES, role: "assistant", time: { created: 400 } },
            parts: [
                {
                    type: "tool",
                    id: "p-cmp",
                    callID: "c-cmp",
                    tool: "compress",
                    messageID: "a3",
                    sessionID: SES,
                    state: { status: "completed", input: {}, output: "" },
                },
                {
                    type: "tool",
                    id: "p-exec",
                    callID: "c-exec",
                    tool: "execute-management",
                    messageID: "a3",
                    sessionID: SES,
                    state: { status: "completed", input: {}, output: "" },
                },
                { type: "step-finish", id: "sf3", messageID: "a3", sessionID: SES },
            ],
        },
        {
            info: { id: "u_current", sessionID: SES, role: "user", time: { created: 500 }, ...PROMPT_FIELDS },
            parts: [{ type: "text", text: "THE LIVE INSTRUCTION ".repeat(40), id: "u_current_p", messageID: "u_current", sessionID: SES }],
        },
    ]
}

function stateFor(messages: any[]): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    // Owning-currency story (b), EXACT. The queue is staged in this epoch; runExecute records
    // the matching forward observation for its real owning message before applying it.
    establishTestOrdinaryEpoch(state, TEST_EXACT_READING)
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 218_000
    state.modelContextLimit = 250_000
    state.modelInputLimit = 0
    state.managementEntryTokenCount = 200_000
    state.resolvedMode = "optimize"
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    // The manageable map the injection step would have built for the agent.
    state.manageableIdMap.set("msg0001-keep00", KEEP)
    state.manageableIdMap.set("msg0001-sib000", SIB)
    state.manageableIdMap.set("msg0002-gone00", GONE)
    return state
}

function makeClient(messages: any[]): any {
    return {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
}

function toolCtx(state: any, messages: any[], config: any): any {
    return {
        client: makeClient(messages),
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
}

/** Stages through the REAL tool, authored from `a3` so the §2.14 key resolves and bind compiles. */
async function stageCompress(state: any, messages: any[], config: any, preserve?: string[]): Promise<string> {
    const tool = createCompressTool(toolCtx(state, messages, config)) as any
    return tool.execute(
        {
            topic: "Range Summary",
            content: { startId: "msg0000", endId: "msg0002", summary: "a short consolidated summary of the range" },
            ...(preserve ? { preserve } : {}),
        },
        { sessionID: SES as any, messageID: "a3", ask: async () => {} },
    )
}

/** The explicit production caller; `messageID: "a3"` resolves CB-3 to the execute-management part. */
async function runExecute(state: any, messages: any[], config: any): Promise<string> {
    await observeTestReadingRequest(state, "a3", TEST_EXACT_READING)
    const tool = createExecuteTool(toolCtx(state, messages, config)) as any
    return tool.execute({}, { sessionID: SES as any, messageID: "a3", ask: async () => {} })
}

// CP-ctx-054 v7: the committed record lives in the output-authority graph, not a flat journal.
// Its topology fields (`retainedMessageIds`, `removableMessageIds`, `selectedSourceMessageIds`,
// `omittedMessageIds`, `preserveEvidence`) are unchanged; `inducedOutputIds` became the total,
// parent-linked `outputEffects`, where the compress-induced siblings of a RETAINED parent are the
// `surviving-revision` effects and outputs that leave with a REMOVED parent are
// `subsumed-by-parent-removal`. Per-output revision streams live at
// `outputAuthority.outputs.revisions[callId].revisions`.
const exactRecords = (state: any): any[] =>
    (state.outputAuthority?.records ?? []).filter((r: any) => r.kind === "exact-compress")
const inducedOutputIds = (record: any): string[] =>
    (record.outputEffects ?? []).filter((e: any) => e.disposition === "surviving-revision").map((e: any) => e.callId)
const subsumedOutputIds = (record: any): string[] =>
    (record.outputEffects ?? []).filter((e: any) => e.disposition === "subsumed-by-parent-removal").map((e: any) => e.callId)
const revisionSources = (state: any, callId: string): string[] | undefined =>
    state.outputAuthority?.outputs?.revisions?.[callId]?.revisions?.map((r: any) => r.source)

function render(state: any, config: any, messages: any[]): any[] {
    // Deep clone: `applyManagement` writes `part.state.output` in place, and the fixture must
    // stay pristine for the assertions that compare against the original bodies.
    const rendered = JSON.parse(JSON.stringify(messages))
    applyManagement(state, noopLogger, config, rendered)
    return rendered
}

describe("compound-ref preserve — the staged shape the journal must accept", () => {
    it("FIXTURE GUARD: the tool excludes the preserved parent from manageableMessageIds and keeps the callID in preserveCallIds", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await stageCompress(state, messages, makeConfig(), ["msg0001-keep00"])

        const op = state.stagedOps.find((o: any) => o.tool === "compress")
        assert.ok(op, "compress staged")
        assert.deepEqual(op.preserveCallIds, [KEEP])
        assert.equal(op.manageableMessageIds.includes("a1"), false, "the preserved parent is NOT a removal target")
        assert.equal(op.manageableMessageIds.includes("a2"), true, "control: the unpreserved message IS")
        assert.equal(op.manageableToolIds.includes(SIB), true, "the sibling output in the retained parent is manageable")
        assert.equal(op.manageableToolIds.includes(KEEP), false, "the preserved output is not")
        assert.ok(op.authoredKey, "FIXTURE GUARD: the authored key resolved, so compile will not fail closed")
    })
})

describe("compound-ref preserve — commit", () => {
    it("COMMITS: the preserved parent is retained, evidence names it, siblings are compress-induced, and the render keeps the preserved body", async () => {
        const messages = conversation()
        const config = makeConfig()
        const state = stateFor(messages)
        await stageCompress(state, messages, config, ["msg0001-keep00"])

        // Pre-fix this rejected with the production message; see the file header.
        const result = await runExecute(state, messages, config)
        assert.match(result, /applied|Applied|executed|Executed/, `execute must report application, got: ${result}`)
        assert.equal(state.stagedOps.length, 0, "the queue was consumed")

        const records = exactRecords(state)
        assert.equal(records.length, 1, "one exact record bound")
        const record = records[0]
        assert.deepEqual(record.retainedMessageIds, ["a1"], "the preserved parent is RETAINED")
        assert.deepEqual(record.removableMessageIds, ["a2"], "the unpreserved message is REMOVABLE")
        assert.deepEqual([...record.selectedSourceMessageIds].sort(), ["a1", "a2"], "CJ-4.1: selected = removable ⊎ retained")
        assert.deepEqual(record.omittedMessageIds, ["a2"], "only the removable message is omitted")
        assert.deepEqual(record.preserveEvidence, [{ callId: KEEP, parentMessageId: "a1", reason: "authored-preserve" }])
        assert.deepEqual(inducedOutputIds(record), [SIB], "CI-1: the retained parent's sibling output is compress-induced")
        assert.deepEqual(subsumedOutputIds(record), [GONE], "GONE leaves with its removed parent")

        // Live authority agrees with the record (v7: a managed output has a revision stream; an
        // output that leaves with its removed parent has none - its omission is message-level).
        assert.deepEqual(revisionSources(state, SIB), ["compress-induced"], "the sibling is managed")
        assert.equal(revisionSources(state, GONE), undefined, "the removed message's output needs no stream of its own")
        assert.equal(revisionSources(state, KEEP), undefined, "the preserved output is untouched")

        // The rendered request: a2 gone, a1 present with KEEP intact and SIB stubbed.
        const rendered = render(state, config, messages)
        assert.equal(rendered.some((m: any) => m.info.id === "a2"), false, "the removable message was compressed away")
        const a1 = rendered.find((m: any) => m.info.id === "a1")
        assert.ok(a1, "the preserved parent survives beside the summary")
        const keep = a1.parts.find((p: any) => p.callID === KEEP)
        assert.equal(keep?.state?.output, KEEP_OUTPUT, "the preserved body is byte-identical")
        const sib = a1.parts.find((p: any) => p.callID === SIB)
        assert.ok(sib, "the sibling part is still there")
        assert.notEqual(sib.state.output, SIB_OUTPUT, "but its body is stubbed")
    })

    it("NEGATIVE CONTROL: the same range WITHOUT preserve commits with no retained parent and no evidence", async () => {
        const messages = conversation()
        const config = makeConfig()
        const state = stateFor(messages)
        await stageCompress(state, messages, config)

        await runExecute(state, messages, config)
        const records = exactRecords(state)
        assert.equal(records.length, 1)
        assert.deepEqual(records[0].retainedMessageIds, [])
        assert.deepEqual(records[0].preserveEvidence, [])
        assert.deepEqual(inducedOutputIds(records[0]), [])
        assert.deepEqual([...subsumedOutputIds(records[0])].sort(), [GONE, KEEP, SIB].sort(), "every output leaves with its removed parent")
        assert.deepEqual([...records[0].omittedMessageIds].sort(), ["a1", "a2"], "both assistant messages are omitted")

        const rendered = render(state, config, messages)
        assert.equal(rendered.some((m: any) => m.info.id === "a1"), false, "POSITIVE CONTROL: without preserve the parent goes too")
        assert.equal(rendered.some((m: any) => m.info.id === "a2"), false)
    })

    it("TWO preserved outputs in ONE parent yield one retained parent and two evidence entries", async () => {
        const messages = conversation()
        const config = makeConfig()
        const state = stateFor(messages)
        await stageCompress(state, messages, config, ["msg0001-keep00", "msg0001-sib000"])

        await runExecute(state, messages, config)
        const record = exactRecords(state)[0]
        assert.ok(record, "one exact record bound")
        assert.deepEqual(record.retainedMessageIds, ["a1"], "one parent, once")
        assert.deepEqual(
            record.preserveEvidence.map((e: any) => e.callId).sort(),
            [KEEP, SIB].sort(),
        )
        assert.deepEqual(inducedOutputIds(record), [], "nothing in the retained parent is induced — both outputs are preserved")
        assert.equal(revisionSources(state, SIB), undefined)
        assert.equal(revisionSources(state, KEEP), undefined)
    })
})

/**
 * MESSAGE-REF preserve keeps the WHOLE message — text AND every tool output in it (CP-ctx-054
 * DD-U1 Option A, user-selected; forward-ported to this build).
 *
 * THE DEFECT: `preserveMessageIds` only kept the message out of `manageableMessageIds` (the
 * removal domain); the tool loop still pushed every unprotected output in that message into
 * `manageableToolIds` (the output domain), which install marks and render stubs. So
 * `preserve: ["msg0001"]` kept the text and stubbed KEEP and SIB — the v1 "keep the message,
 * prune its outputs" semantics, which is not the preserve contract. The compound-ref case above
 * is the confusable contrast: there the named output stays whole and the SIBLING is stubbed
 * (CP-038 CI-1 / CP-054 A-T6), deliberately.
 */
describe("message-ref preserve — the whole message, tool outputs included", () => {
    it("FIXTURE GUARD + COMMITS: `preserve: [msgNNNN]` keeps every tool output in that message intact, outside the compress's output domain", async () => {
        const messages = conversation()
        const config = makeConfig()
        const state = stateFor(messages)
        await stageCompress(state, messages, config, ["msg0001"])

        const op = state.stagedOps.find((o: any) => o.tool === "compress")
        assert.ok(op, "compress staged")
        assert.deepEqual(op.preserveCallIds, [], "a message ref mints no compound-ref preserve")
        assert.equal(op.manageableMessageIds.includes("a1"), false, "the preserved message is NOT a removal target")
        assert.deepEqual(op.manageableMessageIds, ["a2"], "control: the unpreserved message IS")
        assert.deepEqual(op.manageableToolIds, [GONE], "the preserved message's outputs are NOT in the output domain; the removable message's output is")

        const result = await runExecute(state, messages, config)
        assert.match(result, /applied|Applied|executed|Executed/, `execute must report application, got: ${result}`)
        assert.equal(state.stagedOps.length, 0, "the queue was consumed")

        // Journal topology: a message-ref-only parent stays OUTSIDE selection (CP-054 §3.13) —
        // nothing about it is removed, retained, evidenced, or induced.
        const record = exactRecords(state)[0]
        assert.ok(record, "one exact record bound")
        assert.deepEqual(record.retainedMessageIds, [])
        assert.deepEqual(record.removableMessageIds, ["a2"])
        assert.deepEqual(record.omittedMessageIds, ["a2"])
        assert.deepEqual(record.preserveEvidence, [])
        assert.deepEqual(inducedOutputIds(record), [])
        assert.deepEqual(subsumedOutputIds(record), [GONE], "only the removed message's output has an effect; the preserved message's outputs have none")

        // Live authority: no output in the preserved message carries a revision; the removed
        // message's output has none either (message-level omission, asserted on the record above).
        assert.equal(revisionSources(state, GONE), undefined)
        assert.equal(revisionSources(state, KEEP), undefined, "KEEP is untouched")
        assert.equal(revisionSources(state, SIB), undefined, "SIB is untouched — this is the assertion the defect fails")

        // The rendered request: a2 gone; a1 whole — text and BOTH bodies byte-identical.
        const rendered = render(state, config, messages)
        assert.equal(rendered.some((m: any) => m.info.id === "a2"), false, "the removable message was compressed away")
        const a1 = rendered.find((m: any) => m.info.id === "a1")
        assert.ok(a1, "the preserved message survives beside the summary")
        assert.equal(a1.parts.find((p: any) => p.id === "a1_t")?.text, "FIRST REPLY ".repeat(40), "its text is intact")
        assert.equal(a1.parts.find((p: any) => p.callID === KEEP)?.state?.output, KEEP_OUTPUT, "KEEP body byte-identical")
        assert.equal(a1.parts.find((p: any) => p.callID === SIB)?.state?.output, SIB_OUTPUT, "SIB body byte-identical — not stubbed")
    })

    it("MIXED: a compound ref AND its message ref — the parent is retained with evidence, and the message ref suppresses the sibling's induced stub", async () => {
        const messages = conversation()
        const config = makeConfig()
        const state = stateFor(messages)
        await stageCompress(state, messages, config, ["msg0001-keep00", "msg0001"])

        const op = state.stagedOps.find((o: any) => o.tool === "compress")
        assert.deepEqual(op.preserveCallIds, [KEEP])
        assert.deepEqual(op.manageableToolIds, [GONE], "SIB is suppressed by the message ref, not staged as manageable")

        await runExecute(state, messages, config)
        const record = exactRecords(state)[0]
        assert.ok(record, "one exact record bound")
        assert.deepEqual(record.retainedMessageIds, ["a1"], "authored compound retention still admits the parent to selected+retained")
        assert.deepEqual(record.preserveEvidence, [{ callId: KEEP, parentMessageId: "a1", reason: "authored-preserve" }])
        assert.deepEqual(inducedOutputIds(record), [], "no sibling effect — the message ref keeps every body")
        assert.equal(revisionSources(state, SIB), undefined)
        assert.equal(revisionSources(state, KEEP), undefined)

        const a1 = render(state, config, messages).find((m: any) => m.info.id === "a1")
        assert.equal(a1.parts.find((p: any) => p.callID === KEEP)?.state?.output, KEEP_OUTPUT)
        assert.equal(a1.parts.find((p: any) => p.callID === SIB)?.state?.output, SIB_OUTPUT)
    })
})

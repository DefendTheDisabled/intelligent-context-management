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
    establishTestAcceptedReading,
    observeTestReadingRequest,
    TEST_EXACT_READING,
} from "./ordinary-epoch-fixture.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { PreserveApplicationError } from "../lib/state/staged-queue.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import {
    __setPhysicalWriteForTests,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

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
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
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
    acceptReading(state, messages, 200_000)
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

/** The 200K scalar is the accepted usage at a3, outside the removable range. */
function acceptReading(state: any, messages: any[], count: number): void {
    const reading = messages.find((m) => m.info.id === "a3")
    assert.ok(reading)
    for (const m of messages.filter((m) => m.info.role === "assistant")) {
        m.info.providerID = TEST_EXACT_READING.providerId
        m.info.modelID = TEST_EXACT_READING.modelId
    }
    reading.info.tokens = { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    establishTestAcceptedReading(state, reading, TEST_EXACT_READING)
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

// ===========================================================================
// CP-ctx-061 T-1 — THE SAME COMMIT PATH, for a target the body map never admitted
//
// Everything above seeds `manageableIdMap` by hand (`stateFor`), which is the population the
// RETIRED lookup could already resolve. T-1 requires the newly admitted one: an output that is
// S-protected and C-unprotected at once, so the real map producer leaves it OUT of the map while
// compress is free to preserve it. `skill` is such a tool under the defaults
// (`tools.settings.protectedTools` holds it; `tools.compress.protectedTools` is ["task"]).
//
// Nothing below writes `state.manageableIdMap`. `insertManagementContext` builds it, and the
// fixture guard asserts the absence that makes this case discriminating.
// ===========================================================================

const SKILL = "call_skill0dddddd" // → msg0001-skill0 : S-protected, C-UNprotected
const SKILL_REF = "msg0001-skill0"
const SKILL_OUTPUT = "SKILL OUTPUT ".repeat(40)

/** The base conversation with a1's first output swapped to a `skill` tool. */
function conversationWithSkill(): any[] {
    const messages = conversation()
    const a1 = messages[1]
    const keepIdx = a1.parts.findIndex((p: any) => p.callID === KEEP)
    a1.parts[keepIdx] = {
        type: "tool",
        id: `p-${SKILL}`,
        callID: SKILL,
        tool: "skill",
        messageID: "a1",
        sessionID: SES,
        state: { status: "completed", input: { filePath: `${SKILL}.txt` }, output: SKILL_OUTPUT },
    }
    return messages
}

/** Same state as `stateFor`, minus the hand-seeded map — the REAL producer builds it. */
function stateWithRealMap(messages: any[], config: any): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    establishTestOrdinaryEpoch(state, TEST_EXACT_READING)
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 218_000
    state.modelContextLimit = 250_000
    state.modelInputLimit = 0
    state.managementEntryTokenCount = 200_000
    state.resolvedMode = "optimize"
    state.phaseReason = "agent-initiated"
    acceptReading(state, messages, 200_000)
    // FALSE so the production builder actually runs; fixtures that set these true SKIP the build.
    state.managementListInitialized = false
    state.manageableIdMapFrozen = false
    messages.forEach((m: any, i: number) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    for (const [callID, tool] of [
        [SKILL, "skill"],
        [SIB, "read"],
        [GONE, "read"],
    ] as const) {
        state.toolParameters.set(callID, {
            tool,
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    // ICM's synthetic U1/U2 are request-only; injection runs on a copy so the tool's own fetch
    // never sees them.
    insertManagementContext(state, config, noopLogger, JSON.parse(JSON.stringify(messages)))
    return state
}

describe("CP-ctx-061 T-1 — a body-protected output preserves, commits, and induces its sibling", () => {
    it("FIXTURE GUARD: the real producer leaves the skill ref OUT of the body map, and admits its sibling", () => {
        const messages = conversationWithSkill()
        const state = stateWithRealMap(messages, makeConfig())
        assert.equal(
            state.manageableIdMap.has(SKILL_REF),
            false,
            `${SKILL_REF} must be absent from the body map — that absence is what makes this ` +
                `case discriminating. Map held: [${[...state.manageableIdMap.keys()].join(", ")}]`,
        )
        // CONTROL: without this, an empty map would satisfy the assertion above for the wrong
        // reason and the whole block would prove nothing.
        assert.equal(
            state.manageableIdMap.has("msg0001-sib000"),
            true,
            "the ordinary sibling must be admitted, or the map never got built",
        )
    })

    it("EXECUTES: named output and text survive, the ordinary sibling is compress-induced, the rest becomes the summary", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)

        const mapBefore = JSON.stringify([...state.manageableIdMap.entries()])
        const grantsBefore = JSON.stringify([...state.promotedCallIds])

        await stageCompress(state, messages, config, [SKILL_REF])
        const result = await runExecute(state, messages, config)
        assert.match(result, /applied|Applied|executed|Executed/, `execute must apply: ${result}`)
        assert.equal(state.stagedOps.length, 0, "the queue was consumed")

        const record = exactRecords(state)[0]
        assert.ok(record, "one exact record bound")
        assert.deepEqual(record.retainedMessageIds, ["a1"], "the preserved parent is RETAINED")
        assert.deepEqual(record.removableMessageIds, ["a2"])
        assert.deepEqual([...record.selectedSourceMessageIds].sort(), ["a1", "a2"], "CJ-4.1")
        assert.deepEqual(record.omittedMessageIds, ["a2"], "the rest became the summary")
        assert.deepEqual(record.preserveEvidence, [
            { callId: SKILL, parentMessageId: "a1", reason: "authored-preserve" },
        ])
        // THE CI-1 EFFECT, executed rather than inferred from staging.
        assert.deepEqual(
            inducedOutputIds(record),
            [SIB],
            "the retained parent's ordinary sibling receives the surviving-revision effect",
        )
        assert.deepEqual(subsumedOutputIds(record), [GONE])
        assert.deepEqual(revisionSources(state, SIB), ["compress-induced"])
        assert.equal(revisionSources(state, SKILL), undefined, "the preserved output is untouched")

        // The installed render.
        const rendered = render(state, config, messages)
        assert.equal(rendered.some((m: any) => m.info.id === "a2"), false)
        const a1 = rendered.find((m: any) => m.info.id === "a1")
        assert.ok(a1, "the preserved parent survives beside the summary")
        assert.equal(
            a1.parts.find((p: any) => p.callID === SKILL)?.state?.output,
            SKILL_OUTPUT,
            "the preserved body is byte-identical",
        )
        assert.equal(
            a1.parts.find((p: any) => p.id === "a1_t")?.text,
            "FIRST REPLY ".repeat(40),
            "its message's text survives with it",
        )
        assert.notEqual(
            a1.parts.find((p: any) => p.callID === SIB)?.state?.output,
            SIB_OUTPUT,
            "the unnamed sibling's body is stubbed",
        )

        // RELATION SEPARATION across the whole staged→executed path.
        assert.equal(JSON.stringify([...state.manageableIdMap.entries()]), mapBefore)
        assert.equal(JSON.stringify([...state.promotedCallIds]), grantsBefore)
    })

    it("CONFUSABLE CONTROL: the same range without preserve removes the parent and its skill output", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await stageCompress(state, messages, config)
        await runExecute(state, messages, config)

        const record = exactRecords(state)[0]
        assert.deepEqual(record.retainedMessageIds, [])
        assert.deepEqual([...record.omittedMessageIds].sort(), ["a1", "a2"])
        assert.equal(
            render(state, config, messages).some((m: any) => m.info.id === "a1"),
            false,
            "unpreserved, the parent goes — so the case above is SELECTION, not syntax acceptance",
        )
    })
})

// ===========================================================================
// CP-ctx-061 T-5 — composition, topology and overlap, for the newly admitted population
//
// Every cell below uses the S=1/C=0 target (absent from `manageableIdMap`) rather than the
// hand-seeded fixture above, because that is the population this CP admits and the one whose
// topology was never exercised.
// ===========================================================================

const distillOn = async (state: any, messages: any[], config: any, ref: string, text: string) =>
    (createDistillTool(toolCtx(state, messages, config)) as any).execute(
        { targets: [{ id: ref, distillation: text }] },
        { sessionID: SES as any, messageID: "a3", ask: async () => {} },
    )

const pruneOn = async (state: any, messages: any[], config: any, refs: string[]) =>
    (createPruneTool(toolCtx(state, messages, config)) as any).execute(
        { ids: refs },
        { sessionID: SES as any, messageID: "a3", ask: async () => {} },
    )

describe("CP-ctx-061 T-5 — composition and topology from the real S=1/C=0 producer", () => {
    it("selected = removable ∪ retained and the two are DISJOINT; the retained parent is not omitted", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await stageCompress(state, messages, config, [SKILL_REF])
        await runExecute(state, messages, config)

        const r = exactRecords(state)[0]
        const removable: string[] = r.removableMessageIds
        const retained: string[] = r.retainedMessageIds
        assert.deepEqual(
            [...r.selectedSourceMessageIds].sort(),
            [...removable, ...retained].sort(),
            "selected is exactly the union",
        )
        assert.equal(
            removable.some((id) => retained.includes(id)),
            false,
            "and the two halves are disjoint",
        )
        assert.equal(r.omittedMessageIds.includes("a1"), false, "a retained parent is never omitted")
        // CJ-4.3 stayed strict throughout: evidence names a parent that IS retained, or the
        // commit would have thrown rather than producing this record.
        for (const e of r.preserveEvidence) {
            assert.ok(retained.includes(e.parentMessageId), "CJ-4.3: evidence names a retained parent")
        }
    })

    /**
     * COMPOSITION, stated as the source actually behaves.
     *
     * A same-queue extract-distill on an ELIGIBLE SIBLING of a RETAINED parent does not keep its
     * distillation: CI-1's `surviving-revision` supersedes it, and the executed queue reports the
     * distill as `~0 → ~0`. That is PRE-EXISTING composition behaviour, not something CP-ctx-061
     * introduced — ICM already discloses the class to the agent ("a queued compression removes
     * <ref>, including its queued extract-distill result"). The equivalence test below is the
     * control that establishes it: the old map-seeded population behaves identically.
     *
     * An earlier draft of this test asserted the distillation's CONTENT survives. It does not, and
     * asserting it would have pinned a behaviour the product never had.
     */
    it("extract-distill → preserve: both staged decisions are consumed; only the compression leaves a representation for the sibling", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await distillOn(state, messages, config, "msg0001-sib000", "distilled sibling core")
        await stageCompress(state, messages, config, [SKILL_REF])
        // POSITIVE COMPOSITION: one queue, both tools, applied as one transformation.
        assert.deepEqual(
            state.stagedOps.map((o: any) => o.tool),
            ["extract-distill", "compress"],
            "both operations are staged together",
        )
        await runExecute(state, messages, config)
        assert.equal(state.stagedOps.length, 0, "and both were consumed by one execute")

        const a1 = render(state, config, messages).find((m: any) => m.info.id === "a1")
        assert.ok(a1, "the preserved parent survives")
        assert.equal(
            a1.parts.find((p: any) => p.callID === SKILL)?.state?.output,
            SKILL_OUTPUT,
            "preserve limits only compress — the NAMED output is untouched by either operation",
        )
        assert.notEqual(
            a1.parts.find((p: any) => p.callID === SIB)?.state?.output,
            SIB_OUTPUT,
            "NEGATIVE RESURRECTION: preserve does not restore the sibling's raw body",
        )
        assert.deepEqual(
            revisionSources(state, SIB),
            ["compress-induced"],
            "the sibling carries the CI-1 revision, which supersedes the queued distillation",
        )
    })

    it("EQUIVALENCE CONTROL: the new population composes exactly as the old map-seeded one did", async () => {
        // This is what licenses the claim above. If CP-ctx-061 had altered composition for the
        // newly admitted population, these two would diverge.
        const run = async (useSkill: boolean) => {
            const messages = useSkill ? conversationWithSkill() : conversation()
            const config = makeConfig()
            const state = useSkill
                ? stateWithRealMap(messages, config)
                : stateFor(messages)
            await distillOn(state, messages, config, "msg0001-sib000", "distilled sibling core")
            await stageCompress(state, messages, config, [useSkill ? SKILL_REF : "msg0001-keep00"])
            await runExecute(state, messages, config)
            const a1 = render(state, config, messages).find((m: any) => m.info.id === "a1")
            return {
                sources: revisionSources(state, SIB),
                sibBody: a1?.parts.find((p: any) => p.callID === SIB)?.state?.output,
                effects: (exactRecords(state)[0].outputEffects ?? [])
                    .map((e: any) => e.disposition)
                    .sort(),
            }
        }
        const newPop = await run(true)
        const oldPop = await run(false)
        assert.deepEqual(newPop, oldPop, "composition semantics are identical across populations")
        // FIXTURE GUARD on the control itself: it must actually have exercised the CI-1 path,
        // or "identical" would be two equally empty results.
        assert.deepEqual(newPop.sources, ["compress-induced"])
    })

    it("prune → preserve: the pruned sibling stays removed beside the untouched preserved output", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await pruneOn(state, messages, config, ["msg0001-sib000"])
        await stageCompress(state, messages, config, [SKILL_REF])
        assert.deepEqual(state.stagedOps.map((o: any) => o.tool), ["prune", "compress"])
        await runExecute(state, messages, config)

        const a1 = render(state, config, messages).find((m: any) => m.info.id === "a1")
        assert.equal(
            a1.parts.find((p: any) => p.callID === SKILL)?.state?.output,
            SKILL_OUTPUT,
            "the preserved output is untouched by the prune and by the compress",
        )
        // `notEqual` ALONE would pass under either stub and so discriminates nothing; the
        // revision stream is what says which operation actually owns the sibling's body.
        assert.notEqual(
            a1.parts.find((p: any) => p.callID === SIB)?.state?.output,
            SIB_OUTPUT,
            "NEGATIVE RESURRECTION: preserve did not restore the pruned body",
        )
        assert.ok(
            (revisionSources(state, SIB) ?? []).length > 0,
            "the sibling carries a revision rather than silently reverting to raw",
        )
    })

    it("TWO compound preserves in one parent: one retained parent, two evidence entries, no induced sibling", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await stageCompress(state, messages, config, [SKILL_REF, "msg0001-sib000"])
        await runExecute(state, messages, config)

        const r = exactRecords(state)[0]
        assert.deepEqual(r.retainedMessageIds, ["a1"], "one parent, once")
        assert.deepEqual(r.preserveEvidence.map((e: any) => e.callId).sort(), [SKILL, SIB].sort())
        assert.deepEqual(inducedOutputIds(r), [], "nothing is induced — both outputs are preserved")
    })

    it("MESSAGE-ref preserve on the same parent keeps every body, including the skill output", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await stageCompress(state, messages, config, ["msg0001"])
        await runExecute(state, messages, config)

        const r = exactRecords(state)[0]
        assert.deepEqual(r.retainedMessageIds, [], "a message-ref-only parent stays outside selection")
        assert.deepEqual(inducedOutputIds(r), [], "and no sibling effect is produced")
        const a1 = render(state, config, messages).find((m: any) => m.info.id === "a1")
        assert.equal(a1.parts.find((p: any) => p.callID === SKILL)?.state?.output, SKILL_OUTPUT)
        assert.equal(a1.parts.find((p: any) => p.callID === SIB)?.state?.output, SIB_OUTPUT)
    })

    it("removal estimates do NOT count the retained parent's bodies as removed", async () => {
        const config = makeConfig()
        const withPreserve = conversationWithSkill()
        const sPreserve = stateWithRealMap(withPreserve, config)
        await stageCompress(sPreserve, withPreserve, config, [SKILL_REF])

        const without = conversationWithSkill()
        const sWithout = stateWithRealMap(without, config)
        await stageCompress(sWithout, without, config)

        const kept = sPreserve.stagedOps[0].liveRemoved
        const all = sWithout.stagedOps[0].liveRemoved
        assert.ok(
            kept < all,
            `preserving a parent must reduce the estimated removal (${kept} should be < ${all})`,
        )
    })

    /**
     * OVERLAP, with a real pair rather than one half.
     *
     * The fixture is widened only for this cell: the base conversation's range is fully consumed
     * by compress #1, so a "disjoint" second range there would have to reach the authoring message
     * or the current turn — which refuse for their OWN reasons and would be a confounded control.
     * Two extra removable assistant messages give compress #2 somewhere honest to go.
     */
    it("two compresses sharing an authored-retained parent: the shared unit refuses, the disjoint one stages", async () => {
        const messages = conversationWithSkill()
        // msg0003/msg0004 become removable assistants; the authoring message moves to msg0005.
        const extra = (id: string, created: number, callID: string): any => ({
            info: { id, sessionID: SES, role: "assistant", time: { created } },
            parts: [
                { type: "text", text: "EXTRA ".repeat(40), id: `${id}_t`, messageID: id, sessionID: SES },
                readPart(callID, "EXTRA OUTPUT ".repeat(40), id),
                { type: "step-finish", id: `sf_${id}`, messageID: id, sessionID: SES },
            ],
        })
        messages.splice(3, 0, extra("a4", 320, "call_extra1000000"), extra("a5", 340, "call_extra2000000"))
        const config = makeConfig()
        // The splice happens BEFORE this call, so refs are assigned over the widened array.
        const state = stateWithRealMap(messages, config)

        const stageRange = async (startId: string, endId: string, preserve?: string[]) =>
            (createCompressTool(toolCtx(state, messages, config)) as any).execute(
                {
                    topic: "Range Summary",
                    content: { startId, endId, summary: "a short consolidated summary of the range" },
                    ...(preserve ? { preserve } : {}),
                },
                { sessionID: SES as any, messageID: "a3", ask: async () => {} },
            )

        // #1 retains a1 by authored preserve.
        await stageRange("msg0000", "msg0002", [SKILL_REF])
        assert.deepEqual(state.stagedOps[0].preserveCallIds, [SKILL], "#1 holds a1 by preserve")
        assert.equal(state.stagedOps[0].manageableMessageIds.includes("a1"), false)

        // #2 over the SAME range shares that authored-retained parent — refused.
        const clash = await stageRange("msg0000", "msg0002").then(
            () => null,
            (e: Error) => e,
        )
        assert.match(
            clash?.message ?? "",
            /Overlaps a queued compress range/,
            `the shared unit must refuse, got: ${clash?.message}`,
        )
        assert.equal(state.stagedOps.length, 1, "and nothing extra was staged")

        // CONFUSABLE CONTROL: a genuinely disjoint range stages beside it.
        await stageRange("msg0003", "msg0004")
        assert.equal(state.stagedOps.length, 2, "the disjoint compress is accepted")
    })

    it("T-6: autonomous overflow applies the SAME queue and installs the SAME topology as explicit execute", async () => {
        // Cells 3 and 10 of T-6 together. Both paths converge on `prepareStagedQueue`, so the
        // interesting claim is not that each works but that neither installs a DIFFERENT result
        // for the newly admitted population.
        const install = async (viaOverflow: boolean) => {
            const messages = conversationWithSkill()
            const config = makeConfig()
            const state = stateWithRealMap(messages, config)
            await stageCompress(state, messages, config, [SKILL_REF])
            if (viaOverflow) {
                // THREE FIXTURE PREMISES, each asserted because each makes the preflight decline
                // for its own legitimate reason — and a bare `null` cannot tell them apart from a
                // product failure.
                //
                // (1) journal authority installed;
                // (2) overflow protection enabled;
                // (3) REAL transport pressure. Auto-apply is gated on
                //     `projected > triggerThreshold`: it is a transport-safety tier, not a
                //     convenience, so at ordinary utilization declining IS the correct behaviour.
                //     The limits are narrowed here, after staging, so only this gate moves.
                assert.equal(
                    state.outputAuthority?.outputs?.outputRepresentationAuthority,
                    "journal",
                    "premise 1: journal authority installed",
                )
                config.contextAwareness.overflowProtection.enabled = true
                state.modelContextLimit = 2_000
                state.contextAwareness.usableCapacity = 1_600
                state.contextAwareness.lastTokenCount = 1_900
                acceptReading(state, messages, 1_900)
                const projection = projectOverflow(state, config, messages, new Set<string>())
                assert.ok(
                    projection && projection.projected > projection.triggerThreshold,
                    "premise 3: the fixture must create real overflow pressure, or the preflight " +
                        "is right to decline and this test would assert nothing",
                )
                const applied = applyQueueOnOverflowPreflight(
                    state,
                    config,
                    noopLogger,
                    messages,
                    new Set<string>(),
                )
                assert.ok(applied, "the autonomous path must APPLY the queue, not refuse it")
            } else {
                await runExecute(state, messages, config)
            }
            assert.equal(state.stagedOps.length, 0, "the queue was consumed either way")
            const r = exactRecords(state)[0]
            assert.ok(r, "an exact record was installed")
            return {
                retained: r.retainedMessageIds,
                removable: r.removableMessageIds,
                omitted: r.omittedMessageIds,
                evidence: r.preserveEvidence,
                effects: (r.outputEffects ?? [])
                    .map((e: any) => `${e.callId}:${e.disposition}`)
                    .sort(),
                sib: revisionSources(state, SIB),
                skill: revisionSources(state, SKILL),
            }
        }

        const explicit = await install(false)
        const overflow = await install(true)
        assert.deepEqual(overflow, explicit, "the two application paths must not diverge")
        // FIXTURE GUARD on the comparison itself: two empty results would also be "equal".
        assert.deepEqual(explicit.retained, ["a1"], "the comparison exercised a real retention")
        assert.deepEqual(explicit.sib, ["compress-induced"], "and a real CI-1 effect")
        assert.equal(explicit.skill, undefined, "with the preserved output untouched")
    })

    /**
     * T-7 (durable half) — `preserveRefLabels` is PROCESS-LOCAL and must not reach durable state.
     *
     * The labels exist so a later stale-target error can name the ref the agent typed. They are
     * diagnostics, never identity, authority, topology or effect evidence, so a persisted
     * envelope carrying them would be a durable field this CP never designed — and would have to
     * be migrated, forked and versioned like one.
     *
     * The fork CHILD inherits this structurally rather than by separate assertion:
     * `remapCurrentForkedState` takes the persisted envelope as its ONLY state source, so a field
     * absent from the envelope cannot appear downstream of it. That inference is recorded rather
     * than claimed as an exercised path — the fork call itself is not driven here.
     */
    it("T-7: labels live on the staged op and never reach the persisted envelope", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        await stageCompress(state, messages, config, [SKILL_REF])

        // FIXTURE PREMISE: the labels are really there before execution. Without this the
        // absence below is trivially true and the test discriminates nothing.
        assert.deepEqual(
            state.stagedOps[0].preserveRefLabels,
            [{ ref: SKILL_REF, callID: SKILL }],
            "premise: production populated the labels on the staged operation",
        )

        await runExecute(state, messages, config)

        const envelope = snapshotPersistedSessionState(state)
        const serialized = JSON.stringify(envelope)
        assert.equal(
            serialized.includes("preserveRefLabels"),
            false,
            "a process-local diagnostic must not become a durable field",
        )
        assert.equal(serialized.includes(SKILL_REF), false, "nor the submitted ref spelling")

        // POSITIVE CONTROLS: the envelope is POPULATED, so the absences above are findings rather
        // than an empty-object scan. What SHOULD persist, does.
        const persisted = (envelope as any).graph?.records ?? []
        const exact = persisted.filter((r: any) => r.kind === "exact-compress")
        assert.equal(exact.length, 1, "the exact record persisted")
        assert.deepEqual(exact[0].retainedMessageIds, ["a1"], "with its retained parent")
        assert.deepEqual(exact[0].omittedMessageIds, ["a2"], "and its omission")
        assert.deepEqual(
            exact[0].preserveEvidence,
            [{ callId: SKILL, parentMessageId: "a1", reason: "authored-preserve" }],
            "and the parent/effect mapping the record owns",
        )
        assert.ok(
            serialized.includes("compress-induced"),
            "and the sibling's revision ownership survives into durable state",
        )
    })

    it("a malformed preserve target refuses and stages nothing", async () => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        const state = stateWithRealMap(messages, config)
        const err = await stageCompress(state, messages, config, ["not-a-canonical-ref"]).then(
            () => null,
            (e: Error) => e,
        )
        assert.equal(
            err?.message,
            "preserve ref not-a-canonical-ref: not a valid message ref or synchronous tool-output compound ref",
        )
        assert.equal(state.stagedOps.length, 0, "nothing staged")
    })
})

// ===========================================================================
// CP-ctx-061 pass 3 item 4 — T-2's RELATION COUNTERFACTUAL for the new population
//
// The relations are independent, and the only way to show that is to move ONE of them and watch
// the other hold still. Toggling `skill` in `tools.settings.protectedTools` moves S while C
// (`tools.compress.protectedTools = ["task"]`) and every other input stay fixed. Body-tool
// admission must INVERT across the toggle; compress topology, survival, the sibling CI-1 effect
// and the recorded bases must not move at all.
//
// M1 does not supply this: it discriminates body-map coupling for one base case, not the
// independence of the two relations under a controlled change.
// ===========================================================================

describe("CP-ctx-061 item 4 — toggling S leaves the compress relation untouched", () => {
    const runWithS = async (skillIsBodyProtected: boolean) => {
        const messages = conversationWithSkill()
        const config = makeConfig()
        // THE ONLY VARIABLE. Default already contains `skill`; removing it makes the same output
        // an ordinary body-tool target while leaving compress's own list alone.
        if (!skillIsBodyProtected) {
            config.tools.settings.protectedTools = config.tools.settings.protectedTools.filter(
                (t: string) => t !== "skill",
            )
        }
        assert.equal(
            config.tools.compress.protectedTools.includes("skill"),
            false,
            "C must hold still: skill is never compress-protected in either arm",
        )
        const state = stateWithRealMap(messages, config)
        const bodyAdmitsSkill = state.manageableIdMap.has(SKILL_REF)

        await stageCompress(state, messages, config, [SKILL_REF])
        await runExecute(state, messages, config)
        const r = exactRecords(state)[0]
        return {
            bodyAdmitsSkill,
            grants: state.promotedCallIds.size,
            topology: {
                retained: r.retainedMessageIds,
                removable: r.removableMessageIds,
                omitted: r.omittedMessageIds,
                evidence: r.preserveEvidence,
                effects: (r.outputEffects ?? [])
                    .map((e: any) => `${e.callId}:${e.disposition}`)
                    .sort(),
            },
            skillBody: render(state, config, messages)
                .find((m: any) => m.info.id === "a1")
                ?.parts.find((p: any) => p.callID === SKILL)?.state?.output,
            sibRevisions: revisionSources(state, SIB),
        }
    }

    it("body-tool admission INVERTS while compress topology, survival and bases hold still", async () => {
        const sProtected = await runWithS(true)
        const sOrdinary = await runWithS(false)

        // THE MOVING PART — asserted first, because if this does not invert the toggle did
        // nothing and every equality below would be trivially true.
        assert.equal(sProtected.bodyAdmitsSkill, false, "S=1: body tools cannot address it")
        assert.equal(sOrdinary.bodyAdmitsSkill, true, "S=0: body tools can")

        // THE PARTS THAT MUST NOT MOVE.
        assert.deepEqual(sOrdinary.topology, sProtected.topology, "compress topology is S-blind")
        assert.equal(sOrdinary.skillBody, sProtected.skillBody, "and so is the preserved body")
        assert.deepEqual(sOrdinary.sibRevisions, sProtected.sibRevisions, "and the CI-1 effect")
        assert.deepEqual(sProtected.sibRevisions, ["compress-induced"], "non-degenerate")
        assert.equal(sProtected.grants, 0, "no grant consumed in either arm")
        assert.equal(sOrdinary.grants, 0)
    })

    it("MIXED BASES: an authored preserve coexists with a C-anchored task output, each recorded independently", async () => {
        const messages = conversationWithSkill()
        // a2 gains a `task` output, which the DEFAULT compress list anchors — a base that is
        // neither the authored preserve nor a body-tool concern.
        messages[2].parts.splice(1, 0, readPart("call_taskaa000000", "TASK OUTPUT ".repeat(20), "a2"))
        messages[2].parts[1].tool = "task"
        const config = makeConfig()
        assert.deepEqual(config.tools.compress.protectedTools, ["task"], "premise: task anchors")
        const state = stateWithRealMap(messages, config)
        state.toolParameters.set("call_taskaa000000", {
            tool: "task",
            parameters: {},
            step: 0,
            tokenCount: 300,
        })
        state.toolIdList.push("call_taskaa000000")

        await stageCompress(state, messages, config, [SKILL_REF])
        const op = state.stagedOps.find((o: any) => o.tool === "compress")
        // Each base stands on its own: the authored preserve names only the skill output, and the
        // task anchor keeps a2 out of the removal set without appearing as a preserve.
        assert.deepEqual(op.preserveCallIds, [SKILL], "authored preserve is exactly the named one")
        assert.equal(
            op.manageableMessageIds.includes("a2"),
            false,
            "the C-anchored task output independently keeps its parent from removal",
        )
        assert.equal(op.manageableMessageIds.includes("a1"), false, "as does the authored preserve")
        assert.equal(state.promotedCallIds.size, 0, "and nothing consumed a grant")
    })
})

// ===========================================================================
// CP-ctx-061 pass 3 item 3 — T-4's BODY-FORM matrix under a current parent
//
// The resolver works from RAW tool identities; rendered body form is governed elsewhere. T-4
// exists to prove that separation does not accidentally resurrect a managed body or reject a
// bodyless one. Each case puts the NAMED output into a given form, records its representation,
// preserves it by compound ref, applies, and asserts the representation is BYTE-IDENTICAL after.
//
// WHY THE NAMED TARGET HERE IS THE ORDINARY SIBLING, not the skill output: the S=1/C=0 target is
// body-protected, so extract-distill and prune cannot reach it at all without consuming a
// promotion grant — which would change the relation under test. T-4's claim is about body FORM
// versus identity, so the output that can legitimately take every form is the right subject. The
// skill output stays in the message as the C-unprotected companion, which keeps the parent shape
// identical to the T-1 fixture.
// ===========================================================================

describe("CP-ctx-061 item 3 — a named output resolves and is preserved in every body form", () => {
    const SIB_REF = "msg0001-sib000"

    /** The rendered representation of the named output, as the model would see it. */
    const representationOf = (state: any, config: any, messages: any[], callID: string): string =>
        String(
            render(state, config, messages)
                .find((m: any) => m.info.id === "a1")
                ?.parts.find((p: any) => p.callID === callID)?.state?.output,
        )

    /**
     * @param prepare applies earlier body management and returns nothing; run BEFORE the compress
     *                so the form is already installed when preserve resolves it.
     */
    const bodyForm = (label: string, prepare?: (ctx: any) => Promise<void>) => ({ label, prepare })

    const FORMS = [
        bodyForm("raw terminal body"),
        bodyForm("journal-distilled body", async ({ state, messages, config }) => {
            await distillOn(state, messages, config, SIB_REF, "distilled core for the matrix")
            await runExecute(state, messages, config)
        }),
        bodyForm("ordinary prune stub", async ({ state, messages, config }) => {
            await pruneOn(state, messages, config, [SIB_REF])
            await runExecute(state, messages, config)
        }),
    ]

    for (const { label, prepare } of FORMS) {
        it(`${label}: resolves, preserves, and restores no bytes`, async () => {
            const messages = conversationWithSkill()
            const config = makeConfig()
            const state = stateWithRealMap(messages, config)
            if (prepare) await prepare({ state, messages, config })

            // The representation the form actually produced, captured BEFORE the compress.
            const before = representationOf(state, config, messages, SIB)
            if (prepare) {
                assert.notEqual(
                    before,
                    SIB_OUTPUT,
                    `FIXTURE PREMISE: "${label}" must actually have changed the body, or this ` +
                        "case is the raw-terminal case wearing a different name",
                )
            } else {
                assert.equal(before, SIB_OUTPUT, "FIXTURE PREMISE: the raw case is raw")
            }

            await stageCompress(state, messages, config, [SIB_REF])
            const op = state.stagedOps.find((o: any) => o.tool === "compress")
            assert.deepEqual(op.preserveCallIds, [SIB], "the named output resolved in this form")
            await runExecute(state, messages, config)

            const after = representationOf(state, config, messages, SIB)
            assert.equal(
                after,
                before,
                `"${label}": preserve must not alter the named output's representation`,
            )
            // No separate "raw did not come back" assertion: for a managed form the premise above
            // established `before !== SIB_OUTPUT`, so byte-equality with `before` IS that claim.
            // A sentinel-guarded extra check would pass unconditionally in the raw case.
            //
            // Its parent is retained, and the C-unprotected skill sibling takes the CI-1 effect.
            const record = exactRecords(state).at(-1)
            assert.deepEqual(record.retainedMessageIds, ["a1"])
            assert.deepEqual(inducedOutputIds(record), [SKILL])
        })
    }
})

// ===========================================================================
// CP-ctx-061 pass 3 item 1 — APPLICATION-TIME current-view revalidation
//
// The audit's M9 removed `preservedParentIsCurrent`'s `isMessageOutsideModelView` result in
// `staged-queue.ts` while KEEPING raw membership, and the entire suite stayed green. Stage-time
// tests covered current-view staleness; the application-time tests only ever covered raw
// DISAPPEARANCE. A parent still present in raw history but gone from the model's view was
// therefore unobserved at application on BOTH routes.
//
// The lever is native compaction — the same mechanism the stage-time T-4 negative uses — applied
// BETWEEN stage and application, so the parent is never deleted. Raw membership is asserted to
// hold before AND after, which is precisely what makes these cases discriminate M9 rather than
// re-testing the raw-absence path that already passed.
// ===========================================================================

const applyStaleBody = (target: string): string =>
    `Cannot apply compress: preserve target ${target} no longer resolves to its ` +
    "containing message. Nothing applied; the queue is retained. " +
    "`icm-cmd queue-clear compress` clears every queued compress operation; run it, " +
    "then re-stage the compress work from current refs."

/** a1 is created at 200; anything above it compacts the parent out of the view. */
const COMPACT_PAST_PARENT = 250

const PRESERVE_FORMS = [
    // The label rule differs per form: a compound target reports the agent's SUBMITTED ref via
    // `preserveRefLabels`; a message target reports the stable `messageRefs.byRawId` reverse map.
    { form: "compound", preserve: [SKILL_REF], target: SKILL_REF },
    { form: "message-ref", preserve: ["msg0001"], target: "msg0001" },
] as const

describe("CP-ctx-061 item 1 — a queued preserve whose parent leaves the VIEW fails at application", () => {
    for (const { form, preserve, target } of PRESERVE_FORMS) {
        it(`${form} / EXPLICIT: refuses before compute, bind, persistence and install`, async () => {
            const messages = conversationWithSkill()
            const config = makeConfig()
            const state = stateWithRealMap(messages, config)
            await stageCompress(state, messages, config, [...preserve])
            assert.equal(state.stagedOps.length, 1, "premise: staged while the parent was current")

            // PREMISE: raw membership holds now — and must still hold at the assertion below,
            // or this would be the raw-absence path rather than the view path.
            assert.equal(buildRawMessageIndex(messages).messagesById.has("a1"), true)
            state.lastCompaction = COMPACT_PAST_PARENT

            let writes = 0
            __setPhysicalWriteForTests(async () => {
                writes++
            })
            const err = await runExecute(state, messages, config).then(
                () => null,
                (e: any) => e,
            )
            __setPhysicalWriteForTests(async () => {})

            assert.ok(
                err instanceof PreserveApplicationError,
                `expected PreserveApplicationError, got ${err?.constructor?.name}: ${err?.message}`,
            )
            assert.equal(err.message, applyStaleBody(target))
            assert.equal(exactRecords(state).length, 0, "no partial install")
            assert.equal(writes, 0, "no persistence write")
            assert.equal(state.stagedOps.length, 1, "queue retained")
            assert.equal(state.lastManagementSucceeded, false, "settlement recorded")
            assert.equal(state.turnHasUnresolvedManagementRetry, true)
            assert.equal(
                buildRawMessageIndex(messages).messagesById.has("a1"),
                true,
                "the parent NEVER left raw history — only the view",
            )
        })

        it(`${form} / EXPLICIT: the otherwise identical CURRENT parent applies`, async () => {
            const messages = conversationWithSkill()
            const config = makeConfig()
            const state = stateWithRealMap(messages, config)
            await stageCompress(state, messages, config, [...preserve])
            // The ONLY difference from the negative above is that the clock is not advanced.
            await runExecute(state, messages, config)
            assert.equal(state.stagedOps.length, 0, "the queue applied")
            assert.equal(exactRecords(state).length, 1, "and installed its record")
        })

        it(`${form} / OVERFLOW: declines, retains the queue, and falls back to withholding`, async () => {
            const messages = conversationWithSkill()
            const config = makeConfig()
            const state = stateWithRealMap(messages, config)
            await stageCompress(state, messages, config, [...preserve])

            assert.equal(
                state.outputAuthority?.outputs?.outputRepresentationAuthority,
                "journal",
                "premise: journal authority, or the preflight refuses for that reason instead",
            )
            config.contextAwareness.overflowProtection.enabled = true
            state.modelContextLimit = 2_000
            state.contextAwareness.usableCapacity = 1_600
            state.contextAwareness.lastTokenCount = 1_900
            acceptReading(state, messages, 1_900)
            const projection = projectOverflow(state, config, messages, new Set<string>())
            assert.ok(
                projection && projection.projected > projection.triggerThreshold,
                "premise: real overflow pressure, or declining is simply correct",
            )
            state.lastCompaction = COMPACT_PAST_PARENT

            const warnings: any[] = []
            const capturing: any = {
                info() {},
                debug() {},
                error() {},
                warn(message: string, fields?: any) {
                    warnings.push({ message, fields })
                },
                forSession() {
                    return capturing
                },
            }
            let writes = 0
            __setPhysicalWriteForTests(async () => {
                writes++
            })
            const applied = applyQueueOnOverflowPreflight(
                state,
                config,
                capturing,
                messages,
                new Set<string>(),
            )
            __setPhysicalWriteForTests(async () => {})

            assert.equal(applied, null, "the autonomous route must decline, not apply")
            assert.equal(exactRecords(state).length, 0, "no partial install")
            assert.equal(writes, 0, "no persistence write")
            assert.equal(state.stagedOps.length, 1, "queue retained for a later explicit execute")
            const failure = warnings.find(
                (w) => w.fields?.error instanceof PreserveApplicationError,
            )
            assert.ok(
                failure,
                `a PreserveApplicationError must be reported; saw: ${JSON.stringify(warnings.map((w) => w.message))}`,
            )
            assert.equal(failure.fields.error.message, applyStaleBody(target))
        })
    }
})

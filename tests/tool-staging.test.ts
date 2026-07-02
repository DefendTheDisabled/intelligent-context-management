import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { applyManagement } from "../lib/messages/apply-management.js"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(overrides: any = {}): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            stepProtection: 0,
            ...overrides.contextAwareness,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
            ...overrides.tools,
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        ...overrides,
    }
}

function text(value: string): any {
    return { type: "text", text: value }
}

function toolPart(
    callID: string,
    tool = "read",
    output = "TOOL OUTPUT ".repeat(120),
    input: any = { filePath: `${callID}.txt` },
): any {
    return {
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input, output },
    }
}

function userMessage(): any {
    return {
        info: {
            id: "u1",
            sessionID: "ses_tool_staging",
            role: "user",
            agent: "test-agent",
            model: { providerID: "test", modelID: "test-model" },
            time: { created: 100 },
            variant: "test",
        },
        parts: [text("manage this")],
    }
}

function assistantMessage(parts: any[]): any {
    return {
        info: {
            id: "a1",
            sessionID: "ses_tool_staging",
            role: "assistant",
            time: { created: 200 },
        },
        parts,
    }
}

function makeState(callID = "call-read", ref = "msg0001-read01", tool = "read"): any {
    const state = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.managementEntryTokenCount = 800
    state.manageableIdMap.set(ref, callID)
    state.manageableIdMapFrozen = true
    state.toolParameters.set(callID, {
        tool,
        parameters: { filePath: `${callID}.txt` },
        status: "completed",
        step: 0,
        tokenCount: 200,
    })
    return state
}

function makeClient(messages: any[], capture: { prompts: string[] }): any {
    return {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async (req: any) => {
                capture.prompts.push(req.body.parts[0].text)
            },
        },
        tui: { showToast: async () => {} },
    }
}

function context(state: any, client: any, config: any): any {
    return {
        client,
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
}

function rendered(state: any, messages: any[], config: any): string {
    const copy = structuredClone(messages)
    applyManagement(state, noopLogger, config, copy)
    return JSON.stringify(copy)
}

async function runPrune(state: any, messages: any[], config = makeConfig(), ref = "msg0001-read01") {
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const result = await executePruneOperation(
        context(state, client, config),
        { sessionID: null as any },
        [ref],
        "noise",
        "Prune",
    )
    return { result, capture }
}

async function runDistill(
    state: any,
    messages: any[],
    config = makeConfig(),
    ref = "msg0001-read01",
) {
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const tool = createDistillTool(context(state, client, config)) as any
    const result = await tool.execute(
        { targets: [{ id: ref, distillation: "short core" }] },
        { sessionID: null as any },
    )
    return { result, capture }
}

describe("prune tool staging", () => {
    it("queues validated prune decisions without changing rendered context or arming baselines", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-read")])]
        const before = rendered(state, messages, config)

        const { result, capture } = await runPrune(state, messages, config)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "prune")
        assert.deepEqual((state.stagedOps[0] as any).callIDs, ["call-read"])
        assert.equal(state.manage.toolIds.has("call-read"), false)
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.turnHadSuccessfulManagement, true)
        assert.match(result, /^Queued prune for 1 tool output\(s\):/)
        assert.match(result, /Queue: 1 operations, ~\d+ planned\./)
        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /Pruned 1|tokens saved|Context management complete/)
        assert.match(capture.prompts[0], /Queued prune/)
        assert.doesNotMatch(capture.prompts[0], /Pruning|saved total|tokens saved/)
    })

    it("surfaces last-write-wins and staged-compress subsumption notes", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-read")])]
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call-read",
            replacementText: "prior",
            originalTokens: 100,
            replacementTokens: 10,
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "summary",
            consumedBlockIds: [],
            manageableToolIds: ["call-read"],
            manageableMessageIds: ["a1"],
            preserveCallIds: [],
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runPrune(state, messages, config)

        assert.match(result, /Replaced the previously queued extract-distill operation for msg0001-read01\./)
        assert.match(result, /falls inside a queued compress range .* prune is redundant within the range\./)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "extract-distill"), false)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "compress"), true)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "prune"), true)
    })

    it("rejects invalid, protected, and empty prune requests at queue time", async () => {
        const state = makeState("call-task", "msg0001-task01", "task")
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-task", "task")])]

        await assert.rejects(() => runPrune(state, messages, config, "missing-ref"), /Invalid refs/)
        await assert.rejects(() => runPrune(state, messages, config, "msg0001-task01"), /Invalid refs/)
        await assert.rejects(
            () =>
                executePruneOperation(
                    context(state, makeClient(messages, { prompts: [] }), config),
                    { sessionID: null as any },
                    [],
                    "noise",
                    "Prune",
                ),
            /No IDs provided/,
        )
        assert.equal(state.stagedOps.length, 0)
    })
})

describe("extract-distill tool staging", () => {
    it("queues one operation per successful target without changing rendered context", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call-read", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]
        const before = rendered(state, messages, config)

        const { result, capture } = await runDistill(state, messages, config)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "extract-distill")
        assert.equal((state.stagedOps[0] as any).callID, "call-read")
        assert.match((state.stagedOps[0] as any).replacementText, /\[extract-distill output\]/)
        assert.equal(state.manage.toolIds.has("call-read"), false)
        assert.equal(state.extractDistillReplacements.has("call-read"), false)
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.match(result, /^Queued extract-distill for 1 target\(s\):/)
        assert.match(result, /Queue: 1 operations, ~\d+ planned\./)
        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /Extract-distill applied|Applied:|Context:/)
        assert.match(capture.prompts[0], /Queued extract-distill/)
        assert.doesNotMatch(capture.prompts[0], /Extract-distilling|saved total|tokens saved/)
    })

    it("surfaces last-write-wins and staged-compress subsumption notes", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call-read", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-read"],
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "summary",
            consumedBlockIds: [],
            manageableToolIds: ["call-read"],
            manageableMessageIds: ["a1"],
            preserveCallIds: [],
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runDistill(state, messages, config)

        assert.match(result, /Replaced the previously queued prune operation for msg0001-read01\./)
        assert.match(result, /falls inside a queued compress range .* add it to the compress's preserve/)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "prune"), false)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "compress"), true)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "extract-distill"), true)
    })

    it("reports floor advisory from the entry-relative over-management floor", async () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 800
        state.managementEntryTokenCount = 1_000
        const config = makeConfig({
            contextAwareness: { hardFloor: { enabled: true, retentionPct: 0.9 } },
        })
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call-read", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]

        const { result } = await runDistill(state, messages, config)

        assert.match(result, /below this cycle's over-management floor \(~90%\)/)
    })

    it("surfaces extract-distill validation failures at queue time", async () => {
        const state = makeState("call-task", "msg0001-task01", "task")
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-task", "task")])]
        const capture = { prompts: [] as string[] }
        const tool = createDistillTool(context(state, makeClient(messages, capture), config)) as any

        const invalid = await tool.execute(
            { targets: [{ id: "missing-ref", distillation: "short" }] },
            { sessionID: null as any },
        )
        assert.match(invalid, /Extract-distill failed for all targets:/)
        assert.equal(state.stagedOps.length, 0)

        await assert.rejects(
            () => tool.execute({ targets: [] }, { sessionID: null as any }),
            /Missing targets/,
        )

        const { result } = await runDistill(state, messages, config, "msg0001-task01")

        assert.match(result, /Extract-distill failed for all targets:/)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.extractDistillReplacements.size, 0)
        assert.equal(state.manage.toolIds.size, 0)
    })
})

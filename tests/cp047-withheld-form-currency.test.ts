/**
 * CP-ctx-047 S3 - the observed active table must describe the observed transcript.
 *
 * THE DEFECT. `hooks.ts` materializes `renderSnapshot.activeTable` from `applyManagement` BEFORE
 * `applyOverflowProtection` runs. Overflow then rewrites the presented array - a withheld tool
 * output becomes a ~460-character withholding notice - and adds that callID to
 * `state.overflowWithheldCallIds`. The table is withholding-aware, but only as the registry stood
 * when it was built, so an output withheld ON THIS STEP keeps its PRE-withholding form. Two
 * consumers then read a table that no longer describes what they are looking at:
 *
 *   1. The topology census and its body-protected overlay. The notice is MEASURED correctly (the
 *      census walks the presented array), but a protected-tool output is attributed as a live
 *      protected BODY. The same block simultaneously prints "withheld outputs: N, counted as their
 *      notices" - it reads the live registry - so one block asserts both that the output is a
 *      notice and that it is a body. That is §2.2's withheld-vs-managed row inverted.
 * A SECOND CONSUMER WAS SUSPECTED AND RULED OUT, which is worth recording because the first draft
 * of this file asserted it. `insertManagementContext`'s eligible-body population reads the same
 * table, so a stale form looked like it would be counted eligible. It is not:
 * `isManageableEligible` (`inject.ts:360`) rejects a withheld callID through an explicit guard that
 * never consults the table, immediately after the form check. Reverting ONLY that argument is an
 * equivalent mutation - measured, not assumed: it fails nothing in the suite. The population test
 * below therefore pins THAT guard and is explicitly not a discriminator for this repair. The
 * blast radius is the topology overlay alone, exactly as the finding scoped it.
 *
 * WHY THESE TESTS DRIVE THE REAL TRANSFORM. The defect is an ORDERING fact between two calls in
 * `hooks.ts`. Handing `buildTopologyBlock` a table assembled by a test cannot see it - the test
 * would supply the very currency the production join fails to supply, and would pass against the
 * defect. So the harness is `createChatMessageTransformHandler`, the same one seam 3 uses: the
 * fixture states the capacity fields the overflow suite seeds (`overflow-protection.test.ts:137`)
 * and then lets production do the withholding.
 *
 * ITS ACCEPTANCE CONDITION IS A MUTATION: restoring `renderSnapshot.activeTable` at either
 * consumer must kill a test here.
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, tool, texts } from "./host-v2-a3-phaseb-fixture"
import { createPruneTool } from "../lib/tools/prune"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"

const TEST_XDG = join(tmpdir(), `icm-cp047-withheld-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
__setPhysicalWriteForTests(async () => {})
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp047_withheld"
const PROVIDER = "provider-a"
const MODEL = "model-a"
const READ_CALL = "call_s3read0000aa"
const WRITE_CALL = "call_s3write000aa"

/** Overflow fires against this; the ample limit leaves the same conversation untouched. */
const TIGHT_LIMIT = 45_000
const AMPLE_LIMIT = 2_000_000

function captureLogger(): any {
    const entries: any[] = []
    const logger: any = {
        entries,
        debug(m: string, d?: any) {
            entries.push({ level: "debug", message: m, details: d })
        },
        info(m: string, d?: any) {
            entries.push({ level: "info", message: m, details: d })
        },
        warn(m: string, d?: any) {
            entries.push({ level: "warn", message: m, details: d })
        },
        error(m: string, d?: any) {
            entries.push({ level: "error", message: m, details: d })
        },
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

function clientWith(contextLimit: number): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: contextLimit, output: 8_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
    }
}

function config(): any {
    return {
        compactionAuto: false,
        compactionReserved: 2_000,
        snapshots: "off",
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            topologyAtCheckpoint: false,
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
        },
        tools: {
            // `write` is body-protected and `read` is not: one exercises the body-protected
            // overlay, the other the eligible-body population, from ONE withholding event.
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/**
 * A session inside a management phase, carrying the four capacity fields the overflow suite seeds
 * (`overflow-protection.test.ts:137-140`) plus the request observation `decideObservationCounter`
 * screens the accepted reading against. Without `modelLimitsFor` the counter answers
 * `unavailable (no current request to screen against)` and the grid never renders - which would
 * make every assertion below pass for a reason unrelated to withholding.
 */
function managementState(limit: number): any {
    const s: any = createSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    s.contextAwareness.activated = true
    s.contextAwareness.managementPhaseActive = true
    s.contextAwareness.managementPhaseShown = true
    s.resolvedMode = "optimize"
    s.phaseReason = "agent-initiated"
    s.modelContextLimit = limit
    s.modelInputLimit = limit
    s.contextAwareness.usableCapacity = Math.floor(limit * 0.955)
    s.contextAwareness.lastTokenCount = 40_000
    s.contextAwareness.lastUsagePct = 93
    s.modelLimitsFor = { providerId: PROVIDER, modelId: MODEL, apiModelId: null }
    return s
}

function toolPart(id: string, callID: string, tool: string, output: string): any {
    return {
        type: "tool",
        id,
        callID,
        tool,
        messageID: "a1",
        sessionID: SES,
        state: { status: "completed", input: { filePath: `${tool}.txt` }, output },
    }
}

function conversation(): any[] {
    return [
        {
            info: {
                id: "u1",
                sessionID: SES,
                role: "user",
                time: { created: 1 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ type: "text", text: "OPENING ".repeat(30) }],
        },
        {
            info: {
                id: "a1",
                sessionID: SES,
                role: "assistant",
                providerID: PROVIDER,
                modelID: MODEL,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: { input: 30_000, output: 500, reasoning: 0, cache: { read: 0, write: 1_000 } },
            },
            parts: [
                { type: "text", text: "REPLY ".repeat(30), id: "a1_t", messageID: "a1", sessionID: SES },
                toolPart("p-read1", READ_CALL, "read", "READDATA ".repeat(30000)),
                toolPart("p-write1", WRITE_CALL, "write", "WRITEDATA ".repeat(30000)),
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
            ],
        },
        {
            info: {
                id: "u2",
                sessionID: SES,
                role: "user",
                time: { created: 4 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ type: "text", text: "CONTINUE ".repeat(30) }],
        },
    ]
}

function emittedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

async function runTransform(limit: number): Promise<{ text: string; state: any; messages: any[] }> {
    // R47 S3 replacement: real assembly -> qualified token projection -> Core
    // accepted withholding -> proof -> current-form policy read/notice capture.
    // Setup tools are protected incidental fixtures, never the two outputs under
    // assertion. The ample control uses the same 1M-window model, not impossible
    // input capacity greater than its context window. No native/provider send.
    const h = await createA3Fixture({ carrier: "allow", initialTotal: 31000,
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(cfg) {
            cfg.tools.settings.protectedTools = ["task", "write", "edit", "question", "prune", "execute-management"]
            cfg.contextAwareness.sunsetSteps = 50
        } })
    const log = captureLogger()
    try {
        await h.prepare("msg_withheld_warm")
        const s = h.state()
        s.contextAwareness.activated = true
        s.contextAwareness.managementPhaseActive = true
        s.managementPhaseActiveLastStep = true
        s.phaseReason = "optimization-checkpoint"
        const args = { ids: ["msg0001-body", "msg0002-spare"] }
        await h.prepare("msg_cleanup")
        await h.complete("msg_cleanup", undefined, [tool("call_cleanup", "staging", "prune", args)])
        assert.match(await createPruneTool(h.toolContext).execute(args, h.invocation("msg_cleanup", "call_cleanup")), /^Queued prune/)
        assert.match(await h.execute("_cleanup"), /^Executed: 1 op/)
        await h.prepare("msg_cleanup_closed")
        await h.complete("msg_large", undefined, [tool(READ_CALL, "READDATA ".repeat(30000)),
            tool(WRITE_CALL, "WRITEDATA ".repeat(30000), "write")])
        h.window(Math.min(limit, 1_000_000))
        s.contextAwareness.managementPhaseActive = true
        s.managementPhaseActiveLastStep = true
        s.phaseReason = "optimization-checkpoint"
        const before = await h.prepare("msg_withheld_current", 0, { finish: false })
        const floor = await h.floor(before)
        assert.equal(floor.floor.accepted, limit === TIGHT_LIMIT ? "commit" : "none",
            JSON.stringify({ floor, logs: h.logs.slice(-5) }))
        const actual = await h.prepare("msg_withheld_current", 0, { promote: false, finish: false })
        const view = await readPolicyView(h.context, h.sid, h.entry(), h.config, log)
        const delivered = actual.request.messages.flatMap((message: any) => message.content)
            .filter((part: any) => part.type === "tool-result")
        for (const call of s.overflowWithheldCallIds) {
            const mapped: any = view.messages.flatMap((message) => message.parts).find((part: any) => part.callID === call)
            const canonical: any = delivered.find((part: any) => part.id === call)
            assert.equal(canonical?.result?.type, "text", JSON.stringify(canonical))
            assert.ok(canonical.result.value.includes(mapped.state.output),
                "the actual canonical request must carry the same notice counted by the policy reader")
        }
        assert.ok(actual.event.tail!.length > 0, "actual current-form capture must emit a carrier")
        if (limit === TIGHT_LIMIT)
            assert.ok(h.calls.afterFloor > 0, "the actual post-floor renderer produced the current observation")
        // Native retries retain the original prefix before their post-floor suffix.
        // Observe the newest topology carrier, not that deliberately replayed earlier draft.
        const current = texts(actual.event.tail!).findLast((value) => /<context-topology>[\s\S]*?<\/context-topology>/.test(value))
        assert.ok(current, "the current native capture includes a topology carrier")
        return { text: current, state: s, messages: view.messages }
    } finally { await h.close() }
}

function topologyOf(text: string): string {
    const m = text.match(/<context-topology>[\s\S]*?<\/context-topology>/)
    assert.ok(m, "no <context-topology> element in the transform's output")
    return m[0]
}

/** The row whose `tools` cell carries the two outputs, split into its three column groups. */
function toolBandCells(topology: string): { tools: string; managed: string; bodyProtected: string } {
    let last: { tools: string; managed: string; bodyProtected: string } | undefined
    const header = topology.split("\n").find((line) => line.startsWith("band"))!
    const toolIndex = header.split("\u2502")[0].trim().split(/\s+/).indexOf("tools")
    assert.ok(toolIndex > 0, "the observed header identifies its tools column")
    for (const line of topology.split("\n")) {
        if (!/^\d \(\d+-\d+%\)/.test(line.trim())) continue
        const groups = line.split("\u2502")
        if (groups.length !== 3) continue
        const tools = groups[0].trim().split(/\s{2,}/)[toolIndex] ?? ""
        if (tools === "\u2014" || tools === "") continue
        // The Native setup has its own earlier tool rows. Both tested outputs are
        // on the last stored row, so read their band, not an incidental setup band.
        last = { tools, managed: groups[1].trim(), bodyProtected: groups[2].trim() }
    }
    assert.ok(last, "no band row carries a tools value - the census placed no tool mass in any band")
    return last
}

describe("CP-ctx-047 S3 - withheld outputs are observed in their withheld form", () => {
    it("FIXTURE GUARD: overflow really withheld, and the topology really rendered a grid", async () => {
        const { text, state, messages } = await runTransform(TIGHT_LIMIT)
        assert.ok(messages.length > 3, "the transform appended nothing - it never ran")
        assert.deepEqual(
            [...state.overflowWithheldCallIds].sort(),
            [READ_CALL, WRITE_CALL].sort(),
            "overflow did not withhold both outputs - the scene under test never occurred",
        )
        // Both outputs must actually be notices in the presented array, or "not body-protected"
        // below would be true of an ordinary body rather than of a withheld one.
        for (const call of [READ_CALL, WRITE_CALL]) {
            const part = messages
                .flatMap((m: any) => m.parts ?? [])
                .find((p: any) => p.callID === call)
            assert.ok(part.state.output.startsWith("[ICM withheld"), `${call} is not a notice`)
            assert.ok(part.state.output.length < 1_000, `${call} still carries its full body`)
        }
        const topology = topologyOf(text)
        assert.ok(
            !topology.includes("unavailable ("),
            `the census did not run: ${topology.slice(0, 120)}`,
        )
        assert.ok(topology.includes("body-protected"), "the grid has no body-protected column")
        assert.match(
            topology,
            /withheld outputs: 2, counted as their notices/,
            "the withheld line is absent - the block is not reporting the withholding at all",
        )
    })

    it("DISCRIMINATION: the same protected output IS body-protected when nothing is withheld", async () => {
        const { text, state } = await runTransform(AMPLE_LIMIT)
        assert.equal(
            state.overflowWithheldCallIds.size,
            0,
            "the ample-capacity arm withheld something - it no longer discriminates",
        )
        const cells = toolBandCells(topologyOf(text))
        // This is the control that keeps the assertion below from passing degenerately. If the
        // fixture could never produce a body-protected unit at all, "not body-protected" under
        // withholding would be true for a reason that has nothing to do with the repair.
        assert.notEqual(
            cells.bodyProtected,
            "\u2014",
            "no body-protected mass even with a live protected body - the fixture cannot discriminate",
        )
    })

    it("THE DEFECT: a newly withheld protected output is not reported as a live protected body", async () => {
        const cells = toolBandCells(topologyOf((await runTransform(TIGHT_LIMIT)).text))
        // The notice's own mass is still counted - §2.2 values a withheld output once, as its
        // notice. What must not happen is attributing that notice to a live protected BODY.
        assert.notEqual(cells.tools, "\u2014", "the band lost its tool mass entirely")
        assert.equal(
            cells.bodyProtected,
            "\u2014",
            `a withholding notice was attributed as a body-protected body (cell: ${cells.bodyProtected})`,
        )
    })

    it("CONSISTENCY: one block cannot call the same output both a notice and a live body", async () => {
        const topology = topologyOf((await runTransform(TIGHT_LIMIT)).text)
        const withheldLine = /withheld outputs: (\d+), counted as their notices/.exec(topology)
        assert.ok(withheldLine, "no withheld line to be consistent with")
        assert.equal(withheldLine[1], "2", "the withheld count changed - re-derive this pairing")
        assert.equal(
            toolBandCells(topology).bodyProtected,
            "\u2014",
            "the block reports outputs as notices AND attributes one as a protected body",
        )
    })

    it("POPULATION (pins inject.ts:360, NOT this repair): a withheld output is never advertised", async () => {
        const { text } = await runTransform(TIGHT_LIMIT)
        // NOT A DISCRIMINATOR FOR S3, and labelled so it is never mistaken for one. The withheld
        // `read` is this conversation's only body-eligible candidate, so the population is empty
        // and the claim renders - but that holds with a STALE table too, because
        // `isManageableEligible` rejects a withheld callID by explicit guard before the table's
        // form could matter. Measured: reverting the population's argument alone kills nothing.
        // Kept because the guard itself is real, load-bearing and otherwise uncovered here - a
        // coverage gap, not a false contract.
        assert.match(
            text,
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./,
            "the none-eligible claim is absent - a withheld output is being advertised as eligible",
        )
    })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createChatMessageTransformHandler, strategyMomentEligible } from "../lib/hooks.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

// ================================================================
// CP-ICM-cache-aware-operations (CP-A2): historical-byte-mutation cache class.
// F3 — make management-operation cache cost visible (position hints).
// F4 — schedule the system's OWN auto-strategy marks at cache-coherent moments.
// Governing frame: inform judgment, NEVER prohibit; early-region management stays available.
//
// TEST-HYGIENE FOLLOW-UP (audit LOW-2): most A2 unit tests use the local makeConfig() partial
// builder. Omitted toggles read as undefined, which means LEGACY here (positionHints off /
// coherentMoments off) — NOT the production defaults. The "production default config path" suite
// at the bottom exercises F3a + F4 through deepCloneConfig(defaultConfig) to prove the default-ON
// path end-to-end. Cross-project follow-up: a shared defaultConfig-derived test-config builder so
// older test helpers exercise production defaults rather than partial `any` objects.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

function makeConfig(opts?: { positionHints?: boolean; coherentMoments?: boolean }): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: opts?.positionHints ?? true,
        },
        tools: {
            settings: {
                protectedTools: [
                    "task",
                    "write",
                    "edit",
                    "multiedit",
                    "apply_patch",
                    "skill",
                    "question",
                ],
            },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            supersedeWrites: { enabled: false },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
            coherentMoments: opts?.coherentMoments ?? true,
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: "ses_test", role: "user", time: { created: Date.now() } },
        parts: [
            {
                type: "text",
                text: "user turn",
                id: id + "_p",
                messageID: id,
                sessionID: "ses_test",
            },
        ],
    }
}
function makeAssistantTool(id: string, callID: string, tool = "bash", input: any = {}): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts: [
            { type: "tool", callID, tool, state: { status: "completed", input, output: "out" } },
        ],
    }
}
function makeAssistantText(id: string): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts: [
            { type: "text", text: "thinking", id: id + "_p", messageID: id, sessionID: "ses_test" },
        ],
    }
}
function collectInjectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// ================================================================
// F3a — manageable-items list position annotation
// ================================================================
describe("F3a: manageable-items list position hints", () => {
    function mgmtState(): any {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true // entry step (status accompanies list, production-realistic)
        state.phaseReason = "optimization-checkpoint"
        state.managementListInjected = false
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.lastUsagePct = 20
        return state
    }
    // 6-message context: tool at index 1 → ~20%, tool at index 5 → ~100%.
    function buildSetup(state: any): any[] {
        const early = "toolu_aaaaaa"
        const late = "toolu_bbbbbb"
        state.toolParameters.set(early, {
            tool: "bash",
            parameters: { command: "echo early" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(late, {
            tool: "bash",
            parameters: { command: "echo late" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList = [early, late]
        state.messageRefs.byRawId.set("a_early", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a_early")
        state.messageRefs.byRawId.set("a_late", "msg0005")
        state.messageRefs.byRef.set("msg0005", "a_late")
        return [
            makeUserMessage("u0"),
            makeAssistantTool("a_early", early),
            makeUserMessage("u1"),
            makeAssistantText("a_mid"),
            makeUserMessage("u2"),
            makeAssistantTool("a_late", late),
        ]
    }

    it("appends a continuous (pos ~N%) — early item low %, last item high %", () => {
        const state = mgmtState()
        const messages = buildSetup(state)
        insertPruneToolContext(state, makeConfig({ positionHints: true }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /msg0001-aaaaaa:.*\(pos ~20%\)/, "early item annotated ~20%")
        assert.match(injected, /msg0005-bbbbbb:.*\(pos ~100%\)/, "last item annotated ~100%")
    })

    it("positionHints=false → no hint (current format preserved, D2)", () => {
        const state = mgmtState()
        const messages = buildSetup(state)
        insertPruneToolContext(state, makeConfig({ positionHints: false }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /<manageable-items>/, "list still injected")
        assert.doesNotMatch(injected, /\(pos ~/, "no position hint when toggled off")
    })
})

// ================================================================
// D6 — promote confirmation carries the position hint
// ================================================================
describe("D6: promote confirmation includes the position hint", () => {
    it("promote (CASE 3 protected item) confirmation line carries (pos ~N%)", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_cccccc"
        const ref = "msg0003-cccccc"
        state.toolParameters.set(callID, {
            tool: "task",
            parameters: { description: "subagent" },
            step: 0,
            tokenCount: 500,
        })
        state.messageRefs.byRawId.set("a_task", "msg0003")
        state.messageRefs.byRef.set("msg0003", "a_task")
        const messages = [
            makeUserMessage("u0"),
            makeAssistantText("a_x"),
            makeUserMessage("u1"),
            makeAssistantTool("a_task", callID, "task"), // task at index 3 → ~100%
        ]
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: true }),
            logger: noopLogger,
            sessionId: "ses_test",
            messages,
            args: [ref],
        })
        assert.equal(result.success, true, "promote accepted")
        assert.match(
            result.message,
            /msg0003-cccccc:.*\(pos ~100%\)/,
            "confirmation carries the position hint",
        )
    })

    it("positionHints=false → promote confirmation has no hint", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_dddddd"
        const ref = "msg0001-dddddd"
        state.toolParameters.set(callID, { tool: "task", parameters: {}, step: 0, tokenCount: 200 })
        state.messageRefs.byRawId.set("a_t", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a_t")
        const messages = [makeUserMessage("u0"), makeAssistantTool("a_t", callID, "task")]
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: false }),
            logger: noopLogger,
            sessionId: "ses_test",
            messages,
            args: [ref],
        })
        assert.equal(result.success, true)
        assert.doesNotMatch(result.message, /\(pos ~/, "no hint when toggled off")
    })
})

// ================================================================
// F4 — coherent-moment gating of the automatic strategies
// ================================================================
describe("F4: strategyMomentEligible matrix", () => {
    function s(over: { mgmt?: boolean; turn?: boolean; op?: boolean }): any {
        const st = createSessionState()
        st.contextAwareness.managementPhaseActive = over.mgmt ?? false
        st.strategyTurnBoundaryThisStep = over.turn ?? false // strict boundary (audit MED-1)
        st.lastStepHadManagementTool = over.op ?? false
        return st
    }
    const on = makeConfig({ coherentMoments: true })
    const off = makeConfig({ coherentMoments: false })

    it("plain in-loop step (no flags) → NOT eligible", () => {
        assert.equal(strategyMomentEligible(s({}), on), false)
    })
    it("management phase → eligible", () => {
        assert.equal(strategyMomentEligible(s({ mgmt: true }), on), true)
    })
    it("turn boundary (strict) → eligible", () => {
        assert.equal(strategyMomentEligible(s({ turn: true }), on), true)
    })
    it("post-management-op → eligible", () => {
        assert.equal(strategyMomentEligible(s({ op: true }), on), true)
    })
    it("coherentMoments=false → always eligible (legacy every-step)", () => {
        assert.equal(strategyMomentEligible(s({}), off), true)
    })
    it("MED-1: broadened status flag alone does NOT make F4 eligible", () => {
        // isNewTurnThisStep true (A1 L1 restore broadening) but strict boundary false → NOT eligible.
        const st = s({})
        st.isNewTurnThisStep = true
        assert.equal(
            strategyMomentEligible(st, on),
            false,
            "F4 reads the strict strategyTurnBoundaryThisStep, not the broadened status flag",
        )
    })
})

describe("F4: strategy gating + prune-ungated in the real transform", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function driver(state: any, config: any): any {
        const sessions = new Map<string, any>([[state.sessionId, state]])
        return createChatMessageTransformHandler({}, sessions, fakeLogger(), config)
    }
    function cfg(coherentMoments: boolean): any {
        const c = makeConfig({ coherentMoments })
        c.contextAwareness.stepProtection = 0 // let the test tools be cached (no recency protection)
        return c
    }
    // user + assistant with two identical bash calls (a dedup pair: older one gets marked)
    function dupMessages(userId: string): any[] {
        return [
            makeUserMessage(userId),
            {
                info: {
                    id: "a_dup_" + userId,
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "toolu_dup1",
                        tool: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                    {
                        type: "tool",
                        callID: "toolu_dup2",
                        tool: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                ],
            },
        ]
    }
    function workPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        state.lastUserMessageId = "u0" // first call's user id → no turn change, not the L1 first-observed edge
        return state
    }

    it("dedup SKIPPED on a plain in-loop step, EXECUTED at the next eligible (turn) step — same item", async () => {
        const state = workPhaseState()
        const handler = driver(state, cfg(true))

        // Plain in-loop step (user id == lastUserMessageId → not a turn start, not management, not post-op)
        await handler({}, { messages: dupMessages("u0") })
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            false,
            "strategies skipped on the plain in-loop step (no mid-loop prefix break)",
        )

        // Eligible step (new user id → turn boundary)
        await handler({}, { messages: dupMessages("u1") })
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "the SAME duplicate is marked once the coherent moment arrives",
        )
    })

    it("prune() stays UNGATED — a pre-existing prune mark is applied even on a gated plain step", async () => {
        const state = workPhaseState()
        state.prune.toolIds.add("toolu_pruneme") // a prior prune decision (a stub to re-apply)
        const handler = driver(state, cfg(true))
        const msgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_pruneme", "bash")]
        await handler({}, { messages: msgs })
        // Strategies were gated this step (plain), but prune ran and re-applied the stub:
        assert.match(
            collectInjectedText(msgs),
            /\[Output removed — information served its purpose\]/,
            "prune re-applied the stub despite the strategy guard (696-ungated guarantee)",
        )
    })

    it("coherentMoments=false → strategies run every step (legacy): dedup marks on a plain step", async () => {
        const state = workPhaseState()
        const handler = driver(state, cfg(false))
        await handler({}, { messages: dupMessages("u0") }) // plain step, but toggle off
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "legacy behavior: strategies run on every step when coherentMoments is off",
        )
    })

    it("MED-1: restored-activated first step is NOT a strategy coherent moment (decoupled from A1's broadened status flag)", async () => {
        const state = workPhaseState()
        state.lastUserMessageId = null // restored across compaction → A1 L1 broadens the STATUS flag here
        const handler = driver(state, cfg(true))
        await handler({}, { messages: dupMessages("u0") })
        // A1 status behavior preserved: the first observed restored turn IS a status turn-start.
        assert.equal(state.isNewTurnThisStep, true, "status flag still broadened (A1 L1 intact)")
        // F4 decoupled: the STRICT turn boundary is false → not a strategy coherent moment.
        assert.equal(
            state.strategyTurnBoundaryThisStep,
            false,
            "strict boundary false on the first-observed restore step",
        )
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            false,
            "strategies skipped — no historical-byte mutation at a non-coherent restore step",
        )
    })
})

// ================================================================
// LOW-2 — production default config path (NOT a hand-built partial config).
// Proves positionHints + coherentMoments are genuinely default-ON through the real config shape
// (deepCloneConfig(defaultConfig)) and that F3a + F4 work end-to-end under those defaults.
// ================================================================
describe("LOW-2: production default config path (deepCloneConfig(defaultConfig))", () => {
    function realFakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function dupMsgs(userId: string): any[] {
        const aId = "a_dup_" + userId
        return [
            makeUserMessage(userId),
            {
                info: {
                    id: aId,
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "toolu_dup1",
                        tool: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                    {
                        type: "tool",
                        callID: "toolu_dup2",
                        tool: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                ],
            },
        ]
    }

    it("default-ON F3a (list hint) + F4 (gated→boundary) work through the real default config", async () => {
        const cfg = deepCloneConfig(defaultConfig)
        // The toggles are genuinely ON from production defaults (not undefined-as-legacy):
        assert.equal(cfg.contextAwareness.positionHints, true, "positionHints default ON")
        assert.equal(cfg.strategies.coherentMoments, true, "coherentMoments default ON")
        cfg.contextAwareness.stepProtection = 0 // unrelated knob — let the test tools be cached

        // --- F3a through the real config: position hint renders in the list ---
        const ls = createSessionState()
        ls.contextAwareness.activated = true
        ls.contextAwareness.managementPhaseActive = true
        ls.managementPhaseEntryThisStep = true
        ls.phaseReason = "capacity-threshold"
        ls.managementListInjected = false
        ls.modelContextLimit = 1_000_000
        ls.contextAwareness.usableCapacity = 1_000_000
        ls.contextAwareness.lastTokenCount = 200_000
        ls.contextAwareness.lastUsagePct = 20
        ls.toolParameters.set("toolu_aaaaaa", {
            tool: "bash",
            parameters: { command: "echo x" },
            step: 0,
            tokenCount: 100,
        })
        ls.toolIdList = ["toolu_aaaaaa"]
        ls.messageRefs.byRawId.set("a1", "msg0001")
        ls.messageRefs.byRef.set("msg0001", "a1")
        const lmsgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_aaaaaa", "bash")]
        insertPruneToolContext(ls, cfg, noopLogger, lmsgs)
        assert.match(
            collectInjectedText(lmsgs),
            /\(pos ~/,
            "F3a position hint present under production defaults",
        )

        // --- F4 through the real config: gated at a plain step, run at the next turn boundary ---
        const fs = createSessionState()
        fs.sessionId = "ses_test"
        fs.contextAwareness.activated = true
        fs.contextAwareness.managementPhaseActive = false
        fs.lastUserMessageId = "u0" // plain step (no turn change, not the L1 restore edge)
        const handler = createChatMessageTransformHandler(
            {},
            new Map<string, any>([["ses_test", fs]]),
            realFakeLogger(),
            cfg,
        )
        await handler({}, { messages: dupMsgs("u0") }) // plain in-loop step
        assert.equal(
            fs.prune.toolIds.has("toolu_dup1"),
            false,
            "F4 gated at a plain step under default coherentMoments",
        )
        await handler({}, { messages: dupMsgs("u1") }) // turn boundary
        assert.equal(
            fs.prune.toolIds.has("toolu_dup1"),
            true,
            "F4 runs at the turn boundary under production defaults",
        )
    })
})

// ================================================================
// CP-ICM-strategy-logging — observability for the F4 strategy-moment gate.
// Verifies the "Strategy moment" debug line records the gate decision on BOTH the
// eligible and the skipped paths (so the DEFERRED half of F4 is observable), with
// the correct reason + per-strategy NEW-mark counts, and that it is fully gated on
// the debug flag (zero emission in production) while the F4 gate behavior stays
// byte-identical regardless of debug.
// ================================================================
describe("CP-ICM-strategy-logging: strategy-moment observability", () => {
    function capturingLogger(enabled: boolean): any {
        const calls: Array<{ message: string; data?: any }> = []
        const l: any = {
            enabled,
            info() {},
            warn() {},
            error() {},
            async saveContext() {},
            debug(message: string, data?: any) {
                calls.push({ message, data })
            },
        }
        l.forSession = () => l
        l.moments = () => calls.filter((c) => c.message === "Strategy moment")
        return l
    }
    function cfg(coherentMoments: boolean): any {
        const c = makeConfig({ coherentMoments })
        c.contextAwareness.stepProtection = 0 // let the test tools be cached (no recency protection)
        return c
    }
    function dupMessages(userId: string): any[] {
        return [
            makeUserMessage(userId),
            {
                info: {
                    id: "a_dup_" + userId,
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "toolu_dup1",
                        tool: "bash",
                        state: { status: "completed", input: { command: "echo same" }, output: "out" },
                    },
                    {
                        type: "tool",
                        callID: "toolu_dup2",
                        tool: "bash",
                        state: { status: "completed", input: { command: "echo same" }, output: "out" },
                    },
                ],
            },
        ]
    }
    function workPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        state.lastUserMessageId = "u0" // no turn change on the first step (plain in-loop step)
        return state
    }

    it("logs eligible=false on the skipped in-loop step, then eligible=true with reason + per-strategy counts at the coherent moment", async () => {
        const state = workPhaseState()
        const logger = capturingLogger(true)
        const sessions = new Map<string, any>([[state.sessionId, state]])
        const handler = createChatMessageTransformHandler({}, sessions, logger, cfg(true))

        // Plain in-loop step (user id == lastUserMessageId → not a turn start, not mgmt, not post-op)
        await handler({}, { messages: dupMessages("u0") })
        const skipped = logger.moments().at(-1)
        assert.equal(skipped.data.eligible, false, "skipped step logs eligible=false (deferred half visible)")
        assert.equal(typeof skipped.data.step, "number", "skipped line carries the step number")
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            false,
            "gate behavior unchanged: no mark on the skipped step",
        )

        // Eligible step (new user id → strict turn boundary)
        await handler({}, { messages: dupMessages("u1") })
        const eligible = logger.moments().at(-1)
        assert.equal(eligible.data.eligible, true, "coherent step logs eligible=true")
        assert.equal(
            eligible.data.reason,
            "strategyTurnBoundaryThisStep",
            "reason names the EXACT strict-boundary guard flag (audit MED-1, not isNewTurnThisStep)",
        )
        assert.equal(eligible.data.dedup, 1, "per-strategy dedup count = 1")
        assert.equal(eligible.data.supersede, 0, "supersede disabled → 0")
        assert.equal(eligible.data.purgeErrors, 0, "no errors → 0")
        assert.equal(eligible.data.applied, 1, "applied total == sum of per-strategy counts")
        assert.equal(typeof eligible.data.step, "number", "step is the currentStep counter")
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "gate behavior unchanged: the SAME duplicate is marked at the coherent moment",
        )
    })

    it("reason=managementPhaseActive takes precedence on a management-phase step", async () => {
        const state = workPhaseState()
        state.contextAwareness.managementPhaseActive = true
        const logger = capturingLogger(true)
        const sessions = new Map<string, any>([[state.sessionId, state]])
        const handler = createChatMessageTransformHandler({}, sessions, logger, cfg(true))
        await handler({}, { messages: dupMessages("u0") })
        const moment = logger.moments().at(-1)
        assert.equal(moment.data.eligible, true)
        assert.equal(
            moment.data.reason,
            "managementPhaseActive",
            "management phase wins reason precedence (mirrors the guard's || order)",
        )
    })

    it("debug OFF → zero Strategy moment lines, but the F4 gate still marks at the coherent moment", async () => {
        const state = workPhaseState()
        const logger = capturingLogger(false) // production: debug disabled
        const sessions = new Map<string, any>([[state.sessionId, state]])
        const handler = createChatMessageTransformHandler({}, sessions, logger, cfg(true))
        await handler({}, { messages: dupMessages("u0") }) // skipped step
        await handler({}, { messages: dupMessages("u1") }) // coherent moment
        assert.equal(logger.moments().length, 0, "zero emission when debug is off (no production cost)")
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "gate behavior identical with debug off — observability is non-intrusive",
        )
    })
})

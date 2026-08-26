/**
 * CP-037 — user-message management (Wave 3).
 *
 * Covers the CP's §8 specs: the class predicate (T-7, T-11), message-level promotion and the
 * current-turn refusal (T-3, T-5), the single-grant fold and its lifetime (T-2, T-4, T-4b), the
 * promotion-aware compress veto (T-1), `allPromoted`'s reach (T-8), the validation-time
 * current-turn floor on the reset path (T-6b), the compress-only property (C-5), and the
 * unchanged `protectedUserMessages: false` configuration (T-10).
 *
 * T-6 is NOT implemented: the CP marks it CONDITIONAL on a witness surviving the store fold,
 * and none does. The transition it describes (promoted-then-became-current) had exactly one
 * candidate during review, which ran through the withdrawn parallel store's compaction leak —
 * unrepresentable under the fold, since there is no second datum to leak. C-4 is required
 * regardless and is pinned by T-6b.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createCompressTool } from "../lib/tools/compress.js"
import {
    __setPhysicalWriteForTests,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import {
    isIcmGeneratedMessage,
    isIgnoredUserMessage,
    isUserAuthoredMessage,
    messageGrantKey,
} from "../lib/messages/utils.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { renderSystemPrompt, loadPrompt } from "../lib/prompts/index.js"
import { applyStagedQueue } from "../lib/state/staged-queue.js"
import { getLastUserMessage } from "../lib/shared-utils.js"

const SES = "ses_cp037"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

function makeConfig(overrides: any = {}): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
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
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        hostPermissions: { agentToolPermissions: new Map() },
        ...overrides,
    }
}

// --- message builders -------------------------------------------------------
// Deliberately explicit about `.ignored` / `.synthetic`, because the whole class boundary is
// defined by those two flags and a builder that hid them could not exercise it (check #3).

const authoredPart = (text = "AUTHORED INSTRUCTION ".repeat(40)): any => ({ type: "text", text })
const syntheticPart = (text = "MACHINE EXPANSION ".repeat(40)): any => ({
    type: "text",
    text,
    synthetic: true,
})
const ignoredPart = (text = "DROPPED ".repeat(40)): any => ({ type: "text", text, ignored: true })

function userMsg(id: string, parts: any[], created = 100): any {
    return { info: { id, sessionID: SES, role: "user", time: { created } }, parts }
}
function asstMsg(id: string, parts: any[], created = 200): any {
    return { info: { id, sessionID: SES, role: "assistant", time: { created } }, parts }
}
function taskPart(callID: string): any {
    return {
        type: "tool",
        callID,
        tool: "task",
        state: { status: "completed", input: {}, output: "SUBAGENT RETURN ".repeat(80) },
    }
}

/**
 * Assigns `msgNNNN` refs positionally, mirroring what `assignMessageRefs` produces for a raw
 * snapshot, so range resolution addresses the same messages the agent would.
 */
function stateFor(messages: any[], config: any = makeConfig()): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 8_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 10_000
    state.modelContextLimit = 10_000
    state.modelInputLimit = 10_000
    state.managementEntryTokenCount = 8_000
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    void config
    return state
}

const cmdCtx = (state: any, config: any, messages: any[], args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: SES,
    messages,
    args,
})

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

async function runCompress(
    state: any,
    messages: any[],
    config: any,
    startId: string,
    endId: string,
): Promise<{ ok: boolean; error?: string; result?: string }> {
    const tool = createCompressTool(toolCtx(state, messages, config)) as any
    try {
        const result = await tool.execute(
            {
                topic: "Range Summary",
                content: { startId, endId, summary: "a short consolidated summary of the range" },
            },
            // The sessionID must MATCH `state.sessionId`. `ensureSessionInitialized` returns
            // early only on a match; on a mismatch it calls `resetSessionState`, which clears
            // `promotedCallIds` and `allPromoted` — silently erasing the very grant these tests
            // exist to observe. Production always matches, so a mismatched fixture asserts
            // against a state production never reaches.
            { sessionID: SES as any, ask: async () => {} },
        )
        return { ok: true, result }
    } catch (error: any) {
        return { ok: false, error: error?.message ?? String(error) }
    }
}

const stagedCompress = (state: any): any => state.stagedOps.find((op: any) => op.tool === "compress")

/**
 * The standing conversation for the compress tests.
 *
 * The shape is load-bearing, not incidental: an EARLIER user-authored message (the promotion
 * target) and a LATER one (the turn being executed). A single-user-message fixture would make
 * the target itself the current turn, so C-4 would refuse every case and the suite could not
 * distinguish "veto worked" from "current-turn floor fired" (check #3 — a fixture that cannot
 * exercise the capability it names).
 */
function conversation(): any[] {
    return [
        userMsg("u_first", [authoredPart()], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
        userMsg("u_current", [authoredPart("THE LIVE INSTRUCTION ".repeat(40))], 400),
    ]
}
// msg0000 = u_first · msg0001 = a1 · msg0002 = a2 · msg0003 = u_current

// ===========================================================================
// §3.2 — the class predicate
// ===========================================================================

describe("CP-037 §3.2 — isUserAuthoredMessage: the class boundary", () => {
    it("T-11: TRUE for a mixed @file-bearing message carrying one authored part", () => {
        const msg = userMsg("u_mixed", [
            authoredPart("read this file please"),
            syntheticPart("Called the Read tool with the following input: ..."),
            { type: "file", filename: "x.md" },
        ])
        assert.equal(isUserAuthoredMessage(msg), true)
    })

    it("T-11: FALSE for an all-synthetic async Task callback", () => {
        const callback = userMsg("u_task_cb", [
            syntheticPart("<task_result>child finished</task_result>"),
            syntheticPart("<summary>done</summary>"),
        ])
        assert.equal(isUserAuthoredMessage(callback), false)
        // The guarantee the CP relies on is stronger than the predicate: such a message is
        // already dropped from every compress range by `resolveRange`'s isIgnoredUserMessage
        // filter, so it never reaches the veto at all.
        assert.equal(isIgnoredUserMessage(callback), true)
    })

    it("T-7/T-11: FALSE for ICM-owned U1/U2 and compress-summary carriers", () => {
        const u1 = userMsg("msg_icm_summary_aaaaaaaaaaaaaaaa", [syntheticPart("[context: ...]")])
        assert.equal(isIcmGeneratedMessage(u1), true)
        assert.equal(isUserAuthoredMessage(u1), false)
    })

    it("T-11: FALSE for an empty message and for an all-ignored one", () => {
        assert.equal(isUserAuthoredMessage(userMsg("u_empty", [])), false)
        assert.equal(isUserAuthoredMessage(userMsg("u_gone", [ignoredPart()])), false)
    })

    it("FALSE for an assistant message, whatever its parts", () => {
        assert.equal(isUserAuthoredMessage(asstMsg("a_x", [authoredPart()])), false)
    })

    it("keys on info.id, NOT on parts — with a control proving the ID is what decided it", () => {
        // An ICM-generated message whose part is NOT flagged synthetic still classifies as
        // ICM-owned. This is the inversion hazard §3.2 names: presentation parts carry the
        // HOST's messageID, so a parts-based ownership test would misread a tagged host
        // message. Only an ID-keyed test gets this right.
        const icmOwned = userMsg("msg_icm_summary_deadbeefdeadbeef", [authoredPart("block text")])
        assert.equal(isUserAuthoredMessage(icmOwned), false, "ICM-owned despite an authored part")

        // CONTROL (check #17 — the comparison must be able to fail): the SAME parts under a
        // host ID do classify as authored, so the ID, not the part shape, is the discriminator.
        const hostTwin = userMsg("msg_host_01", [authoredPart("block text")])
        assert.equal(isUserAuthoredMessage(hostTwin), true, "same parts, host ID → authored")
    })

    it("is NARROWER than !isIgnoredUserMessage — the delta is deliberate and pinned", () => {
        // §3.2 calls the predicate the "precise negation" of `allIgnored || allSynthetic`. It is
        // not: this message is neither all-ignored nor all-synthetic, yet holds no part that is
        // BOTH un-ignored and un-synthetic. The narrower reading is the one implemented — such a
        // message carries no live authored part — and the divergence is pinned here so it can
        // never become an accident.
        const mixed = userMsg("u_no_live_part", [ignoredPart(), syntheticPart()])
        assert.equal(isIgnoredUserMessage(mixed), false, "not all-ignored, not all-synthetic")
        assert.equal(isUserAuthoredMessage(mixed), false, "yet no part is neither-flag")

        // CONTROL: add one clean part and the two agree again.
        const withLive = userMsg("u_live", [ignoredPart(), syntheticPart(), authoredPart()])
        assert.equal(isIgnoredUserMessage(withLive), false)
        assert.equal(isUserAuthoredMessage(withLive), true)
    })
})

// ===========================================================================
// C-2 — promotion
// ===========================================================================

describe("CP-037 C-2 — `promote msgNNNN` reaches a user-authored message", () => {
    it("T-3: promotes the MESSAGE, writing the msg: key into the one existing grant", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        assert.equal(result.success, true)
        assert.match(result.message, /user-authored message/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_first")), true)
        // §3.3 / C-1: no second store, and no new field to initialize or clear.
        assert.equal(state.promotedCallIds.size, 1, "the grant is one datum")
        assert.equal((state as any).promotedMessageIds, undefined, "no parallel store exists")
    })

    it("T-3: still promotes TOOL PARTS when the message is not user-authored", async () => {
        // The callID must leave at least 6 characters after `extractFragment` strips the
        // `toolu_` provider prefix, or the compound ref this path mints (`msgNNNN-<fragment>`)
        // falls below the 6-8 char floor in `parseCompoundRef` and resolves to nothing.
        // Fixture sizing is itself a claim (check #3).
        const TASK_CALL = "toolu_task1abc"
        const messages = [
            userMsg("u_first", [authoredPart()], 100),
            asstMsg("a_task", [taskPart(TASK_CALL)], 200),
            userMsg("u_current", [authoredPart()], 400),
        ]
        const state = stateFor(messages)
        state.toolParameters.set(TASK_CALL, {
            tool: "task",
            parameters: {},
            status: "completed",
            step: 0,
            tokenCount: 300,
        })
        const config = makeConfig()

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0001"]))

        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(TASK_CALL), true, "tool-part path unchanged")
        assert.equal(state.promotedCallIds.has(messageGrantKey("a_task")), false, "no message key")
    })

    it("T-5: refuses the instruction currently being executed, and states the reason", async () => {
        const messages = conversation()
        const state = stateFor(messages)

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0003"]))

        assert.equal(result.success, false)
        assert.match(result.message, /currently executing/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_current")), false)

        // CONTROL: the refusal is about WHICH message, not about user messages in general —
        // the earlier one promotes through the identical call.
        const ok = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(ok.success, true, ok.message)
    })

    it("reports already-eligible on a repeat promotion", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const again = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        assert.equal(again.success, false)
        assert.match(again.message, /already eligible/)
        assert.equal(state.promotedCallIds.size, 1, "no duplicate grant")
    })

    it("C-5: a promoted message never enters manageableIdMap — it is compress-only", async () => {
        const messages = conversation()
        const state = stateFor(messages)

        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))

        assert.equal(state.manageableIdMap.size, 0, "no message entry leaks into the map")
        for (const key of state.manageableIdMap.keys()) {
            assert.equal(String(key).startsWith("msg:"), false)
        }
    })

    it("T-10: under protectedUserMessages:false, promotion falls through to today's behavior", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        // Exactly as today: a user message carries no promotable tool parts, so the tool-part
        // path reports that. No grant is written, because none would buy anything — the veto's
        // first conjunct is already false.
        assert.equal(result.success, false)
        assert.match(result.message, /no promotable tool parts/)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

// ===========================================================================
// §3.3 — the single grant and its lifetime
// ===========================================================================

describe("CP-037 §3.3 — the message grant is a key INSIDE the one grant", () => {
    it("T-2: both key variants coexist, and a msg: key is inert at the callID reads", async () => {
        const messages = [
            userMsg("u_first", [authoredPart()], 100),
            asstMsg("a_task", [taskPart("toolu_protected")], 200),
            asstMsg("a2", [{ type: "text", text: "REPLY ".repeat(60) }], 300),
            userMsg("u_current", [authoredPart()], 400),
        ]
        const state = stateFor(messages)
        state.toolParameters.set("toolu_protected", {
            tool: "task",
            parameters: {},
            status: "completed",
            step: 0,
            tokenCount: 300,
        })
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        state.promotedCallIds.add("toolu_other")

        assert.equal(state.promotedCallIds.has(messageGrantKey("u_first")), true)
        assert.equal(state.promotedCallIds.has("toolu_other"), true)
        assert.equal(state.promotedCallIds.size, 2, "one set, two key variants")

        // The behavioral half: the message grant must NOT promote the protected task return
        // sharing the range. If a msg: key were read as a callID grant anywhere, the task would
        // lose its protection here.
        await runCompress(state, messages, config, "msg0000", "msg0002")
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(
            op.manageableMessageIds.includes("a_task"),
            false,
            "the protected task return keeps its message — the msg: key did not reach it",
        )
    })

    it("T-4: the msg: grant clears on management-phase exit", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        exitManagementPhase(state)

        assert.equal(state.promotedCallIds.size, 0, "phase-local, by construction")
    })

    it("T-4: the msg: grant is absent from persisted state", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))

        const persisted = JSON.stringify(snapshotPersistedSessionState(state))

        assert.equal(persisted.includes("msg:"), false, "no message grant reaches disk")
        assert.equal(persisted.includes("u_first"), false)
    })

    it("T-4b: the msg: grant does not survive resetOnCompaction()", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        // The boundary the WITHDRAWN parallel store leaked across (§4.1). Under the fold it
        // passes by construction — there is no second datum to forget — and this pins it.
        resetOnCompaction(state, noopLogger)

        assert.equal(state.promotedCallIds.size, 0)
        assert.equal(state.allPromoted, false)
    })

    it("T-4: cannot survive restore or fork — it is absent from the shape both consume", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        state.contextAwareness.managementCycleCount = 7
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        // Restore rehydrates a PersistedSessionState and `remapForkedState(source:
        // PersistedSessionState, …)` remaps one, so the decisive property for BOTH paths is
        // that the grant never enters that shape. Pinning it here covers the CP's "survives
        // neither restore nor fork" without constructing a fork fixture, because there is no
        // route by which either could read a field that was never written.
        const snapshot: any = snapshotPersistedSessionState(state)

        assert.equal(JSON.stringify(snapshot).includes("msg:"), false, "no grant key persists")
        assert.equal("promotedCallIds" in snapshot, false, "the grant is not a persisted field")

        // CONTROL: this IS a real snapshot of THIS state — it carries a live value set above —
        // so the absence asserted is the field being unpersisted, not an empty snapshot.
        assert.equal(
            snapshot.contextAwareness?.managementCycleCount,
            7,
            "the snapshot captured live state",
        )
    })

    it("T-9: a promoted user message's tokens are COUNTED, not just selected", async () => {
        const messages = conversation()
        const config = makeConfig()

        const bare = stateFor(messages)
        await runCompress(bare, messages, config, "msg0000", "msg0002")
        const unpromoted = stagedCompress(bare)

        const granted = stateFor(messages)
        await handlePromote(cmdCtx(granted, config, messages, ["msg0000"]))
        await runCompress(granted, messages, config, "msg0000", "msg0002")
        const promoted = stagedCompress(granted)

        assert.ok(unpromoted && promoted, "both ranges staged")
        assert.equal(unpromoted.manageableMessageIds.includes("u_first"), false)
        assert.equal(promoted.manageableMessageIds.includes("u_first"), true)

        // The property worth pinning: SELECTING the message must also COUNT it. A regression
        // that removed the message but omitted it from the estimate would under-report savings
        // silently — the accounting and the removal set would disagree with nothing to catch it.
        assert.ok(
            promoted.plannedDelta > unpromoted.plannedDelta,
            `promoted delta ${promoted.plannedDelta} must exceed unpromoted ${unpromoted.plannedDelta}`,
        )
    })
})

// ===========================================================================
// C-3 / C-4 — the veto and the current-turn floor
// ===========================================================================

describe("CP-037 C-3/C-4 — the promotion-aware veto and the current-turn floor", () => {
    it("T-1: an unpromoted user-authored message is skipped from the removal set", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), false, "vetoed")
        assert.deepEqual(op.manageableMessageIds, ["a1", "a2"])
    })

    it("T-1: a PROMOTED user-authored message is included", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "promotion lifts the veto")
    })

    it("T-8: allPromoted (reset) reaches user messages with no per-message act", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true)
        assert.equal(state.promotedCallIds.size, 0, "reach without any promotion act")
    })

    it("T-6b: under allPromoted, a range covering the CURRENT turn is rejected at validation", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, false, "must refuse")
        assert.match(run.error!, /currently executing/)
        assert.equal(state.stagedOps.length, 0, "nothing staged — the whole operation is rejected")
    })

    it("T-6b CONTROL: the identical reset-path range STOPPING SHORT of the current turn is accepted", async () => {
        // Without this the previous test cannot distinguish "the current-turn floor fired" from
        // "compress rejects reset-path ranges" (check #11 — every negative claim needs a
        // positive control through the same instrument).
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        assert.equal(state.stagedOps.length, 1)
    })

    it("the ordinary unpromoted path retains the current turn via the veto, WITHOUT firing the floor", async () => {
        // C-2 refuses to GRANT the current turn, so the only way a range covers it on the
        // ordinary path is by spanning it unpromoted — which the veto would skip. The floor is
        // scoped to what compress actually selects, so a range spanning the current turn while
        // it is still vetoed stages normally with the message retained.
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_current"), false, "retained, not removed")
        assert.equal(op.manageableMessageIds.includes("u_first"), false, "retained, not removed")
    })

    it("T-10: under protectedUserMessages:false the veto is off, exactly as today", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "ordinary content")
    })

    it("T-10: under protectedUserMessages:false the current-turn floor is scoped out too", async () => {
        // The floor belongs to the protection regime the key constitutes: an operator who turns
        // user-message protection off has said to treat these as ordinary content, and T-10
        // requires that configuration to behave as it does today.
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_current"), true)
    })
})

// ===========================================================================
// B-1 — APPLY-TIME current-turn revalidation (the T-6 witness)
// ===========================================================================

describe("CP-037 B-1 — a staged compress cannot remove a message that BECAME current", () => {
    /**
     * The witness A-8 wrongly recorded as impossible. It composes two of this wave's own
     * findings and needs no compaction:
     *
     *   1. A capacity-entered phase holds a grant and a staged compress for user message A,
     *      staged while a later genuine user message B was current — so C-4 passed at stage time.
     *   2. OpenCode revert cleanup removes B and the assistant calls after it WITHOUT invoking
     *      compaction, so ICM's compaction clear never runs and both grant and queue survive.
     *   3. The next ordinary prompt is an attachment-only all-synthetic submission — one of
     *      F-4's verified host routes — which `getLastUserMessage` skips.
     *   4. A is therefore current by ICM's own proxy, and the already-staged compression would
     *      remove the instruction being executed.
     *
     * Stage-time validation cannot close this; the property has to be re-evaluated where the
     * removal actually happens.
     */
    const stageThenTransition = async () => {
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()

        // A is promoted and a range ENDING BEFORE B is staged. C-4 passes: B is current.
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_A"), true, "A is in the removal set")

        // Host revert cleanup drops B and everything after it; the next prompt is
        // attachment-only all-synthetic (MCP text resource: synthetic preamble + synthetic
        // content, no file residual). No compaction occurs, so ICM clears nothing.
        const afterCleanup = [
            messages[0],
            messages[1],
            messages[2],
            userMsg(
                "u_mcp",
                [
                    syntheticPart("Called the Read tool with the following input: ..."),
                    syntheticPart("RESOURCE BODY ".repeat(40)),
                ],
                500,
            ),
        ]
        return { state, config, afterCleanup, op }
    }

    it("the transition is REAL: A becomes current, and grant plus queue survive", async () => {
        const { state, afterCleanup } = await stageThenTransition()

        // ICM's own proxy now points at A — this is the premise A-8 denied.
        assert.equal(getLastUserMessage(afterCleanup)?.info.id, "u_A", "A is current by the proxy")
        assert.equal(state.promotedCallIds.size, 1, "grant survived host cleanup")
        assert.equal(state.stagedOps.length, 1, "queue survived host cleanup")
    })

    it("applying the queue does NOT remove the now-current message", async () => {
        const { state, afterCleanup } = await stageThenTransition()

        applyStagedQueue(state, afterCleanup, noopLogger)

        assert.equal(
            state.manage.messageIds.has("u_A"),
            false,
            "the instruction now being executed must not be removed by a queue staged earlier",
        )
        // CONTROL: the apply really did run and really does remove messages — so A's absence is
        // the guard firing, not an inert application.
        assert.equal(state.manage.messageIds.has("a1"), true, "the rest of the range applied")
        assert.equal(state.manage.messageIds.has("a2"), true)
    })

    it("CONTROL: with no transition, the same queue DOES remove A", async () => {
        // Proves the guard is keyed on the apply-time current turn rather than suppressing user
        // messages generally: apply against the ORIGINAL snapshot, where B is still current and
        // A is an ordinary promoted message, and A is removed as staged.
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        await runCompress(state, messages, config, "msg0000", "msg0002")

        applyStagedQueue(state, messages, noopLogger)

        assert.equal(state.manage.messageIds.has("u_A"), true, "A removed when it is not current")
    })

    it("under protectedUserMessages:false the apply-time guard is scoped out too (T-10)", async () => {
        // A-7's scoping holds at apply time as well: with protection off, C-4 never fired at
        // stage time and the operation may legitimately cover the then-current turn, so
        // revalidating here would re-break T-10.
        const messages = [
            userMsg("u_A", [authoredPart("EARLIER ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("LIVE ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })
        await runCompress(state, messages, config, "msg0000", "msg0002")
        const afterCleanup = [
            messages[0],
            messages[1],
            messages[2],
            userMsg("u_mcp", [syntheticPart("RESOURCE ".repeat(40))], 500),
        ]

        applyStagedQueue(state, afterCleanup, noopLogger)

        assert.equal(state.manage.messageIds.has("u_A"), true, "unchanged under `false`")
    })
})

// ===========================================================================
// A-6 — the guarantee is `resolveRange`'s filter, NOT the class predicate
// ===========================================================================

describe("CP-037 A-6 — ICM-owned and machine-emitted user messages never reach the veto", () => {
    /**
     * The audited gap this closes: the suite asserted `isIgnoredUserMessage(callback) === true`
     * — the filter's INPUT — and nothing drove the filter itself. That is the wrong thing to
     * pin, and the regression it misses is destructive rather than merely silent.
     *
     * With `resolveRange`'s drop removed, an all-synthetic or all-ignored user message reaches
     * the veto, `isUserAuthoredMessage` returns FALSE for it, the veto therefore does NOT fire,
     * and the message is ADDED to the removal set. Protection would invert into selection. So
     * these tests drive a real range and assert absence from `manageableMessageIds`.
     */
    const withMachineMessages = (): any[] => [
        userMsg("u_first", [authoredPart()], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        // An async Task callback: all-synthetic (CP-040's population).
        userMsg("u_callback", [syntheticPart("<task_result>child finished</task_result>")], 300),
        // ICM's own notification message: all-ignored.
        userMsg("u_notice", [ignoredPart("[icm] compressed 3 messages")], 400),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 500),
        userMsg("u_current", [authoredPart("THE LIVE INSTRUCTION ".repeat(40))], 600),
    ]
    // msg0000 u_first · msg0001 a1 · msg0002 u_callback · msg0003 u_notice · msg0004 a2 ·
    // msg0005 u_current

    it("drops them from the removal set — the MECHANISM, not the input predicate", async () => {
        const messages = withMachineMessages()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0004")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_callback"), false, "all-synthetic dropped")
        assert.equal(op.manageableMessageIds.includes("u_notice"), false, "all-ignored dropped")
        // POSITIVE CONTROL: the range really does span them, and the assertion can fail — the
        // assistant messages on both sides ARE selected.
        assert.deepEqual(op.manageableMessageIds, ["a1", "a2"])
    })

    it("drops them even under allPromoted — the filter precedes every promotion read", async () => {
        // The stronger claim, and the one that makes the guarantee unconditional: `resolveRange`
        // runs before any `allPromoted`/grant consultation, so reset cannot reach these either.
        const messages = withMachineMessages()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0004")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_callback"), false)
        assert.equal(op.manageableMessageIds.includes("u_notice"), false)
        // CONTROL, and it is what makes the two absences meaningful: under the SAME allPromoted
        // state a genuinely authored user message IS selected. So the instrument can add user
        // messages to this set — the machine-emitted ones are absent because they were dropped,
        // not because nothing was added.
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "authored one IS selected")
    })

    it("cannot even be named as a range boundary", async () => {
        // `buildBoundaryReferenceLookup` drops the same class, so such a message is unaddressable
        // as an endpoint — a second, independent expression of the same filter.
        const messages = withMachineMessages()
        const state = stateFor(messages)

        const run = await runCompress(state, messages, makeConfig(), "msg0002", "msg0004")

        assert.equal(run.ok, false, "an all-synthetic message must not resolve as a boundary")
    })
})

// ===========================================================================
// C-6 / C-6.1 — the two prompt passages, gated by DIFFERENT means
// ===========================================================================

const renderWith = (protectedUserMessages: boolean): string =>
    renderSystemPrompt({
        distill: true,
        compress: true,
        prune: true,
        executeManagement: true,
        contextAwareness: true,
        modeOptimize: true,
        protectedUserMessages,
    })

describe("CP-037 C-6.1 — the protected-user-messages conditional", () => {
    it("T-10: the system.md scrutiny passage renders when protection is ON", () => {
        assert.match(renderWith(true), /\*\*User-authored messages are protected\.\*\*/)
        assert.match(renderWith(true), /the work it governs is open/)
        assert.match(renderWith(true), /reachable by compress alone/)
    })

    it("T-10: the passage is ABSENT from the rendered prompt when protection is OFF", () => {
        const off = renderWith(false)
        assert.equal(off.includes("User-authored messages are protected"), false)
        // A categorical class declaration is not merely over-strong under `false`; it is pure
        // noise, so the right behavior is removing it entirely rather than hedging it.
        assert.equal(off.includes("warrants enhanced scrutiny"), false)
    })

    it("the conditional TAG never ships as literal text under either configuration", () => {
        // The failure mode a new tag introduces: an unrecognized tag is left verbatim in the
        // template and reaches the model as markup.
        for (const flag of [true, false]) {
            const rendered = renderWith(flag)
            assert.equal(rendered.includes("<protected-user-messages>"), false, `flag=${flag}`)
            assert.equal(rendered.includes("</protected-user-messages>"), false, `flag=${flag}`)
        }
    })

    it("the generalized promotion clause renders under BOTH — it is grammar, not policy", () => {
        // Clause 1 is deliberately NOT gated: it states the promotion GRAMMAR over every
        // protected class, so enumerating or gating it would go stale the moment a new
        // protected class lands.
        for (const flag of [true, false]) {
            assert.match(
                renderWith(flag),
                /promotes all protected content within that message, or the message itself if it is protected/,
                `flag=${flag}`,
            )
        }
    })

    it("the shipped system.md edit is CLAUSE-1 ONLY — no unlanded sibling clause", () => {
        // Shared span, three owners (Option C): CP-033 owns the `b3` clause and CP-040 the
        // async clause, and each lands with its own CP. A shipped edit must never introduce a
        // clause whose capability has not landed.
        const rendered = renderWith(true)
        assert.equal(rendered.includes("a block ref (`b3`) promotes that block"), false)
        assert.equal(rendered.includes("async Task callback's message ref"), false)
    })

    it("T-10: compress.md's sentence is CONDITION-SCOPED, not gated — it renders either way", () => {
        // The mechanism differs per surface and a test asserting both passages vanish under
        // `false` would encode the wrong one. `compress.md` ships inside the compress TOOL
        // DESCRIPTION, a module-level constant evaluated before config exists, so no gate can
        // reach it (SAMS :1002). Condition-scoped prose is true under both configurations.
        const spec = loadPrompt("compress-tool-spec")
        assert.match(spec, /Where a user-authored message in a range is protected, it passes through/)
        assert.match(spec, /makes it eligible, and your summary replaces it/)
        assert.equal(spec.includes("<protected-user-messages>"), false, "no tag in a tool spec")
    })

    it("compress.md states the behavior directly, not by reference to task returns", () => {
        // Decoupled deliberately: task-return protection does not own user-message protection,
        // and coupling the two would make this guidance fragile to a change in the other.
        const spec = loadPrompt("compress-tool-spec")
        assert.equal(spec.includes("the same way a task return does"), false)
    })
})

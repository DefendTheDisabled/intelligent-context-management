import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { clearStagedOps, stageOperation } from "../lib/state/staged-queue.js"

// ================================================================
// CP-ICM-capacity-list-refresh: capacity-scoped append-only manageable-list growth,
// cache-safe delta/re-arm surfacing (Path A opportunistic + Path B rate-limited),
// and a display-only cap (eligibility map never capped). optimize/reset phases keep
// the once-at-entry freeze (no growth, no delta, no cap).
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}
const RAW = "a_cap"
const pad = (i: number) => String(i).padStart(5, "0")
const cidOf = (i: number) => `toolu_n${pad(i)}` // extractFragment("toolu_nNNNNN") => "nNNNNN"
const refOf = (i: number) => `msg0001-n${pad(i)}`

function makeConfig(over: any = {}): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "cyclic",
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
            positionHints: false, // keep line assertions simple (no pos suffix)
            capacityListRefresh: true,
            manageableListCap: 40,
            maxRearms: 2,
            ...over,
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
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/**
 * `agent` and `model` are FIXTURE FAITHFULNESS, not decoration (CP-040 DR-1). ICM's turn
 * selector now asks `isIcmTurnBoundaryMessage`, and all TEN sites that persist a `SessionV1.User`
 * carry both fields (verified at `d8c23abcb`; corrected from five at CP-040 DD-7 Revision 14,
 * where "constructions" was the misleading word — two of the ten mint no literal `role`). A user fixture without
 * them is a message production never emits, and it would make this suite assert against a state
 * ICM never sees.
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            ...PROMPT_FIELDS,
        },
        parts: [{ type: "text", text: "u", id: id + "_p", messageID: id, sessionID: "ses_test" }],
    }
}

function makeAssistantMessage(id: string, parts: any[] = []): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts,
    }
}

// Assistant message holding `read` tool parts for the given indices (+ a user message).
function messagesFor(indices: number[]): any[] {
    const parts = indices.map((i) => ({
        type: "tool",
        callID: cidOf(i),
        tool: "read",
        state: { status: "completed", output: "x" },
    }))
    return [makeUserMessage("u_cap"), makeAssistantMessage(RAW, parts)]
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// Capacity-phase state at a given utilization (default 92% — above managementPhase 90).
// managementPhaseShown=true by default so the threshold notice does not fire (isolates capacity).
function setup(opts: {
    tokens?: number
    phaseReason?: any
    listInjected?: boolean
    toolIndices: number[]
    mapEntries?: number[]
    surfaced?: number[]
    tokenById?: Record<number, number>
}): { state: any; messages: any[] } {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const tokens = opts.tokens ?? 920_000
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / 1_000_000) * 100)
    state.resolvedMode = "cyclic"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = opts.phaseReason ?? "capacity-threshold"
    state.managementListInitialized = opts.listInjected ?? true
    state.manageableIdMapFrozen = opts.listInjected ?? true
    state.messageRefs.byRawId.set(RAW, "msg0001")
    state.messageRefs.byRef.set("msg0001", RAW)
    for (const i of opts.toolIndices) {
        state.toolParameters.set(cidOf(i), {
            tool: "read",
            parameters: { filePath: "/f/" + i },
            step: 0,
            tokenCount: opts.tokenById?.[i] ?? 100,
        })
        state.toolIdList.push(cidOf(i))
    }
    for (const i of opts.mapEntries ?? []) state.manageableIdMap.set(refOf(i), cidOf(i))
    for (const i of opts.surfaced ?? []) state.manageableListSurfacedRefs.add(refOf(i))
    return { state, messages: messagesFor(opts.toolIndices) }
}

const DELTA = /become manageable since this phase began/
const REARM = /Context remains above the capacity threshold/
const QUEUE_STATUS = /Queued: \d+ operations \(~\d+K? planned\) — execute-management applies; icm-cmd queue-clear \[tool\] revises\./
const QUEUE_REARM = /Your queue holds \d+ operations \(~\d+K? planned\) — would executing recover enough capacity for the work to proceed\? Execute to realize them/
const STATUS = /\[context:/
const TASK_FOLD_LINE =
    "Task returns are not compress anchors in this configuration — a range containing one can fold its whole message into your summary; to keep it, name it in `preserve` (a callback by its message ref, `msgNNNN`)."

function stagePrune(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "prune",
        callIDs: [cidOf(i)],
        plannedDelta,
        origins: new Map(),
    })
}

function stageDistill(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "extract-distill",
        callID: cidOf(i),
        replacementText: "distilled text",
        originalTokens: plannedDelta + 10,
        replacementTokens: 10,
        plannedDelta,
        origins: new Map(),
    })
}

function stageCompressMember(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "compress",
        anchorMessageId: RAW,
        expandedSummary: "summary",
        consumedBlockIds: [],
        manageableToolIds: [cidOf(i)],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        manageableMessageIds: [RAW],
        preserveCallIds: [],
        guardCurrentTurn: true,
        newSummaryTokens: 10,
        liveRemoved: plannedDelta + 10,
        plannedDelta,
        origins: new Map(),
    })
}

// (a) append-only growth: a cooled post-entry tool not yet in the map is appended.
describe("(a) capacity phase grows the map append-only", () => {
    it("appends a new eligible item mid-phase", () => {
        const { state, messages } = setup({ toolIndices: [1] })
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "precondition: not yet mapped")
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), true, "new item appended to map")
    })
})

// Overflow-withheld outputs are bodyless and body-rejected, so the list must not present them.
// Both branches of the shared gate are exercised — the once-at-entry build and the capacity
// append — each with an unwithheld sibling as the positive control through the same call.
describe("overflow-withheld outputs are excluded from the manageable list", () => {
    it("ENTRY BUILD: a withheld output is not mapped or listed; its unwithheld sibling is", () => {
        const { state, messages } = setup({ toolIndices: [1, 2], listInjected: false })
        state.overflowWithheldCallIds.add(cidOf(1))
        state.overflowWithheldOutputs.set(cidOf(1), { tool: "read", tier: "rerun-safe", estimatedTokens: 100 })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "withheld output is not addressable")
        assert.equal(state.manageableIdMap.has(refOf(2)), true, "POSITIVE CONTROL: the sibling is mapped by the same build")
        const t = injectedText(messages)
        assert.doesNotMatch(t, new RegExp(refOf(1)), "and it is not presented to the agent")
        assert.match(t, new RegExp(refOf(2)), "while the sibling is")
    })

    it("CAPACITY APPEND: a withheld output is not appended; its unwithheld sibling is", () => {
        const { state, messages } = setup({ toolIndices: [1, 2] })
        state.overflowWithheldCallIds.add(cidOf(1))
        state.overflowWithheldOutputs.set(cidOf(1), { tool: "read", tier: "rerun-safe", estimatedTokens: 100 })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "withheld output is not appended")
        assert.equal(state.manageableIdMap.has(refOf(2)), true, "POSITIVE CONTROL: the sibling is appended by the same pass")
    })
})

// (b)+(c) existing refs are byte-stable; appended ref is a valid prune/distill target.
describe("(b/c) existing refs stable + appended ref is a valid target", () => {
    it("keeps existing refs and maps the new ref to its callID", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
            surfaced: [1],
        })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.get(refOf(1)), cidOf(1), "existing ref unchanged")
        assert.equal(state.manageableIdMap.get(refOf(2)), cidOf(2), "appended ref resolves (valid target)")
    })
})

// (d) delta fires only when there is unsurfaced content.
describe("(d) delta only when there is new content", () => {
    it("no new content → no delta", () => {
        const { state, messages } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.doesNotMatch(injectedText(messages), DELTA, "no delta when nothing is new")
    })
    it("new content on a status step (Path A) → delta", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
            surfaced: [1],
        })
        state.isNewTurnThisStep = true // Path A: status already injecting
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        const t = injectedText(messages)
        assert.match(t, DELTA, "delta fires opportunistically")
        assert.match(t, new RegExp(refOf(2)), "delta lists the new ref")
    })
})

// (e) CRITICAL: optimize + reset phases GROW the map — CP-ctx-047 §7 item 10's intentional
// admission change — while still emitting NO delta. Both halves are the point: growth widened,
// the capacity SURFACE did not. A mutation reinstating capacity-only growth kills the first two
// assertions; one that widened the delta surface alongside growth would kill the third.
describe("(e) optimize/reset phases grow the map, emit no delta", () => {
    for (const phaseReason of ["optimization-checkpoint", "in-session-reset"]) {
        it(`${phaseReason}: map grows and no delta is emitted`, () => {
            const { state, messages } = setup({
                phaseReason,
                toolIndices: [1, 2],
                mapEntries: [1],
            })
            state.isNewTurnThisStep = true // force a status step; capacity SURFACING must still not fire
            const before = state.manageableIdMap.size
            insertManagementContext(state, makeConfig(), noopLogger, messages)
            assert.equal(
                state.manageableIdMap.size,
                before + 1,
                "growth reaches every management phase (§7 item 10 admission change)",
            )
            assert.equal(
                state.manageableIdMap.has(refOf(2)),
                true,
                "the newly-eligible output entered the map",
            )
            assert.doesNotMatch(injectedText(messages), DELTA, "no delta in non-capacity phase")
        })
    }
})

// (f) CRITICAL: a plain capacity step (no new content, no event) injects nothing.
describe("(f) plain capacity step is silent", () => {
    it("no event, nothing new, counter below interval → no synthetic part", () => {
        const { state, messages } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        const seen: string[] = []
        const logger: any = { info() {}, debug(m: string) { seen.push(m) }, warn() {}, error() {} }
        insertManagementContext(state, makeConfig(), logger, messages)
        // DISPOSITION (CP-ctx-047 §3.4). This asserted NO status on a plain capacity step.
        // The figure now rides the U1 carrier on EVERY management step, and a capacity-threshold
        // phase is a management phase.
        //
        // WHAT IT GUARDED: per-step volatile injection - the M1 cache-collapse floor. WHY
        // SUPERSEDED: the request-only tail is ephemeral and excluded from breakpoint selection,
        // so it is bounded to its own tokens with no prefix cascade (CP-047 §8.5 owns the
        // grounding §6.2/§6.4/§6.6 correction). WHAT GUARDS IT NOW: the measured 3,000-token
        // allowance in `tests/cp047-carrier-allowance.test.ts` - a measured per-request bound in
        // place of a categorical prohibition. LIMIT: per request, not cumulative across a phase.
        //
        // The event-gating property itself is NOT superseded and is preserved by observing the
        // path: `buildContextStatus` logs only when the event gate opened, and §3.4 otherwise
        // makes the two paths indistinguishable in the output.
        assert.equal(
            seen.includes("Context status injected"),
            false,
            "the event-gated path stayed silent on a plain capacity step",
        )
        assert.doesNotMatch(injectedText(messages), DELTA, "no delta")
        assert.equal(messages[1].parts.length, 1, "no synthetic part appended to the assistant message")
    })
})

// (g) CRITICAL: Path B fires at most once per surfaceInterval (the cache-regression floor).
describe("(g) Path B is rate-limited to <=1 per surfaceInterval", () => {
    it("fires when counter reaches interval, then is silent until it refills", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
            surfaced: [1],
        })
        state.capacitySurfaceCounter = 6 // == max(stepProtection 4, sunsetSteps 6)
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.match(injectedText(messages), DELTA, "Path B surfaces the new item at the interval")
        assert.match(injectedText(messages), STATUS, "Path-B-only emission co-injects the status line (Opus F3)")
        assert.equal(state.capacitySurfaceCounter, 0, "counter reset on emit")

        // Next step: another new item, but counter has not refilled and no status event.
        state.toolParameters.set(cidOf(3), {
            tool: "read",
            parameters: { filePath: "/f/3" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push(cidOf(3))
        const m2 = messagesFor([1, 2, 3])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        assert.doesNotMatch(injectedText(m2), DELTA, "rate-limited: no delta before the interval refills")
    })
})

// (h) content-less re-arm is bounded by maxRearms.
describe("(h) content-less re-arm bounded by maxRearms", () => {
    it("re-arms maxRearms times then stops", () => {
        const { state } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        const cfg = makeConfig({ maxRearms: 2 })
        for (let k = 1; k <= 2; k++) {
            state.capacitySurfaceCounter = 6
            const m = messagesFor([1])
            insertManagementContext(state, cfg, noopLogger, m)
            assert.match(injectedText(m), REARM, `re-arm #${k} fires`)
            assert.equal(state.capacityRearmCount, k, `rearm count = ${k}`)
        }
        state.capacitySurfaceCounter = 6
        const m3 = messagesFor([1])
        insertManagementContext(state, cfg, noopLogger, m3)
        assert.doesNotMatch(injectedText(m3), REARM, "no re-arm past maxRearms")
    })
})

// Step 6: queued operations reshape the durable list and capacity re-arm surfaces.
describe("batch queue injection surfaces", () => {
    it("queue-status line renders while non-empty, is byte-stable between mutations, and disappears when cleared", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.doesNotMatch(injectedText(messages), QUEUE_STATUS, "no queue line before staging")

        state.managementPhaseEntryThisStep = false
        stagePrune(state, 1, 1000)
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const first = injectedText(m2).match(QUEUE_STATUS)?.[0]
        assert.ok(first, "queue status renders")
        assert.doesNotMatch(injectedText(m2), new RegExp(refOf(1)), "staged prune target drops")
        assert.match(injectedText(m2), new RegExp(refOf(2)), "unstaged item remains")

        const m3 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m3)
        const second = injectedText(m3).match(QUEUE_STATUS)?.[0]
        assert.equal(second, first, "line is byte-stable while the queue is unchanged")

        clearStagedOps(state)
        const m4 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m4)
        assert.doesNotMatch(injectedText(m4), QUEUE_STATUS, "queue line disappears after clear")
    })

    it("all-queued starvation variant replaces the standard E.5 notice", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        state.managementPhaseEntryThisStep = false

        stagePrune(state, 1, 1000)
        stageDistill(state, 2, 1000)
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const t = injectedText(m2)

        // DISPOSITION (CP-ctx-047 §3.5/C). The old companion stated the counts inline AND carried
        // a promotion hint. Both are gone, for different reasons. The counts live in the
        // queue-status line alone - §3.5 forbids the footer repeating what that line carries, and
        // the order was forced, since the premise only became true once §3.7/E re-homed it out of
        // the list body. The promotion affordance is single-homed in the standing prompt (U-8:
        // runtime feedback supplies facts the agent lacks, never directives it already carries).
        //
        // The replacement claim is also SCOPED where the old one was not: it names the population
        // (tool outputs and Task callback regions) and the relation (the enabled body operations),
        // so it can no longer be read as a claim about management eligibility in general.
        assert.match(
            t,
            /All tool outputs and Task callback regions currently eligible for extract-distill or prune are queued\./,
            "§3.5: the all-queued claim, scoped to its population and relation",
        )
        assert.doesNotMatch(t, /No tool outputs or Task callback regions currently eligible/)
        assert.doesNotMatch(
            t,
            /queued \(\d+ operations, ~\d+K? planned\)/,
            "§3.5: the footer no longer repeats what the queue line states",
        )
        // DISPOSITION (CP-ctx-047 §3.7/E). This asserted that the empty-list companion REPLACES
        // the normal queue line. That substitution existed only because the queue line lived
        // INSIDE the list body: an empty body meant no queue line, so the companion had to carry
        // the counts itself. Re-homing the line to the management carrier dissolves the coupling
        // - it is now gated on the queue, which is the condition it actually reports, rather than
        // on whether anything else happened to render.
        //
        // WHAT IT GUARDED, AND WHAT GUARDS IT NOW: that an agent never sees the counts stated
        // twice. That property is NOT yet fully restored - §3.5's replacement footer drops the
        // counts precisely because the queue line carries them, and that footer is part C, which
        // is not landed. Until it is, the all-queued companion and the queue line BOTH report the
        // operation count on this one path. Recorded here rather than smoothed over, so the
        // duplication is visible as a known transitional state with a named owner (§3.5/C) rather
        // than discovered later as a defect.
        assert.match(t, QUEUE_STATUS, "§3.7/E: the queue line renders from the carrier, independent of the list body")
    })

    it("staged primary targets are excluded from capacity unsurfaced accounting", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        state.managementPhaseEntryThisStep = false

        state.toolParameters.set(cidOf(2), {
            tool: "read",
            parameters: { filePath: "/f/2" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push(cidOf(2))
        stageDistill(state, 2, 1000)
        state.capacitySurfaceCounter = 6

        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const t = injectedText(m2)

        assert.doesNotMatch(t, DELTA, "staged distill target does not create a capacity delta")
        assert.doesNotMatch(t, new RegExp(refOf(2)), "staged distill target is not rendered")
        assert.match(t, QUEUE_REARM, "queue-aware re-arm still surfaces the pending queue")
    })

    it("staged compress range members remain independently renderable before execution", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        state.managementPhaseEntryThisStep = false

        stageCompressMember(state, 1, 1000)
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const t = injectedText(m2)

        assert.match(t, new RegExp(refOf(1)), "compress range member remains renderable")
        assert.match(t, QUEUE_STATUS, "compress staging still contributes to queue status")
    })

    it("queue-aware capacity re-arm bypasses maxRearms but remains surface-interval limited", () => {
        const { state } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        const cfg = makeConfig({ maxRearms: 1 })
        state.capacityRearmCount = 99
        stageCompressMember(state, 1, 1000)

        state.capacitySurfaceCounter = 6
        const m1 = messagesFor([1])
        insertManagementContext(state, cfg, noopLogger, m1)
        assert.match(injectedText(m1), QUEUE_REARM, "queue-aware re-arm fires past maxRearms")
        assert.equal(state.capacityRearmCount, 99, "queue-aware re-arm does not consume generic count")
        assert.equal(state.capacitySurfaceCounter, 0, "surface interval resets after queue-aware re-arm")

        const m2 = messagesFor([1])
        insertManagementContext(state, cfg, noopLogger, m2)
        assert.doesNotMatch(injectedText(m2), QUEUE_REARM, "still rate-limited before interval refills")

        state.capacitySurfaceCounter = 6
        const m3 = messagesFor([1])
        insertManagementContext(state, cfg, noopLogger, m3)
        assert.match(injectedText(m3), QUEUE_REARM, "fires again once the interval refills")
    })

    it("management entry directive carries queue execution language", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true

        insertManagementContext(state, makeConfig(), noopLogger, messages)
        const t = injectedText(messages)

        assert.match(t, /Your operations stage into a queue — decisions now, transformation at execution\./)
        assert.match(t, /your plan is complete: review what you have queued, then execute\./)
    })

    it("C=0 ordinary entry discloses the exact Task-fold line before the first action verbs", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig()
        config.tools.compress.protectedTools = []

        insertManagementContext(state, config, noopLogger, messages)
        const text = injectedText(messages)

        assert.ok(text.includes(`the list cannot show. ${TASK_FOLD_LINE} You are mapping`))
        assert.equal((text.match(new RegExp(TASK_FOLD_LINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 1)
    })

    it("C=1 ordinary entry omits Task-fold disclosure and E=false omits its promote clause", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig({ promotion: { enabled: false } })

        insertManagementContext(state, config, noopLogger, messages)
        const text = injectedText(messages)

        assert.equal(text.includes(TASK_FOLD_LINE), false)
        assert.equal(
            text.includes(
                ", promoting anything protected you *determined* needs to be refined; choose by reach",
            ),
            false,
        )
        assert.ok(text.includes("against what is eligible; choose by reach"))
    })

    it("E=false removes promote from the all-queued starvation hint", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig({ promotion: { enabled: false } })
        insertManagementContext(state, config, noopLogger, messages)
        state.managementPhaseEntryThisStep = false
        stagePrune(state, 1, 1000)
        stageDistill(state, 2, 1000)

        const next = messagesFor([1, 2])
        insertManagementContext(state, config, noopLogger, next)
        const text = injectedText(next)

        // DISPOSITION (CP-ctx-047 §3.5/C). This asserted that `promotion.enabled: false` REMOVES
        // the promote clause from the starvation hint - i.e. that the footer varied with the
        // config. Under §3.5 the footer carries no promotion affordance in EITHER configuration,
        // because U-8 single-homes it: runtime feedback supplies facts the agent lacks, never
        // directives its standing instructions already carry, and `system.md` teaches promote
        // under its own `promotion-enabled` conditional.
        //
        // The property is not lost, it is inverted into something stronger. The old test could
        // only show the clause absent when disabled; this shows the footer is promotion-AGNOSTIC,
        // which is what single-homing actually requires. The enabled-configuration sibling above
        // asserts the same string from a config where promotion is on.
        assert.match(
            text,
            /All tool outputs and Task callback regions currently eligible for extract-distill or prune are queued\./,
            "§3.5: the same scoped claim, whatever the promotion setting",
        )
        assert.equal(text.includes("icm-cmd promote"), false, "U-8: no promotion directive in runtime feedback")
        assert.equal(text.includes("compress handles message ranges"), false, "U-8: no alternative-tool directive either")
    })

    it("E=false removes promote from both capacity re-arm variants", () => {
        const config = makeConfig({ promotion: { enabled: false } })

        const noQueue = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        noQueue.state.capacitySurfaceCounter = 6
        insertManagementContext(noQueue.state, config, noopLogger, noQueue.messages)
        const noQueueText = injectedText(noQueue.messages)
        assert.ok(
            noQueueText.includes(
                "Recoverable capacity may sit in the manageable outputs (extract-distill / prune) or in message ranges (compress)",
            ),
        )
        assert.equal(noQueueText.includes("`icm-cmd promote <ref>` reaches protected outputs"), false)

        const queued = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        stageCompressMember(queued.state, 1, 1000)
        queued.state.capacitySurfaceCounter = 6
        insertManagementContext(queued.state, config, noopLogger, queued.messages)
        const queuedText = injectedText(queued.messages)
        assert.ok(
            queuedText.includes(
                "extend the plan if recoverable capacity sits beyond it (compress for message ranges); or `icm-cmd queue-clear` releases it",
            ),
        )
        assert.equal(queuedText.includes("`icm-cmd promote <ref>` for protected outputs"), false)
    })
})

// (i) CRITICAL: display cap truncates the DISPLAY while the eligibility map stays complete.
describe("(i) display cap is display-only; map stays complete", () => {
    it("entry list shows cap items + '+N more', map has all (capped item still targetable)", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2, 3, 4, 5],
            tokenById: { 1: 500, 2: 400, 3: 300, 4: 200, 5: 100 },
        })
        state.managementPhaseEntryThisStep = true // entry step → status + list inject
        const cfg = makeConfig({ manageableListCap: 3 })
        insertManagementContext(state, cfg, noopLogger, messages)
        const t = injectedText(messages)
        assert.match(t, /<manageable-outputs>/, "entry list injected")
        assert.equal(state.manageableIdMap.size, 5, "map is complete (all 5 eligible items)")
        // largest-token items shown (n1/n2/n3); n4/n5 capped out
        assert.match(t, new RegExp(refOf(1)), "largest item shown")
        assert.match(t, new RegExp(refOf(3)), "3rd-largest shown")
        assert.doesNotMatch(t, new RegExp(refOf(5)), "smallest item not displayed")
        assert.match(t, /\+2 more eligible — eligibility map remains complete/, "truncation signal")
        // capped-out item remains a valid prune/distill target via the map
        assert.equal(state.manageableIdMap.get(refOf(5)), cidOf(5), "capped-out item still in map")
    })
})

// (k) CRITICAL: surfaced = DISPLAYED → capped-out overflow surfaces in a later window.
describe("(k) capped-out overflow surfaces later (surfaced = displayed)", () => {
    it("entry displays top-N (seeds surfaced); a later Path B window surfaces the overflow", () => {
        // Entry: 5 items, cap 3 → display n1/n2/n3, seed surfaced; n4/n5 stay unsurfaced.
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2, 3, 4, 5],
            tokenById: { 1: 500, 2: 400, 3: 300, 4: 200, 5: 100 },
        })
        state.managementPhaseEntryThisStep = true
        const cfg = makeConfig({ manageableListCap: 3 })
        insertManagementContext(state, cfg, noopLogger, messages)
        assert.equal(state.manageableListSurfacedRefs.has(refOf(1)), true, "displayed item surfaced")
        assert.equal(state.manageableListSurfacedRefs.has(refOf(5)), false, "overflow NOT surfaced")

        // Later window: Path B surfaces the overflow (n4/n5) as the agent works.
        state.managementPhaseEntryThisStep = false
        state.capacitySurfaceCounter = 6
        const m2 = messagesFor([1, 2, 3, 4, 5])
        insertManagementContext(state, cfg, noopLogger, m2)
        const t = injectedText(m2)
        assert.match(t, DELTA, "overflow surfaces via delta")
        assert.match(t, new RegExp(refOf(4)), "n4 surfaces")
        assert.match(t, new RegExp(refOf(5)), "n5 surfaces")
        assert.equal(state.manageableListSurfacedRefs.has(refOf(5)), true, "overflow now surfaced")
    })
})

// (l) CRITICAL: capacityListRefresh:false reverts the capacity SURFACE — uncapped list AND no
// delta (MF-C: the cap must NOT apply when disabled, else capped-but-stranded). Since CP-ctx-047
// §7 item 10 it no longer reverts map GROWTH, which is phase-wide and not key-gated.
describe("(l) capacityListRefresh:false reverts to freeze", () => {
    it("disabled at entry → entry list UNCAPPED (no cap, no pagination)", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2, 3, 4, 5],
            tokenById: { 1: 500, 2: 400, 3: 300, 4: 200, 5: 100 },
        })
        state.managementPhaseEntryThisStep = true
        const cfg = makeConfig({ capacityListRefresh: false, manageableListCap: 3 })
        insertManagementContext(state, cfg, noopLogger, messages)
        const t = injectedText(messages)
        for (const i of [1, 2, 3, 4, 5]) {
            assert.match(t, new RegExp(refOf(i)), `item ${i} shown (uncapped)`)
        }
        assert.doesNotMatch(t, /more eligible/, "no cap truncation when disabled")
    })
    it("disabled post-entry → growth still runs, no delta", () => {
        const { state, messages } = setup({ toolIndices: [1, 2], mapEntries: [1], surfaced: [1] })
        state.isNewTurnThisStep = true
        const before = state.manageableIdMap.size
        insertManagementContext(state, makeConfig({ capacityListRefresh: false }), noopLogger, messages)
        // CP-ctx-047 §7 item 10: the key governs the capacity DELTA SURFACE, not map growth. A
        // capacity-named key must not decide whether a phase can address its own outputs.
        assert.equal(state.manageableIdMap.size, before + 1, "growth is phase-wide, not key-gated")
        assert.doesNotMatch(injectedText(messages), DELTA, "disabled → no delta")
    })
})

// exitManagementPhase clears the new phase-local fields (16-op cleanup; MF9).
describe("exitManagementPhase clears capacity-refresh fields", () => {
    it("surfaced refs / counter / rearm count reset on phase exit", () => {
        const state = createSessionState()
        state.manageableListSurfacedRefs.add("msg0001-n00001")
        state.capacitySurfaceCounter = 5
        state.capacityRearmCount = 2
        exitManagementPhase(state)
        assert.equal(state.manageableListSurfacedRefs.size, 0, "surfaced refs cleared")
        assert.equal(state.capacitySurfaceCounter, 0, "counter cleared")
        assert.equal(state.capacityRearmCount, 0, "rearm count cleared")
    })
})

// ================================================================
// AUDIT FIXES (post-03f0366): MF-A drift, MF-B recency-priority, F4 freeze
// equivalence, cap boundaries.
// ================================================================

// (MF-A) CRITICAL: a ref in map + unsurfaced + toolIdList but EVICTED from toolParameters
// (FIFO >1000) must NOT produce a phantom hasNew — that self-sustained per-step status
// injection (counter never reset because the delta rendered empty).
describe("(MF-A) FIFO-evicted ref does not phantom-fire", () => {
    it("evicted ref → no hasNew, no self-sustaining status injection", () => {
        const { state } = setup({ toolIndices: [] }) // empty toolParameters
        state.manageableIdMap.set(refOf(9), cidOf(9)) // in map + toolIdList...
        state.toolIdList.push(cidOf(9))
        // ...but NO toolParameters entry (evicted)
        state.capacitySurfaceCounter = 6 // would fire IF hasNew were true
        state.capacityRearmCount = 2 // == maxRearms → re-arm off, isolates the phantom
        const messages = messagesFor([9]) // tool part exists; toolParameters does not
        const seen: string[] = []
        const logger: any = { info() {}, debug(m: string) { seen.push(m) }, warn() {}, error() {} }
        insertManagementContext(state, makeConfig(), logger, messages)
        const t = injectedText(messages)
        assert.doesNotMatch(t, DELTA, "no phantom delta for an evicted ref")
        // DISPOSITION (CP-ctx-047 §3.4). The M1 property here is SELF-SUSTAINING injection - a
        // phantom `hasNew` driving status, which drives the next step's status, and so on. That
        // property is NOT superseded, and the carrier does not reintroduce it: `carrierFigure` is
        // unconditional during management and reads no flag, so it cannot sustain itself. What
        // broke was only the OBSERVATION - §3.4 routes the carrier's figure into U1 too, so the
        // absence of `[context:` no longer distinguishes "no loop" from "no figure at all".
        // Observing the event path restores the discrimination exactly.
        assert.equal(
            seen.includes("Context status injected"),
            false,
            "M1 preserved: an evicted ref raises no phantom trigger, so the event path stays silent",
        )
    })
})

// (MF-B) CRITICAL: in a flood mixing OLD entry-overflow (earlier message, large tokens) and NEW
// post-entry items (later message, small tokens) beyond the cap, the NEW items must win slots.
describe("(MF-B) new post-entry content wins cap slots over older overflow", () => {
    it("delta shows newer-message items even when older items are larger", () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 920_000
        state.contextAwareness.lastUsagePct = 92
        state.resolvedMode = "cyclic"
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true
        state.phaseReason = "capacity-threshold"
        state.managementListInitialized = true
        state.manageableIdMapFrozen = true
        state.capacitySurfaceCounter = 6
        // a_old → msg0001 (index 1), a_new → msg0002 (index 2)
        state.messageRefs.byRawId.set("a_old", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a_old")
        state.messageRefs.byRawId.set("a_new", "msg0002")
        state.messageRefs.byRef.set("msg0002", "a_new")
        const reg = (cid: string, tok: number) =>
            state.toolParameters.set(cid, {
                tool: "read",
                parameters: { filePath: "/f/" + cid },
                step: 0,
                tokenCount: tok,
            })
        const old = [
            ["toolu_old001", 900],
            ["toolu_old002", 800],
            ["toolu_old003", 700],
        ] as const
        for (const [cid, tok] of old) {
            reg(cid, tok)
            state.toolIdList.push(cid)
            state.manageableIdMap.set("msg0001-" + cid.slice(6), cid)
        }
        const fresh = [
            ["toolu_new001", 100],
            ["toolu_new002", 50],
        ] as const
        for (const [cid, tok] of fresh) {
            reg(cid, tok)
            state.toolIdList.push(cid)
            state.manageableIdMap.set("msg0002-" + cid.slice(6), cid)
        }
        const tp = (cid: string) => ({
            type: "tool",
            callID: cid,
            tool: "read",
            state: { status: "completed", output: "x" },
        })
        const messages = [
            makeUserMessage("u_cap"),
            makeAssistantMessage("a_old", old.map(([cid]) => tp(cid))),
            makeAssistantMessage("a_new", fresh.map(([cid]) => tp(cid))),
        ]
        insertManagementContext(state, makeConfig({ manageableListCap: 2 }), noopLogger, messages)
        const t = injectedText(messages)
        assert.match(t, DELTA, "delta fired")
        assert.match(t, /msg0002-new001/, "newer item shown (not starved by larger older overflow)")
        assert.match(t, /msg0002-new002/, "second newer item shown")
        assert.doesNotMatch(t, /msg0001-old001/, "older large overflow deferred (token-desc would have shown it)")
        assert.match(t, /\+3 more eligible/, "older overflow paginated")
    })
})

// (F4) optimize/reset entry list is uncapped (freeze equivalence — the cap is capacity-scoped).
describe("(F4) optimize/reset entry list uncapped (freeze equivalence)", () => {
    for (const phaseReason of ["optimization-checkpoint", "in-session-reset"]) {
        it(`${phaseReason}: a >cap entry list shows all items, no cap signal`, () => {
            const { state, messages } = setup({
                phaseReason,
                listInjected: false,
                toolIndices: [1, 2, 3, 4, 5],
                tokenById: { 1: 500, 2: 400, 3: 300, 4: 200, 5: 100 },
            })
            state.managementPhaseEntryThisStep = true
            insertManagementContext(state, makeConfig({ manageableListCap: 3 }), noopLogger, messages)
            const t = injectedText(messages)
            for (const i of [1, 2, 3, 4, 5]) {
                assert.match(t, new RegExp(refOf(i)), `item ${i} shown (uncapped freeze)`)
            }
            assert.doesNotMatch(t, /more eligible/, "no cap applied in non-capacity phase")
        })
    }
})

// Cap boundary: cap-1 / cap / cap+1 at a capacity entry.
describe("(cap boundary) cap-1 / cap / cap+1", () => {
    function entryText(n: number, cap: number): string {
        const idx = Array.from({ length: n }, (_, i) => i + 1)
        const tokenById: Record<number, number> = {}
        for (const i of idx) tokenById[i] = 1000 - i
        const { state, messages } = setup({ listInjected: false, toolIndices: idx, tokenById })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig({ manageableListCap: cap }), noopLogger, messages)
        return injectedText(messages)
    }
    it("cap-1 (2 items, cap 3) → all shown, no truncation", () => {
        const t = entryText(2, 3)
        assert.doesNotMatch(t, /more eligible/)
        assert.match(t, new RegExp(refOf(2)))
    })
    it("cap (3 items, cap 3) → all shown, no truncation", () => {
        const t = entryText(3, 3)
        assert.doesNotMatch(t, /more eligible/)
        assert.match(t, new RegExp(refOf(3)))
    })
    it("cap+1 (4 items, cap 3) → 3 shown + '+1 more'", () => {
        const t = entryText(4, 3)
        assert.match(t, /\+1 more eligible/)
    })
})

// ================================================================
// B4b (CP-ICM-injection-redesign): capacity delta = <manageable-outputs> growth
// framing; capacity re-arm = plain informational annotation. Neither is a
// <system-reminder> directive.
// ================================================================
describe("B4b: capacity delta/re-arm framing (not directives)", () => {
    it("capacity delta rides <manageable-outputs> growth framing, not a directive", () => {
        const { state, messages } = setup({ toolIndices: [1, 2], mapEntries: [1], surfaced: [1] })
        state.capacitySurfaceCounter = 6
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        const injected = injectedText(messages)
        assert.match(injected, DELTA, "delta content present")
        assert.match(injected, /<manageable-outputs>/, "delta uses <manageable-outputs> growth framing")
        assert.doesNotMatch(injected, /<system-reminder>/, "delta is NOT a directive")
    })

    it("capacity re-arm is a plain informational annotation, not a directive", () => {
        const { state } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        state.capacitySurfaceCounter = 6
        const m = messagesFor([1])
        insertManagementContext(state, makeConfig({ maxRearms: 2 }), noopLogger, m)
        const injected = injectedText(m)
        assert.match(injected, REARM, "re-arm content present")
        assert.doesNotMatch(injected, /<system-reminder>/, "re-arm is NOT a directive")
        assert.doesNotMatch(injected, /ICM ·/, "re-arm has no ICM · prefix")
        // CP-capacity-viability (Change 10): the no-queue re-arm names the full option space —
        // message ranges reachable only by compress — not just the output-level list.
        assert.match(
            injected,
            /message ranges \(compress\)/,
            "no-queue re-arm names the compress boundary (reach)",
        )
    })
})

// ================================================================
// B6 × capacity-list-refresh compose: the entry-frozen durable base (B6)
// coexists with landed growth deltas — cooled refs surface via the delta path,
// NOT the durable base. Base persists; delta still fires (NOT superseded).
// ================================================================
describe("B6 compose: durable base + landed growth delta", () => {
    it("entry base persists durably while a cooled ref surfaces via the delta", () => {
        // Entry: item 1 only → captured into the durable base (entryListLines).
        const { state, messages } = setup({
            toolIndices: [1],
            mapEntries: [1],
            surfaced: [],
            listInjected: false,
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.match(injectedText(messages), new RegExp(refOf(1)), "entry base item present")
        assert.ok(state.managementListInitialized, "initialized after entry capture")

        // Next step: item 2 cools into eligibility. The durable base (item 1) persists in U1; the
        // landed delta surfaces item 2 in U2 — compose intact (base NOT superseded by growth).
        state.toolParameters.set(cidOf(2), {
            tool: "read",
            parameters: { filePath: "/f/2" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push(cidOf(2))
        state.capacitySurfaceCounter = 6
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const t2 = injectedText(m2)
        assert.match(t2, new RegExp(refOf(1)), "durable base item 1 still present (B6)")
        assert.match(t2, DELTA, "growth delta still fires for the cooled item (compose intact)")
    })
})

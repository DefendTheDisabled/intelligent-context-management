import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"

// ================================================================
// CP-ICM-capacity-list-refresh: capacity-scoped append-only manageable-list growth,
// cache-safe delta/re-arm surfacing (Path A opportunistic + Path B rate-limited),
// and a display-only cap (eligibility map never capped). optimize/reset phases keep
// the once-at-entry freeze (no growth, no delta, no cap).
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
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

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: "ses_test", role: "user", time: { created: Date.now() } },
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
    state.managementListInjected = opts.listInjected ?? true
    state.manageableIdMapFrozen = opts.listInjected ?? true
    // Post-entry steps have the capacity nudge already primed (§E.6 co-injects it once at entry);
    // entry-step tests (listInjected:false) leave it false so the nudge fires realistically.
    state.nudgePrimedThisPhase = opts.listInjected ?? true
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
const STATUS = /\[context:/

// (a) append-only growth: a cooled post-entry tool not yet in the map is appended.
describe("(a) capacity phase grows the map append-only", () => {
    it("appends a new eligible item mid-phase", () => {
        const { state, messages } = setup({ toolIndices: [1] })
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "precondition: not yet mapped")
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), true, "new item appended to map")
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
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.get(refOf(1)), cidOf(1), "existing ref unchanged")
        assert.equal(state.manageableIdMap.get(refOf(2)), cidOf(2), "appended ref resolves (valid target)")
    })
})

// (d) delta fires only when there is unsurfaced content.
describe("(d) delta only when there is new content", () => {
    it("no new content → no delta", () => {
        const { state, messages } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        assert.doesNotMatch(injectedText(messages), DELTA, "no delta when nothing is new")
    })
    it("new content on a status step (Path A) → delta", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
            surfaced: [1],
        })
        state.isNewTurnThisStep = true // Path A: status already injecting
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        const t = injectedText(messages)
        assert.match(t, DELTA, "delta fires opportunistically")
        assert.match(t, new RegExp(refOf(2)), "delta lists the new ref")
    })
})

// (e) CRITICAL: optimize + reset phases freeze — no growth, no delta.
describe("(e) optimize/reset phases freeze (no growth, no delta)", () => {
    for (const phaseReason of ["optimization-checkpoint", "in-session-reset"]) {
        it(`${phaseReason}: map does not grow and no delta is emitted`, () => {
            const { state, messages } = setup({
                phaseReason,
                toolIndices: [1, 2],
                mapEntries: [1],
            })
            state.isNewTurnThisStep = true // force a status step; capacity behavior must still not fire
            const before = state.manageableIdMap.size
            insertPruneToolContext(state, makeConfig(), noopLogger, messages)
            assert.equal(state.manageableIdMap.size, before, "no append growth in non-capacity phase")
            assert.doesNotMatch(injectedText(messages), DELTA, "no delta in non-capacity phase")
        })
    }
})

// (f) CRITICAL: a plain capacity step (no new content, no event) injects nothing.
describe("(f) plain capacity step is silent", () => {
    it("no event, nothing new, counter below interval → no synthetic part", () => {
        const { state, messages } = setup({ toolIndices: [1], mapEntries: [1], surfaced: [1] })
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        assert.doesNotMatch(injectedText(messages), STATUS, "no status on a plain capacity step")
        assert.doesNotMatch(injectedText(messages), DELTA, "no delta")
        assert.equal(messages[1].parts.length, 1, "no synthetic part appended (cache-clean)")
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
        insertPruneToolContext(state, makeConfig(), noopLogger, messages)
        assert.match(injectedText(messages), DELTA, "Path B surfaces the new item at the interval")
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
        insertPruneToolContext(state, makeConfig(), noopLogger, m2)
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
            insertPruneToolContext(state, cfg, noopLogger, m)
            assert.match(injectedText(m), REARM, `re-arm #${k} fires`)
            assert.equal(state.capacityRearmCount, k, `rearm count = ${k}`)
        }
        state.capacitySurfaceCounter = 6
        const m3 = messagesFor([1])
        insertPruneToolContext(state, cfg, noopLogger, m3)
        assert.doesNotMatch(injectedText(m3), REARM, "no re-arm past maxRearms")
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
        insertPruneToolContext(state, cfg, noopLogger, messages)
        const t = injectedText(messages)
        assert.match(t, /<manageable-items>/, "entry list injected")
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
        insertPruneToolContext(state, cfg, noopLogger, messages)
        assert.equal(state.manageableListSurfacedRefs.has(refOf(1)), true, "displayed item surfaced")
        assert.equal(state.manageableListSurfacedRefs.has(refOf(5)), false, "overflow NOT surfaced")

        // Later window: Path B surfaces the overflow (n4/n5) as the agent works.
        state.managementPhaseEntryThisStep = false
        state.capacitySurfaceCounter = 6
        const m2 = messagesFor([1, 2, 3, 4, 5])
        insertPruneToolContext(state, cfg, noopLogger, m2)
        const t = injectedText(m2)
        assert.match(t, DELTA, "overflow surfaces via delta")
        assert.match(t, new RegExp(refOf(4)), "n4 surfaces")
        assert.match(t, new RegExp(refOf(5)), "n5 surfaces")
        assert.equal(state.manageableListSurfacedRefs.has(refOf(5)), true, "overflow now surfaced")
    })
})

// (l) CRITICAL: capacityListRefresh:false reverts to the current freeze.
describe("(l) capacityListRefresh:false reverts to freeze", () => {
    it("no growth and no delta when disabled", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
            surfaced: [1],
        })
        state.isNewTurnThisStep = true
        const before = state.manageableIdMap.size
        insertPruneToolContext(state, makeConfig({ capacityListRefresh: false }), noopLogger, messages)
        assert.equal(state.manageableIdMap.size, before, "disabled → no append growth")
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

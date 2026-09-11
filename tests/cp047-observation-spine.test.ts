/**
 * CP-ctx-047 §4.4 — the OBSERVER CACHE's own coverage.
 *
 * WHY THIS FILE EXISTS. `lib/messages/observation-spine.ts` landed at `325cda9` with NO test
 * touching it — verified with a calibrated search (a control that fires in `tests/*.ts` in the
 * same invocation, subject absent). It landed inert AND unguarded: nothing read it, and nothing
 * pinned what it does. `enumerate` is the consumer that makes it legitimate, and a consumer built
 * on an unpinned producer inherits every one of its unexamined properties.
 *
 * THE TWO DELIBERATE NON-CLEARS ARE THE POINT OF THE LAST GROUP. The spine is cleared at three
 * lifecycle sites (`state.ts:102` init, `state.ts:257` new-session reset, `state/utils.ts:205`
 * compaction) and deliberately NOT at `exitManagementPhase` or `icm-cmd reset`. That asymmetry is
 * a decision, not an oversight: a phase transition does not recompose the transcript, so clearing
 * there would invent unavailability for a composition that is still true. Source-verified at both
 * sites — `phase-lifecycle.ts` clears `manageableIdMap`, `asyncRegionListMap`, `promotedCallIds`
 * and `stagedOps`; `commands/reset.ts:140-149` clears the same address maps and grants; neither
 * names `observationSpine`. Pinning it here means a later "restore the symmetry" fix fails a test
 * that states the reason, rather than silently costing `enumerate` its composition.
 *
 * THE NEGATIVE ASSERTIONS DO NOT STAND ALONE, and that is deliberate. "The spine is still there"
 * is trivially satisfiable by deleting the field, so the clear sites are asserted beside them as
 * positive counterparts, and every non-clear test ALSO asserts that the lifecycle call it drove
 * actually did something (a sibling that IS cleared got cleared; the reset handler returned
 * success). A lifecycle call that silently no-opped would otherwise pass the property under test
 * while proving nothing about it.
 *
 * FIXTURES DRIVE THE REAL PRODUCER. Every spine here comes from `buildObservationSpine` over a
 * real `censusComposition` walk, never a hand-written `ObservationSpine` literal — a literal
 * asserts a contract the producer never signed. The FIXTURE GUARD is load-bearing for a specific
 * reason: `censusComposition` marks a class `incomplete` when its snapshot input is OMITTED
 * (`:504-505`), and gate 1 turns any `incomplete` into an unavailable spine. A fixture that forgot
 * `activeBlocks`/`callbacks` would produce an unavailable spine, and "it survived the phase exit"
 * would then pass while observing nothing.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { handleReset } from "../lib/commands/reset.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const SES = "ses_cp047_spine"

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created: 1 } },
        parts: [{ type: "text", text: "user turn", id: id + "_p", messageID: id, sessionID: SES }],
    }
}

function makeAssistantTool(id: string, callID: string, tool = "bash", input: any = {}): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                callID,
                tool,
                id: id + "_t",
                messageID: id,
                sessionID: SES,
                state: { status: "completed", input, output: "tool output body" },
            },
        ],
    }
}

function makeAssistantText(id: string): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [{ type: "text", text: "reasoning prose", id: id + "_p", messageID: id, sessionID: SES }],
    }
}

const TOOL_CALL_ID = "toolu_spine01"

/** The ordinary presented shape: a user turn, a tool occurrence, and a prose turn. */
function presentedArray(): any[] {
    return [
        makeUserMessage("m_user"),
        makeAssistantTool("m_tool", TOOL_CALL_ID, "bash", { command: "npm test" }),
        makeAssistantText("m_text"),
    ]
}

/**
 * Build a spine the way production does: one census walk, one counter decision, one capture.
 *
 * `activeBlocks` and `callbacks` are supplied as EMPTY rather than omitted — "walked, none found"
 * (§2.6), which is what keeps `incomplete` empty and the spine available. Omitting them is the
 * fixture defect this helper exists to make unwritable.
 */
function captureSpine(state: any, presented: any[] = presentedArray()): any {
    const census = censusComposition({
        messages: presented,
        activeTable: new Map(),
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    return buildObservationSpine({
        transformGeneration: state.transformGeneration,
        presented,
        census,
        decision: decideObservationCounter(state),
    })
}

/** A session carrying a captured, AVAILABLE spine — guarded, so no test observes an empty one. */
function stateWithSpine(): any {
    const state: any = createSessionState()
    state.sessionId = SES
    state.transformGeneration++
    const spine = captureSpine(state)
    assert.equal(
        spine.kind,
        "available",
        "FIXTURE GUARD: the census must have completed and the counter resolved, or every " +
            "survival assertion below would pass against an unavailable spine and observe nothing",
    )
    assert.ok(spine.occurrences.length > 0, "FIXTURE GUARD: the walk found a real occurrence")
    state.observationSpine = spine
    return state
}

function makeConfig(): any {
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
            positionHints: true,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "skill", "question"] },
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

const cmdCtx = (state: any, config: any, messages: any[] = []): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: SES,
    messages,
})

// ============================================================================
// A. The producer works — the positive counterparts every negative below rests on.
// ============================================================================

describe("CP-ctx-047 §4.4 — the spine captures identity, order and valued mass", () => {
    it("carries the presented order as its own message order", () => {
        const state: any = createSessionState()
        const presented = presentedArray()
        const spine = captureSpine(state, presented)
        assert.equal(spine.kind, "available")
        assert.deepEqual(
            spine.messageIds,
            presented.map((m) => m.info.id),
            "the spine's order IS the presented order — the same array §3.6's coordinate indexes",
        )
    })

    it("identifies a tool occurrence by its callId, with the ordinals the default order sorts on", () => {
        const spine = captureSpine(createSessionState())
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.ok(tool, "the walk produced a tool occurrence")
        assert.equal(tool.callId, TOOL_CALL_ID, "identity is the host's, unchanged")
        assert.equal(tool.messageId, "m_tool")
        assert.equal(
            tool.messageOrdinal,
            1,
            "presented ordinal of the owning message — the default order's first key",
        )
        assert.equal(typeof tool.partOrdinal, "number", "the second key is present")
    })

    it("keeps the channel breakdown apart from the total (§4.1's input beside the stub)", () => {
        const spine = captureSpine(createSessionState())
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        const channels = Object.keys(tool.channels)
        assert.ok(
            channels.includes("tool-result"),
            `the result channel survives capture, found: ${channels.join(", ")}`,
        )
        assert.ok(
            channels.some((c) => c === "tool-input" || c === "tool-input-framing"),
            `an input-side channel survives capture, found: ${channels.join(", ")}`,
        )
        assert.ok(
            channels.length > 1,
            "a row renders input and result as BOTH, so a single collapsed total could not be " +
                "split back apart at render time — the breakdown has to survive capture",
        )
        const summed = Object.values(tool.channels).reduce((a: any, b: any) => a + b, 0)
        assert.equal(tool.total, summed, "the total is the sum of the channels it was built from")
    })

    it("aggregates a messages row by class, with the occurrence counts a class view would list", () => {
        const spine = captureSpine(createSessionState())
        const toolRow = spine.messages.find((m: any) => m.messageId === "m_tool")
        assert.ok(toolRow, "every presented message gets a row")
        assert.equal(toolRow.toolCount, 1, "one tool occurrence — the parenthesized count")
        assert.equal(toolRow.regionCount, 0)
        assert.equal(toolRow.blockCount, 0)
        assert.ok(toolRow.columns.tools > 0, "its mass lands in the `tools` column")
        assert.equal(
            toolRow.total,
            toolRow.columns.text + toolRow.columns.tools + toolRow.columns.regions + toolRow.columns.blocks,
            "the row total is its four columns, never an independent number",
        )

        const textRow = spine.messages.find((m: any) => m.messageId === "m_text")
        assert.ok(textRow.columns.text > 0, "prose lands in `text`")
        assert.equal(textRow.toolCount, 0, "and carries no occurrence")
    })
})

// ============================================================================
// B. The two gates — `valueCensus`'s, in its order, shared deliberately (audit C2).
// ============================================================================

describe("CP-ctx-047 §2.6/§4.4 — the spine withholds exactly what the map withholds", () => {
    it("gate 1: an incomplete walk is unavailable, naming the unwalked class", () => {
        const presented = presentedArray()
        // `activeBlocks` OMITTED — "not walked", which `censusComposition` marks incomplete.
        const census = censusComposition({
            messages: presented,
            activeTable: new Map(),
            callbacks: [],
            managedRegionKeys: new Set<string>(),
            withheldRegionKeys: new Set<string>(),
        })
        assert.ok(census.incomplete.length > 0, "FIXTURE GUARD: the walk really is incomplete")

        const spine = buildObservationSpine({
            transformGeneration: 1,
            presented,
            census,
            decision: decideObservationCounter(createSessionState()),
        })
        assert.equal(spine.kind, "unavailable", "§2.6 forbids totalling a visited prefix")
        assert.match(spine.cause, /block-carrier/, "the cause names the class that was not walked")
    })

    it("gate 2: no usable counter is unavailable, carrying the decision's own cause", () => {
        const state: any = createSessionState()
        // A retained epoch this process cannot resolve — never silently replaced by a legacy count.
        state.ordinaryCounterEpoch = { profileId: "no-such-profile", algorithmRevision: 99, assetId: "none" }
        const decision = decideObservationCounter(state)
        assert.equal(decision.kind, "unavailable", "FIXTURE GUARD: the counter really is unusable")

        const spine = captureSpine(state)
        assert.equal(spine.kind, "unavailable")
        assert.equal(
            spine.cause,
            decision.cause,
            "the spine reports the decision's cause rather than inventing one of its own",
        )
    })

    it("gate 1 precedes gate 2 — an incomplete walk is unavailable BEFORE any counting", () => {
        const presented = presentedArray()
        const census = censusComposition({
            messages: presented,
            activeTable: new Map(),
            callbacks: [],
            managedRegionKeys: new Set<string>(),
            withheldRegionKeys: new Set<string>(),
        })
        const state: any = createSessionState()
        state.ordinaryCounterEpoch = { profileId: "no-such-profile", algorithmRevision: 99, assetId: "none" }
        const counter = decideObservationCounter(state)
        assert.equal(counter.kind, "unavailable", "FIXTURE GUARD: BOTH gates would fire")
        assert.ok(census.incomplete.length > 0, "FIXTURE GUARD: BOTH gates would fire")

        const spine = buildObservationSpine({
            transformGeneration: 1,
            presented,
            census,
            decision: counter,
        })
        assert.equal(spine.kind, "unavailable")
        assert.match(
            spine.cause,
            /census walk incomplete/,
            "the ORDER is the contract: no counter identity makes an incomplete walk countable, " +
                "so the unbounded gap is reported rather than the counter",
        )
    })
})

// ============================================================================
// C. The three clear sites — asserted so the non-clears below are not trivially true.
// ============================================================================

describe("CP-ctx-047 §9 row 7 — the spine is cleared where the transcript's meaning is destroyed", () => {
    it("a new session starts with none", () => {
        const state: any = createSessionState()
        assert.equal(state.observationSpine, null, "nothing has been presented yet")
    })

    it("resetSessionState clears it and ADVANCES the identity", () => {
        const state = stateWithSpine()
        const before = state.transformGeneration
        resetSessionState(state)
        assert.equal(
            state.observationSpine,
            null,
            "a composition of the OLD transcript describes messages this session no longer has",
        )
        assert.ok(
            state.transformGeneration > before,
            "identity advances rather than resetting, so a generation a stale record might still " +
                "carry is never reissued",
        )
    })

    it("resetOnCompaction clears it", () => {
        const state = stateWithSpine()
        resetOnCompaction(state, noopLogger)
        assert.equal(
            state.observationSpine,
            null,
            "compaction rewrites the transcript, so the captured composition is of something else",
        )
    })
})

// ============================================================================
// D. The two deliberate NON-clears — the decision this file exists to pin.
// ============================================================================

describe("CP-ctx-047 §4.4 — phase boundaries deliberately do NOT clear the spine", () => {
    it("exitManagementPhase leaves it — closing a phase recomposes nothing", () => {
        const state = stateWithSpine()
        state.contextAwareness.managementPhaseActive = true
        state.manageableIdMap.set("msg0001-aaaaaa", "toolu_sibling")

        exitManagementPhase(state)

        // Proof the call actually ran. Without this the survival assertion below would pass
        // against a silently no-opped exit and observe nothing.
        assert.equal(
            state.manageableIdMap.size,
            0,
            "CONTROL: the exit really executed — the address map, which IS phase state, was cleared",
        )
        assert.ok(
            state.observationSpine && state.observationSpine.kind === "available",
            "the spine is TRANSFORM state, not phase state. Closing a phase left the transcript " +
                "exactly as it was, so clearing here would invent unavailability for a " +
                "composition that is still true",
        )
    })

    it("icm-cmd reset leaves it — retargeting a phase recomposes nothing either", async () => {
        const state = stateWithSpine()
        state.contextAwareness.activated = true
        state.capacityManagementOccurred = true
        state.manageableIdMap.set("msg0001-aaaaaa", "toolu_sibling")
        state.promotedCallIds.add("toolu_granted")

        const result = await handleReset(cmdCtx(state, makeConfig()))

        // Two controls, because a refused reset clears nothing and would satisfy the property
        // under test for entirely the wrong reason.
        assert.equal(result.success, true, `CONTROL: reset took its accepting path — ${result.message}`)
        assert.equal(state.manageableIdMap.size, 0, "CONTROL: the handler really cleared phase state")
        assert.equal(state.promotedCallIds.size, 0, "CONTROL: grants really were cleared")

        assert.ok(
            state.observationSpine && state.observationSpine.kind === "available",
            "no transform runs between `icm-cmd reset` and a `promote` issued beside it, so " +
                "clearing here would strip the composition from exactly the retarget a reset exists " +
                "to enable",
        )
    })
})

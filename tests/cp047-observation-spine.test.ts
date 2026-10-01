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
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { handleReset } from "../lib/commands/reset.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { stepChronology, toolPartKey, toolStepsByPartKey } from "../lib/state/utils.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import { toolAuthority } from "../lib/commands/enumerate.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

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
    // ONE binding, given to BOTH — the census that values the forms and the spine that freezes
    // §5.2's re-refinement relation over them. Two `new Map()` literals would let a fixture
    // disagree with itself about a single observation, silently.
    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    return buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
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
            toolRow.columns.user + toolRow.columns.assistant + toolRow.columns.reasoning + toolRow.columns.tools + toolRow.columns.regions + toolRow.columns.blocks,
            "the row total is its six columns, never an independent number",
        )

        const textRow = spine.messages.find((m: any) => m.messageId === "m_text")
        assert.ok(textRow.columns.user + textRow.columns.assistant > 0, "message text lands in its role column")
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
            protection: LEGACY_MANAGED_PROTECTION,
            transformGeneration: 1,
            presented,
            census,
            activeTable: new Map(),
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
            protection: LEGACY_MANAGED_PROTECTION,
            transformGeneration: 1,
            presented,
            census,
            activeTable: new Map(),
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

// ============================================================================
// E. The four authority-INPUT fields `enumerate`'s rows need (§5.3, §4.2).
//
// Each is captured rather than derived because the handler runs OUT OF BAND — an IPC command with
// no message array — and each answers a question the raw array cannot. They are inputs to a LIVE
// authority evaluation, never frozen verdicts: §4.4 keeps the observer cache, the query spine and
// authority distinct, and a frozen verdict is what would make a row promise an eligibility that
// had since lapsed.
// ============================================================================

const PAIR_A = "toolu_01NFqKaaaa"
const PAIR_B = "toolu_01NFqKbbbb"

/**
 * A message holding TWO tool parts where only ONE produces units.
 *
 * This shape is the whole point. `SpineMessage.toolCallIds` must be the message's WHOLE tool-part
 * set, and the only way to tell that apart from "the set of occurrences" is a part that is a real
 * tool part and yet contributes no unit. The two CallIDs also collide through six characters, so
 * the subset defect changes an actual displayed REF rather than only an internal collection.
 */
function makePairMessage(): any {
    return {
        info: { id: "m_pair", sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [
            { type: "step-start", id: "m_pair_s", messageID: "m_pair", sessionID: SES },
            {
                type: "tool",
                callID: PAIR_A,
                tool: "bash",
                id: "m_pair_a",
                messageID: "m_pair",
                sessionID: SES,
                state: { status: "completed", input: { command: "npm test" }, output: "result body" },
            },
            // No input and no output: a live tool part that mints no unit.
            {
                type: "tool",
                callID: PAIR_B,
                tool: "bash",
                id: "m_pair_b",
                messageID: "m_pair",
                sessionID: SES,
                state: { status: "running" },
            },
        ],
    }
}

function captureWith(state: any, presented: any[], extra: Record<string, unknown> = {}): any {
    // ONE binding, given to BOTH (see `captureSpine`). Placed BEFORE the spread so a caller can
    // still override it deliberately through `extra`.
    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    return buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
        ...extra,
    })
}

describe("CP-ctx-047 §4.2 — `toolCallIds` is the message's WHOLE tool-part set", () => {
    it("carries a tool part that produced no unit, which the occurrence list cannot", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const spine = captureWith(createSessionState(), presented)
        assert.equal(spine.kind, "available", "FIXTURE GUARD: the walk completed")

        const tools = spine.occurrences.filter((o: any) => o.kind === "tool")
        assert.equal(
            tools.length,
            1,
            "FIXTURE GUARD: exactly one of the two tool parts produced a unit. If BOTH did, this " +
                "fixture cannot express the difference the test exists to catch, and every " +
                "assertion below would pass for the wrong reason",
        )
        assert.equal(tools[0].callId, PAIR_A, "FIXTURE GUARD: and it is the one with a body")

        const row = spine.messages.find((m: any) => m.messageId === "m_pair")
        assert.deepEqual(
            [...row.toolCallIds],
            [PAIR_A, PAIR_B],
            "every tool part carrying a callID, in part order — `toolCallIDsOf`'s own rule. The " +
                "unit-producing subset would hold only the first",
        )
    })

    it("so the mint over it agrees with admission — a seven-character ref, not six", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const spine = captureWith(createSessionState(), presented)
        const row = spine.messages.find((m: any) => m.messageId === "m_pair")

        const fromWholeMessage = mintCallIdFragment(PAIR_A, row.toolCallIds)
        assert.equal(
            fromWholeMessage,
            "01NFqKa",
            "the two stripped IDs share six characters, so D-11's shortest unique prefix is SEVEN",
        )

        // The defect, made explicit: minting over the OCCURRENCE subset drops the collider.
        const occurrenceSubset = spine.occurrences
            .filter((o: any) => o.kind === "tool" && o.messageId === "m_pair")
            .map((o: any) => o.callId)
        const fromSubset = mintCallIdFragment(PAIR_A, occurrenceSubset)
        assert.equal(
            fromSubset,
            "01NFqK",
            "NEGATIVE CONTROL: the subset yields SIX — a different displayed ref for the same " +
                "output. §10.2 requires admission, message-wide promotion and enumerate to agree " +
                "on every displayed ref, so this is the defect the field exists to prevent",
        )
        assert.notEqual(
            fromWholeMessage,
            fromSubset,
            "and the two really do differ, so the assertion above discriminates",
        )
    })
})

describe("CP-ctx-047 §5.3 — `step` is the POSITIVE fact the ruling requires", () => {
    it("comes from the real chronology, looked up by message and part ID on a COPY of the array", () => {
        const state: any = createSessionState()
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const chronology = stepChronology(state, presented as any, new Set<string>(), {
            includeToolParts: true,
        })
        const keyed = toolStepsByPartKey(chronology)
        assert.ok(
            keyed.size > 0,
            "FIXTURE GUARD: the chronology really allocated per-tool steps — without " +
                "`includeToolParts` it records no tool occurrence and every step below would read undefined",
        )

        // CP-ctx-066 P6(a) — THE COPY IS THE POINT. The transform walks its chronology before
        // `applyManagement` replaces every tool part with a new object, and captures the spine from
        // the replaced array. Capturing from the SAME array let an object-keyed lookup pass here
        // while it missed every part in production, so every held output rendered as an evicted
        // address (CP-ctx-066 §4.2).
        const copy = structuredClone(presented)
        assert.notEqual(
            copy[1].parts[1],
            presented[1].parts[1],
            "FIXTURE GUARD: the spine reads new part objects, as it does after `applyManagement`",
        )
        const spine = captureWith(state, copy, { toolStepByPart: keyed })
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        const partObject = presented[1].parts.find((p: any) => p.callID === PAIR_A)
        assert.equal(
            tool.step,
            chronology.toolStepAtPart.get(partObject),
            "the spine reports the chronology's own answer for THIS part — not a second walk that " +
                "merely looks alike (`state/utils.ts:39`)",
        )
        assert.equal(tool.step, 1, "a tool after `[step-start, tool]` takes the incremented step")
    })

    it("is ABSENT when no chronology is supplied — known-nothing, never a zero", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const spine = captureWith(createSessionState(), presented)
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.equal(
            tool.step,
            undefined,
            "NEGATIVE CONTROL: absence must not read as step 0. Step 0 is a real, ancient step — " +
                "`isStepProtected` would evaluate it and decide NOT held, which is a decided " +
                "answer. Undefined suppresses the `(step)` parenthetical instead, which is the " +
                "safe direction: it declines to claim a hold rather than asserting a false one",
        )
    })
})

/**
 * CP-ctx-066 P6(a) — the keyed lookup's CONFUSABLE NEGATIVES.
 *
 * Direct spine fixtures, not transforms: candidate materialization throws on duplicate call or
 * message IDs before a topology renders (CP-ctx-066 §4.2), so these shapes cannot reach the spine
 * through the real transform today. Each pins a case where a step COULD be read from some part, but
 * would describe the wrong part, or no single part, so the spine must decline it. Every spine is
 * captured from a `structuredClone` of the array the chronology walked, as `applyManagement`
 * produces.
 */
describe("CP-ctx-066 P6(a) — a step the keyed lookup cannot attribute to ONE part is declined", () => {
    const stepPart = (id: string, messageId: string): any => ({
        type: "step-start",
        id,
        messageID: messageId,
        sessionID: SES,
    })
    const toolAt = (id: string, messageId: string, callID: string, output: string): any => ({
        type: "tool",
        callID,
        tool: "read",
        id,
        messageID: messageId,
        sessionID: SES,
        state: { status: "completed", input: { filePath: `src/${callID}.ts` }, output },
    })
    const assistantWith = (id: string, parts: any[]): any => ({
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts,
    })
    const keyedSpine = (state: any, presented: any[]): any => {
        const chronology = stepChronology(state, presented, new Set<string>(), {
            includeToolParts: true,
        })
        state.currentStep = chronology.total
        return captureWith(state, structuredClone(presented), {
            toolStepByPart: toolStepsByPartKey(chronology),
        })
    }
    const toolOccurrence = (spine: any, callID: string): any => {
        const found = spine.occurrences.filter((o: any) => o.kind === "tool" && o.callId === callID)
        assert.equal(found.length, 1, `FIXTURE GUARD: exactly one occurrence for ${callID}`)
        return found[0]
    }

    it("one call ID on two messages, at different steps with different outputs, carries no step", () => {
        const DUP = "toolu_dupcall0001"
        const state: any = createSessionState()
        const presented = [
            makeUserMessage("m_user"),
            assistantWith("m_first", [
                stepPart("m_first_s", "m_first"),
                toolAt("m_first_t", "m_first", DUP, "first output body"),
            ]),
            assistantWith("m_between", [stepPart("m_between_s", "m_between")]),
            assistantWith("m_second", [
                stepPart("m_second_s", "m_second"),
                toolAt("m_second_t", "m_second", DUP, "second and different output body"),
            ]),
        ]
        const chronology = stepChronology(state, presented, new Set<string>(), {
            includeToolParts: true,
        })
        const keyed = toolStepsByPartKey(chronology)
        assert.equal(
            keyed.get(toolPartKey("m_first", "m_first_t")),
            1,
            "FIXTURE GUARD: each part has its own step in the keyed map, so only the fold can lose it",
        )
        assert.equal(
            keyed.get(toolPartKey("m_second", "m_second_t")),
            3,
            "FIXTURE GUARD: a different age",
        )
        state.currentStep = chronology.total

        const spine = captureWith(state, structuredClone(presented), { toolStepByPart: keyed })
        assert.equal(spine.kind, "available", "FIXTURE GUARD: the census completed")
        const dup = toolOccurrence(spine, DUP)
        assert.equal(
            dup.step,
            undefined,
            "occurrences are keyed by call ID, so both parts fold into one occurrence; a step read " +
                "from either part would describe only that part",
        )

        const config = deepCloneConfig(defaultConfig)
        const enabled = { distill: true, prune: true, compress: true }
        const message = spine.messages.find((m: any) => m.messageId === dup.messageId)
        assert.notEqual(
            toolAuthority(dup, message, state, config, enabled).hold,
            "step",
            "and `toolAuthority` claims no step hold for it",
        )
        // POSITIVE CONTROL: both parts are inside a four-step hold at this clock, so the same
        // occurrence carrying either part's step WOULD claim it. The assertion above is about the
        // declined step, not about a hold that could not have applied.
        assert.equal(
            toolAuthority({ ...dup, step: 1 }, message, state, config, enabled).hold,
            "step",
        )
    })

    it("a part without an `id` carries none, nor do the parts of a duplicated message", () => {
        const state: any = createSessionState()
        const noId = toolAt("unused", "m_noid", "toolu_noidpart001", "output of a part with no id")
        delete noId.id
        const presented = [
            makeUserMessage("m_user"),
            assistantWith("m_noid", [stepPart("m_noid_s", "m_noid"), noId]),
            assistantWith("m_twice", [
                stepPart("m_twice_s1", "m_twice"),
                toolAt("m_twice_a", "m_twice", "toolu_twicepartaa", "first copy's output"),
            ]),
            assistantWith("m_twice", [
                stepPart("m_twice_s2", "m_twice"),
                toolAt("m_twice_b", "m_twice", "toolu_twicepartbb", "second copy's output"),
            ]),
            assistantWith("m_unique", [
                stepPart("m_unique_s", "m_unique"),
                toolAt("m_unique_t", "m_unique", "toolu_uniquepart1", "a uniquely keyed output"),
            ]),
        ]
        const spine = keyedSpine(state, presented)
        assert.equal(spine.kind, "available", "FIXTURE GUARD: the census completed")
        assert.equal(
            toolOccurrence(spine, "toolu_noidpart001").step,
            undefined,
            "no part ID, no key",
        )
        assert.equal(
            toolOccurrence(spine, "toolu_twicepartaa").step,
            undefined,
            "a message whose ID repeats has no single step",
        )
        assert.equal(toolOccurrence(spine, "toolu_twicepartbb").step, undefined, "for either copy")
        assert.equal(
            toolOccurrence(spine, "toolu_uniquepart1").step,
            4,
            "POSITIVE CONTROL: a uniquely keyed part in the same fixture keeps its step",
        )
    })

    it("three parts sharing one part ID all carry none: a third sighting cannot restore the key", () => {
        const state: any = createSessionState()
        const presented = [
            makeUserMessage("m_user"),
            assistantWith("m_tri", [
                stepPart("m_tri_s1", "m_tri"),
                toolAt("p_shared", "m_tri", "toolu_trisharedx1", "x output"),
                stepPart("m_tri_s2", "m_tri"),
                toolAt("p_shared", "m_tri", "toolu_trisharedy2", "y output"),
                stepPart("m_tri_s3", "m_tri"),
                toolAt("p_shared", "m_tri", "toolu_trisharedz3", "z output"),
                stepPart("m_tri_s4", "m_tri"),
                toolAt("p_unique", "m_tri", "toolu_triuniqueu4", "u output"),
            ]),
        ]
        const spine = keyedSpine(state, presented)
        assert.equal(spine.kind, "available", "FIXTURE GUARD: the census completed")
        // Deleting the key at its SECOND sighting alone would let the third sighting set it again,
        // and all three occurrences, which share the key, would then read the third part's step.
        for (const callID of ["toolu_trisharedx1", "toolu_trisharedy2", "toolu_trisharedz3"]) {
            assert.equal(
                toolOccurrence(spine, callID).step,
                undefined,
                `${callID} shares its part ID`,
            )
        }
        assert.equal(
            toolOccurrence(spine, "toolu_triuniqueu4").step,
            4,
            "POSITIVE CONTROL: the unique key in the same message keeps its step",
        )
    })
})

describe("CP-ctx-047 §5.3 — `role` and `grantKey` carry what the raw array cannot answer", () => {
    it("`role` is the CONTAINER's role, which the occurrence has none of", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const spine = captureWith(createSessionState(), presented)
        assert.equal(
            spine.messages.find((m: any) => m.messageId === "m_user").role,
            "user",
            "`protectedUserMessages` holds a tool output by the role of the message CONTAINING it",
        )
        assert.equal(
            spine.messages.find((m: any) => m.messageId === "m_pair").role,
            "assistant",
            "and the ordinary case is distinguished, so the field is not constant",
        )
    })

    it("`grantKey` is keyed by region owner only — the two domains never cross", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        // A map that WOULD match if the spine keyed grants by callId instead of regionKey.
        const wrongDomain = new Map<string, string>([[PAIR_A, "region:9:wrong"]])
        const spine = captureWith(createSessionState(), presented, {
            regionGrantKeys: wrongDomain,
        })
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.equal(
            tool.grantKey,
            undefined,
            "a tool occurrence takes no region grant key. `regionGrantKey`'s `region:<len>:...` " +
                "form and a raw callID are different identities, and `body-protected.ts:92-101` " +
                "records what happens when one is asked in the other's domain: the lookup misses " +
                "every time while reading as a plain set lookup",
        )
    })
})

// ============================================================================
// F. The FIFTH authority-input field — `regionTag`, the region's own ADDRESS (§4.1, §4.2 item 3).
//
// WHY IT IS CAPTURED AND NOT DERIVED, which is a STRONGER reason than its four siblings'. A
// region's ref is its message ref plus this tag, and `regionKey` already contains the tag — but
// `asyncRegionKey` is `stableCanonicalJson([...])` whose docblock states the constraint outright:
// "nothing reads the key back." Recovering the tag by parsing would make a reader of an identity
// whose entire safety argument is that it has none.
//
// THE COST OF ABSENCE IS AN ADDRESS, NOT A FIGURE. Without the tag a region row falls back to
// §4.2 item 3's descriptive `msgNNNN part N` / `no region ref (<cause>)` form. That form is
// reserved for a region with NO positive host evidence, so applying it to every region would
// report absent evidence that is in fact present — overstating unaddressability. Erring toward
// "you cannot reach this" when the agent can is the wrong direction, the same asymmetry
// `grantKey` records.
//
// These fixtures use a REAL classified callback envelope, because a `callback-region` unit only
// exists when the census matches one. The four groups above all pass `callbacks: []` and so
// contain no region occurrence at all — a regionTag assertion there would observe nothing.
// ============================================================================

const HERE = dirname(fileURLToPath(import.meta.url))
const ENVELOPES = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = ENVELOPES.childSessionId
const REGION_KEY = "region-key-spine"
const REGION_TAG = "task_result"

function callbackEnvelopeText(name: string): string {
    const found = ENVELOPES.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing`)
    return found.text
}

function callbackMessage(id: string, text: string): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created: 100 } },
        parts: [
            { id: `${id}_p`, type: "text", synthetic: true, text, messageID: id, sessionID: SES },
        ],
    }
}

const REGION_VERDICT: any = {
    messageId: "m_cb",
    partId: "m_cb_p",
    regionKey: REGION_KEY,
    regionTag: REGION_TAG,
    childSessionId: CHILD,
    state: "completed",
}

/** Capture over a presented array that really holds a classified callback region. */
function captureWithRegion(extra: Record<string, unknown> = {}): any {
    const presented = [
        makeUserMessage("m_user"),
        callbackMessage("m_cb", callbackEnvelopeText("completed.evidence_line")),
    ]
    const state: any = createSessionState()
    // ONE binding, given to BOTH (see `captureSpine`), before the spread so `extra` can override.
    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [REGION_VERDICT],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    return buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
        ...extra,
    })
}

describe("CP-ctx-047 §4.2 — `regionTag` is the region's address, carried not parsed", () => {
    it("FIXTURE GUARD: the walk really produced a region occurrence to carry a tag", () => {
        const spine = captureWithRegion()
        assert.equal(spine.kind, "available", "FIXTURE GUARD: the census completed")
        const regions = spine.occurrences.filter((o: any) => o.kind === "region")
        assert.equal(
            regions.length,
            1,
            "FIXTURE GUARD: the envelope matched and minted exactly one `callback-region` " +
                "occurrence. If this is 0 the fixture cannot express the property at all, and " +
                "every assertion below would pass vacuously against an empty filter",
        )
        assert.equal(regions[0].regionKey, REGION_KEY, "FIXTURE GUARD: keyed as the verdict says")
    })

    it("carries the tag the caller supplied, keyed by regionKey", () => {
        const spine = captureWithRegion({
            regionTags: new Map<string, string>([[REGION_KEY, REGION_TAG]]),
        })
        const region = spine.occurrences.find((o: any) => o.kind === "region")
        assert.equal(
            region.regionTag,
            REGION_TAG,
            "the tag rides the spine so `enumerate` can compose `msgNNNN-task_result` out of band",
        )
    })

    it("is ABSENT when no map is supplied — no address invented from nothing", () => {
        const spine = captureWithRegion()
        const region = spine.occurrences.find((o: any) => o.kind === "region")
        assert.equal(
            region.regionTag,
            undefined,
            "NEGATIVE CONTROL: absence must not materialize a default tag. A fabricated " +
                "`task_result` would render an address the resolver then rejects; undefined " +
                "routes the row to §4.2 item 3's descriptive form instead",
        )
    })

    it("DOMAIN CONTROL: a map keyed in the callId domain never reaches a region", () => {
        // The shape that WOULD match if the lookup were keyed by anything but `regionKey`.
        const spine = captureWithRegion({
            regionTags: new Map<string, string>([
                ["m_cb_p", "wrong_by_partid"],
                ["m_cb", "wrong_by_messageid"],
            ]),
        })
        const region = spine.occurrences.find((o: any) => o.kind === "region")
        assert.equal(
            region.regionTag,
            undefined,
            "neither the partId nor the messageId is the key. This is `grantKey`'s lesson in the " +
                "tag's domain: a lookup in the wrong domain misses every time while reading as a " +
                "plain map get",
        )
    })

    it("a TOOL occurrence never takes a region tag, whatever the map holds", () => {
        const presented = [makeUserMessage("m_user"), makePairMessage()]
        const spine = captureWith(createSessionState(), presented, {
            regionTags: new Map<string, string>([[PAIR_A, "task_result"]]),
        })
        const tool = spine.occurrences.find((o: any) => o.kind === "tool")
        assert.equal(
            tool.regionTag,
            undefined,
            "a tool output's ref is its CallID fragment, never a region tag. Leaking one here " +
                "would produce `msgNNNN-task_result` for a synchronous output — a ref in the " +
                "wrong grammar that the region resolver would then claim",
        )
    })
})

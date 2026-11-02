import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { capturePresentationCoordinate, formatPositionHint } from "../lib/messages/utils.js"
import { handlePromote } from "../lib/commands/promote.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"

// ================================================================
// CP-ICM-cache-aware-operations (CP-A2) F3 + post-excision regression.
// F3 — make management-operation cache cost visible (position hints):
//   F3a manageable-items list position annotation; D6 promote-confirmation hint.
// Post-excision (CP-ICM-remove-automatic-strategies): applyManagement() stays unconditional;
//   duplicate/errored tool calls route to manageable_items (no automatic strategies).
//
// TEST-HYGIENE NOTE: the local makeConfig() partial builder omits toggles that then read as
// undefined (e.g. positionHints), which is LEGACY here — NOT the production defaults. The
// "production default config path" suite at the bottom exercises F3a through
// deepCloneConfig(defaultConfig) to prove the default-ON position-hint path end-to-end.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

function makeConfig(opts?: { positionHints?: boolean }): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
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
 * carry both fields (verified at `d8c23abcb`; the count was corrected from five, and
 * "constructions" dropped, at CP-040 DD-7 Revision 14 — two of the ten mint no literal `role`).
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
// F3a - position annotation (RETIRED HERE; re-homed, see below)
// ================================================================
// CP-ctx-047 step 6: both F3a tests observed the hint through the `<manageable-outputs>`
// RENDER, which is the one part of F3a the removal takes away. The coordinate itself, the
// hint helper and both properties survive, so each is re-homed rather than dropped — and they
// split, because the two surviving carriers do NOT behave alike:
//
//   - CONTINUITY (an early row reads low, the newest reads 100%) is ported to
//     `tests/cp047-enumerate-rows.test.ts`, which owns `renderOccurrenceRow` and mints its
//     occurrences from the real producer. `enumerate` rows carry `pos ~N%`
//     (`enumerate.ts:1187`, `:1232`) and NOTHING pinned that before this port.
//   - THE TOGGLE (`positionHints: false` suppresses it) stays here, already guarded by the D6
//     promote pair below — which is the correct home for it and not merely a convenient one:
//     `positionPct` takes no config, so `enumerate` rows ignore the toggle entirely, while
//     promote's confirmation reads it through `formatPositionHint` (`utils.ts:772`). Porting
//     the toggle to enumerate would have produced a test that passes for the wrong reason.
//
// The D6 pair below carries the same load-bearing capture rationale these two had: it captures
// a coordinate so a hint is genuinely AVAILABLE, making the absence attributable to the toggle
// rather than to a missing coordinate.

// ================================================================
// D6 — promote confirmation does NOT carry the position hint (CP-ctx-060 BLOCK 2a)
// ================================================================
describe("D6: promote confirmation omits the position hint", () => {
    it("promote (CASE 3 protected item) emits NO position, on a fixture that would have", async () => {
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
        // CP-ctx-047 §3.6 — promote no longer measures against the array it is handed; it reads
        // the coordinate the transform captured. Here the two coincide, which is why the ~100%
        // below is unchanged. The property that the two can DIVERGE — and that promote must follow
        // the presented order — is what `tests/cp047-one-coordinate.test.ts` now guards, with a
        // fixture whose raw and presented ordinals are deliberately different.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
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
        // §7 T-2 — THE NEGATIVE MUST BE NON-DEGENERATE, and that is this test's whole design. A
        // bare "promote output contains no `pos`" passes trivially on any fixture whose coordinate
        // does not resolve — which is most of them, and exactly the condition the shipped helper
        // already renders nothing for. So assert the fixture's OWN PREMISE first: the untouched
        // helper really would have rendered a hint for this exact ref, state and config. If this
        // returns "", the fixture is broken and this must fail AS A FIXTURE, not pass.
        assert.match(
            formatPositionHint(ref, state, makeConfig({ positionHints: true })),
            /^ \(pos ~\d+%\)$/,
            "FIXTURE PREMISE: the helper would have rendered a hint here",
        )
        // Now the claim. Match on bare `pos`, not `(pos` — the parenthetical is only one of the
        // two spellings this CP retired, and matching it alone would leave the negative trivially
        // true if a field form were ever reintroduced.
        assert.ok(!result.message.includes("pos"), "no position anywhere on promote's row")
        assert.equal(result.message, "Promoted for management:\nmsg0003-cccccc  task return  ~500")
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
        // CP-ctx-047 §3.6 — load-bearing for the same reason as the list toggle above: with no
        // coordinate the hint is absent anyway, so this would pass regardless of the toggle and
        // credit it for a suppression the missing coordinate produced. Capture one so a hint is
        // genuinely available, making the absence below attributable to `positionHints: false`.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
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
        assert.doesNotMatch(result.message, /\(pos /, "no hint in any spelling when toggled off")
    })
})

// ================================================================
// Post-excision (CP-ICM-remove-automatic-strategies): the three DCP-inherited
// automatic strategies (deduplication / supersede-writes / purge-errors) were
// removed. This section locks in the two surviving guarantees: (1) applyManagement() still
// re-applies EXISTING marks every step (byte-stable history); (2) duplicate /
// errored tool calls are no longer auto-pruned — they route to the agent via the
// manageable-items list for deliberate, in-phase assessment.
// ================================================================
describe("post-excision: applyManagement() unconditional; duplicates/errors route to manageable_items", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function driver(state: any, config: any): any {
        // R47: these assertions concern the retained renderer, not v1 bootstrap.
        return async (_input: unknown, output: { messages: any[] }) =>
            applyManagement(state, fakeLogger(), config, output.messages)
    }
    function workPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        state.lastUserMessageId = "u0" // plain in-loop step (no turn change)
        return state
    }
    // Two identical bash calls — the former dedup pair (older one used to get marked).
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

    it("applyManagement() re-applies an EXISTING management mark every step (unconditional, byte-stable)", async () => {
        const state = workPhaseState()
        seedCurrentOutputRepresentation(state, { callId: "toolu_pruneme" }) // a prior manual prune decision (a stub to re-apply)
        const handler = driver(state, makeConfig())
        const msgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_pruneme", "bash")]
        await handler({}, { messages: msgs })
        assert.match(
            collectInjectedText(msgs),
            /\[Output removed — information served its purpose\]/,
            "management re-applied the stub every step (no strategy guard remains)",
        )
    })

    it("a duplicate tool call is NOT auto-deduped at a coherent moment (strategies removed)", async () => {
        const state = workPhaseState()
        const config = makeConfig()
        config.contextAwareness.stepProtection = 0 // let the test tools be cached (no recency protection)
        const handler = driver(state, config)
        await handler({}, { messages: dupMessages("u0") }) // plain step
        await handler({}, { messages: dupMessages("u1") }) // turn boundary — the former dedup coherent moment
        assert.equal(
            Object.hasOwn(state.outputAuthority.outputs.revisions, "toolu_dup1"),
            false,
            "older duplicate is NOT auto-pruned — duplicates now route to agent assessment",
        )
    })

    it("a duplicate read and an aged errored read surface in manageable_items during management", () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.lastUsagePct = 20

        const read1 = "toolu_rd1111"
        const read2 = "toolu_rd2222" // identical params to read1 → former dedup target
        const errRead = "toolu_er3333" // errored read → former purgeErrors target
        state.toolParameters.set(read1, {
            tool: "read",
            parameters: { filePath: "/f.md" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(read2, {
            tool: "read",
            parameters: { filePath: "/f.md" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(errRead, {
            tool: "read",
            parameters: { filePath: "/missing.md" },
            status: "error",
            step: 0,
            tokenCount: 50,
        })
        state.toolIdList = [read1, read2, errRead]
        state.messageRefs.byRawId.set("a1", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a1")
        state.messageRefs.byRawId.set("a2", "msg0002")
        state.messageRefs.byRef.set("msg0002", "a2")
        state.messageRefs.byRawId.set("a3", "msg0003")
        state.messageRefs.byRef.set("msg0003", "a3")
        const messages = [
            makeUserMessage("u0"),
            makeAssistantTool("a1", read1, "read"),
            makeAssistantTool("a2", read2, "read"),
            {
                info: {
                    id: "a3",
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: errRead,
                        tool: "read",
                        state: {
                            status: "error",
                            input: { filePath: "/missing.md" },
                            error: "File not found",
                        },
                    },
                ],
            },
        ]
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        // CP-ctx-047 step 6: this observed "surfaces" through the `<manageable-outputs>` render.
        // The claim was never about the list's TEXT — it is that ICM no longer silently removes a
        // duplicate or an errored read, so both stay addressable and the agent adjudicates them.
        // The surviving surface for that is the ELIGIBILITY MAP, which item 9 re-homes to a
        // phase-active site and does NOT retire, so the two positives below say the same thing the
        // two `match`es did: each output is reachable by its own ref after a management step.
        //
        // They are also what keeps the two negatives underneath honest. On their own,
        // `hasOwn(...) === false` passes for an output that was never tracked at all — including
        // one this fixture failed to build — so a bare pair of absence checks could not tell
        // "not auto-pruned" from "not there".
        assert.equal(state.manageableIdMap.get("msg0002-rd2222"), read2, "duplicate read stays addressable (not auto-deduped)")
        assert.equal(state.manageableIdMap.get("msg0003-er3333"), errRead, "errored read stays addressable (not auto-purged)")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, read1), false, "no auto-dedup revision")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, errRead), false, "no auto-purge revision")
    })
})


// ================================================================
// LOW-2 — production default config path (NOT a hand-built partial config).
// Proves positionHints is genuinely default-ON through the real config shape
// (deepCloneConfig(defaultConfig)) and that F3a works end-to-end under those defaults.
// ================================================================
describe("LOW-2: production default config path (deepCloneConfig(defaultConfig))", () => {
    it("default-ON F3a (list hint) works through the real default config", async () => {
        const cfg = deepCloneConfig(defaultConfig)
        // The toggle is genuinely ON from production defaults (not undefined-as-legacy):
        assert.equal(cfg.contextAwareness.positionHints, true, "positionHints default ON")
        cfg.contextAwareness.stepProtection = 0 // unrelated knob — let the test tools be cached

        // --- F3a through the real config: position hint renders in the list ---
        const ls = createSessionState()
        ls.contextAwareness.activated = true
        ls.contextAwareness.managementPhaseActive = true
        ls.managementPhaseEntryThisStep = true
        ls.phaseReason = "capacity-threshold"
        ls.managementListInitialized = false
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
        // CP-ctx-047 §3.6 — the production path captures this in `hooks.ts` immediately before
        // injection; a fixture calling the renderer directly has to stand in for that. What this
        // test still uniquely guards is unchanged: that `positionHints` is genuinely default-ON
        // through the REAL config shape, not a hand-built partial. The end-to-end capture-and-read
        // through the actual transform handler is guarded separately in
        // `tests/cp047-one-coordinate.test.ts`.
        //
        // CP-ctx-047 step 6: the hint was read back off the `<manageable-outputs>` render. It is
        // now read off `formatPositionHint` — the SHARED §3.6 consumer that the retired list and
        // the surviving promote confirmation both call, and the only one that reads the toggle.
        // So this still proves what it is here to prove: under the untouched production config a
        // hint genuinely renders, rather than being suppressed by a default nobody set.
        ls.transformGeneration++
        capturePresentationCoordinate(ls, lmsgs)
        assert.match(
            formatPositionHint("msg0001-aaaaaa", ls, cfg),
            /^ \(pos ~\d+%\)$/,
            "F3a position hint present under production defaults",
        )
        // NEGATIVE CONTROL, same state and same coordinate: the ONLY difference is the toggle, so
        // the positive above cannot be credited to a fixture that would have rendered a hint
        // regardless. Without this the assertion passes on an implementation that ignores config.
        const off = deepCloneConfig(defaultConfig)
        off.contextAwareness.positionHints = false
        assert.equal(formatPositionHint("msg0001-aaaaaa", ls, off), "")
    })
})



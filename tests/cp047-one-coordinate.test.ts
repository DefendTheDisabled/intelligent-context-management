/**
 * CP-ctx-047 §3.6 — ONE COORDINATE. Every `pos ~N%` surface reads the presented-array ordinal
 * captured for the current transform, never an ordinal derived from whatever array a caller
 * happened to hold.
 *
 * WHAT WAS WRONG. `formatPositionHint` derived `idx` from `messages.findIndex(...)` over its
 * argument, and its two callers pass different arrays: the list render runs inside the transform
 * and sees the PRESENTED transcript, while `icm-cmd promote` runs out of band over the RAW
 * IPC-fetched one. The two differ by omitted parents, generated carriers and withheld bodies, so
 * the same ref got two different numbers under one label — and not symmetrically: after
 * compression the raw index OVERSTATES the percentile, placing the item nearer the newest
 * messages than it is. `A discriminating promote` below is the test that fails if this regresses.
 *
 * WHY THIS NEEDED STATE RATHER THAN A PARAMETER. Nothing stored a presented-order coordinate: the
 * observation is built per transform and consumed immediately, and promote executes after it is
 * gone. So the fix is session state written during the transform and read by a handler outside it,
 * with an invalidation rule — and the rule is deliberately NOT case analysis over which mutations
 * move positions (appends leave earlier indices alone; management shifts them; the next operation
 * added would break any such policy). It is transform identity: `transformGeneration` advances at
 * the top of every transform, the coordinate is captured just before injection, and a coordinate
 * whose generation is behind was produced by a transform that is no longer the most recent.
 *
 * ABSENT AND STALE BOTH DISCLOSE, NEITHER REFUSES. §3.6 forbids silently substituting the raw
 * index; disclosure satisfies that. Refusing the promote would not — the hint is display, the
 * grant is the capability, and failing a real capability on transform timing the agent cannot see
 * is disproportionate.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { harness as nativeHarness } from "./host-v2-services-fixture"
import { SESSION as NATIVE_SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { readFileSync } from "node:fs"
import { createSessionState, resetSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { saveSessionState } from "../lib/state/persistence.js"
import {
    capturePresentationCoordinate,
    currentPresentationCoordinate,
    formatPositionHint,
} from "../lib/messages/utils.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { positionPct } from "../lib/commands/enumerate.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createKernelStepFixture as createChatMessageTransformHandler } from "./kernel-step-fixture"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const SES = "ses_test"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created: 1 }, ...PROMPT_FIELDS },
        parts: [{ type: "text", text: "user turn", id: id + "_p", messageID: id, sessionID: SES }],
    }
}
function makeAssistantTool(id: string, callID: string, tool = "bash", input: any = {}): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [
            { type: "tool", callID, tool, state: { status: "completed", input, output: "out" } },
        ],
    }
}
function makeAssistantText(id: string): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [{ type: "text", text: "thinking", id: id + "_p", messageID: id, sessionID: SES }],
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

/** The percentile arithmetic, spelled out so a fixture can prove it built a divergent case. */
function pct(idx: number, total: number): number {
    return Math.round((idx / Math.max(1, total - 1)) * 100)
}

const TASK_CALL_ID = "toolu_dcoord"
const TASK_REF = "msg0006-dcoord"
// A second, UNPROTECTED occurrence. `task` is in `protectedTools`, so it is exactly what promote
// needs (a grant is required) and exactly what the list cannot show — a list fixture built on it
// alone renders the starvation footer and asserts nothing about a position hint.
const BASH_CALL_ID = "toolu_bcoord"
const BASH_REF = "msg0010-bcoord"

/**
 * A promotable protected occurrence, plus the RAW array a command handler receives and the
 * PRESENTED array the model actually saw. The presented one is the raw one with its opening
 * exchange compressed away — the ordinary shape, and the one that moves the item's ordinal.
 */
function promoteFixture(): { state: any; raw: any[]; presented: any[] } {
    const state: any = createSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.toolParameters.set(TASK_CALL_ID, {
        tool: "task",
        parameters: { description: "subagent" },
        step: 0,
        tokenCount: 500,
    })
    state.messageRefs.byRawId.set("a_task", "msg0006")
    state.messageRefs.byRef.set("msg0006", "a_task")
    state.toolParameters.set(BASH_CALL_ID, {
        tool: "bash",
        parameters: { command: "echo coord" },
        step: 0,
        tokenCount: 100,
    })
    state.messageRefs.byRawId.set("a_bash", "msg0010")
    state.messageRefs.byRef.set("msg0010", "a_bash")

    const raw = [
        makeUserMessage("u0"),
        makeAssistantText("a1"),
        makeUserMessage("u1"),
        makeAssistantText("a2"),
        makeUserMessage("u2"),
        makeAssistantTool("a_task", TASK_CALL_ID, "task"),
        makeUserMessage("u3"),
        makeAssistantText("a4"),
        makeUserMessage("u4"),
        makeAssistantTool("a_bash", BASH_CALL_ID, "bash"),
        makeUserMessage("u5"),
    ]
    // Four leading messages omitted, exactly as a compress would present them.
    const presented = raw.slice(4)
    return { state, raw, presented }
}

describe("CP-ctx-047 §3.6 — the coordinate is captured, and it is the presented order", () => {
    it("capture stores the presented order under the CURRENT transform identity", () => {
        const state: any = createSessionState()
        assert.equal(state.presentationCoordinate, null, "a fresh session has captured nothing")
        assert.equal(state.transformGeneration, 0, "and its identity starts at zero")

        state.transformGeneration++
        capturePresentationCoordinate(state, [
            makeUserMessage("u0"),
            makeAssistantTool("a1", "toolu_aaaaaa"),
            makeUserMessage("u1"),
        ])
        const coordinate = currentPresentationCoordinate(state)
        assert.ok(coordinate, "the coordinate is current in the transform that captured it")
        assert.equal(coordinate.total, 3, "total is the presented length")
        assert.equal(coordinate.indexById.get("u0"), 0)
        assert.equal(coordinate.indexById.get("a1"), 1)
        assert.equal(coordinate.indexById.get("u1"), 2)
        assert.equal(coordinate.transformGeneration, state.transformGeneration)
    })

    it("STALENESS: a later transform identity retires the coordinate without erasing it", () => {
        const state: any = createSessionState()
        state.transformGeneration++
        capturePresentationCoordinate(state, [makeUserMessage("u0")])
        assert.ok(currentPresentationCoordinate(state), "current before the next transform")

        state.transformGeneration++
        assert.equal(currentPresentationCoordinate(state), null, "superseded coordinate refused")
        // The distinction the gate has to preserve: this is STALE, not ABSENT. If the gate cleared
        // the field instead of refusing it, the two causes would be indistinguishable, and a
        // diagnostic asking "was one ever captured?" could not be answered.
        assert.notEqual(state.presentationCoordinate, null, "the stale value is still recorded")
    })
})

describe("CP-ctx-047 §3.6 — presented, not raw", () => {
    it("A discriminating promote: the hint reports the PRESENTED percentile, not the raw one", async () => {
        const { state, raw, presented } = promoteFixture()

        // FIXTURE GUARD. A fixture whose two arrays put the item at the same percentile cannot
        // express the defect at all, and would pass against the pre-fix code. Assert the divergence
        // before asserting anything about the output.
        const rawIdx = raw.findIndex((m) => m.info.id === "a_task")
        const presentedIdx = presented.findIndex((m) => m.info.id === "a_task")
        const rawPct = pct(rawIdx, raw.length)
        const presentedPct = pct(presentedIdx, presented.length)
        assert.equal(rawPct, 50, "raw fixture ordinal")
        assert.equal(presentedPct, 17, "presented fixture ordinal")
        assert.notEqual(rawPct, presentedPct, "FIXTURE CANNOT EXPRESS THE DIFFERENCE")

        state.transformGeneration++
        capturePresentationCoordinate(state, presented)

        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: true }),
            logger: noopLogger,
            sessionId: SES,
            messages: raw, // the handler's own array: RAW, and it must not be measured against
            args: [TASK_REF],
        })

        assert.equal(result.success, true, "promote accepted")
        // CP-ctx-060 BLOCK 2a — promote is no longer a `pos` consumer at all, so what this test
        // discriminates has MOVED rather than been lost. The ONE-COORDINATE property is asserted
        // where it still lives (the helper reads the PRESENTED 17%, never the raw 50%), and the
        // new claim is that promote's row carries neither. Asserting the fixture's own premise
        // first is what keeps the negative non-degenerate — without it, "no pos on the line"
        // would pass on any fixture whose coordinate simply failed to resolve (§7 T-2).
        assert.match(
            formatPositionHint(TASK_REF, state, makeConfig({ positionHints: true })),
            /^ \(pos ~17%\)$/,
            "FIXTURE PREMISE: the helper still reads the PRESENTED ordinal, not the raw one",
        )
        assert.ok(!result.message.includes("pos"), "promote's row carries no position")
        assert.doesNotMatch(
            result.message,
            /17%|50%/,
            "neither the presented nor the raw ordinal reaches the line",
        )
    })

    // CP-ctx-047 step 6: the second consumer here WAS the `<manageable-outputs>` row, and the
    // FIXTURE GUARD above the assertion existed because the list wrapper rendered even over an
    // empty population — so an absent row could have made the percentile assertion pass or fail
    // for reasons unrelated to the coordinate. With the list gone, the "ONE coordinate" claim is
    // asserted against the two consumers that remain, and the guard's job disappears with the
    // wrapper: `positionPct` and `formatPositionHint` each return a value or an explicit nothing,
    // so there is no empty-container state that could fake either result.
    //
    // This is a STRONGER form of the same claim. The old pair proved promote and the list each
    // read A coordinate; this proves the two surviving consumers read THE SAME one, by asserting
    // both against one occurrence in one state — which is what §3.6 actually says.
    it("the same coordinate serves enumerate's row and promote's line alike", () => {
        const { state, presented } = promoteFixture()
        const messages = [...presented]
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)

        // 83% is the bash occurrence's PRESENTED ordinal (index 5 of 7 → 5/6). Paired with the
        // "both consumers OMIT" test below, which uses this identical fixture with NO coordinate
        // captured and gets nothing from either — so the number here is attributable to the stored
        // coordinate and to nothing else about the array.
        assert.equal(
            formatPositionHint("msg0010-bcoord", state, makeConfig({ positionHints: true })),
            " (pos ~83%)",
            "promote's consumer reads the presented ordinal",
        )
        assert.equal(
            positionPct(state, "a_bash"),
            83,
            "enumerate's consumer reads the SAME ordinal from the SAME coordinate",
        )
    })
})

describe("CP-ctx-047 §3.6 — an unavailable position renders nothing, on every caller", () => {
    /**
     * The absent-input case. Every position fixture in the suite supplied an array to measure, so
     * "no coordinate" was a shape no test could previously reach — and both callers have to answer
     * for it. A disclosing form (" (pos unavailable)") was implemented here first and reviewed out
     * — user ruling 2026-09-10 — so the answer is now the same on both: render nothing.
     *
     * These assert what SHOULD be on the line, not merely that the withdrawn string is absent.
     * `doesNotMatch(/\(pos unavailable\)/)` is TRIVIALLY TRUE once no such string exists anywhere
     * in the build, and would credit the omission for a suppression the deletion produced — the
     * same degenerate shape the `positionHints=false` tests were already caught in.
     */
    it("promote renders NO position when no coordinate was ever captured", async () => {
        const { state, raw } = promoteFixture()
        assert.equal(state.presentationCoordinate, null, "FIXTURE GUARD: nothing captured")

        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: true }),
            logger: noopLogger,
            sessionId: SES,
            messages: raw,
            args: [TASK_REF],
        })
        assert.equal(result.success, true, "the grant still lands — display never refuses a promote")
        assert.doesNotMatch(result.message, /\(pos /, "no position in any spelling, number or prose")
        // The PROPERTY survives CP-ctx-060 verbatim — the line must end clean, with no stray
        // separator, double space or dangling punctuation. Only the terminus moved: BLOCK 1
        // deletes the standing clause with no successor, so the row now ends at its last field.
        // This is §7 T-1's separator hygiene, asserted on the shape that actually ships.
        assert.doesNotMatch(result.message, /;\s*$/, "no dangling field separator")
        assert.doesNotMatch(result.message, /\s$/, "no trailing whitespace")
        assert.doesNotMatch(result.message, /;;|;\s{2,}/, "no doubled or padded separator")
    })

    it("promote renders NO position when the coordinate is stale", async () => {
        const { state, raw, presented } = promoteFixture()
        state.transformGeneration++
        capturePresentationCoordinate(state, presented)
        state.transformGeneration++ // a later transform ran and captured nothing

        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: true }),
            logger: noopLogger,
            sessionId: SES,
            messages: raw,
            args: [TASK_REF],
        })
        assert.equal(result.success, true)
        assert.doesNotMatch(result.message, /\(pos /, "no position in any spelling")
        // Load-bearing: staleness RETIRES the coordinate without erasing it, so 17% is genuinely
        // sitting in state and reachable. This asserts against a number the handler HAS.
        assert.doesNotMatch(result.message, /17%/, "and never reports the stale ordinal it still holds")
        assert.doesNotMatch(result.message, /;\s*$/, "the line still ends clean (BLOCK 1)")
        assert.doesNotMatch(result.message, /\s$/, "no trailing whitespace")
    })

    // CP-ctx-047 step 6: was "the list OMITS on the very state where promote discloses". Re-pointed
    // onto the two surviving consumers for the reason given on its partner above — and the ROW
    // fixture guard retires with the wrapper that made it necessary, not with the property.
    it("both consumers OMIT on the very state that would otherwise disclose", () => {
        const { state } = promoteFixture()
        assert.equal(state.presentationCoordinate, null, "FIXTURE GUARD: nothing captured")

        // Paired with "the same coordinate serves enumerate's row and promote's line alike", which
        // uses THIS SAME fixture and ref WITH a captured coordinate and gets `83`: the absence here
        // is attributable to the missing coordinate, not to consumers that never report one.
        assert.equal(
            formatPositionHint("msg0010-bcoord", state, makeConfig({ positionHints: true })),
            "",
            "no position in any spelling, and nothing manufactured",
        )
        assert.equal(positionPct(state, "a_bash"), null, "and enumerate states none either")
    })

    it("positionHints=false suppresses the hint, on a state that would otherwise render one", async () => {
        const { state, raw, presented } = promoteFixture()
        // Load-bearing: with no coordinate this assertion would pass against a disclosure too, so
        // the toggle would be credited for a suppression the missing coordinate produced.
        state.transformGeneration++
        capturePresentationCoordinate(state, presented)
        assert.ok(currentPresentationCoordinate(state), "FIXTURE GUARD: a hint is available")

        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: false }),
            logger: noopLogger,
            sessionId: SES,
            messages: raw,
            args: [TASK_REF],
        })
        assert.equal(result.success, true)
        assert.doesNotMatch(result.message, /\(pos /, "no position when the toggle is off")
        // The toggle must suppress to the SAME clean line the unavailable path produces, not to a
        // differently-truncated one.
        assert.doesNotMatch(result.message, /;\s*$/, "and the line still ends clean (BLOCK 1)")
        assert.doesNotMatch(result.message, /\s$/, "no trailing whitespace")
    })

    /**
     * CP-ctx-060 BLOCK 2a INVERTS this proof rather than retiring it. The old claim was that the
     * hint is a pure SUFFIX, so `bare + suffix === hinted`. Promote no longer renders a position in
     * ANY configuration — the caller is deleted — so the stronger claim now holds: the row is
     * byte-identical whether or not a coordinate was captured. That is precisely BLOCK 2a's stated
     * consequence, and it still fails on a trailing-separator artifact, which is what this test has
     * always been for.
     */
    it("the row is identical with and without a coordinate — position never reaches it", async () => {
        const run = async (withCoordinate: boolean) => {
            const { state, raw, presented } = promoteFixture()
            if (withCoordinate) {
                state.transformGeneration++
                capturePresentationCoordinate(state, presented)
            }
            const result = await handlePromote({
                client: {},
                state,
                config: makeConfig({ positionHints: true }),
                logger: noopLogger,
                sessionId: SES,
                messages: raw,
                args: [TASK_REF],
            })
            assert.equal(result.success, true)
            return result.message
        }

        const withCoordinate = await run(true)
        const without = await run(false)

        // FIXTURE PREMISE, so the equality below is attributable to promote ignoring the
        // coordinate rather than to a fixture that never captured one: the untouched helper DOES
        // yield a hint from this exact state, ref and config.
        const probe = promoteFixture()
        probe.state.transformGeneration++
        capturePresentationCoordinate(probe.state, probe.presented)
        assert.match(
            formatPositionHint(TASK_REF, probe.state, makeConfig({ positionHints: true })),
            /^ \(pos ~17%\)$/,
            "FIXTURE PREMISE: a captured coordinate really does yield a hint from the helper",
        )

        assert.equal(withCoordinate, without, "the coordinate changes nothing on promote's row")
        assert.ok(!withCoordinate.includes("pos"), "no position in either run")
        assert.doesNotMatch(withCoordinate, /\s$/, "and no trailing artifact where it used to sit")
    })

    /**
     * CP-ctx-060 RETIRES the property this test guarded, rather than moving it. There is no
     * `${hint}` on any success template — BLOCK 2a deletes the only production caller — and no
     * `${standing}` — BLOCK 1 deletes that helper with no successor. "Omission is clean" dissolves
     * with them: there is nothing left to omit.
     *
     * What replaces it is structural rather than textual, and stronger. The four branches no
     * longer compose their own templates at all; BLOCK 2 has them push fields into ONE
     * composition, so the suffix-ordering hazard this test policed cannot recur — a fifth branch
     * cannot strand a separator, because no branch writes a separator.
     */
    it("no promote success template carries a position or standing suffix", () => {
        const src = readFileSync(new URL("../lib/commands/promote.ts", import.meta.url), "utf8")

        // POSITIVE CONTROLS FIRST. The zeros below are only meaningful if this same read really
        // loaded the module and can still find what IS there — otherwise a failed read would
        // satisfy every absence claim for the wrong reason.
        assert.ok(src.length > 1000, "FIXTURE GUARD: promote.ts source loaded")
        assert.ok(
            src.includes('fields.join("; ")'),
            "FIXTURE GUARD: BLOCK 2's single row composition is present",
        )

        assert.equal(src.split("${hint}").length - 1, 0, "no branch interpolates a position hint")
        assert.equal(
            src.split("${standing}").length - 1,
            0,
            "no branch interpolates a standing anchor clause",
        )
        assert.ok(!src.includes("formatPositionHint"), "and the import went with the caller")
    })
})

describe("CP-ctx-047 §9 rows 7 and 14 — lifecycle and persistence", () => {
    function captured(): any {
        const state: any = createSessionState()
        state.sessionId = SES
        state.transformGeneration++
        capturePresentationCoordinate(state, [makeUserMessage("u0"), makeAssistantText("a1")])
        assert.ok(currentPresentationCoordinate(state), "FIXTURE GUARD: a coordinate exists")
        return state
    }

    it("resetSessionState clears the coordinate and ADVANCES the identity", () => {
        const state = captured()
        const before = state.transformGeneration
        resetSessionState(state)
        assert.equal(state.presentationCoordinate, null, "a new session inherits no order")
        assert.ok(
            state.transformGeneration > before,
            "identity advances rather than resetting — a reissued generation could validate a " +
                "record that outlived the reset, which is the one thing an identity must not do",
        )
    })

    it("resetOnCompaction clears the coordinate", () => {
        const state = captured()
        resetOnCompaction(state, noopLogger)
        assert.equal(
            state.presentationCoordinate,
            null,
            "compaction rewrites the transcript, so the captured order describes messages that " +
                "are no longer there",
        )
    })

    /**
     * The deliberate NON-clears. `manageableIdMap` is cleared at five lifecycle sites and the
     * coordinate at three; the two omissions are a decision, and pinning them here means a later
     * "fix" restoring symmetry fails a test that states the reason rather than silently costing
     * promote its hint.
     */
    it("phase boundaries deliberately do NOT clear it — a phase change does not reorder anything", () => {
        const exiting = captured()
        exiting.contextAwareness.managementPhaseActive = true
        exitManagementPhase(exiting)
        assert.ok(
            currentPresentationCoordinate(exiting),
            "closing a phase left the transcript exactly as it was; clearing here would invent " +
                "unavailability for a coordinate that is still true",
        )
    })

    it("row 14 — the coordinate is process-local and does not survive a save/restore round trip", async () => {
        const live = captured()
        live.sessionId = "ses_cp047_coordinate_roundtrip"
        const messages = [makeUserMessage("u0"), makeAssistantText("a1")]
        assert.equal(await saveSessionState(live, noopLogger, messages), true)

        const restored: any = createSessionState()
        restored.sessionId = live.sessionId
        assert.ok(await restoreFromPersistence(restored, live.sessionId, noopLogger, messages))
        assert.equal(
            restored.presentationCoordinate,
            null,
            "a restored session has not presented anything yet; manufacturing an order here " +
                "would be exactly the silent substitution §3.6 forbids",
        )
    })
})

// ================================================================
// The production path. Everything above drives the capture directly; these drive the REAL
// transform, which is the only thing that proves `hooks.ts` calls it at all — and where the
// staleness branch is shown to be REACHABLE rather than merely representable.
// ================================================================
const T_SES = "ses_cp047_coord_transform"
const PROVIDER = "provider-a"
const MODEL = "model-a"

function transformLogger(): any {
    const logger: any = {
        debug() {},
        info() {},
        warn() {},
        error() {},
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

function transformClient(): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: 1_000_000, output: 32_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
    }
}

function transformConfig(): any {
    const c = makeConfig({ positionHints: true })
    c.compactionAuto = false
    c.compactionReserved = 20_000
    c.snapshots = "off"
    c.contextAwareness.accumulationInterval = { cyclic: 0, optimize: 175_000 }
    // Unrelated knob, same use the incumbent F3a default-config test makes of it: this fixture's
    // only tool output sits in the newest step, which step protection would hold out of the list,
    // leaving nothing for a position hint to annotate.
    c.contextAwareness.stepProtection = 0
    c.contextAwareness.agentOverrides = {}
    c.contextAwareness.capacityListRefresh = true
    c.contextAwareness.manageableListCap = 40
    c.contextAwareness.topologyAtCheckpoint = false
    c.contextAwareness.overflowProtection = {
        enabled: true,
        safetyMargin: 2_000,
        operationalRoom: 4_000,
        deprioritizeBelowTokens: 100,
        maxWithheldOutputs: 16,
        reRunSafeTools: ["read", "grep", "glob", "list"],
        excludedTools: [],
    }
    return c
}

function transformState(): any {
    const s: any = createSessionState()
    s.sessionId = T_SES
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
    return s
}

function transformConversation(): any[] {
    return [
        {
            info: {
                id: "u1",
                sessionID: T_SES,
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
                sessionID: T_SES,
                role: "assistant",
                providerID: PROVIDER,
                modelID: MODEL,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: { input: 40_000, output: 500, reasoning: 0, cache: { read: 0, write: 12_000 } },
            },
            parts: [
                {
                    type: "text",
                    text: "REPLY ".repeat(30),
                    id: "a1_t",
                    messageID: "a1",
                    sessionID: T_SES,
                },
                {
                    type: "tool",
                    id: "p-read1",
                    callID: "call_coord0aaaaaa",
                    tool: "read",
                    messageID: "a1",
                    sessionID: T_SES,
                    state: {
                        status: "completed",
                        input: { filePath: "coord.txt" },
                        output: "COORD ".repeat(200),
                    },
                },
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: T_SES },
            ],
        },
        {
            info: {
                id: "u2",
                sessionID: T_SES,
                role: "user",
                time: { created: 4 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ type: "text", text: "CONTINUE ".repeat(30) }],
        },
    ]
}

describe("CP-ctx-047 §3.6 — the transform captures it (production path)", () => {
    it("a real transform stores a current coordinate, taken BEFORE injection", async () => {
        const state = transformState()
        const handler = createChatMessageTransformHandler(
            transformClient(),
            new Map([[T_SES, state]]),
            transformLogger(),
            transformConfig(),
        )
        const messages = transformConversation()
        await handler({}, { messages })

        assert.ok(messages.length > 3, "FIXTURE GUARD: the transform ran and injected carriers")
        const coordinate = currentPresentationCoordinate(state)
        assert.ok(coordinate, "no current coordinate — hooks.ts never captured one")
        assert.equal(coordinate.indexById.get("u1"), 0)
        assert.equal(coordinate.indexById.get("a1"), 1)
        assert.equal(coordinate.indexById.get("u2"), 2)
        // The discriminating half: capture sits at §2.1's pipeline point, BEFORE injection appends
        // this request's carriers. A capture moved after `insertManagementContext` would count them
        // and inflate every denominator, which `total === 3` while the array is longer refuses.
        assert.equal(coordinate.total, 3, "the captured order excludes ICM's own carriers")
        assert.ok(coordinate.total < messages.length, "and the array really did grow after it")
    })

    // CP-ctx-047 step 6: "the list rendered by that transform carries a percentile" is RETIRED
    // rather than re-pointed, because after the removal the property is no longer true of the
    // transform and there is nothing dishonest about saying so. Both surviving percentile
    // consumers are AGENT-INVOKED — `icm-cmd enumerate` and `icm-cmd promote` — so a transform
    // renders no `pos ~N%` at all. Re-pointing this at a carrier the transform does emit would
    // have meant inventing a claim, and asserting the absence would have been the degenerate
    // shape: trivially true, since nothing in the transform path can produce the string.
    //
    // The production-path property this test shared with its neighbour is UNCHANGED and still
    // guarded, split across the two halves it always really had:
    //   - THE TRANSFORM CAPTURES a current coordinate, before injection, from the presented order
    //     — "a real transform stores a current coordinate, taken BEFORE injection", directly above,
    //     including the `total === 3` assertion that refuses a capture sited after injection.
    //   - THE CONSUMERS READ IT, continuously and identically — the pair earlier in this file, and
    //     `tests/cp047-enumerate-rows.test.ts`'s "an early row reads low and the newest reads 100%"
    //     with its no-coordinate negative control.
    // What is genuinely gone is only the third link: a percentile rendered unprompted into the
    // request. That link no longer exists in the product.

    /**
     * REACHABILITY. The generation gate is only worth its weight if a transform can really run
     * without capturing, and one can: the refused-sidecar abort throws after the identity has
     * advanced. This is the difference between a guard and a guard that cannot fire — and it is
     * why the bump is sited at the top of the transform rather than beside the capture.
     */
    it("a native capture failure before injection leaves the previous coordinate stale", async () => {
        // R47: the sidecar throw is retired. The actual v2 driver contains a Core
        // read failure; the coordinate consumer must still reject the prior order.
        const h = await nativeHarness()
        try {
        await h.prepare()
        await h.driver.context(h.event("coordinate-warm"))
        const state = h.services.getState(NATIVE_SESSION)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        await h.driver.context(h.event("coordinate-good"))
        const first = state.presentationCoordinate
        assert.ok(currentPresentationCoordinate(state), "FIXTURE GUARD: captured on the good run")

        let failures = 0
        Object.defineProperty(h.context, "view", {
            value: async () => { failures++; throw new Error("injected Core read refusal") },
            configurable: true,
        })
        await h.driver.context(h.event("coordinate-failed"))
        assert.ok(failures > 0, "FIXTURE GUARD: the actual Core read failed")
        assert.ok(h.logs.includes("ICM row capture failed; row consumed"), "the actual driver contained the failure")

        assert.equal(
            state.presentationCoordinate,
            first,
            "the aborted transform captured nothing, so the old value is still in place",
        )
        assert.equal(
            currentPresentationCoordinate(state),
            null,
            "and it is refused — a transform ran that this order does not describe",
        )
        } finally { await h.close() }
    })
})

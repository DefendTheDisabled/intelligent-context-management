/**
 * CP-ctx-047 §7 item 7 — the `enumerate` HANDLER: its phase gate, its dispatch, and its log line.
 *
 * THE LOG LINE IS CONTRACT, NOT POLISH. §10.6's merge gate reads what agents report against the
 * debug log of commands actually issued, and the session transcript is no substitute: Bash is not
 * in `compress.protectedTools`, so compress can fold the command into a summary and prune can
 * remove the response. The real-management sessions the gate most wants are therefore the likeliest
 * to have erased their own usage record, which is exactly why the record has to live in the log.
 * These tests assert its FIELDS, not merely that something was logged.
 *
 * WHAT THE HANDLER MUST NOT DO is as load-bearing as what it must. It is a read: it admits no ref
 * (§4.2) and it must not set `cliManagementOccurredLastStep` the way `promote.ts:221` and
 * `queue-clear.ts:83` do — that flag resets the Tier-3 sunset counter, so setting it from a
 * diagnostic would silently extend management phases. Both are asserted below with the positive
 * control that the call actually succeeded, so neither passes by the handler having done nothing.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { handleEnumerate } from "../lib/commands/enumerate.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

const SES = "ses_cp047_handler"
const CALL_A = "toolu_01NFqKaaaa"

function capturingLogger() {
    const records: { message: string; data: any }[] = []
    const logger: any = {
        info(message: string, data?: any) {
            records.push({ message, data })
        },
        debug() {},
        warn() {},
        error() {},
    }
    return { logger, records }
}

function makeConfig(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            managementPhaseActive: true,
            managementCycleCount: 0,
            stepProtection: 4,
            positionHints: true,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const userMessage = (id: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: 1 } },
    parts: [{ type: "text", text: "a user turn with some prose in it", id: `${id}_p`, messageID: id, sessionID: SES }],
})

const assistantTool = (id: string, callID: string): any => ({
    info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
    parts: [
        {
            type: "tool",
            callID,
            tool: "bash",
            id: `${id}_t`,
            messageID: id,
            sessionID: SES,
            state: { status: "completed", input: { command: "npm test" }, output: "a tool output body" },
        },
    ],
})

/** A session in a management phase, carrying an AVAILABLE spine over a real census walk. */
function readyState(): any {
    const state: any = createSessionState()
    state.sessionId = SES
    state.transformGeneration++
    state.currentStep = 99
    state.contextAwareness.managementPhaseActive = true

    const presented = [userMessage("m_user"), assistantTool("m_tool", CALL_A)]
    // ONE binding, given to BOTH — see `cp047-enumerate-acceptance.test.ts` for why a second
    // `new Map()` literal would let the fixture disagree with itself about one observation.
    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
    })
    assert.equal(
        spine.kind,
        "available",
        "FIXTURE GUARD: the census completed and the counter resolved. An unavailable spine would " +
            "send every call below down the unavailable branch, where the page assertions would " +
            "pass while observing nothing",
    )
    state.observationSpine = spine
    state.toolParameters.set(CALL_A, { tool: "bash", parameters: { command: "npm test" } })
    state.messageRefs.byRawId.set("m_user", "msg0001")
    state.messageRefs.byRawId.set("m_tool", "msg0002")
    state.messageRefs.byRef.set("msg0001", "m_user")
    state.messageRefs.byRef.set("msg0002", "m_tool")
    state.presentationCoordinate = {
        transformGeneration: state.transformGeneration,
        indexById: new Map([["m_user", 0], ["m_tool", 1]]),
        total: 2,
    }
    return state
}

const completed = (records: { message: string; data: any }[]) =>
    records.filter((r) => r.message === "enumerate completed")

// ============================================================================
// A. The phase gate (U-6).
// ============================================================================

describe("CP-ctx-047 §4.1 — `enumerate` is management-gated", () => {
    it("refuses outside a management phase, and does NOT log a completed call", () => {
        const state = readyState()
        state.contextAwareness.managementPhaseActive = false
        const { logger, records } = capturingLogger()

        const result = handleEnumerate({ state, config: makeConfig(), logger, args: [] })

        assert.equal(result.success, false, "addresses and authority detail are not live in every phase")
        assert.match(result.message, /management phase/)
        assert.equal(
            completed(records).length,
            0,
            "a rejected call must not masquerade as a completed one, or §10.6's gate would count " +
                "commands that never ran",
        )
    })

    it("POSITIVE CONTROL: the same inputs inside a phase succeed", () => {
        const state = readyState()
        const { logger, records } = capturingLogger()
        const result = handleEnumerate({ state, config: makeConfig(), logger, args: [] })
        assert.equal(result.success, true, "so the refusal above is caused by the phase, not the fixture")
        assert.equal(completed(records).length, 1)
    })
})

// ============================================================================
// B. Dispatch — the views actually render.
// ============================================================================

describe("CP-ctx-047 §4.1 — the handler renders the view it was asked for", () => {
    it("the default view is messages, one row per presented message", () => {
        const state = readyState()
        const { logger } = capturingLogger()
        const result = handleEnumerate({ state, config: makeConfig(), logger, args: [] })

        assert.match(result.message, /^messages/, "the header names the view")
        assert.match(result.message, /msg0001/, "and the rows are messages")
        assert.match(result.message, /msg0002/)
        assert.match(result.message, /exhausted/, "a whole scope states no remainder (D-14)")
    })

    it("a class view renders occurrence rows with their computed refs", () => {
        const state = readyState()
        const { logger } = capturingLogger()
        const result = handleEnumerate({ state, config: makeConfig(), logger, args: ["tools"] })

        assert.match(result.message, /^tools/)
        assert.match(result.message, /msg0002-01NFqK/, "the ref is COMPUTED from the message's CallIDs")
    })

    it("an invalid selector is rejected and not logged as completed", () => {
        const state = readyState()
        const { logger, records } = capturingLogger()
        const result = handleEnumerate({ state, config: makeConfig(), logger, args: ["--band", "9"] })

        assert.equal(result.success, false)
        assert.equal(completed(records).length, 0)
    })

    it("a cursor mixed with a selector is rejected WITHOUT mutation (§4.3)", () => {
        const state = readyState()
        const { logger } = capturingLogger()
        const before = state.manageableIdMap.size

        const result = handleEnumerate({
            state,
            config: makeConfig(),
            logger,
            args: ["tools", "--after", "abc"],
        })

        assert.equal(result.success, false, "guessing which the agent meant would discard one of them")
        assert.equal(state.manageableIdMap.size, before, "and nothing was touched deciding that")
    })
})

// ============================================================================
// C. The log line's FIELDS (§7 item 7).
// ============================================================================

describe("CP-ctx-047 §7 item 7 — `enumerate completed` records what §10.6 compares against", () => {
    it("carries view, class, message-set presence, sort, limit, remainder and continuation", () => {
        const state = readyState()
        const { logger, records } = capturingLogger()

        handleEnumerate({
            state,
            config: makeConfig(),
            logger,
            args: ["tools", "msg0002", "--sort", "size", "--limit", "1"],
        })

        const rec = completed(records)[0]
        assert.ok(rec, "the record exists")
        assert.equal(rec.data.view, "tools")
        assert.equal(rec.data.class, "tools")
        assert.equal(rec.data.messageSetProvided, true, "whether a message set was given")
        assert.equal(rec.data.sort, "size")
        assert.equal(rec.data.limit, 1)
        assert.equal(rec.data.continuation, false, "this call followed no cursor")
        assert.equal(typeof rec.data.remainderReported, "boolean")
    })

    it("NEGATIVE CONTROL: an unnarrowed call records the conjugate values", () => {
        const state = readyState()
        const { logger, records } = capturingLogger()

        handleEnumerate({ state, config: makeConfig(), logger, args: [] })

        const rec = completed(records)[0]
        assert.equal(rec.data.view, "messages")
        assert.equal(rec.data.class, undefined, "`class` is recorded only when one was selected")
        assert.equal(rec.data.messageSetProvided, false)
        assert.equal(rec.data.sort, "position", "position is the default order (D-13)")
        assert.equal(rec.data.limit, undefined, "absent rather than a fabricated default")
        assert.equal(
            rec.data.remainderReported,
            false,
            "a whole scope reports no remainder — the field distinguishes that from a divided one",
        )
    })
})

// ============================================================================
// D. Non-interference — the handler observes and does not admit (§4.2, §4.4).
// ============================================================================

describe("CP-ctx-047 §4.2/§4.4 — enumerate adds no authority and moves no lifecycle flag", () => {
    it("leaves the admitted ref map, grants and queue untouched across repeated calls", () => {
        const state = readyState()
        const { logger } = capturingLogger()
        const mapBefore = state.manageableIdMap.size
        const grantsBefore = state.promotedCallIds.size
        const opsBefore = state.stagedOps.length

        const a = handleEnumerate({ state, config: makeConfig(), logger, args: ["tools"] })
        const b = handleEnumerate({ state, config: makeConfig(), logger, args: ["tools"] })

        assert.equal(a.success && b.success, true, "POSITIVE CONTROL: both calls really ran")
        assert.match(a.message, /msg0002-01NFqK/, "and really displayed a ref")
        assert.equal(
            state.manageableIdMap.size,
            mapBefore,
            "displaying a ref must not widen what the body tools accept (§4.2)",
        )
        assert.equal(state.promotedCallIds.size, grantsBefore)
        assert.equal(state.stagedOps.length, opsBefore)
    })

    it("does NOT set `cliManagementOccurredLastStep` — that would extend the phase", () => {
        const state = readyState()
        state.cliManagementOccurredLastStep = false
        const { logger } = capturingLogger()

        const result = handleEnumerate({ state, config: makeConfig(), logger, args: [] })

        assert.equal(result.success, true, "POSITIVE CONTROL: the call succeeded")
        assert.equal(
            state.cliManagementOccurredLastStep,
            false,
            "`queue-clear.ts:83` and `promote.ts:221` set this and reset the Tier-3 sunset " +
                "counter. A read that copied them would silently keep management phases open",
        )
    })
})

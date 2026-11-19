/**
 * CP-ctx-066 P6(b) — T6: promote decides the step hold at the tool call's own step, as the tool
 * cache does (§3.12, §4.3 item 4, EP-9).
 *
 * THE BOUNDARY. `stepChronology` gives a tool part after `[step-start, tool]` the INCREMENTED step,
 * and the tool cache ages the part by that step (`tool-cache.ts:87-102`). Promote used the step
 * standing when the part's MESSAGE began, one less. So at the last step the cache still holds an
 * output, promote called it not held and answered "present in the conversation but not addressable
 * by ref now; compress may still reach its containing message." — for an output compress refuses
 * too. This CP's own session reproduced it (§3.12).
 *
 * THE UNKNOWN STEP. Where no step can be determined, promote substituted 0, which counts as held
 * for a session's first four steps. An unknown step establishes no hold, so promote now gives its
 * not-addressable text; a step of 0 that the chronology actually records is tested like any other.
 *
 * These cases pin the not-addressable text for the first time.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { handlePromote } from "../lib/commands/promote.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { stepChronology } from "../lib/state/utils.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const SES = "ses_cp066_promote_boundary"

const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return logger
    },
}

/**
 * The pre-CP-ctx-067 protection (the shared legacy fixture), with a four-step hold: `apply_patch` and
 * `skill` are body-protected. Part A emptied the shipped lists, so this file sets them explicitly.
 */
function config(): any {
    const value: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    value.manageNotification = "off"
    value.snapshots = "off"
    value.contextAwareness.stepProtection = 4
    value.stepProtection.enabled = false
    return value
}

const user = (id: string, created: number, text: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created } },
    parts: [{ id: `${id}_t`, type: "text", text }],
})

const assistant = (id: string, created: number, parts: any[]): any => ({
    info: { id, sessionID: SES, role: "assistant", time: { created } },
    parts,
})

const stepStart = (id: string): any => ({ id, type: "step-start" })

const prose = (id: string): any => ({
    id,
    type: "text",
    text: "working through the task ".repeat(6),
})

const toolPart = (callID: string, tool: string): any => ({
    id: `p_${callID}`,
    type: "tool",
    callID,
    tool,
    state: {
        status: "completed",
        input: {},
        output: `OUTPUT ${callID} `.repeat(30),
        title: tool,
        metadata: {},
        time: { start: 1, end: 2 },
    },
})

/**
 * The transform's own preparation, driven directly: message refs, the step count every consumer
 * reads (`state.currentStep`), and the real tool-cache sync that decides admission.
 */
function ready(messages: any[], lastCompaction = 0): any {
    const state: any = createTestSessionState()
    state.sessionId = SES
    state.contextAwareness.managementPhaseActive = true
    state.lastCompaction = lastCompaction
    assignMessageRefs(state, messages)
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    syncToolCache(state, config(), logger, messages, new Set<string>())
    return state
}

async function promote(
    state: any,
    messages: any[],
    args: string[],
): Promise<{ success: boolean; message: string }> {
    return handlePromote({
        client: {},
        state,
        config: config(),
        logger,
        sessionId: SES,
        messages,
        args,
    })
}

function messageRef(state: any, messageId: string): string {
    const ref = state.messageRefs.byRawId.get(messageId)
    assert.ok(ref, `FIXTURE GUARD: ${messageId} has a message ref`)
    return ref
}

/** The compound ref admission, promotion and enumerate all mint for this output (D-11). */
function compoundRef(state: any, messages: any[], messageId: string, callID: string): string {
    const message = messages.find((m) => m.info.id === messageId)
    const siblings = message.parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID)
    return `${messageRef(state, messageId)}-${mintCallIdFragment(callID, siblings)}`
}

const heldLine = (ref: string): string =>
    `${ref}: delivered too recently to manage; step protection clears on its own, and promotion does not lift it.`
const notAddressableLine = (ref: string): string =>
    `${ref}: present in the conversation but not addressable by ref now; compress may still reach its containing message.`

const PATCH = "call_patchaaaaaa01"
const SKILL = "call_skillbbbbbb02"

/**
 * `a1` opens with a step-start, so its message begins at step 0 and both of its tool calls sit at
 * step 1. Each later message adds one step: `later` 3 puts the count at 4, the last step a
 * four-step hold still holds them (age 3); `later` 4 is the first step it no longer does.
 */
function boundary(later: number): any[] {
    const messages = [
        user("u1", 1, "start the task"),
        assistant("a1", 2, [
            stepStart("a1_s"),
            toolPart(PATCH, "apply_patch"),
            toolPart(SKILL, "skill"),
        ]),
    ]
    for (let i = 0; i < later; i++) {
        messages.push(assistant(`b${i}`, 3 + i, [stepStart(`b${i}_s`), prose(`b${i}_x`)]))
    }
    return messages
}

describe("CP-ctx-066 T6 — promote at the step hold's boundary", () => {
    it("a compound ref at the last held step gets the step-held text", async () => {
        const messages = boundary(3)
        const state = ready(messages)
        assert.equal(state.currentStep, 4, "PREMISE: four steps")
        assert.equal(
            state.toolParameters.has(PATCH),
            false,
            "PREMISE: the tool cache still holds it (age 3)",
        )
        const ref = compoundRef(state, messages, "a1", PATCH)
        const result = await promote(state, messages, [ref])
        assert.equal(result.success, false, result.message)
        assert.ok(result.message.includes(heldLine(ref)), result.message)
    })

    it("so does a body-protected output at that step reached through a message-ref expansion", async () => {
        const messages = boundary(3)
        const state = ready(messages)
        assert.equal(
            state.toolParameters.has(SKILL),
            false,
            "PREMISE: the tool cache still holds it (age 3)",
        )
        const result = await promote(state, messages, [messageRef(state, "a1")])
        assert.equal(result.success, false, result.message)
        assert.ok(
            result.message.includes(heldLine(compoundRef(state, messages, "a1", SKILL))),
            result.message,
        )
        assert.ok(
            result.message.includes(heldLine(compoundRef(state, messages, "a1", PATCH))),
            result.message,
        )
    })

    it("one step later neither is refused as held: once the cache admits them, both promote", async () => {
        const messages = boundary(4)
        const compound = ready(messages)
        assert.equal(compound.currentStep, 5, "PREMISE: five steps")
        assert.equal(
            compound.toolParameters.get(PATCH)?.step,
            1,
            "PREMISE: the cache admitted it at its own step",
        )
        const ref = compoundRef(compound, messages, "a1", PATCH)
        const single = await promote(compound, messages, [ref])
        assert.equal(single.success, true, single.message)
        assert.ok(
            single.message.startsWith(`Promoted for management:\n${ref}  apply_patch`),
            single.message,
        )
        assert.ok(!single.message.includes("delivered too recently"), single.message)

        const expansion = ready(messages)
        const whole = await promote(expansion, messages, [messageRef(expansion, "a1")])
        assert.equal(whole.success, true, whole.message)
        assert.ok(
            whole.message.includes(`${compoundRef(expansion, messages, "a1", SKILL)}  skill`),
            whole.message,
        )
        assert.ok(!whole.message.includes("delivered too recently"), whole.message)
    })

    it("PAIRED CONTROL: a step of 0 that the chronology records is held while fewer than four steps have passed", async () => {
        const RECORDED = "call_recordedcc03"
        const messages = [
            user("u1", 1, "start the task"),
            // No step-start precedes this tool part, so the chronology records it at step 0.
            assistant("a0", 2, [toolPart(RECORDED, "skill")]),
            assistant("a1", 3, [stepStart("a1_s"), prose("a1_x")]),
            assistant("a2", 4, [stepStart("a2_s"), prose("a2_x")]),
        ]
        const state = ready(messages)
        assert.equal(state.currentStep, 2, "PREMISE: two steps")
        const chronology = stepChronology(state, messages, new Set<string>(), {
            includeToolParts: true,
        })
        assert.equal(
            chronology.toolOccurrences.find((o) => o.part.callID === RECORDED)?.step,
            0,
            "PREMISE: the chronology records step 0 — a known step, not a missing one",
        )
        const ref = compoundRef(state, messages, "a0", RECORDED)
        const result = await promote(state, messages, [ref])
        assert.ok(result.message.includes(heldLine(ref)), result.message)
    })

    it("PAIRED CONTROL: an unknown step — its parent outside the model view — is not held, and gets the not-addressable text", async () => {
        const UNKNOWN = "call_unknownnd04"
        const messages = [
            // Created before the last compaction below, so it is outside the model view.
            assistant("a0", 1, [toolPart(UNKNOWN, "skill")]),
            user("u1", 3, "continue after compaction"),
            assistant("a1", 4, [stepStart("a1_s"), prose("a1_x")]),
        ]
        const state = ready(messages, 2)
        assert.equal(state.currentStep, 1, "PREMISE: one step, fewer than four")
        const chronology = stepChronology(state, messages, new Set<string>(), {
            includeToolParts: true,
        })
        assert.equal(
            chronology.toolOccurrences.some((o) => o.part.callID === UNKNOWN),
            false,
            "PREMISE: the chronology holds no step for a part outside the model view",
        )
        const ref = compoundRef(state, messages, "a0", UNKNOWN)
        const result = await promote(state, messages, [ref])
        assert.ok(result.message.includes(notAddressableLine(ref)), result.message)
    })
})

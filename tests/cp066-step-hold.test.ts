/**
 * CP-ctx-066 T2b — the step-hold helper (`lib/messages/step-hold.ts`) on its own.
 *
 * `isStepHeldToolRef` decides, for extract-distill and prune, whether a ref that missed the address
 * map or the tool cache names an output still inside the step hold. It must age an output exactly as
 * the tool cache does, and every question it cannot answer must come out "not held", so the caller
 * keeps the refusal it gave before.
 *
 * The body tools never reach the helper's duplicate-identity checks today: their active view refuses
 * the whole call on duplicate raw identity first (T2 pins that). So the checks are pinned here, in
 * shapes where the chronology ALONE would report a hold — a repeated call ID the chronology does not
 * track, and a repeated message ID only one copy of which is in the model view — which only the
 * helper's own raw-identity checks can catch.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { isStepHeldToolRef, toolOutputStep } from "../lib/messages/step-hold.js"
import { stepChronology } from "../lib/state/utils.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"

const SES = "ses_cp066_step_hold_helper"

const user = (id: string, created: number): any => ({
    info: { id, role: "user", sessionID: SES, time: { created } },
    parts: [{ id: `${id}_text`, type: "text", text: "an instruction" }],
})
const assistant = (id: string, created: number, parts: any[]): any => ({
    info: { id, role: "assistant", sessionID: SES, time: { created } },
    parts,
})
const step = (id: string): any => ({ id, type: "step-start" })
const tool = (id: string, callID: string): any => ({
    id,
    type: "tool",
    callID,
    tool: "read",
    state: {
        status: "completed",
        input: { filePath: `src/${callID}.ts` },
        output: `raw output of ${callID}`,
    },
})

interface HarnessOptions {
    steps?: number
    lastCompaction?: number
    resetActive?: boolean
}

function harness(messages: any[], options: HarnessOptions = {}) {
    const state: any = createTestSessionState()
    state.sessionId = SES
    state.lastCompaction = options.lastCompaction ?? 0
    state.resetActive = options.resetActive ?? false
    assignMessageRefs(state, messages)
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const omitted = compression.view.omittedMessageIds
    state.currentStep = stepChronology(state, messages, omitted).total
    const config = deepCloneConfig(defaultConfig)
    config.contextAwareness.stepProtection = options.steps ?? 4
    let walks = 0
    const chronology = () => {
        walks++
        return stepChronology(state, messages, omitted, { includeToolParts: true })
    }
    return {
        state,
        compression,
        walks: () => walks,
        ref: (messageId: string, fragment: string): string =>
            `${state.messageRefs.byRawId.get(messageId)}-${fragment}`,
        held: (ref: string, callID?: string): boolean =>
            isStepHeldToolRef({ state, config, compression, chronology, ref, callID }),
        stepOf: (messageId: string, callID: string) =>
            toolOutputStep(
                stepChronology(state, messages, omitted, { includeToolParts: true }),
                messageId,
                callID,
            ),
    }
}

/** Five steps. The output at step 1 has aged out of a four-step hold; the one at step 5 is held. */
const heldScenario = (): any[] => [
    user("u1", 1),
    assistant("a1", 2, [step("a1_s"), tool("a1_t", "call_agedout0001")]),
    assistant("a2", 3, [step("a2_s")]),
    assistant("a3", 4, [step("a3_s")]),
    assistant("a4", 5, [step("a4_s")]),
    assistant("a5", 6, [step("a5_s"), tool("a5_t", "call_heldnow0002")]),
]

describe("CP-ctx-066 T2b — isStepHeldToolRef", () => {
    it("answers true for a unique held output on both paths: a supplied call ID and a resolved ref", () => {
        const h = harness(heldScenario())
        assert.equal(h.state.currentStep, 5, "FIXTURE GUARD: five steps")
        const heldRef = h.ref("a5", "heldno")
        assert.equal(h.held(heldRef, "call_heldnow0002"), true, "supplied call ID")
        assert.equal(h.held(heldRef), true, "resolved ref")
        const agedRef = h.ref("a1", "agedou")
        assert.equal(
            h.held(agedRef, "call_agedout0001"),
            false,
            "CONTROL: four steps old, out of the hold",
        )
        assert.equal(h.held(agedRef), false, "CONTROL: on the resolved-ref path too")
    })

    it("answers false whenever no hold can be active, without walking the chronology", () => {
        const cases: Array<[string, HarnessOptions]> = [
            ["step protection 0", { steps: 0 }],
            ["a reset in progress", { resetActive: true }],
        ]
        for (const [label, options] of cases) {
            const h = harness(heldScenario(), options)
            const heldRef = h.ref("a5", "heldno")
            assert.equal(h.held(heldRef, "call_heldnow0002"), false, `${label}: supplied call ID`)
            assert.equal(h.held(heldRef), false, `${label}: resolved ref`)
            assert.equal(h.walks(), 0, `${label}: the shortcut answers before any walk`)
        }
    })

    it("answers false for a ref that resolves to no output, or a supplied call ID not in the transcript", () => {
        const h = harness(heldScenario())
        assert.equal(
            h.held(h.ref("a5", "nomatch")),
            false,
            "no output of that message matches the fragment",
        )
        assert.equal(h.held("msg9999-heldno"), false, "no message has that ref")
        assert.equal(
            h.held(h.ref("a5", "heldno"), "call_notintranscript"),
            false,
            "the supplied call ID names nothing",
        )
    })

    it("answers false on each path when the call ID repeats in another message, where the chronology alone reports a hold", () => {
        const messages = [
            user("u1", 1),
            assistant("a1", 2, [step("a1_s")]),
            assistant("a2", 3, [step("a2_s")]),
            assistant("a3", 4, [step("a3_s"), tool("a3_t", "call_repeated0003")]),
            assistant("a4", 5, [step("a4_s"), tool("a4_t", "call_repeated0003")]),
            assistant("a5", 6, [step("a5_s"), tool("a5_t", "call_heldnow0002")]),
        ]
        const h = harness(messages)
        assert.ok(
            h.compression.raw.duplicateToolCallIds.has("call_repeated0003"),
            "FIXTURE GUARD: the raw index records the repeat",
        )
        assert.equal(
            h.stepOf("a3", "call_repeated0003"),
            3,
            "FIXTURE GUARD: the chronology gives the first copy a held step",
        )
        assert.equal(h.stepOf("a4", "call_repeated0003"), 4, "FIXTURE GUARD: and the second copy")
        const repeatedRef = h.ref("a4", "repeat")
        assert.equal(h.held(repeatedRef, "call_repeated0003"), false, "supplied call ID")
        assert.equal(
            h.held(repeatedRef),
            false,
            "resolved ref: the resolver matches a fragment among ONE parent's siblings, so it succeeds for a repeated call ID",
        )
        assert.equal(
            h.held(h.ref("a5", "heldno")),
            true,
            "POSITIVE CONTROL: a unique held output in the same transcript",
        )
    })

    it("answers false on each path when the parent's ID repeats in the raw transcript, though the chronology sees one copy", () => {
        const messages = [
            // The first copy of `m_twice` was natively compacted, so it is outside the model view:
            // the chronology sees only the second copy and does not call the message ambiguous.
            // Only the raw index knows the ID repeats.
            assistant("m_twice", 1, [step("old_s"), tool("old_t", "call_oldcopy0004")]),
            user("u1", 11),
            assistant("a1", 12, [step("a1_s")]),
            assistant("a2", 13, [step("a2_s")]),
            assistant("m_twice", 14, [step("new_s"), tool("new_t", "call_newcopy0005")]),
            assistant("a3", 15, [step("a3_s"), tool("a3_t", "call_heldnow0002")]),
        ]
        const h = harness(messages, { lastCompaction: 10 })
        assert.ok(
            h.compression.raw.duplicateMessageIds.has("m_twice"),
            "FIXTURE GUARD: the raw index records the repeat",
        )
        assert.equal(
            h.stepOf("m_twice", "call_newcopy0005"),
            3,
            "FIXTURE GUARD: the chronology sees one copy and gives its output a step inside the hold",
        )
        const newRef = h.ref("m_twice", "newcop")
        assert.equal(h.held(newRef, "call_newcopy0005"), false, "supplied call ID")
        assert.equal(h.held(newRef), false, "resolved ref")
        assert.equal(
            h.held(h.ref("a3", "heldno")),
            true,
            "POSITIVE CONTROL: a unique held output in the same transcript",
        )
    })

    it("answers false for an unknown step: an output whose message is outside the model view", () => {
        const messages = (): any[] => [
            assistant("m_old", 5, [step("old_s"), tool("old_t", "call_outofview06")]),
            user("u1", 11),
            assistant("a1", 12, [step("a1_s"), tool("a1_t", "call_heldnow0002")]),
        ]
        const compacted = harness(messages(), { lastCompaction: 10 })
        const oldRef = compacted.ref("m_old", "outofv")
        assert.equal(compacted.held(oldRef, "call_outofview06"), false, "supplied call ID")
        assert.equal(
            compacted.held(oldRef),
            false,
            "resolved ref: the raw transcript still resolves it",
        )
        assert.equal(
            compacted.held(compacted.ref("a1", "heldno")),
            true,
            "POSITIVE CONTROL: the in-view output is held",
        )

        // PAIRED CONTROL: the same transcript with the message back in view. Its output is one step
        // old, inside the hold, so the "not held" above is the unknown step and nothing else.
        const inView = harness(messages(), { lastCompaction: 0 })
        assert.equal(inView.held(inView.ref("m_old", "outofv"), "call_outofview06"), true)
        assert.equal(inView.held(inView.ref("m_old", "outofv")), true)
    })
})

describe("CP-ctx-066 T2b — toolOutputStep", () => {
    it("answers undefined for an ambiguous message and for a part outside the model view", () => {
        const state: any = createTestSessionState()
        state.lastCompaction = 10
        const messages: any[] = [
            assistant("m_old", 5, [step("old_s"), tool("old_t", "call_outofview06")]),
            user("u1", 11),
            assistant("m_twice", 12, [step("t1_s"), tool("t1_t", "call_twicefirst7")]),
            assistant("m_twice", 13, [step("t2_s"), tool("t2_t", "call_twicesecnd8")]),
            assistant("m_other", 14, [step("o_s"), tool("o_t", "call_otherone009")]),
        ]
        const chronology = stepChronology(state, messages, new Set<string>(), {
            includeToolParts: true,
        })
        assert.ok(
            chronology.ambiguousMessageIds.has("m_twice"),
            "FIXTURE GUARD: both copies are in view",
        )
        assert.ok(
            chronology.toolOccurrences.some((o) => o.messageId === "m_twice"),
            "FIXTURE GUARD: the chronology recorded the ambiguous message's parts",
        )
        assert.equal(
            toolOutputStep(chronology, "m_twice", "call_twicefirst7"),
            undefined,
            "an ambiguous message has no single step",
        )
        assert.equal(
            toolOutputStep(chronology, "m_twice", "call_twicesecnd8"),
            undefined,
            "for either copy",
        )
        assert.equal(
            toolOutputStep(chronology, "m_old", "call_outofview06"),
            undefined,
            "a part outside the model view",
        )
        assert.equal(
            toolOutputStep(chronology, "m_other", "call_otherone009"),
            3,
            "POSITIVE CONTROL: an unambiguous in-view part",
        )
        assert.equal(
            toolOutputStep(chronology, "m_other", "call_twicefirst7"),
            undefined,
            "a call ID from another message is not this message's part",
        )
    })
})

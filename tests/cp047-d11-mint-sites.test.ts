import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { admitManageableCallID } from "../lib/messages/inject.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"

/**
 * CP-ctx-047 D-11 — the mint's uniqueness domain is the MESSAGE's outputs (§4.2).
 *
 * WHY THIS FILE EXISTS: A MUTATION SURVIVED. Changing admission's mint from
 * `mintCallIdFragment(callID, toolCallIDsOf(containing))` to `mintCallIdFragment(callID, [callID])`
 * — scoping uniqueness to the output itself instead of to its message — killed NOTHING across the
 * 3,802-test suite. That substitution is the exact defect D-11 repairs, and it is the property
 * §4.2 rests its whole identity story on ("a tool output's ref is a pure function of its message's
 * CallIDs"), so leaving it unpinned would have shipped the central claim unguarded.
 *
 * The reason the suite was blind is structural rather than an oversight: every pre-existing
 * fixture gives a message ONE tool output, and with one output the two domains are identical. A
 * fixture that cannot express a difference cannot test for it — so the fixture, not the assertion,
 * is what had to change. These scenes carry TWO outputs whose prefix-stripped CallIDs share their
 * first six characters, which is the smallest shape in which "the message's outputs" and "this
 * output alone" give different answers.
 */

const COLLIDER_A = "toolu_01NFqKaaaa"
const COLLIDER_B = "toolu_01NFqKbbbb"

/** One assistant message carrying two outputs that share a six-character stripped prefix. */
function sharedPrefixScene() {
    const messages: any[] = [
        {
            info: { id: "a_multi", role: "assistant" },
            parts: [
                { type: "tool", tool: "read", callID: COLLIDER_A, state: {} },
                { type: "tool", tool: "read", callID: COLLIDER_B, state: {} },
            ],
        },
    ]
    const state: any = createSessionState()
    state.messageRefs.byRawId.set("a_multi", "msg0005")
    return { state, messages }
}

describe("CP-ctx-047 D-11 — admission mints from the message, not from the output alone", () => {
    it("a SIBLING forces the lengthening — two outputs, two distinct refs, two map slots", () => {
        const { state, messages } = sharedPrefixScene()
        const refA = admitManageableCallID(state, COLLIDER_A, messages)
        const refB = admitManageableCallID(state, COLLIDER_B, messages)

        assert.equal(refA, "msg0005-01NFqKa")
        assert.equal(refB, "msg0005-01NFqKb")
        assert.notEqual(refA, refB, "distinct outputs never share a ref")

        // The map is where the retired rule lost data: it minted the same fragment twice and the
        // second `set()` overwrote the first, leaving one output unaddressable while the build log
        // still showed two lines.
        assert.equal(state.manageableIdMap.size, 2, "two outputs occupy two slots, not one")
        assert.equal(state.manageableIdMap.get(refA!), COLLIDER_A)
        assert.equal(state.manageableIdMap.get(refB!), COLLIDER_B)
    })

    it("ORDER-INDEPENDENT: admitting the second output first yields the same two refs", () => {
        // The retired rule was order-dependent by construction — it asked what had already been
        // admitted. Asking the message instead makes admission order irrelevant, which is what
        // lets a later capacity append agree with the initial build.
        const { state, messages } = sharedPrefixScene()
        const refB = admitManageableCallID(state, COLLIDER_B, messages)
        const refA = admitManageableCallID(state, COLLIDER_A, messages)
        assert.equal(refA, "msg0005-01NFqKa")
        assert.equal(refB, "msg0005-01NFqKb")
        assert.equal(state.manageableIdMap.size, 2)
    })

    it("admission computes exactly what the shared mint computes for that message", () => {
        // §4.2's "every surface computes the same displayed ref with no issuance record": the
        // production path and the shared helper must not be able to disagree.
        const { state, messages } = sharedPrefixScene()
        const siblings = [COLLIDER_A, COLLIDER_B]
        assert.equal(
            admitManageableCallID(state, COLLIDER_A, messages),
            `msg0005-${mintCallIdFragment(COLLIDER_A, siblings)}`,
        )
        assert.equal(
            admitManageableCallID(state, COLLIDER_B, messages),
            `msg0005-${mintCallIdFragment(COLLIDER_B, siblings)}`,
        )
    })

    it("re-admitting an already-mapped output returns its existing ref rather than re-minting", () => {
        const { state, messages } = sharedPrefixScene()
        const first = admitManageableCallID(state, COLLIDER_A, messages)
        const again = admitManageableCallID(state, COLLIDER_A, messages)
        assert.equal(again, first)
        assert.equal(state.manageableIdMap.size, 1)
    })

    it("NEGATIVE CONTROL: a lone output in its own message still mints at the floor", () => {
        // This is what makes the assertions above discriminating rather than a blanket change:
        // the lengthening must be CAUSED by the sibling. Without this control, a mint that always
        // returned seven characters would satisfy every test above.
        const messages: any[] = [
            {
                info: { id: "a_one", role: "assistant" },
                parts: [{ type: "tool", tool: "read", callID: COLLIDER_A, state: {} }],
            },
        ]
        const state: any = createSessionState()
        state.messageRefs.byRawId.set("a_one", "msg0006")
        assert.equal(admitManageableCallID(state, COLLIDER_A, messages), "msg0006-01NFqK")
    })

    it("an output whose message has no allocated ref admits to nothing", () => {
        const { messages } = sharedPrefixScene()
        const state: any = createSessionState() // byRawId deliberately unseeded
        assert.equal(admitManageableCallID(state, COLLIDER_A, messages), null)
        assert.equal(state.manageableIdMap.size, 0)
    })
})

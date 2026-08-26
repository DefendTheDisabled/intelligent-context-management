import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    extractFragment,
    parseCompoundRef,
    isCompoundRef,
    isMessageRef,
    compoundRefFragmentKind,
} from "../lib/messages/utils.js"
import {
    classifyCompoundRefFragment,
    exposedRegionTagCollides,
    exposedRegionTagsAreWellFormed,
    formatMessageRef,
    parseMessageRef,
} from "../lib/ref-grammar.js"
import { EXPOSED_ASYNC_REGION_TAGS } from "../lib/messages/async-task-return.js"
import { assignMessageRefs } from "../lib/message-ids.js"

// ================================================================
// extractFragment — Call ID → fragment for compound ref construction
// ================================================================
describe("extractFragment", () => {
    it("Anthropic callID with toolu_ prefix → strips prefix, takes first 6 chars", () => {
        assert.equal(extractFragment("toolu_01NFqKabcdefghij"), "01NFqK")
    })

    it("OpenAI callID with call_ prefix → strips prefix, takes first 6 chars", () => {
        assert.equal(extractFragment("call_abcdef123456"), "abcdef")
    })

    it("unknown prefix → uses last 6 chars", () => {
        assert.equal(extractFragment("unknown_abcdef123456"), "123456")
    })

    it("short callID (< 6 chars after prefix) → returns what's available", () => {
        assert.equal(extractFragment("toolu_abc"), "abc")
    })

    it("custom length parameter (8 chars for collision extension)", () => {
        assert.equal(extractFragment("toolu_01NFqKmnopqrst", 8), "01NFqKmn")
    })

    it("empty string edge case", () => {
        assert.equal(extractFragment(""), "")
    })

    it("exact prefix with nothing after → empty string", () => {
        assert.equal(extractFragment("toolu_"), "")
    })

    it("call_ prefix with exactly 6 chars after", () => {
        assert.equal(extractFragment("call_abcdef"), "abcdef")
    })

    it("no recognized prefix with short string → returns all (last N)", () => {
        assert.equal(extractFragment("abc"), "abc")
    })
})

// ================================================================
// parseCompoundRef — Decompose compound ref into components
// ================================================================
describe("parseCompoundRef", () => {
    it("valid compound ref msg0005-01NFqK → parses correctly", () => {
        const result = parseCompoundRef("msg0005-01NFqK")
        assert.deepEqual(result, {
            messageRef: "msg0005",
            fragment: "01NFqK",
        })
    })

    it("valid with 5-digit message msg10000-abcdef", () => {
        const result = parseCompoundRef("msg10000-abcdef")
        assert.deepEqual(result, {
            messageRef: "msg10000",
            fragment: "abcdef",
        })
    })

    it("valid with 8-char fragment (collision extension)", () => {
        const result = parseCompoundRef("msg0005-01NFqKmn")
        assert.deepEqual(result, {
            messageRef: "msg0005",
            fragment: "01NFqKmn",
        })
    })

    it("invalid — no hyphen → null", () => {
        assert.equal(parseCompoundRef("msg0005abcdef"), null)
    })

    it("invalid — no msg prefix → null", () => {
        assert.equal(parseCompoundRef("ref0005-abcdef"), null)
    })

    it("invalid — fragment too short (< 6 chars) → null", () => {
        assert.equal(parseCompoundRef("msg0005-abc"), null)
    })

    it("invalid — empty string → null", () => {
        assert.equal(parseCompoundRef(""), null)
    })

    it("invalid — fragment too long (> 8 chars) → null", () => {
        assert.equal(parseCompoundRef("msg0005-abcdefghi"), null)
    })

    it("invalid — message ref too short (< 4 digits) → null", () => {
        assert.equal(parseCompoundRef("msg05-abcdef"), null)
    })
})

// ================================================================
// isCompoundRef — Validate compound ref format
// ================================================================
describe("isCompoundRef", () => {
    it("valid refs → true", () => {
        assert.equal(isCompoundRef("msg0005-01NFqK"), true)
        assert.equal(isCompoundRef("msg10000-abcdef"), true)
        assert.equal(isCompoundRef("msg0005-01NFqKmn"), true) // 8-char fragment
    })

    it("message-only refs (msg0005) → false", () => {
        assert.equal(isCompoundRef("msg0005"), false)
    })

    it("random strings → false", () => {
        assert.equal(isCompoundRef("hello"), false)
        assert.equal(isCompoundRef(""), false)
        assert.equal(isCompoundRef("ref0005-abcdef"), false)
    })

    it("too-short fragment → false", () => {
        assert.equal(isCompoundRef("msg0005-abc"), false)
    })
})

// ================================================================
// isMessageRef — Validate message-level ref format (no fragment)
// ================================================================
describe("isMessageRef", () => {
    it("valid message refs → true", () => {
        assert.equal(isMessageRef("msg0005"), true)
        assert.equal(isMessageRef("msg10000"), true)
    })

    it("compound refs → false", () => {
        assert.equal(isMessageRef("msg0005-01NFqK"), false)
    })

    it("empty/random → false", () => {
        assert.equal(isMessageRef(""), false)
        assert.equal(isMessageRef("hello"), false)
        assert.equal(isMessageRef("msg"), false)
    })

    it("too few digits (< 4) → false", () => {
        assert.equal(isMessageRef("msg05"), false)
    })

    /**
     * A-6 REWRITE (CP-040 §3.2.1). This assertion previously read
     * `assert.equal(isMessageRef("msg100000"), false)` under the title "too many digits (> 5)".
     *
     * THE DISCRIMINATION. What it pinned was the OLD ceiling: `MESSAGE_REF_MAX_INDEX = 9999` made
     * four digits the only allocatable width, and the helper's independent `msg\d{4,5}` admitted a
     * fifth for no reason any allocation could produce. Six digits were "too many" because the
     * scheme could not reach them. §3.2.1 supersedes exactly that: the width WIDENS ON CROSSING —
     * five digits at 10000, six at 100000 — so `msg100000` is now the canonical ref for index
     * 100000 rather than an over-long spelling of nothing.
     *
     * REWRITTEN TO THE SPECIFIED BEHAVIOUR, NOT TO WHAT PASSES. The specification is not "accept
     * more digits"; it is "accept exactly the canonical rendering of an index". So the control
     * below is the half that must STILL fail — an over-padded spelling — because a predicate that
     * merely said `true` to any digit run would satisfy the first assertion and destroy the
     * canonical-form rule with it.
     */
    it("A-6: six digits are the CANONICAL ref past 100000 — but padding is still rejected", () => {
        assert.equal(isMessageRef("msg100000"), true, "index 100000 renders six digits")
        assert.equal(isMessageRef("msg10000"), true, "index 10000 renders five")
        assert.equal(isMessageRef("msg0042"), true, "index 42 still renders four")

        // CONTROL — the widening must not become "any digit run". One index, one spelling.
        assert.equal(isMessageRef("msg00042"), false, "over-padded msg0042 is not canonical")
        assert.equal(isMessageRef("msg000000"), false, "over-padded msg0000 is not canonical")
        assert.equal(isMessageRef("msg0100000"), false, "over-padded msg100000 is not canonical")
    })
})

// ================================================================
// CP-040 §3.2 / §3.2.1 — ONE grammar: the widened message component and the
// two-alternative fragment production
// ================================================================

/**
 * THE PRE-CP PRODUCTIONS, quoted here as literals rather than imported.
 *
 * §10.4 requires these tests be MUTATION-SENSITIVE rather than vacuous: it is not enough to assert
 * that `msg0042-task_result` parses now — the test must show that it did NOT parse before, or it
 * proves nothing about the change. These two literals are the exact productions current source
 * carried at `lib/messages/utils.ts:519,528` and `lib/message-ids.ts:7`. They are the discriminator,
 * and they are deliberately duplicated rather than referenced: a copy cannot be silently updated
 * along with the implementation.
 */
const PRE_CP_COMPOUND_REF = /^(msg\d{4,5})-([a-zA-Z0-9]{6,8})$/
const PRE_CP_MESSAGE_REF = /^msg(\d{4})$/

describe("CP-040 §3.2 — the fragment production admits an exposed region tag", () => {
    it("both exposed region refs parse, and BOTH were rejected before", () => {
        for (const tag of ["task_result", "task_error"]) {
            const ref = `msg0042-${tag}`
            assert.equal(
                PRE_CP_COMPOUND_REF.test(ref),
                false,
                `discrimination: ${ref} was rejected by the pre-CP production`,
            )
            assert.deepEqual(
                parseCompoundRef(ref),
                { messageRef: "msg0042", fragment: tag },
                `${ref} parses now`,
            )
            assert.equal(isCompoundRef(ref), true)
            assert.equal(compoundRefFragmentKind(ref), "region")
        }
    })

    it("a CallID fragment still classifies as a CallID, not a region", () => {
        assert.equal(compoundRefFragmentKind("msg0005-01NFqK"), "call-id")
        assert.equal(compoundRefFragmentKind("msg0005-01NFqKmn"), "call-id")
    })

    /**
     * §10.4: "the two fragment alternatives are disjoint by construction ... on both independent
     * counts — length and character class."
     */
    it("no minted CallID fragment can equal an exposed region tag — both counts", () => {
        // COUNT 1 — LENGTH. `extractFragment` slices at most `length` characters (6, or 8 on a
        // same-message collision), and every exposed tag is longer than 8. Equality is impossible
        // whatever bytes the callID happens to carry — which is what makes this count decisive on
        // its own, independently of count 2.
        const minted = [
            extractFragment("toolu_task_resultXXXX"),
            extractFragment("toolu_task_resultXXXX", 8),
            extractFragment("call_task_error12345"),
            extractFragment("call_task_error12345", 8),
            extractFragment("task_result"),
            extractFragment("task_error"),
        ]
        for (const fragment of minted) {
            assert.ok(fragment.length <= 8, `minted fragment ${fragment} is within the ceiling`)
            assert.equal(
                EXPOSED_ASYNC_REGION_TAGS.includes(fragment),
                false,
                `minted fragment ${fragment} is not an exposed region tag`,
            )
        }
        for (const tag of EXPOSED_ASYNC_REGION_TAGS) {
            assert.ok(tag.length > 8, `${tag} exceeds the CallID ceiling`)
        }

        // COUNT 2 — CHARACTER CLASS. This is a property of the PRODUCTION, not of the mint: the
        // CallID alternative excludes `_`, so no exposed tag can satisfy it. Stating it as "minted
        // fragments carry no underscore" would be FALSE — see the next test.
        for (const tag of EXPOSED_ASYNC_REGION_TAGS) {
            assert.equal(/^[a-zA-Z0-9]{6,8}$/.test(tag), false, `${tag} fails the CallID class`)
        }
    })

    /**
     * A MINTED FRAGMENT CAN CONTAIN AN UNDERSCORE, and the first draft of the test above wrongly
     * asserted otherwise. `extractFragment` slices raw callID bytes; for `toolu_task_resultXXXX` it
     * yields `task_r`. That fragment satisfies the REGION alternative and not the CallID one, so
     * the grammar classifies it `"region"` even though the list minted it from a CallID.
     *
     * THIS IS A CONSTRAINT ON RESOLUTION, RECORDED HERE SO IT IS NOT REDISCOVERED AS A BUG.
     * `compoundRefFragmentKind` is a hint for choosing REJECTION TEXT, never an authority for
     * dispatch. Resolution must try the concrete lookups — the manageable map first, then the
     * classified message's exposed regions — and let the target that actually exists decide. A
     * resolver that dispatched on the grammar's kind alone would tell an agent that a legitimately
     * listed tool output "exposes no region named task_r".
     *
     * Note the direction of the change: pre-CP the same ref did not parse AT ALL (the CallID
     * production rejects `_`), so such a listed target was simply unreachable. Lookup-ordered
     * resolution makes it reachable; kind-dispatch would make it mis-rejected.
     */
    it("a minted fragment MAY carry an underscore — resolution must not dispatch on kind", () => {
        const minted = extractFragment("toolu_task_resultXXXX")
        assert.equal(minted, "task_r")
        assert.equal(classifyCompoundRefFragment(minted), "region", "the grammar reads it as a tag")
        assert.equal(EXPOSED_ASYNC_REGION_TAGS.includes(minted), false, "but it is not exposed")
        // Pre-CP it did not parse at all — so nothing regressed; reach was ADDED.
        assert.equal(PRE_CP_COMPOUND_REF.test(`msg0042-${minted}`), false)
        assert.notEqual(parseCompoundRef(`msg0042-${minted}`), null)
    })

    /**
     * §10.4's mutation-sensitive negative: "a single permissive range replacing the disjunction
     * would admit a collision, so an implementation that loosens the class instead of adding an
     * alternative fails this test."
     *
     * This is not a thought experiment — the first draft of this change wrote alternative 2 as
     * `^[a-z][a-z0-9_]*$`, which is exactly such a loosening, and these four refs are the ones it
     * silently re-admitted. `abc` and `abcdefghi` are the CallID production's own floor and ceiling
     * violations; a permissive alternative repeals both.
     */
    it("LOOSENING NEGATIVE: a permissive range would re-admit every malformed CallID fragment", () => {
        const loosened = /^[a-z][a-z0-9_]*$/
        for (const bad of ["abc", "abcdefghi", "toolongfragment"]) {
            assert.equal(loosened.test(bad), true, `the loosened range WOULD admit ${bad}`)
            assert.equal(
                parseCompoundRef(`msg0005-${bad}`),
                null,
                `the shipped disjunction rejects msg0005-${bad}`,
            )
        }
        // ...while still admitting what the disjunction is FOR.
        assert.notEqual(parseCompoundRef("msg0005-task_result"), null)
    })

    /**
     * §10.4: "unexposed tags do not resolve ... each is an ordinary unresolved ref rather than an
     * error." `summary` is the load-bearing case — seven bare alphanumerics, so it parses as a
     * CallID FRAGMENT and resolves to nothing, which is the truthful outcome.
     */
    it("unexposed envelope elements are not region refs", () => {
        assert.equal(compoundRefFragmentKind("msg0042-summary"), "call-id")
        assert.equal(parseCompoundRef("msg0042-task"), null, "below the CallID floor, no underscore")
        assert.equal(classifyCompoundRefFragment("summary"), "call-id")
        assert.equal(classifyCompoundRefFragment("task"), null)
    })

    /**
     * §10.4: "assert that every tag in the exposed set fails `^[a-zA-Z0-9]{6,8}$`, with a NEGATIVE
     * FIXTURE proving the assertion bites."
     */
    it("NORMATIVE CONSTRAINT: every exposed tag is well-formed and non-colliding", () => {
        assert.equal(exposedRegionTagsAreWellFormed(EXPOSED_ASYNC_REGION_TAGS), true)
        for (const tag of EXPOSED_ASYNC_REGION_TAGS) {
            assert.equal(exposedRegionTagCollides(tag), false, `${tag} does not collide`)
        }
    })

    it("NEGATIVE FIXTURE: a conforming-but-colliding tag name FAILS the constraint", () => {
        // A hypothetical future exposure of `summary` — seven bare alphanumerics, a well-formed
        // CallID fragment. The check must reject the SET, not shrug.
        assert.equal(exposedRegionTagCollides("summary"), true)
        assert.equal(exposedRegionTagsAreWellFormed(["task_result", "summary"]), false)
        // And a tag with no underscore at all is not a region tag under the production.
        assert.equal(exposedRegionTagsAreWellFormed(["taskresultlong"]), false)
    })
})

describe("CP-040 §3.2.1 — message-ref width widens on crossing", () => {
    it("canonical form is the round-trip, and over-padding is rejected not normalized", () => {
        for (const index of [0, 1, 42, 9999, 10000, 100000, 1234567]) {
            const ref = formatMessageRef(index)
            assert.equal(parseMessageRef(ref), index, `${ref} round-trips`)
            assert.equal(isMessageRef(ref), true)
        }
        assert.equal(formatMessageRef(0), "msg0000")
        assert.equal(formatMessageRef(9999), "msg9999")
        assert.equal(formatMessageRef(10000), "msg10000")
        assert.equal(formatMessageRef(100000), "msg100000")

        assert.equal(parseMessageRef("msg00042"), null, "rejected, NOT normalized to 42")
        assert.equal(parseMessageRef("msg010000"), null)
    })

    it("the safe-integer guard is retained — it is a backstop, not a capacity limit", () => {
        assert.throws(() => formatMessageRef(-1))
        assert.throws(() => formatMessageRef(1.5))
        assert.throws(() => formatMessageRef(Number.MAX_SAFE_INTEGER + 2))
        assert.equal(parseMessageRef("msg99999999999999999999"), null)
    })

    /**
     * §3.2.1's boundary, stated exactly: MIN_INDEX is 0, so `msg0000`-`msg9999` are TEN THOUSAND
     * successful allocations and the failure was the 10,001st — index 10000. An earlier revision
     * of the CP said a session "that allocates 10,000 aliases" fails, which is off by one and would
     * mis-specify this very test.
     */
    it("the 10,001st allocation WIDENS where it used to throw", () => {
        const state: any = {
            messageRefs: { byRawId: new Map(), byRef: new Map(), nextRef: 0 },
        }
        // Pre-seed the first 10,000 exactly as allocation would have rendered them.
        for (let i = 0; i < 10000; i++) {
            const ref = formatMessageRef(i)
            state.messageRefs.byRawId.set(`msg_${i}`, ref)
            state.messageRefs.byRef.set(ref, `msg_${i}`)
        }
        state.messageRefs.nextRef = 10000
        assert.equal(state.messageRefs.byRef.size, 10000)
        assert.equal(state.messageRefs.byRawId.get("msg_9999"), "msg9999")

        assignMessageRefs(state, [{ info: { id: "msg_overflow" }, parts: [] }] as any)

        assert.equal(
            state.messageRefs.byRawId.get("msg_overflow"),
            "msg10000",
            "the 10,001st allocation widens to five digits",
        )
        // DISCRIMINATION: the pre-CP grammar could not even express this ref.
        assert.equal(PRE_CP_MESSAGE_REF.test("msg10000"), false)
        // MIXED WIDTHS ARE CORRECT — nothing already allocated is renumbered.
        assert.equal(state.messageRefs.byRawId.get("msg_0"), "msg0000")
        assert.equal(state.messageRefs.byRawId.get("msg_42"), "msg0042")
    })

    it("the `<icm-id>` tag stripper reaches a widened ref", async () => {
        const { stripHallucinations } = await import("../lib/messages/utils.js")
        const messages: any = [
            {
                info: { id: "a1", role: "assistant" },
                parts: [{ type: "text", text: "narrow <icm-id>msg0042</icm-id> wide <icm-id>msg100000</icm-id> block <icm-id>b7</icm-id>" }],
            },
        ]
        stripHallucinations(messages)
        assert.equal(messages[0].parts[0].text, "narrow  wide  block ")
    })
})

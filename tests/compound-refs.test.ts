import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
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
    mintCallIdFragment,
    resolveCallIdFragment,
    resolveCallIdFragmentDetailed,
    stripCallIdPrefix,
    unambiguousFragment,
    CALL_ID_FRAGMENT_MIN_LENGTH,
} from "../lib/ref-grammar.js"
import { EXPOSED_ASYNC_REGION_TAGS } from "../lib/messages/async-task-return.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    bodyToolLane,
    createToolOutputRefResolver,
} from "../lib/messages/tool-output-ref-resolution.js"
import { assignMessageRefs } from "./message-refs-fixture.js"

// ================================================================
// D-11 — the fragment RULE: one mint, one tolerant resolver
//
// THIS BLOCK REPLACED `extractFragment`'s, and the replacement is the point rather than a
// re-pointing. That function was the retired rule: `length` characters after a known prefix, else
// the LAST `length`, with callers passing 8 to re-mint on a collision. Its suite asserted each of
// those branches as a contract — "unknown prefix → uses last 6 chars" was a test OF the branch
// D-11 retires — so keeping the block and swapping the callee would have re-certified a rule the
// source no longer implements.
// ================================================================
describe("D-11 fragment rule — mint", () => {
    it("§9 row 17: a prefixed CallID with no collision mints BYTE-IDENTICALLY to the retired rule", () => {
        // The retired chain took `callID.slice(prefixLen, prefixLen + 6)` for these, and so does
        // the shortest-unique-prefix rule when nothing collides. This is the compatibility claim
        // the CP makes, pinned rather than asserted in prose: existing refs do not churn.
        assert.equal(mintCallIdFragment("toolu_01NFqKabcdefghij", ["toolu_01NFqKabcdefghij"]), "01NFqK")
        assert.equal(mintCallIdFragment("call_abcdef123456", ["call_abcdef123456"]), "abcdef")
        assert.equal(mintCallIdFragment("call_abcdef", ["call_abcdef"]), "abcdef")
    })

    it("the LAST-SIX branch is retired: an unprefixed CallID now mints from its FRONT", () => {
        // The retired rule read a SUFFIX here, which is why typing seven characters of a
        // six-character ref could not resolve: the two were unrelated strings rather than nested
        // prefixes. This is a deliberate ref change for unprefixed IDs, and §9 row 17 claims
        // byte-identity only for `toolu_`/`call_`.
        assert.equal(mintCallIdFragment("unknown_abcdef123456", ["unknown_abcdef123456"]), "unknow")
        assert.equal(mintCallIdFragment("plainidwithnoprefix", ["plainidwithnoprefix"]), "plaini")
    })

    it("a stripped ID shorter than the floor mints as itself", () => {
        assert.equal(mintCallIdFragment("toolu_abc", ["toolu_abc"]), "abc")
        assert.equal(mintCallIdFragment("", [""]), "")
        assert.equal(mintCallIdFragment("toolu_", ["toolu_"]), "")
    })

    it("a collision lengthens MINIMALLY and SYMMETRICALLY, and the result is order-independent", () => {
        // The retired sites disagreed here, which is the defect: admission gave the first collider
        // six and the second eight; message-wide promotion gave BOTH eight. One rule gives both
        // seven — the shortest length that actually separates them — from either ordering.
        const a = "toolu_01NFqKaaaa"
        const b = "toolu_01NFqKbbbb"
        assert.equal(mintCallIdFragment(a, [a, b]), "01NFqKa")
        assert.equal(mintCallIdFragment(b, [a, b]), "01NFqKb")
        assert.equal(mintCallIdFragment(a, [b, a]), "01NFqKa", "set, not sequence")
        assert.equal(mintCallIdFragment(b, [b, a]), "01NFqKb", "set, not sequence")
    })

    it("THE SILENT OVERWRITE: colliders needing NINE characters are why the ceiling had to go", () => {
        // Under the retired rule both of these minted `01NFqKmn` — byte-identical at the eight
        // character ceiling — so the second `set()` overwrote the first and one output became
        // unaddressable. The separating prefix is NINE characters, which the old `{6,8}` grammar
        // could not even express. The ceiling and the overwrite were ONE defect, not two.
        const c = "toolu_01NFqKmnZZZZ"
        const d = "toolu_01NFqKmnYYYY"
        assert.equal(mintCallIdFragment(c, [c, d]), "01NFqKmnZ")
        assert.equal(mintCallIdFragment(d, [c, d]), "01NFqKmnY")
        assert.notEqual(mintCallIdFragment(c, [c, d]), mintCallIdFragment(d, [c, d]))
        // ...and the widened grammar admits what the mint now produces. A mint the parser rejects
        // is the failure mode the shared floor constant exists to prevent.
        assert.equal(classifyCompoundRefFragment(mintCallIdFragment(c, [c, d])), "call-id")
    })

    it("DEGENERATE: when one stripped ID is a prefix of another, the shorter mints as its whole self", () => {
        // No PROPER prefix of `task_result` is unique against `task_resultX`, so the rule falls
        // through to the full stripped form, which is still distinct. Resolution handles it by
        // matching exact stripped IDs before prefixes.
        const e = "toolu_task_result"
        const f = "toolu_task_resultX"
        assert.equal(mintCallIdFragment(e, [e, f]), "task_result")
        assert.equal(mintCallIdFragment(f, [e, f]), "task_resultX")
        assert.equal(resolveCallIdFragment("task_result", [e, f]), e, "exact beats prefix")
        assert.equal(resolveCallIdFragment("task_resultX", [e, f]), f)
    })

    it("the one irreducible case — identical stripped forms — is fail-closed, not silently overwritten", () => {
        // Two providers inside one message. No fragment rule can separate these, so both mint the
        // same string and the RESOLVER reports the ambiguity instead of picking a winner. The
        // retired rule picked one by `set()` order and lost the other without a word.
        const g = "toolu_abc123"
        const h = "call_abc123"
        assert.equal(mintCallIdFragment(g, [g, h]), "abc123")
        assert.equal(mintCallIdFragment(h, [g, h]), "abc123")
        assert.equal(resolveCallIdFragment("abc123", [g, h]), null)
    })

    it("stripCallIdPrefix strips exactly the known prefixes and nothing else", () => {
        assert.equal(stripCallIdPrefix("toolu_xyz"), "xyz")
        assert.equal(stripCallIdPrefix("call_xyz"), "xyz")
        assert.equal(stripCallIdPrefix("other_xyz"), "other_xyz")
        assert.equal(stripCallIdPrefix("xyz"), "xyz")
    })
})

describe("D-11 fragment rule — tolerant resolution", () => {
    const g = "toolu_01NFqKabcdefghij"

    it("ANY unique prefix at or above the floor names the output — stripped OR raw", () => {
        // This is what lets the prompt teach "six, or more where six would repeat" and never a
        // canonical length. The retired resolver recomputed the mint at the typed length and
        // compared for equality, which worked for prefixed IDs by coincidence only.
        for (const typed of [
            "01NFqK",
            "01NFqKa",
            "01NFqKab",
            "01NFqKabcdefghij",
            "toolu_01NFqK",
            "toolu_01NFqKabcdefghij",
        ]) {
            assert.equal(resolveCallIdFragment(typed, [g]), g, `"${typed}" names the output`)
        }
    })

    it("a PREFIX below the floor resolves to nothing, and the floor is the grammar's own constant", () => {
        assert.equal(CALL_ID_FRAGMENT_MIN_LENGTH, 6)
        assert.equal(resolveCallIdFragment("01NFq", [g]), null)
        assert.equal(resolveCallIdFragment("", [g]), null)
        // A6 §0.0 — the floor bounds prefixes, not identities: the mint publishes a short stripped
        // ID as itself, so its EXACT spelling must reach it. A shorter prefix of it still cannot.
        assert.equal(resolveCallIdFragment("ab", ["call_ab"]), "call_ab", "an exact short identity resolves")
        assert.equal(resolveCallIdFragment("a", ["call_ab"]), null, "a prefix below the floor still names nothing")
        assert.equal(resolveCallIdFragment("ab", ["call_abcdef"]), null, "a short PREFIX of a longer ID names nothing")
        assert.equal(resolveCallIdFragment("", ["toolu_"]), null, "the empty fragment names nothing")
    })

    it("an unknown fragment and an AMBIGUOUS one both resolve to null", () => {
        assert.equal(resolveCallIdFragment("zzzzzz", [g]), null, "matches nothing")
        const a = "toolu_01NFqKaaaa"
        const b = "toolu_01NFqKbbbb"
        assert.equal(resolveCallIdFragment("01NFqK", [a, b]), null, "matches two — fail closed")
        assert.equal(resolveCallIdFragment("01NFqKa", [a, b]), a, "one more character separates them")
    })

    it("resolution is total over an empty sibling set", () => {
        assert.equal(resolveCallIdFragment("01NFqK", []), null)
    })

    /**
     * CP-ctx-061 — the DETAILED result and the string-or-null PROJECTION are two views of one
     * scan, pinned together at the matcher's own home so they cannot drift apart.
     *
     * The table is this file's own cases. The first assertion is the projection law; the second is
     * the capability the detail ADDS — every `null` above collapsed absence and ambiguity into one
     * answer, and a caller that must tell an agent what to do next needs them separated.
     */
    it("the detailed result projects EXACTLY to the string-or-null API, and discriminates the nulls", () => {
        const e = "toolu_task_result"
        const f = "toolu_task_resultX"
        const dupA = "toolu_abc123"
        const dupB = "call_abc123"
        const long = "toolu_01NFqKabcdefghij"
        const a = "toolu_01NFqKaaaa"
        const b = "toolu_01NFqKbbbb"

        const cases: ReadonlyArray<
            readonly [string, readonly string[], "resolved" | "not-found" | "ambiguous"]
        > = [
            ["task_result", [e, f], "resolved"],
            ["task_resultX", [e, f], "resolved"],
            ["abc123", [dupA, dupB], "ambiguous"],
            ["01NFqK", [long], "resolved"],
            ["01NFqKa", [long], "resolved"],
            ["01NFqKab", [long], "resolved"],
            ["01NFqKabcdefghij", [long], "resolved"],
            ["toolu_01NFqK", [long], "resolved"],
            ["toolu_01NFqKabcdefghij", [long], "resolved"],
            ["01NFq", [long], "not-found"],
            ["", [long], "not-found"],
            ["zzzzzz", [long], "not-found"],
            ["01NFqK", [a, b], "ambiguous"],
            ["01NFqKa", [a, b], "resolved"],
            ["01NFqK", [], "not-found"],
        ]

        for (const [fragment, siblings, expectedKind] of cases) {
            const detailed = resolveCallIdFragmentDetailed(fragment, siblings)
            const label = `${JSON.stringify(fragment)} against [${siblings.join(", ")}]`
            assert.equal(detailed.kind, expectedKind, `kind for ${label}`)
            assert.equal(
                resolveCallIdFragment(fragment, siblings),
                detailed.kind === "resolved" ? detailed.callID : null,
                `projection law broken for ${label}`,
            )
        }

        // The discrimination is REAL, not a relabelling: both ambiguous cases carry their count.
        assert.deepEqual(resolveCallIdFragmentDetailed("abc123", [dupA, dupB]), {
            kind: "ambiguous",
            candidateCount: 2,
        })
        assert.deepEqual(resolveCallIdFragmentDetailed("zzzzzz", [long]), { kind: "not-found" })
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

    it("D-11 REPEALED THE CEILING: a long bare-alphanumeric fragment is now VALID", () => {
        // This asserted `null` on the grounds "fragment too long (> 8 chars)" — a direct encoding
        // of the bound D-11 removes. It was NOT in the footprint the CP enumerated for item 16,
        // and it is not in the disjointness block either; the suite found it. Re-deriving means
        // stating what is true now rather than deleting the case: the ref parses as a well-formed
        // CallID fragment that resolves to nothing, the same well-formed-but-unresolved boundary
        // `msg0042-summary` already sat on.
        assert.deepEqual(parseCompoundRef("msg0005-abcdefghi"), {
            messageRef: "msg0005",
            fragment: "abcdefghi",
        })
        // The FLOOR is untouched and still the discriminating bound.
        assert.equal(parseCompoundRef("msg0005-abc"), null)
        assert.equal(parseCompoundRef("msg0005-"), null)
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
     * RE-DERIVED FOR D-11, NOT RE-RUN — and the distinction is the whole reason this comment is
     * long. §10.4's original claim was that the two alternatives are disjoint "on both independent
     * counts — length and character class". D-11 widened the CallID production from `{6,8}` to
     * six-or-more, which REPEALS THE LENGTH COUNT. Every assertion in the old test would still
     * have passed — today's tags carry underscores, so they fail the class check whatever the
     * bound — and that is exactly the danger: the test would have gone green while half its stated
     * justification no longer existed, certifying a property the source had stopped providing.
     *
     * TWO THINGS CHANGED, and only the first is a narrowing of the argument:
     *
     *  1. Disjointness of the PRODUCTIONS now rests on the character class alone. That is
     *     sufficient — `_` lies outside `[a-zA-Z0-9]`, so no underscore-bearing tag can ever
     *     satisfy alternative 1, at any length.
     *  2. The old TITLE ("no minted CallID fragment can equal an exposed region tag") is now
     *     FALSE, and the fixture below proves it rather than quietly dropping it. The retired
     *     ceiling made equality impossible by arithmetic; six-or-more allows a mint to reach the
     *     length of a tag and, in the degenerate prefix case, to equal one exactly.
     */
    it("PRODUCTION DISJOINTNESS survives on the character class, which never depended on length", () => {
        for (const tag of EXPOSED_ASYNC_REGION_TAGS) {
            assert.equal(
                classifyCompoundRefFragment(tag),
                "region",
                `${tag} is a region tag, never a CallID fragment`,
            )
            assert.equal(exposedRegionTagCollides(tag), false, `${tag} fails the CallID class`)
        }
        // The class check is what carries it, and it is INDEPENDENT of the widening: a long bare
        // alphanumeric string is now a well-formed CallID fragment, while a long underscored one
        // is still not.
        assert.equal(classifyCompoundRefFragment("abcdefghijkl"), "call-id")
        assert.equal(classifyCompoundRefFragment("abcdef_ghijkl"), "region")
    })

    it("D-11 CONSEQUENCE: a minted fragment CAN now equal an exposed tag — resolution must carry it", () => {
        // Reachable only in the degenerate prefix case, and only for a provider ID that literally
        // spells the tag: `toolu_task_result` beside `toolu_task_resultX` forces the shorter to
        // mint as its whole stripped form, which IS `task_result`.
        const e = "toolu_task_result"
        const f = "toolu_task_resultX"
        const minted = mintCallIdFragment(e, [e, f])
        assert.equal(minted, "task_result")
        assert.equal(
            EXPOSED_ASYNC_REGION_TAGS.includes(minted),
            true,
            "the retired ceiling made this impossible by length; six-or-more permits it",
        )
        // NO NEW GUARD IS ADDED FOR THIS, and that is deliberate. The constraint recorded on the
        // next test already governs it: resolution tries the concrete lookups and lets the target
        // that actually exists decide, so a fragment that is both a mintable prefix and a tag name
        // is settled by what the message holds — never by the grammar's kind. A guard here would
        // be unreachable for any real provider ID and would duplicate that doctrine.
        assert.equal(resolveCallIdFragment(minted, [e, f]), e, "the CallID lookup still answers")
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
        // SURVIVES D-11 UNCHANGED: the mint reads prefixes of the STRIPPED id, and the six-character
        // prefix of `task_resultXXXX` still carries the underscore. The constraint below is now
        // load-bearing for a second case as well — see the D-11 consequence test above, where a
        // mint equals an exposed tag exactly.
        const src = "toolu_task_resultXXXX"
        const minted = mintCallIdFragment(src, [src])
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
    it("LOOSENING NEGATIVE: the FLOOR still discriminates; the ceiling half is repealed by D-11", () => {
        const loosened = /^[a-z][a-z0-9_]*$/

        // THE FLOOR — the half of the original argument D-11 leaves fully intact, and the reason
        // this test still bites at all.
        assert.equal(loosened.test("abc"), true, "the loosened range WOULD admit abc")
        assert.equal(parseCompoundRef("msg0005-abc"), null, "the shipped disjunction rejects it")

        // THE CEILING — `abcdefghi` and `toolongfragment` were the CallID production's ceiling
        // violations under `{6,8}`, and six-or-more admits them deliberately. Asserting their
        // rejection now would be asserting a retired bound, which is precisely the failure this
        // re-derivation exists to avoid. What still discriminates is the KIND: a loosened
        // alternative 2 would claim them as REGION tags, while the shipped disjunction reads them
        // as ordinary CallID fragments — well-formed, and resolving to nothing.
        for (const bare of ["abcdefghi", "toolongfragment"]) {
            assert.equal(loosened.test(bare), true, `the loosened range WOULD claim ${bare}`)
            assert.equal(classifyCompoundRefFragment(bare), "call-id", `${bare} is a CallID fragment`)
            assert.notEqual(
                parseCompoundRef(`msg0005-${bare}`),
                null,
                `${bare} is well-formed under six-or-more, merely unresolved`,
            )
        }

        // ...while still admitting what the disjunction is FOR, as the right kind.
        assert.notEqual(parseCompoundRef("msg0005-task_result"), null)
        assert.equal(classifyCompoundRefFragment("task_result"), "region")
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

        // D-11 CHANGED WHICH MECHANISM REJECTS THE NEXT ONE, so both are now named instead of left
        // to a comment. `taskresultlong` is fourteen bare alphanumerics. Under the retired `{6,8}`
        // it was rejected ONLY by the region production (no underscore) — its length put it past
        // the CallID ceiling, so it did not "collide". Under six-or-more it collides too, and the
        // collision check short-circuits FIRST. The final assertion was true before and is true
        // now, for a different reason: exactly the silent substitution a green test can hide.
        assert.equal(exposedRegionTagCollides("taskresultlong"), true, "D-11: now collides")
        assert.equal(classifyCompoundRefFragment("taskresultlong"), "call-id", "never a region tag")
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

// ================================================================
// Native A6 §0.0 / CP-ctx-061 §3.1 — every minted fragment names its own output, and dispatch
// and parsing both look up before reading the grammar's kind
// ================================================================
/**
 * THE CLAIM IS PER CLASS, NOT UNIVERSAL. Each row is a class of the mint's codomain that real or
 * fixture CallIDs reach. Two degenerate cases do NOT round-trip and are deliberately not claimed
 * here. Neither is fixed by changing the mint.
 * - An empty stripped ID (`toolu_` mints ``) is an accepted residual; no route is known to send one.
 * - An exact-raw capture is REFUSED as ambiguous, no longer resolved to the wrong output (the
 *   capture describe below). Example: in a message holding `call_call_abcdef111`, `call_abcdef` and
 *   `call_call_abcdeg222`, the third forces the first to mint `call_abcdef`, which is also the
 *   second's whole raw CallID.
 * The identical-stripped-forms case (`toolu_X` beside `call_X`) is ambiguous by construction. It is
 * refused as ambiguous, below and in `host-v2-ref-round-trip.test.ts`.
 */
describe("A6 §0.0 — each listed codomain class resolves to the output that minted it", () => {
    /** [CallID, its message's CallIDs, the fragment the mint must publish, that fragment's grammar class]. */
    const codomain: ReadonlyArray<readonly [string, readonly string[], string, "call-id" | "region" | null]> = [
        ["call_a6_31141d76_5", ["call_a6_31141d76_5"], "a6_311", "region"],
        ["call_a6_31141d77_1", ["call_a6_31141d77_1", "call_a6_31141d77_2"], "a6_31141d77_1", "region"],
        ["toolu_task_result", ["toolu_task_result", "toolu_task_resultX"], "task_result", "region"],
        ["toolu_task_resultX", ["toolu_task_result", "toolu_task_resultX"], "task_resultX", null],
        ["toolu_task_resultXXXX", ["toolu_task_resultXXXX"], "task_r", "region"],
        ["call_acf_3_0", ["call_acf_3_0"], "acf_3_", null],
        ["toolu_vrtx_01AbC111", ["toolu_vrtx_01AbC111", "toolu_vrtx_01AbD222"], "vrtx_01AbC", null],
        ["call_0_d2f3c5a1-77", ["call_0_d2f3c5a1-77"], "0_d2f3", null],
        ["call_ab", ["call_ab"], "ab", null],
        ["toolu_01NFqKabcdefghij", ["toolu_01NFqKabcdefghij"], "01NFqK", "call-id"],
        // Real route shapes: v2 Gemini fallback; DeepSeek (logged live 2026-10-13); Vertex Claude.
        ["tool_3f2a9c1e0b7d4e5f8a6b2c9d0e1f2a3b", ["tool_3f2a9c1e0b7d4e5f8a6b2c9d0e1f2a3b"], "tool_3", "region"],
        ["call_00_jcu5s6pqy3w80awvbi3s52ur", ["call_00_jcu5s6pqy3w80awvbi3s52ur", "call_01_yzm3evhp8tptdg5naqfjaned"], "00_jcu", null],
        ["toolu_vrtx_01J2abcDEFghiJKLmnoPQRst", ["toolu_vrtx_01J2abcDEFghiJKLmnoPQRst"], "vrtx_0", "region"],
    ]

    it("each minted fragment is the stated one, in the stated class, and resolves back to its CallID", () => {
        for (const [callID, siblings, fragment, kind] of codomain) {
            assert.equal(mintCallIdFragment(callID, siblings), fragment, `mint for ${callID}`)
            assert.equal(classifyCompoundRefFragment(fragment), kind, `${fragment} is in the ${kind} class`)
            assert.equal(resolveCallIdFragment(fragment, siblings), callID, `${fragment} names ${callID}`)
        }
    })

    /** One parent `m1` holding `calls`, with a counter on how often its tool pairs are decoded. */
    function resolverFor(calls: readonly string[]) {
        const messages: any[] = [
            { info: { id: "u0", sessionID: "s", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "go" }] },
            { info: { id: "m1", sessionID: "s", role: "assistant", time: { created: 2 } }, parts: calls.map((callID) => ({
                type: "tool", id: `p-${callID}`, callID, tool: "read", messageID: "m1", sessionID: "s",
                state: { status: "completed", input: {}, output: callID } })) },
        ]
        const raw: any = buildRawMessageIndex(messages as any)
        const entry = raw.partsByMessageId.get("m1")
        const decodes = { count: 0 }
        const real = entry.toolPairs
        const parts = new Map(raw.partsByMessageId)
        parts.set("m1", { ...entry, toolPairs: { [Symbol.iterator]() { decodes.count++; return real[Symbol.iterator]() } } })
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw: { ...raw, partsByMessageId: parts },
        })
        return Object.assign(resolver, { decodes })
    }

    it("PARSE: a grammar-unclassifiable fragment names its parent without a decode; lookup then decides", () => {
        const resolver = resolverFor(["call_acf_3_0", "call_ab"])
        for (const fragment of ["acf_3_", "ab", "acf_9_", "abc"]) {
            assert.equal(parseCompoundRef(`msg0001-${fragment}`), null, `PREMISE: the grammar rejects ${fragment}`)
            assert.equal(resolver.resolveParent(`msg0001-${fragment}`).kind, "parent", `${fragment} names a parent`)
        }
        assert.equal(resolver.decodes.count, 0, "TWO STEPS: naming the parent decodes no sibling, so the caller's gates run first")
        const output = (fragment: string) => resolver.resolveOutput((resolver.resolveParent(`msg0001-${fragment}`) as any).target)
        assert.deepEqual(output("acf_3_"), { kind: "resolved", target: (resolver.resolveParent("msg0001-acf_3_") as any).target, callID: "call_acf_3_0" })
        assert.equal((output("ab") as any).callID, "call_ab")
        // A genuine zero-match on an unclassifiable fragment is still the invalid verdict.
        assert.equal(output("acf_9_").kind, "invalid-ref")
        assert.equal(output("abc").kind, "invalid-ref")
        // No parent can be named: unknown message, non-canonical message component, empty fragment.
        assert.equal(resolver.resolveParent("msg0009-acf_3_").kind, "invalid-ref")
        assert.equal(resolver.resolveParent("msg01-acf_3_").kind, "invalid-ref")
        assert.equal(resolver.resolveParent("msg0001-").kind, "invalid-ref")
    })

    it("LANE: only a genuine synchronous zero-match takes the region lane; an ambiguous fragment takes neither", () => {
        const resolver = resolverFor(["call_a6_31141d76_5", "toolu_task_result", "toolu_task_resultX"])
        const lanes = (refs: string[]) => refs.map((ref) => bodyToolLane(resolver, ref))
        assert.deepEqual(lanes(["msg0001-a6_311", "msg0001-task_result", "msg0001-task_resultX"]), ["output", "output", "output"],
            "region-shaped and unclassifiable fragments that name an output are output refs")
        assert.equal(bodyToolLane(resolver, "msg0001-task_r"), "ambiguous", "a prefix of two outputs")
        assert.deepEqual(lanes(["msg0001-task_error", "msg0001-foo_bar", "msg0009-task_result"]), ["region", "region", "region"],
            "zero match, or no synchronous candidate at all")
        assert.deepEqual(lanes(["msg0001-zzzzzz", "msg0001-acf_9_", "msg0001"]), ["output", "output", "output"],
            "CallID-shaped, unclassifiable and message-scale misses are never region refs")
        // Identical stripped forms mint one fragment for two outputs: refused as ambiguous.
        assert.equal(bodyToolLane(resolverFor(["toolu_task_result", "call_task_result"]), "msg0001-task_result"), "ambiguous")
    })

    it("CAPTURE: a minted fragment that is another sibling's whole raw CallID is ambiguous, never the raw sibling", () => {
        const collide = ["call_call_abcdef111", "call_abcdef", "call_call_abcdeg222"] as const
        // PREMISES, from the mint itself: the first output's minted fragment IS the second's raw CallID.
        assert.equal(mintCallIdFragment(collide[0], collide), "call_abcdef", "PREMISE: the doubly-prefixed ID mints call_abcdef")
        assert.equal(mintCallIdFragment(collide[1], collide), "abcdef")
        assert.equal(mintCallIdFragment(collide[2], collide), "call_abcdeg")
        // The two readings disagree, so the fragment names neither: two candidates.
        assert.deepEqual(resolveCallIdFragmentDetailed("call_abcdef", collide), { kind: "ambiguous", candidateCount: 2 })
        assert.equal(resolveCallIdFragment("call_abcdef", collide), null, "the projection agrees: no wrong output")
        // Every other ref in the message still names its own output, and one more character
        // reaches the captured one.
        assert.equal(resolveCallIdFragment("abcdef", collide), "call_abcdef")
        assert.equal(resolveCallIdFragment("call_abcdeg", collide), "call_call_abcdeg222")
        assert.equal(resolveCallIdFragment("call_abcdef1", collide), "call_call_abcdef111")
        // The identity seam and the body tools' lane give the same verdict.
        const resolver = resolverFor(collide)
        assert.equal(resolver.resolveOutput((resolver.resolveParent("msg0001-call_abcdef") as any).target).kind, "output-ambiguous")
        assert.equal(bodyToolLane(resolver, "msg0001-call_abcdef"), "ambiguous")
        assert.equal(bodyToolLane(resolver, "msg0001-abcdef"), "output")
        // The rule reads the fragment, not who minted it: in a doubly-prefixed set a TYPED raw
        // CallID in the same position is two-readable too. Here A mints `call_a`, and the typed
        // `call_abcdef` (B's raw CallID, and a prefix of A's stripped form) is refused.
        const pair = ["call_call_abcdef111", "call_abcdef"]
        assert.equal(mintCallIdFragment(pair[0], pair), "call_a", "PREMISE: without C, A mints a short fragment")
        assert.deepEqual(resolveCallIdFragmentDetailed("call_abcdef", pair), { kind: "ambiguous", candidateCount: 2 })
        assert.equal(resolveCallIdFragment("abcdef", pair), "call_abcdef", "B's own minted ref still names it")
    })

    it("POINTER: unambiguousFragment is the shortest fragment past the mint that names its output alone", () => {
        const collide = ["call_call_abcdef111", "call_abcdef", "call_call_abcdeg222"]
        assert.equal(unambiguousFragment(collide[0], collide), "call_abcdef1", "one character past the captured mint")
        assert.equal(unambiguousFragment(collide[1], collide), "abcdef", "an uncaptured mint is its own answer")
        assert.equal(unambiguousFragment(collide[2], collide), "call_abcdeg")
        // Identical stripped twins: no stripped prefix separates them; each whole raw CallID does.
        const twins = ["toolu_task_result", "call_task_result"]
        assert.equal(unambiguousFragment(twins[0], twins), "toolu_task_result")
        assert.equal(unambiguousFragment(twins[1], twins), "call_task_result")
        // Ordinary and short IDs: the mint.
        assert.equal(unambiguousFragment("toolu_01NFqKabcdefghij", ["toolu_01NFqKabcdefghij"]), "01NFqK")
        assert.equal(unambiguousFragment("call_ab", ["call_ab", "call_abcdef"]), "ab")
        for (const [callID, siblings] of [[collide[0], collide], [twins[1], twins]] as const) {
            assert.equal(resolveCallIdFragment(unambiguousFragment(callID, siblings)!, siblings), callID, `round trip for ${callID}`)
        }
    })

    it("CAPTURE NEGATIVES: a typed raw CallID still resolves when no stripped prefix names another output", () => {
        // An exact raw hit with no competing stripped reading decides, as before.
        assert.equal(resolveCallIdFragment("toolu_01NFqKabcdefghij", ["toolu_01NFqKabcdefghij", "toolu_01NFqKzzz"]), "toolu_01NFqKabcdefghij")
        assert.equal(resolveCallIdFragment("call_abcdef", ["call_abcdef", "call_abcdeg"]), "call_abcdef")
        // The raw winner's own stripped form never competes with it: it is shorter than the fragment.
        assert.equal(resolveCallIdFragment("call_abcdef", ["call_abcdef"]), "call_abcdef")
        // Below the floor no prefix reading exists, so an exact raw hit there is never captured.
        assert.equal(resolveCallIdFragment("call_", ["call_", "call_call_x"]), "call_")
        // Exact stripped still beats a longer stripped prefix: the mint's whole-ID fallback round-trips.
        assert.equal(mintCallIdFragment("call_abcdef", ["call_abcdef", "call_abcdefgh"]), "abcdef")
        assert.equal(resolveCallIdFragment("abcdef", ["call_abcdef", "call_abcdefgh"]), "call_abcdef")
    })
})

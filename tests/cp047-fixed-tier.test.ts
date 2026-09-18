/**
 * CP-ctx-047 D-8 - the `fixed` tier, its shared derivation, and the two sites that were wrong.
 *
 * THE DEFECT HAD TWO SITES, not the one the CP named. `/icm context` derived its System figure by
 * subtracting the first user message from the session's first provider reading. It omitted
 * `cache.write`:
 *
 *   - from the ARITHMETIC (`context.ts`, `input + cache.read`), so a first request whose prefix is
 *     cache-written lost most of the tier and then clamped toward zero; and
 *   - from the SELECTOR that picks which message IS the first reading
 *     (`input > 0 || cache.read > 0`), so a reading whose input side is wholly cache-write was
 *     skipped before the arithmetic could even mismeasure it.
 *
 * A selector and the arithmetic measured on what it selects must ask the same question. Both now
 * come from `token-utils`, and the subtraction plus 2.6's unavailable semantics from
 * `messages/context-observation`, so this surface and the topology map cannot drift.
 *
 * THE NEGATIVE CONTROL IS THE CP'S OWN: "the shipped `input + cache.read` form is the negative
 * control - it must fail the fixture." Every fixture below is built so that the shipped form and
 * the corrected form give DIFFERENT answers; a test that both forms satisfy would prove nothing.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { recordAliasProvenance } from "./ordinary-epoch-fixture.js"
import { analyzeTokens } from "../lib/commands/context.js"
import {
    findFirstProviderReading,
    hasProviderReading,
    inputSideTotal,
    countTokens,
} from "../lib/token-utils.js"
import {
    deriveFixedTier,
    FIXED_TIER_CAUSES,
    FIXED_TIER_CAUSE_MAX_CODE_POINTS,
} from "../lib/messages/context-observation.js"

/** The shipped, defective arithmetic - kept here EXPLICITLY as the negative control. */
const shippedInputSide = (tokens: any): number =>
    (tokens?.input || 0) + (tokens?.cache?.read || 0)

/** The shipped, defective selector predicate - the second negative control. */
const shippedSelectorAccepts = (tokens: any): boolean =>
    (tokens?.input ?? 0) > 0 || (tokens?.cache?.read ?? 0) > 0

function message(id: string, role: "user" | "assistant", created: number, parts: any[], tokens?: any): any {
    return {
        info: {
            id,
            role,
            time: { created },
            ...(role === "user"
                ? { agent: "build", model: { providerID: "test", modelID: "test" } }
                : // CP-ctx-058 L4b — assistant messages now carry their MODEL IDENTITY, which
                  // production always supplies (`createReadingProvenanceHandler` records it at
                  // `chat.params`, and `owningRequestMatchesReading` compares against exactly
                  // these two fields). This builder omitted them, so every reading it produced was
                  // unidentifiable — and L4b's first-reading ownership gate correctly refuses to
                  // subtract text from a measurement whose counter it cannot establish.
                  //
                  // NO DUTY CHANGES. Each of these cases still asserts the fixed tier it always
                  // asserted; they simply now model a reading that can be attributed, which is the
                  // only kind production has. The gate's own behaviour is pinned separately, in
                  // `cp058-l4b-notices-and-gates.test.ts`, including the mismatch case.
                  { agent: "build", providerID: "test", modelID: "test", tokens }),
        },
        parts,
    }
}

const textPart = (id: string, text: string) => ({ id, type: "text", text })

/**
 * CP-ctx-058 L4 fixes 2 (R2): attribute the readings, then analyze.
 *
 * An alias on `info` is not attribution. The first-reading gate now requires the corroborated
 * identity production records at `chat.params`, because "absence of qualification evidence must
 * not prove legacy arithmetic" — without it a reading is `unknown` and the fixed tier is withheld.
 * These fixtures predate the gate. Duty unchanged; see `recordAliasProvenance`.
 */
const analyzeAttributed = (messages: any[]) =>
    analyzeTokens(recordAliasProvenance(createSessionState(), messages), messages as any)

describe("CP-ctx-047 D-8: the input-side arithmetic", () => {
    it("sums every input-side component, and the shipped form FAILS the same fixture", () => {
        // A first request whose prefix is cache-written: the case the tier exists to report.
        const tokens = { input: 1_000, output: 1, reasoning: 0, cache: { read: 2_000, write: 50_000 } }

        assert.equal(inputSideTotal(tokens), 53_000, "input + cache.read + cache.write")

        // NEGATIVE CONTROL - the shipped form must not satisfy this fixture.
        assert.notEqual(
            shippedInputSide(tokens),
            53_000,
            "the shipped input+cache.read form must FAIL this fixture, or it discriminates nothing",
        )
        assert.equal(shippedInputSide(tokens), 3_000, "and it fails by exactly the omitted cache.write")
    })

    it("treats a wholly cache-written reading as a reading (the shipped selector does not)", () => {
        const tokens = { input: 0, output: 1, reasoning: 0, cache: { read: 0, write: 40_000 } }

        assert.equal(hasProviderReading(tokens), true, "40K of cache.write is a provider reading")

        // NEGATIVE CONTROL - the shipped predicate SKIPS this message entirely.
        assert.equal(
            shippedSelectorAccepts(tokens),
            false,
            "the shipped selector must reject it, or this test proves nothing about the selector",
        )
    })

    it("selects the EARLIEST reading, including one the shipped selector would have skipped", () => {
        const messages = [
            message("u0", "user", 1, [textPart("u0p", "hello")]),
            // Wholly cache-written: invisible to the shipped selector.
            message("a1", "assistant", 2, [], {
                input: 0,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 40_000 },
            }),
            message("a2", "assistant", 3, [], {
                input: 9_999,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }),
        ]

        assert.equal(findFirstProviderReading(messages)?.info.id, "a1", "earliest reading wins")

        // NEGATIVE CONTROL - the shipped selector would have walked past a1 and picked a2, which
        // is a different message with a different input side. That is the defect, stated as a test.
        const shippedPick = messages.find(
            (m) => m.info.role === "assistant" && shippedSelectorAccepts((m.info as any).tokens),
        )
        assert.equal(shippedPick?.info.id, "a2", "the shipped selector picks the WRONG message")
    })
})

describe("CP-ctx-047 2.6: the fixed tier's value grammar", () => {
    it("derives the tier as reading minus first user message", () => {
        const v = deriveFixedTier({ firstReadingInputSide: 53_000, firstUserTokens: 3_000 })
        assert.deepEqual(v, { kind: "available", tokens: 50_000 })
    })

    it("reports a CAUSE, never a clamped zero, in each degenerate case", () => {
        const noReading = deriveFixedTier({ firstReadingInputSide: null, firstUserTokens: 10 })
        assert.equal(noReading.kind, "unavailable")
        assert.equal((noReading as any).cause, FIXED_TIER_CAUSES.noReading)

        const noUser = deriveFixedTier({ firstReadingInputSide: 100, firstUserTokens: null })
        assert.equal(noUser.kind, "unavailable")
        assert.equal((noUser as any).cause, FIXED_TIER_CAUSES.noFirstUserMessage)

        // The case the shipped `Math.max(0, ...)` reported as the number 0.
        const notPositive = deriveFixedTier({ firstReadingInputSide: 100, firstUserTokens: 100 })
        assert.equal(notPositive.kind, "unavailable")
        assert.equal((notPositive as any).cause, FIXED_TIER_CAUSES.notPositive)
        assert.equal(
            (notPositive as any).tokens,
            undefined,
            "an unavailable tier carries NO number - a clamped 0 is the defect this replaces",
        )
    })

    it("keeps every cause within 2.6's 80-code-point bound", () => {
        for (const [name, cause] of Object.entries(FIXED_TIER_CAUSES)) {
            assert.ok(
                [...cause].length <= FIXED_TIER_CAUSE_MAX_CODE_POINTS,
                `cause ${name} is ${[...cause].length} code points, over the bound`,
            )
            assert.doesNotMatch(cause, /[\r\n]/, `cause ${name} must be single-line`)
        }
    })
})

describe("CP-ctx-047 9 row 8: /icm context is the second consumer", () => {
    // Two assistants deliberately: the FIRST carries the reading the tier is derived from, the
    // LAST carries the corpus total. Varying cache.write on the first therefore moves `system`
    // while leaving `total` fixed - which is exactly the claim row 8 asks to be proven.
    function fixtureWithFirstCacheWrite(cacheWrite: number): any[] {
        return [
            message("u0", "user", 1, [textPart("u0p", "the opening instruction")]),
            message("a1", "assistant", 2, [], {
                input: 20_000,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: cacheWrite },
            }),
            message("a2", "assistant", 3, [], {
                input: 100_000,
                output: 500,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }),
        ]
    }

    it("recovers cache.write into System and takes it out of the Assistant residual, total unchanged", () => {
        const without = analyzeAttributed(fixtureWithFirstCacheWrite(0))
        const with30K = analyzeAttributed(fixtureWithFirstCacheWrite(30_000))

        assert.equal(without.splitUnavailable, null, "fixture premise: the tier derives in both runs")
        assert.equal(with30K.splitUnavailable, null, "fixture premise: the tier derives in both runs")

        assert.equal(
            with30K.total,
            without.total,
            "corpus and total are untouched - only the split moves (9 row 8)",
        )
        assert.equal(
            with30K.system - without.system,
            30_000,
            "System grows by exactly the recovered cache.write",
        )
        assert.equal(
            without.assistant - with30K.assistant,
            30_000,
            "and the residual gives up exactly that much - the intended redistribution",
        )
    })

    it("FIXTURE GUARD: the shipped arithmetic would have reported the same System for both runs", () => {
        // If this fails, the fixture cannot discriminate the repair and the test above is hollow.
        const a = fixtureWithFirstCacheWrite(0)[1].info.tokens
        const b = fixtureWithFirstCacheWrite(30_000)[1].info.tokens
        assert.equal(
            shippedInputSide(a),
            shippedInputSide(b),
            "shipped form is blind to cache.write, so it cannot tell these fixtures apart",
        )
        assert.notEqual(
            inputSideTotal(a),
            inputSideTotal(b),
            "the corrected form must tell them apart",
        )
    })

    it("discloses a cause instead of a System figure when the tier cannot be derived", () => {
        // No assistant carries a provider reading at all.
        const messages = [
            message("u0", "user", 1, [textPart("u0p", "only a user message")]),
            message("a1", "assistant", 2, [], {
                input: 0,
                output: 5,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }),
        ]
        const b = analyzeAttributed(messages)
        assert.equal(b.splitUnavailable, FIXED_TIER_CAUSES.noReading)
        assert.equal(b.system, 0, "the arithmetic slot is inert; the DISCLOSURE is what renders")
    })

    it("counts an empty opening prompt as a real count, not a missing endpoint", () => {
        assert.equal(countTokens(""), 0, "premise: an empty string counts as 0")
        // A 0-token first user message must still yield an AVAILABLE tier - only the ABSENCE of a
        // first user message is a missing endpoint. Guards the `foundFirstUser ? ... : null` seam.
        const v = deriveFixedTier({ firstReadingInputSide: 1_000, firstUserTokens: 0 })
        assert.deepEqual(v, { kind: "available", tokens: 1_000 })
    })
})

/**
 * AUDIT S5, second half - `/icm context` moved to the SAME endpoint as the topology map.
 *
 * D-8 requires shared derivation, and sharing `deriveFixedTier` never constrained what was fed
 * INTO it. The map was corrected first; leaving this consumer on the old test would have kept a
 * known-wrong endpoint alive to preserve a number, which preserves a WRONG number.
 *
 * The old admission test was `!isHiddenUser && !isTaskOutputMessage` - visible host content that
 * is not a delivered Task callback. It excluded a callback correctly and ADMITTED every other
 * all-synthetic host message as the opening prompt. The two tests below are the two shapes that
 * distinguishes, and the third pins what deliberately did NOT move.
 */
describe("CP-ctx-047 audit S5: /icm context derives the AUTHORED endpoint (D-8 parity)", () => {
    // No cache terms, so System is exactly `input - firstUserTokens`: a moved endpoint shows up
    // as a moved System and nothing else can account for the difference.
    const READING = { input: 40_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }
    /** All-synthetic and NOT a classified callback - precisely the class the old test admitted. */
    const CONTINUATION = "CONTINUATION AFTER COMPACTION. ".repeat(40)
    const AUTHORED = "THE REAL OPENING INSTRUCTION. ".repeat(6)
    /** A host-added expansion riding the SAME message as a genuine instruction. */
    const EXPANSION = "<file path=/src/big.ts>" + "X".repeat(1_500) + "</file>"

    const syntheticText = (id: string, text: string) => ({ ...textPart(id, text), synthetic: true })

    it("FIXTURE GUARD: the authored and pre-S5 endpoints are genuinely different figures", () => {
        // If either pair coincided, the assertions below would pass for both the corrected and the
        // uncorrected endpoint, and this block would silently stop testing anything.
        assert.notEqual(countTokens(AUTHORED), countTokens(CONTINUATION))
        assert.notEqual(countTokens(AUTHORED), countTokens(AUTHORED + "\n" + EXPANSION))
    })

    it("an all-synthetic non-callback host message is NOT the opening prompt", () => {
        const messages = [
            message("u_cont", "user", 100, [syntheticText("p1", CONTINUATION)]),
            message("u_open", "user", 200, [textPart("p2", AUTHORED)]),
            message("a1", "assistant", 300, [textPart("p3", "reply")], READING),
        ]
        const b = analyzeAttributed(messages)
        assert.equal(
            b.system,
            inputSideTotal(READING) - countTokens(AUTHORED),
            "System must subtract the authored prompt, not the compaction continuation",
        )
        assert.notEqual(
            b.system,
            inputSideTotal(READING) - countTokens(CONTINUATION),
            "that is the figure the pre-S5 CLI reported for this session",
        )
    })

    it("an instruction sharing its message with a host expansion IS the opening prompt", () => {
        const messages = [
            message("u_open", "user", 100, [
                textPart("p1", AUTHORED),
                syntheticText("p2", EXPANSION),
            ]),
            message("a1", "assistant", 200, [textPart("p3", "reply")], READING),
        ]
        const b = analyzeAttributed(messages)
        assert.equal(
            b.system,
            inputSideTotal(READING) - countTokens(AUTHORED),
            "the endpoint counts the authored part only - admitting the message and then counting " +
                "all of its text would move the defect rather than fix it",
        )
    })

    it("the USER tier does NOT move: host-synthetic bytes stay counted there", () => {
        // The scope boundary, pinned. `isHiddenUser` still governs the User tier, and DR-8 bullet 3
        // keeps a co-part's bytes in User while present - the model pays for them. Only the
        // ENDPOINT narrowed, so a change that also moved User would be a different, wider change.
        const messages = [
            message("u_open", "user", 100, [
                textPart("p1", AUTHORED),
                syntheticText("p2", EXPANSION),
            ]),
            message("a1", "assistant", 200, [textPart("p3", "reply")], READING),
        ]
        const b = analyzeAttributed(messages)
        assert.equal(
            b.user,
            countTokens([AUTHORED, EXPANSION].join("\n")),
            "User keeps the expansion; only the endpoint stopped counting it",
        )
    })
})

/**
 * CP-033 — compressed-block management (Wave 4).
 *
 * This file covers §4.1 only: `icm-cmd promote bN`. §4.2 (`replace`), §4.4 (explicit
 * disposition) and §4.5 (`prune bN`) land in later increments and get their own sections here.
 *
 * The load-bearing property under test is NOT "promote works". It is that block eligibility
 * joins the ONE existing grant without minting a second store or a second namespace authority
 * (CP-038 RA-1). SAMS `context-management:1019` records why that is the risk worth pinning: the
 * grant is a bare `Set<string>`, every consuming read asks `.has(<a raw callID>)`, and NOTHING
 * iterates it — so a colliding key would be silently indistinguishable from a legitimate one
 * and no downstream check could catch it. The collision tests below are therefore the point of
 * the file, not padding around the happy path.
 *
 * Where a test asserts an absence, it carries a positive control through the SAME instrument,
 * because an assertion that passes for the wrong reason is the failure mode this program has
 * paid for repeatedly.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { handlePromote } from "../lib/commands/promote.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { blockGrantKey, messageGrantKey, isBlockRef, parseBlockRef } from "../lib/messages/utils.js"
import {
    validateSummaryPlaceholders,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
} from "../lib/tools/compress-utils.js"

const SES = "ses_cp033_test"

const noopLogger: any = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
}

/**
 * Exactly the config surface the BLOCK branch reads — `promotion.enabled` and nothing else.
 * Deliberately minimal rather than a full config clone: a fixture carrying fields the path
 * under test never reads invites the reader to believe they matter.
 */
const makeConfig = (): any => ({
    contextAwareness: { promotion: { enabled: true } },
})

const summary = (blockId: number, text = `stored summary for b${blockId}`): any => ({
    blockId,
    anchorMessageId: `m_anchor_${blockId}`,
    summary: text,
})

function stateWithBlocks(blockIds: number[]): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    state.contextAwareness.managementPhaseActive = true
    state.compressSummaries = blockIds.map((id) => summary(id))
    return state
}

const cmdCtx = (state: any, config: any, args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: SES,
    messages: [],
    args,
})

// ===========================================================================
// §4.1 — block eligibility through the one existing grant
// ===========================================================================

describe("CP-033 §4.1 — `promote bN` reaches an active compressed block", () => {
    it("promotes the block, writing the block: key into the ONE existing grant", async () => {
        const state = stateWithBlocks([3])

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))

        assert.equal(result.success, true, result.message)
        assert.match(result.message, /compressed block/)
        assert.equal(state.promotedCallIds.has(blockGrantKey(3)), true)
        // RA-1: one datum. No second store to initialize, clear, persist or fork.
        assert.equal(state.promotedCallIds.size, 1, "the grant is one datum")
        assert.equal((state as any).promotedBlockIds, undefined, "no parallel store exists")
    })

    it("reports the block's token cost, so the agent sees what the grant is over", async () => {
        const state = stateWithBlocks([2])
        state.compressSummaries = [summary(2, "x".repeat(4000))]

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["b2"]))

        assert.equal(result.success, true, result.message)
        assert.match(result.message, /~\d+ tokens/)
    })

    it("refuses a block that is not active, and grants nothing", async () => {
        const state = stateWithBlocks([3])

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["b9"]))

        assert.equal(result.success, false)
        assert.match(result.message, /no active compressed block/)
        assert.equal(state.promotedCallIds.size, 0)

        // CONTROL: the refusal is about WHICH block, not about block refs in general — an
        // active one promotes through the identical call.
        const ok = await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))
        assert.equal(ok.success, true, ok.message)
    })

    it("reports an already-eligible block instead of re-adding it", async () => {
        const state = stateWithBlocks([3])

        await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))
        const again = await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))

        assert.equal(again.success, false)
        assert.match(again.message, /already eligible/)
        assert.equal(state.promotedCallIds.size, 1, "no duplicate key")
    })

    it("requires an active management phase, exactly as every other promotion does", async () => {
        const state = stateWithBlocks([3])
        state.contextAwareness.managementPhaseActive = false

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))

        assert.equal(result.success, false)
        assert.match(result.message, /management phase/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("inherits the grant lifetime free — phase exit clears the block key with the rest", async () => {
        const state = stateWithBlocks([3])
        await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))
        assert.equal(state.promotedCallIds.has(blockGrantKey(3)), true, "precondition")

        exitManagementPhase(state)

        // The point: CP-033 adds NO clear site. Under one datum the "missed a clear site
        // leaks promotion" defect class is unrepresentable.
        assert.equal(state.promotedCallIds.has(blockGrantKey(3)), false)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

// ===========================================================================
// Ref grammar — one form, not a family of accepted spellings
// ===========================================================================

describe("CP-033 §4.1 — canonical `bN` grammar", () => {
    it("accepts only the canonical form the agent already reads in (bN)", () => {
        assert.equal(isBlockRef("b3"), true)
        assert.equal(isBlockRef("b12"), true)

        // Rejected rather than normalized — a second accepted spelling is a second alias for
        // one object, which is what the addressing model rejected `aN` for.
        for (const bad of ["B3", "b03", "b0", "b3x", "b", "b-3", "b 3", "bb3", ""]) {
            assert.equal(isBlockRef(bad), false, `${bad} must not parse as a block ref`)
        }
    })

    it("cannot collide with a message ref or a compound ref", () => {
        assert.equal(isBlockRef("msg0003"), false)
        assert.equal(isBlockRef("msg0005-01NFqK"), false)
    })

    it("rejects a shape-valid ref whose ID cannot address a record", () => {
        // Passes /^b[1-9]\d*$/ but is not a safe integer, so it could never key a record. The
        // guard is here rather than downstream, where it would fail far from the cause or not
        // at all.
        assert.equal(isBlockRef("b99999999999999999999"), true, "shape is valid")
        assert.equal(parseBlockRef("b99999999999999999999"), null, "but the ID is not usable")

        // POSITIVE CONTROL through the same function.
        assert.equal(parseBlockRef("b3"), 3)
    })

    it("a non-canonical ref is an invalid ref format, not a silent miss", async () => {
        const state = stateWithBlocks([3])

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["B3"]))

        assert.equal(result.success, false)
        assert.match(result.message, /invalid ref format/)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

// ===========================================================================
// Namespace safety — the property SAMS :1019 directs Wave 4 to protect
// ===========================================================================

describe("CP-033 — the block namespace is inert at the grant's existing readers", () => {
    it("a block grant does not make a bare numeric callID eligible", async () => {
        const state = stateWithBlocks([3])
        await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))

        // Every protected-tool bypass read asks `.has(<a raw callID>)`. A block key must be
        // invisible to all of them.
        assert.equal(state.promotedCallIds.has("3"), false)
        assert.equal(state.promotedCallIds.has("b3"), false)

        // POSITIVE CONTROL: the same Set, the same instrument, the key that IS there.
        assert.equal(state.promotedCallIds.has(blockGrantKey(3)), true)
    })

    it("the two namespaced key classes cannot collide with each other", () => {
        // Both classes are minted from one site in messages/utils.ts. This pins that their
        // images stay disjoint, which is what makes the shared Set safe as classes are added.
        const blockKeys = [1, 3, 42].map(blockGrantKey)
        const msgKeys = ["1", "3", "42", "b3", "block:3"].map(messageGrantKey)

        for (const b of blockKeys) {
            assert.equal(msgKeys.includes(b), false, `${b} collides with a message key`)
        }
        // And neither class can be produced by the other's constructor.
        assert.equal(blockGrantKey(3), "block:3")
        assert.equal(messageGrantKey("3"), "msg:3")
    })

    it("a raw callID that merely LOOKS like a block ref is not granted by promoting bN", async () => {
        const state = stateWithBlocks([3])
        // The confusable case: a provider could in principle emit this callID.
        state.toolParameters.set("b3", {
            tool: "read",
            parameters: {},
            status: "completed",
            step: 0,
            tokenCount: 100,
        })

        await handlePromote(cmdCtx(state, makeConfig(), ["b3"]))

        assert.equal(state.promotedCallIds.has("b3"), false, "the raw callID is untouched")
        assert.equal(state.promotedCallIds.has(blockGrantKey(3)), true, "the block is granted")
    })
})

// ===========================================================================
// §4.2 / §4.4 — explicit disposition and affirmative replace
//
// SCOPE OF THIS SECTION, stated because the label must say what it drives: these exercise
// `validateSummaryPlaceholders` and `injectBlockPlaceholders` DIRECTLY. They cover the
// disposition rules and the consumption path. They do NOT drive the compress tool, so the
// eligibility gate, the staged-overlap gate and the argument threading in `compress.ts` are
// NOT covered here — those need a tool-level fixture and are called out as an open gap rather
// than implied by proximity.
// ===========================================================================

const blockMap = (...ids: number[]): Map<number, any> => {
    const m = new Map<number, any>()
    for (const id of ids) {
        m.set(id, { blockId: id, anchorMessageId: `m${id}`, summary: `BODY-${id}` })
    }
    return m
}

describe("CP-033 §4.4 — every in-range block gets an explicit disposition", () => {
    it("rejects an in-range block that is neither carried nor replaced", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("a summary naming nothing"),
                    [3],
                    blockMap(3),
                    [],
                ),
            /Block not handled/,
        )
    })

    it("POSITIVE CONTROL: the same call passes once the block is carried", () => {
        assert.doesNotThrow(() =>
            validateSummaryPlaceholders(
                parseBlockPlaceholders("before (b3) after"),
                [3],
                blockMap(3),
                [],
            ),
        )
    })

    it("naming it in replace also satisfies the requirement", () => {
        assert.doesNotThrow(() =>
            validateSummaryPlaceholders(parseBlockPlaceholders("no marker"), [3], blockMap(3), [3]),
        )
    })

    // The boundary exemption is not merely unused — it is UNREPRESENTABLE. The validator no
    // longer accepts the start/end references it keyed on, so no caller can restore the
    // positional exception without changing this signature. That is the structural form of
    // §4.4's "one rule, no positional exception", and it is why no test asserts "a boundary
    // block is rejected" as a separate case: there is no boundary channel left to test.
    it("applies one rule regardless of position — several blocks, same treatment", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("(b1) only"),
                    [1, 2, 3],
                    blockMap(1, 2, 3),
                    [2],
                ),
            /Block not handled/,
            "b3 is unhandled even though b1 is carried and b2 is replaced",
        )
    })
})

describe("CP-033 §4.2 — replace is affirmative, never by omission", () => {
    it("rejects a block that is both carried and replaced", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("(b3)"),
                    [3],
                    blockMap(3),
                    [3],
                ),
            /both carried and replaced/,
        )
    })

    it("rejects duplicate entries within replace", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(parseBlockPlaceholders(""), [3], blockMap(3), [3, 3]),
            /Duplicate entries in replace/,
        )
    })

    it("rejects an unknown block in replace", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(parseBlockPlaceholders(""), [3], blockMap(3), [9]),
            /Unknown blocks in replace/,
        )
    })

    it("rejects a replace target outside the selected range", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("(b3)"),
                    [3],
                    blockMap(3, 4),
                    [4],
                ),
            /outside the selected range/,
        )
    })
})

describe("CP-033 §4.2 — consumption: carried expands, replaced does not", () => {
    it("a carried block's stored text is expanded into the summary", () => {
        const result = injectBlockPlaceholders(
            "start (b3) end",
            parseBlockPlaceholders("start (b3) end"),
            blockMap(3),
            [],
        )
        assert.match(result.expandedSummary, /BODY-3/)
        assert.deepEqual(result.consumedBlockIds, [3])
    })

    it("a replaced block is consumed WITHOUT its text being carried", () => {
        const summary = "the successor stands in its place"
        const result = injectBlockPlaceholders(summary, parseBlockPlaceholders(summary), blockMap(3), [3])

        // The load-bearing pair: consumed, but its bytes are gone. This is the whole
        // difference between the two dispositions.
        assert.deepEqual(result.consumedBlockIds, [3], "identity consumed")
        assert.equal(result.expandedSummary.includes("BODY-3"), false, "text NOT carried")
        assert.equal(result.expandedSummary, summary, "authored text passes through unchanged")
    })

    it("mixed dispositions consume both, expanding only the carried one", () => {
        const summary = "keeping (b1), dropping the other"
        const result = injectBlockPlaceholders(summary, parseBlockPlaceholders(summary), blockMap(1, 2), [2])

        assert.match(result.expandedSummary, /BODY-1/)
        assert.equal(result.expandedSummary.includes("BODY-2"), false)
        // Carried first, then replace-list order — stable and reproducible for the record.
        assert.deepEqual(result.consumedBlockIds, [1, 2])
    })
})

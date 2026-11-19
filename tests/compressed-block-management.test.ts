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
import { TEST_ORDINARY_EPOCH } from "./ordinary-epoch-fixture.js"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import {
    blockGrantKey,
    messageGrantKey,
    regionGrantKey,
    isBlockRef,
    parseBlockRef,
} from "../lib/messages/utils.js"
import {
    validateSummaryPlaceholders,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
} from "../lib/tools/compress-utils.js"
import {
    replayCompressionJournal,
    composeCompressionJournal,
    validateCompressionGraph,
    CompressionGraphError,
} from "../lib/state/compress-journal.js"
import {
    computeBoundFingerprint,
    computeCandidateRecordIntegrity,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
} from "../lib/state/fingerprints.js"
import {
    compileQueue,
    deriveEffectiveOps,
    installStagedQueue,
    isBlockPrune,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    stageOperation,
} from "../lib/state/staged-queue.js"
import {
    formatInlineManagedTargets,
    toolOutputTargets,
} from "../lib/tools/queue-result.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import type { CurrentRecordTopology } from "../lib/state/fingerprints.js"
import { validatePersistedV4 } from "../lib/state/migration.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { buildSearchContext } from "../lib/tools/compress-utils.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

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
    // CP-ctx-067 Part A: block protection is now a setting (default off); this file's subject is
    // the protected block, so it is set on through the shared legacy fixture.
    ...LEGACY_MANAGED_PROTECTION,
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
    seedCurrentLegacyBlocks(state, blockIds.map((id) => summary(id)))
    return state
}

/** Raw anchors and exact boundaries for these supplied-record unit fixtures. Public lifecycle
 * tests create their records with real tools instead (cp054-block-address.test.ts). */
function blockRaw(state: any): any[] {
    const messages = new Map<string, any>()
    for (const outer of state.outputAuthority.records) {
        const record = outer.kind === "recorded-v6-exact-compress" ? outer.record : outer
        if (record.anchorMessageId && !messages.has(record.anchorMessageId)) messages.set(record.anchorMessageId, {
            info: { id: record.anchorMessageId, role: "assistant", time: { created: 1 } },
            parts: [{ id: `text-${record.anchorMessageId}`, type: "text", text: "raw anchor" }],
        })
        if (record.commit.kind === "tool-call") messages.set(record.commit.messageId, {
            info: { id: record.commit.messageId, role: "assistant", time: { created: 2 } },
            parts: [{ id: record.commit.partId, type: "tool", tool: "compress", callID: record.commit.callId,
                state: { status: "completed", input: {}, output: "ok" } }],
        })
    }
    return [...messages.values()]
}

const cmdCtx = (state: any, config: any, args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: SES,
    messages: blockRaw(state),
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
        seedCurrentLegacyBlocks(state, [summary(2, "x".repeat(4000))])

        const result = await handlePromote(cmdCtx(state, makeConfig(), ["b2"]))

        assert.equal(result.success, true, result.message)
        // CP-ctx-060 BLOCK 21 / DD-3 — the literal ` tokens` is retired at this site in favour of
        // `formatTopologyTokens`, so one occurrence reads the same on promote, `enumerate` and the
        // `<context-topology>` grid. Sub-1K renders BARE and exact (`~125`), which is more precise
        // than a decimal, not a fallback from one. The `: ` head and parentheses stay: this is a
        // single-fact confirmation with no exception fields, so there is no row to join.
        assert.match(result.message, /b2: compressed block \(~\d+\)/)
        assert.ok(!result.message.includes(" tokens"), "the raw-integer ` tokens` form is gone")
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

    it("the three namespaced key classes cannot collide with one another", () => {
        // Every class is minted from one site in messages/utils.ts. This pins that their
        // images stay disjoint, which is what makes the shared Set safe as classes are added.
        //
        // CP-040 EXTENDS this control rather than replacing it: the block-vs-message assertions
        // below are CP-033's, unchanged, and the region class is added alongside them. The
        // per-class constructor pins are the assertions that bite when a prefix is deleted —
        // each names the exact string its prefix produces, so removing any one turns this red.
        const blockKeys = [1, 3, 42].map(blockGrantKey)
        const msgKeys = ["1", "3", "42", "b3", "block:3"].map(messageGrantKey)
        // Adversarial by construction: components that LOOK like the other classes' keys.
        const regionKeys: string[] = [
            ["msg_a", "prt_a", "task_result"],
            ["3", "42", "task_error"],
            ["block:3", "msg:3", "task_result"],
        ].map(([m, p, r]) => regionGrantKey(m, p, r))

        for (const b of blockKeys) {
            assert.equal(msgKeys.includes(b), false, `${b} collides with a message key`)
        }
        // Pairwise across all three images, so adding a class cannot silently reopen the
        // property that adding a class is exactly what threatens.
        const classes: Array<[string, string[]]> = [
            ["block", blockKeys],
            ["message", msgKeys],
            ["region", regionKeys],
        ]
        for (const [nameA, keysA] of classes) {
            for (const [nameB, keysB] of classes) {
                if (nameA === nameB) continue
                for (const k of keysA) {
                    assert.equal(keysB.includes(k), false, `${nameA} key ${k} collides with ${nameB}`)
                }
            }
        }

        // And no class can be produced by another's constructor.
        assert.equal(blockGrantKey(3), "block:3")
        assert.equal(messageGrantKey("3"), "msg:3")
        // The region key's variable-width fields are length-prefixed (`<len>:<field>`) so the
        // join stays injective without assuming host IDs are colon-free — a premise
        // `packages/core/src/id/id.ts:24-33` falsifies. The trailing tag needs no length.
        assert.equal(
            regionGrantKey("msg_a", "prt_a", "task_result"),
            "region:5:msg_a:5:prt_a:task_result",
        )
    })

    it("a colon-bearing host ID cannot shift the join's field boundary", () => {
        // THE CASE THE CROSS-PREFIX CONTROL ABOVE CANNOT SEE. That control tests collision
        // BETWEEN prefixes; this is a collision WITHIN one — two distinct triples landing on a
        // single string because the boundary between fields moved. A test suite can hold the
        // first and still ship the second, and this suite did.
        //
        // The premise that made the bare `:` join look safe — "host identifiers are colon-free"
        // — is false at its source: `generateID` accepts a caller-supplied ID on
        // `startsWith(prefix)` ALONE and returns it unchanged, with no charset constraint
        // (`packages/core/src/id/id.ts:24-33`). Both IDs below therefore PASS host validation;
        // they are admissible, not fantasy.
        const shiftedLeft = regionGrantKey("msg_a", "prt_x:prt_y", "task_result")
        const shiftedRight = regionGrantKey("msg_a:prt_x", "prt_y", "task_result")
        assert.notEqual(
            shiftedLeft,
            shiftedRight,
            "two distinct callbacks share one grant key — promoting either releases both",
        )

        // THE ATTACK ON THE FIX ITSELF. A length-prefixed join is read by taking a digits-only
        // token, so the adversarial case is an ID whose own text imitates one. It cannot
        // succeed — the length is counted before the field is read, never searched for inside
        // it — but the property is worth pinning at the boundary rather than argued.
        assert.notEqual(
            regionGrantKey("msg5:prt_a", "prt_b", "task_result"),
            regionGrantKey("msg5", "prt_a:prt_b", "task_result"),
        )

        // POSITIVE CONTROL: the same instrument on a genuine duplicate. Without this, a
        // constructor that returned a fresh unique string per call would satisfy every
        // assertion above while granting nothing.
        assert.equal(
            regionGrantKey("msg_a", "prt_x:prt_y", "task_result"),
            regionGrantKey("msg_a", "prt_x:prt_y", "task_result"),
            "the same triple must map to the same key, or no grant is ever readable",
        )
    })

    it("distinct async callback regions produce distinct grant keys", () => {
        // Nothing reads a grant key back, so an ambiguous join would surface only as one
        // promotion silently granting a DIFFERENT target. The join is unambiguous because each
        // variable-width field is length-prefixed, which needs no assumption about what a host
        // identifier may contain. This pins the consequence rather than the argument.
        const keys = [
            regionGrantKey("msg_a", "prt_a", "task_result"),
            regionGrantKey("msg_a", "prt_a", "task_error"), // same part, other region
            regionGrantKey("msg_a", "prt_b", "task_result"), // same message, other part
            regionGrantKey("msg_b", "prt_a", "task_result"), // other message, same part id
        ]
        assert.equal(new Set(keys).size, keys.length, "two distinct targets share one grant key")

        // POSITIVE CONTROL: the same instrument reports a genuine duplicate, so a passing
        // result above is discrimination rather than silence.
        const withDuplicate = [...keys, regionGrantKey("msg_a", "prt_a", "task_result")]
        assert.equal(new Set(withDuplicate).size, keys.length)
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
            /neither carried nor replaced/,
        )
    })

    it("POSITIVE CONTROL: the same call passes once the block is carried", () => {
        // RE-AIMED by CP-ctx-063 C1. This fixture's axis is the DISPOSITION rule — that a carry
        // satisfies the requirement — and the inline syntax was incidental to it. The carry now
        // has to end its line, so the fixture moves; what it proves does not.
        assert.doesNotThrow(() =>
            validateSummaryPlaceholders(
                parseBlockPlaceholders("before, and then:\n(b3)"),
                [3],
                blockMap(3),
                [],
            ),
        )
    })

    it("NEGATIVE CONTROL: the former mid-sentence form no longer carries (CP-ctx-063 C1)", () => {
        // The same block, the same range, the same call — differing ONLY in where the marker
        // sits. That one-variable contrast is what makes the assertion above a statement about
        // position rather than about disposition in general. This exact string validated before
        // C1, which is the silent-capture branch the CP closes.
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("before (b3) after"),
                    [3],
                    blockMap(3),
                    [],
                ),
            /neither carried nor replaced/,
        )
    })

    it("naming it in replace also satisfies the requirement", () => {
        assert.doesNotThrow(() =>
            validateSummaryPlaceholders(parseBlockPlaceholders("no marker"), [3], blockMap(3), [3]),
        )
    })

    // ========================================================================
    // CP-ctx-060 ADDENDUM 3 — the grammar is CASE-SENSITIVE.
    //
    // THE FIELD DEFECT. `BLOCK_PLACEHOLDER_REGEX` carried an `i` flag, so an agent citing the
    // A/B option labels of a document it was summarizing — "(B1)", "(B2)" — had that ordinary
    // prose captured as block-carry directives. Session `ses_f5cfa4865ffeCME0Onmk7CRrWv`, compress
    // `toolu_016Zqdzhwr2M8n1B5fmjTaTv`: fifteen capital-B citations, zero lowercase, and the call
    // failed with `Invalid block placeholders for selected range: (b1), (b2)` plus
    // `Duplicate block placeholders are not allowed: (b1), (b2)`.
    //
    // AND IT WAS UNDIAGNOSABLE: the errors re-render from the parsed integer, so they named `(b1)`
    // — a string absent from the agent's input. The strings below are the REAL ONES from that
    // summary, not synthetic stand-ins.
    //
    // Pre-existing since `c8697da` and present verbatim in canonical `54a33bc`.
    // ========================================================================

    /** Verbatim from the field summary that failed. */
    const FIELD_PROSE =
        "3 usage constants (B1)\n" +
        "5b `src/paths.ts` (B1)\n" +
        "16 `tui.tsx` (B2)\n" +
        "17 `package.json` exports + deps (B2)"

    it("A3-1 the REAL field prose parses to ZERO placeholders", () => {
        // FIXTURE GUARD: the fixture really contains the pattern, or this passes vacuously.
        assert.match(FIELD_PROSE, /\(B1\)/, "FIXTURE GUARD: capital-B citations are present")
        assert.doesNotMatch(FIELD_PROSE, /\(b\d+\)/, "FIXTURE GUARD: and NO lowercase form is")

        assert.deepEqual(
            parseBlockPlaceholders(FIELD_PROSE),
            [],
            "capital-B prose is prose. Under the `i` flag this yielded four placeholders — two " +
                "distinct ids, each twice — which is exactly the duplicate+invalid pair the field " +
                "call reported",
        )
    })

    it("A3-2 CONTRAST THAT MUST SURVIVE: a genuine lowercase carry still parses and validates", () => {
        // The control against over-correction. If removing `i` had broken the real grammar, this
        // is what would catch it — and it is the whole point of the feature.
        // RE-AIMED by CP-ctx-063 C1 — the axis here is *lowercase still works*, which must
        // survive; only the marker's position moves to satisfy the new anchoring rule.
        const parsed = parseBlockPlaceholders("summary carrying forward:\n(b1)")
        assert.equal(parsed.length, 1)
        assert.equal(parsed[0].blockId, 1)
        assert.equal(parsed[0].raw, "(b1)", "the matched text is the canonical form")
        assert.doesNotThrow(() => validateSummaryPlaceholders(parsed, [1], blockMap(1), []))
    })

    it("A3-3 FAILURE DIRECTION: a would-be uppercase carry now gets the ACTIONABLE error", () => {
        // The disposition that makes case-sensitivity safe. An agent that writes `(B1)` INTENDING
        // a carry no longer has it silently accepted as a directive, nor silently dropped: block 1
        // is in range, nothing carried it, so the fail-closed rule names the real problem and says
        // what to do about it. Before the fix this same input produced `Invalid`/`Duplicate`
        // errors naming a string the agent never wrote.
        assert.throws(
            // RE-AIMED by CP-ctx-063 C1 to a LINE-FINAL uppercase marker. Left mid-sentence this
            // would have passed for the wrong reason after C1 — position, not case — and the
            // case axis this test exists for would have gone silently untested.
            () => validateSummaryPlaceholders(parseBlockPlaceholders("carrying forward:\n(B1)"), [1], blockMap(1), []),
            // RE-PINNED by CP-ctx-063 C3, and asserted as an EXACT `error.message` rather than a
            // regex: this is arm e, one of exactly three model-visible surfaces licensed to
            // state the line-final rule, and the bare `b1` ref is deliberate — the agent wrote
            // no marker for this block, so showing it `(b1)` would report text it never authored.
            //
            // A validation function, not a RegExp: `assert.throws` matches a RegExp against the
            // error's STRING FORM (`Error: <message>`), so an anchored `^Compress failed:` can
            // never match. Exact equality on `.message` is what makes this a byte pin.
            (error: Error) => {
                assert.equal(
                    error.message,
                    "Compress failed: blocks in the range are neither carried nor replaced: b1. Carry each by ending a line with (bN) where its text belongs, or name it in replace. This call staged nothing and did not change your queue.",
                )
                return true
            },
        )
    })

    it("A3-4 INVERTED by CP-ctx-063 C2 — `{block_N}` is retired, and the CASE axis moves to line-final markers", () => {
        // INVERTED, not re-aimed: this fixture's axis IS the grammar, and the grammar changed.
        // C2 retires `{block_N}` outright — a capture path no prompt, schema or README ever
        // stated, and which `formatBlockPlaceholder` never emitted, so it could only ever have
        // captured an agent that never asked for it. Zero genuine uses in 656 corpus calls.
        assert.deepEqual(
            parseBlockPlaceholders("{block_1}"),
            [],
            "the retired alternative parses nothing even in the most favourable position",
        )
        assert.deepEqual(parseBlockPlaceholders("x {block_1} y"), [], "nor mid-line")
        assert.deepEqual(parseBlockPlaceholders("x {BLOCK_1} y"), [], "and neither case survives")

        // The CASE axis survives, measured where POSITION IS HELD CONSTANT. Both markers below
        // end their line, so case is the only variable between them — which is what makes the
        // negative discriminating rather than merely true. Under the `i` flag the first parses.
        assert.deepEqual(
            parseBlockPlaceholders("carried here: (B1)"),
            [],
            "uppercase is prose wherever it sits",
        )
        assert.equal(
            parseBlockPlaceholders("carried here: (b1)").length,
            1,
            "CONTROL: the identical position in lowercase IS a directive, so the line above fails on CASE and not on position",
        )
    })

    it("A3-5 MIXED: real carries survive beside capital-B prose in one summary", () => {
        // The composite the field case would actually produce once an agent carries correctly
        // while still citing option labels. Only the lowercase directive is a directive.
        // RE-AIMED by CP-ctx-063 C1 — the axis is *a carry survives beside prose*, so only the
        // marker's position moves. The capital-B lines of FIELD_PROSE are themselves line-final,
        // which keeps the contrast on CASE rather than on position.
        const parsed = parseBlockPlaceholders(`carrying forward:\n(b2)\n${FIELD_PROSE}`)
        assert.deepEqual(parsed.map((p) => p.blockId), [2], "one carry, and the prose stays prose")
        assert.doesNotThrow(() => validateSummaryPlaceholders(parsed, [2], blockMap(2), []))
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
                    // RE-AIMED by CP-ctx-063 C1. The former `"(b1) only"` stopped carrying b1
                    // at all once the rule became line-final, so the throw would have been
                    // driven by b1 AND b3 and the message below would have been FALSE — the
                    // test passing while asserting something untrue.
                    parseBlockPlaceholders("(b1)"),
                    [1, 2, 3],
                    blockMap(1, 2, 3),
                    [2],
                ),
            /neither carried nor replaced/,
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
            /replace names blocks more than once/,
        )
    })

    it("rejects an unknown block in replace", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(parseBlockPlaceholders(""), [3], blockMap(3), [9]),
            /replace names blocks that do not exist in this conversation/,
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
        // RE-AIMED by CP-ctx-063 C1 — the axis is EXPANSION (a carried block's stored text is
        // spliced at the marker's position), and the inline syntax was incidental to it.
        const result = injectBlockPlaceholders(
            "start:\n(b3)\nend",
            parseBlockPlaceholders("start:\n(b3)\nend"),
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
        // RE-AIMED by CP-ctx-063 C1 — the axis is MIXED DISPOSITION (both consumed, only the
        // carried one expanded), which the marker's position has no bearing on.
        const summary = "keeping:\n(b1)\ndropping the other"
        const result = injectBlockPlaceholders(summary, parseBlockPlaceholders(summary), blockMap(1, 2), [2])

        assert.match(result.expandedSummary, /BODY-1/)
        assert.equal(result.expandedSummary.includes("BODY-2"), false)
        // Carried first, then replace-list order - stable and reproducible for the record.
        assert.deepEqual(result.consumedBlockIds, [1, 2])
    })
})

// ===========================================================================
// §4.5 — the block-removal journal record (4b spine)
//
// The suite stayed green when the record union gained its third arm, and that green proves
// only that nothing regressed: no removal record existed anywhere in the tree, so nothing
// constructed one. These tests are what actually drives the arm.
// ===========================================================================

const authoredKey = (n: number): any => ({
    messageOrdinal: n,
    messageCreatedAt: 1000 + n,
    messageId: `m${n}`,
    partIndex: 0,
    partId: `p${n}`,
    callId: `c${n}`,
})

/** Mirrors `recomputeRecordIntegrity` exactly, so a fixture is sealed the way the loader checks. */
function seal<T extends Record<string, any>>(record: T): T {
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } =
        record
    void recordIntegrityFingerprint
    return {
        ...record,
        recordIntegrityFingerprint: computeRecordIntegrityFingerprint({
            originProof,
            // Production's `recomputeRecordIntegrity` takes a `CompressJournalRecord` and TS
            // narrows the remainder for it. This helper is deliberately generic so one sealer
            // serves all three fixture shapes, and a generic `Omit<T, ...>` cannot be proven to
            // satisfy the union — hence the cast. It is a fixture-typing concession, not a
            // production one: the VALUE computed is byte-identical to what the loader recomputes,
            // which is the property these fixtures depend on.
            currentTopology: currentTopology as unknown as CurrentRecordTopology,
            currentCommit: commit,
            forkLineage,
        }),
    }
}

const exactRecord = (blockId: number, sourceId: string, callId: string): any =>
    seal({
        kind: "exact-compress",
        authoredKey: authoredKey(blockId),
        selectedSourceMessageIds: [sourceId],
        removableMessageIds: [sourceId],
        omittedMessageIds: [sourceId],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        inducedOutputIds: [],
        createdBlockId: blockId,
        anchorMessageId: sourceId,
        storedSummary: `summary b${blockId}`,
        consumedBlocks: [],
        preserveEvidence: [],
        commit: { kind: "tool-call", messageId: `mc${blockId}`, partId: `pc${blockId}`, callId },
        originProof: { kind: "bound-candidate", originBoundFingerprint: `fp${blockId}` },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    })

/** An edge naming `producer`, with the fingerprint the graph validator recomputes. */
const edgeTo = (producer: any): any => ({
    blockId: producer.createdBlockId,
    producerKind: producer.kind,
    anchorMessageId: producer.anchorMessageId,
    storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
})

const removalRecord = (blockId: number, producer: any, callId: string): any =>
    seal({
        kind: "block-removal",
        authoredKey: authoredKey(blockId),
        createdBlockId: blockId,
        consumedBlocks: producer ? [edgeTo(producer)] : [],
        commit: { kind: "tool-call", messageId: `mr${blockId}`, partId: `pr${blockId}`, callId },
        originProof: { kind: "bound-candidate", originBoundFingerprint: `rp${blockId}` },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    })

describe("CP-033 §4.5 — replay of a block-removal record", () => {
    it("removes its target and creates no block of its own", () => {
        const b1 = exactRecord(1, "m_a", "call_a")
        const removal = removalRecord(2, b1, "call_r")

        const result = replayCompressionJournal({
            journal: [b1, removal],
            legacyCompressedMessageIds: [],
            commitSurvives: () => true,
        })

        assert.equal(result.activeBlocks.has(1), false, "b1 was removed")
        assert.equal(result.activeBlocks.has(2), false, "the removal renders no block of its own")
        assert.equal(result.activeBlocks.size, 0)

        // POSITIVE CONTROL: without the removal, b1 is active — so the absence above is caused
        // by the removal record, not by a fixture that could never have rendered.
        const withoutRemoval = replayCompressionJournal({
            journal: [b1],
            legacyCompressedMessageIds: [],
            commitSurvives: () => true,
        })
        assert.equal(withoutRemoval.activeBlocks.has(1), true)
    })

    it("UNDO: skipping the removal's commit brings the block back", () => {
        const b1 = exactRecord(1, "m_a", "call_a")
        const removal = removalRecord(2, b1, "call_r")

        // The removal's commit does not survive; b1's does. The skip IS the undo — no inverse
        // operation exists, because the consumed edge simply never applies.
        const result = replayCompressionJournal({
            journal: [b1, removal],
            legacyCompressedMessageIds: [],
            commitSurvives: (commit: any) => commit.callId !== "call_r",
        })

        assert.equal(result.activeBlocks.has(1), true, "b1 returns")
        assert.deepEqual(result.skippedBlockIds, [2])
    })

    it("the removal's own omissions are none — it removes a summary, not source", () => {
        const b1 = exactRecord(1, "m_a", "call_a")
        const removal = removalRecord(2, b1, "call_r")

        const result = replayCompressionJournal({
            journal: [b1, removal],
            legacyCompressedMessageIds: [],
            commitSurvives: () => true,
        })

        // b1's omission stands: the source message stays compressed away even though the
        // summary standing in for it is gone. Removing a block does not resurrect its source.
        assert.deepEqual([...result.omittedMessageIds], ["m_a"])
    })
})

describe("CP-033 §4.5 — graph validation of a block-removal record", () => {
    it("accepts a well-formed removal", () => {
        const b1 = exactRecord(1, "m_a", "call_a")
        assert.doesNotThrow(() =>
            validateCompressionGraph([b1, removalRecord(2, b1, "call_r")], {
                nextCompressBlockId: 3,
            }),
        )
    })

    it("rejects a removal that consumes nothing, so it records no effect", () => {
        assert.throws(
            () =>
                validateCompressionGraph([removalRecord(2, null, "call_r")], {
                    nextCompressBlockId: 3,
                }),
            /consumes nothing/,
        )
    })

    it("rejects double consumption of one block within a single commit", () => {
        // The CQ-4 extension: grouping now spans every kind carrying a real commit, so a
        // removal and a compression in ONE commit cannot both claim the same producer.
        //
        // FIXTURE NOTE — this test previously PASSED FOR THE WRONG REASON, caught by mutation:
        // reverting the extension left it green, because the graph was already rejected by two
        // other defects. (1) The two records carried different `messageId`/`partId`, so
        // `commitIdentityKey` never grouped them as siblings and the overlap rule was never
        // reached at all. (2) The successor's `omittedMessageIds` did not inherit `m_a` from the
        // block it consumes, so CJ-4.2's inheritance equality threw first. Both are fixed here
        // so the ONLY defect left in this graph is the double consumption.
        //
        // The assertion also moved from the error CLASS to its MESSAGE. Matching
        // `CompressionGraphError` is what let the wrong reason pass: every graph defect
        // satisfies it, so the class tells you the graph was rejected and nothing about why.
        const sharedCommit = {
            kind: "tool-call" as const,
            messageId: "m_commit",
            partId: "p_commit",
            callId: "call_shared",
        }
        const b1 = exactRecord(1, "m_a", "call_a")
        const removal = seal({ ...removalRecord(2, b1, "unused"), commit: sharedCommit })
        const successor = seal({
            ...exactRecord(3, "m_b", "unused"),
            commit: sharedCommit,
            consumedBlocks: [edgeTo(b1)],
            // CJ-4.2: omitted = removable ∪ omissions inherited from consumed exact producers.
            omittedMessageIds: ["m_b", "m_a"],
        })

        assert.throws(
            () => validateCompressionGraph([b1, removal, successor], { nextCompressBlockId: 4 }),
            /also consumes/,
        )
    })

    it("POSITIVE CONTROL: the same graph is valid when only one record consumes b1", () => {
        // Isolates the cause: identical to the case above except the removal consumes a
        // DIFFERENT block, so nothing overlaps and the graph must validate cleanly. Without
        // this, "it threw" would again be consistent with a malformed fixture.
        const sharedCommit = {
            kind: "tool-call" as const,
            messageId: "m_commit",
            partId: "p_commit",
            callId: "call_shared",
        }
        const b1 = exactRecord(1, "m_a", "call_a")
        const b2 = exactRecord(2, "m_b", "call_b")
        const removal = seal({ ...removalRecord(3, b2, "unused"), commit: sharedCommit })
        const successor = seal({
            ...exactRecord(4, "m_c", "unused"),
            commit: sharedCommit,
            consumedBlocks: [edgeTo(b1)],
            omittedMessageIds: ["m_c", "m_a"],
        })

        assert.doesNotThrow(() =>
            validateCompressionGraph([b1, b2, removal, successor], { nextCompressBlockId: 5 }),
        )
    })
})

describe("CP-033 §4.5 — the load validator (the cascade site the compiler cannot reach)", () => {
    const persisted = (journal: any[]): any => ({
        persistedVersion: 5,
        compressJournal: journal,
    })

    it("loads a removal record, which anchors nothing and stores nothing", () => {
        const b1 = exactRecord(1, "m_a", "call_a")
        assert.doesNotThrow(() =>
            validatePersistedV4(persisted([b1, removalRecord(2, b1, "call_r")]), 5, "ses", "f.json"),
        )
    })

    it("refuses a removal that consumes nothing", () => {
        assert.throws(
            () => validatePersistedV4(persisted([removalRecord(2, null, "call_r")]), 5, "ses", "f.json"),
            /consumes nothing/,
        )
    })

    it("POSITIVE CONTROL: a block-CREATING record still must anchor", () => {
        // Proves the branch narrowed the requirement rather than dropping it: the exact arm
        // still demands `anchorMessageId`, so the removal arm's exemption is scoped.
        const broken = seal({ ...exactRecord(1, "m_a", "call_a"), anchorMessageId: "" })
        assert.throws(
            () => validatePersistedV4(persisted([broken]), 5, "ses", "f.json"),
            /anchorMessageId/,
        )
    })
})

describe("CP-033 §4.5 — the bound fingerprint covers block removals", () => {
    const b3 = exactRecord(3, "m_c", "call_c")
    const b4 = exactRecord(4, "m_d", "call_d")

    /** A bound-candidate digest input that varies ONLY in what it removes. */
    const boundInputRemoving = (removals: any[]): any => ({
        managementActivityGeneration: 1,
        planGeneration: 2,
        rawIdentity: "raw-1",
        commitBoundary: { kind: "legacy-unanchored" },
        orderedIntentKeys: [],
        // Held CONSTANT across every case here, the empty one included. In production a removal
        // does allocate an ID, so `allocatedIds` would differ too — pinning it is what isolates
        // `removals` as the sole varying input, and so what makes this a test of that field
        // rather than an accidental test of the allocation list.
        allocatedIds: [7],
        outputRevisions: [],
        completeCompressionTopology: [],
        removals,
        exactSummaryBytes: [],
        ordinaryEffects: { d: 1 },
        overflowEffects: { d: 2 },
    })

    const removalOf = (producer: any): any => ({
        createdBlockId: 7,
        authoredKey: authoredKey(7),
        consumedBlocks: [edgeTo(producer)],
    })

    it("a candidate that removes a block does not digest as one that removes nothing", () => {
        // The decision's own stated rationale: a bound fingerprint proves candidate IDENTITY,
        // and a removal is part of the authored mutation, so leaving removals out of the digest
        // would let these two materially different candidates collide.
        assert.notEqual(
            computeBoundFingerprint(boundInputRemoving([removalOf(b3)])),
            computeBoundFingerprint(boundInputRemoving([])),
        )
    })

    it("removing b3 does not digest as removing b4 — the TARGET is covered, not just the count", () => {
        // The case `allocatedIds` alone CANNOT catch: both candidates allocate exactly one
        // removal ID, so an identity covering only allocations would call these equal. This is
        // precisely why `removals` carries the consumed EDGES rather than a count.
        assert.notEqual(
            computeBoundFingerprint(boundInputRemoving([removalOf(b3)])),
            computeBoundFingerprint(boundInputRemoving([removalOf(b4)])),
        )
    })

    it("POSITIVE CONTROL: identical removals digest identically", () => {
        // Without this, both inequalities above would pass just as well against a digest that
        // was simply unstable — which would prove nothing about coverage.
        assert.equal(
            computeBoundFingerprint(boundInputRemoving([removalOf(b3)])),
            computeBoundFingerprint(boundInputRemoving([removalOf(b3)])),
        )
    })
})

// ===========================================================================
// §4.5 — the staged block prune: shape, domain rule, removal, and the result line
// ===========================================================================

const stageBlocks = (state: any, blocks: Array<{ blockId: number; anchorMessageId: string }>) =>
    stageOperation(state, {
        tool: "prune",
        blocks,
        plannedDelta: 100,
        origins: new Map(),
        authoredKey: authoredKey(1),
    } as any)

describe("CP-033 §4.5 — the staged block-prune shape", () => {
    it("is a prune to every surface that reads `tool`, and a block prune to `isBlockPrune`", () => {
        // The whole point of sharing `tool: "prune"`: `icm-cmd queue-clear prune` filters on it,
        // the execution lines group on it, and the plan preview interpolates it verbatim. A
        // fourth token would have had to be mapped back at each of those.
        const state = stateWithBlocks([3])
        const staged = stageBlocks(state, [{ blockId: 3, anchorMessageId: "m_anchor_3" }])

        assert.equal(staged.operation.tool, "prune", "every `tool`-reading surface still sees prune")
        assert.equal(isBlockPrune(staged.operation), true)
    })

    it("POSITIVE CONTROL: a tool-output prune is NOT a block prune", () => {
        // Without this, `isBlockPrune` returning true above would prove nothing — a predicate
        // that answered true for everything would pass the assertion just as well.
        const state = stateWithBlocks([3])
        const staged = stageOperation(state, {
            tool: "prune",
            callIDs: ["call_x"],
            plannedDelta: 10,
            origins: new Map(),
        } as any)
        assert.equal(isBlockPrune(staged.operation), false)
    })

    it("deduplicates blocks and refuses an empty operation", () => {
        const state = stateWithBlocks([3])
        const staged = stageBlocks(state, [
            { blockId: 3, anchorMessageId: "m_anchor_3" },
            { blockId: 3, anchorMessageId: "m_anchor_3" },
        ])
        assert.equal((staged.operation as any).blocks.length, 1, "one block, not two edges for it")

        assert.throws(
            () => stageBlocks(stateWithBlocks([3]), []),
            /no blocks/,
            "an operation with nothing to remove must not stage",
        )
    })
})

describe("CP-033 §4.5 — applying a staged block prune", () => {
    it("allocates a record ID but does NOT touch the flat cache — removal is record-coupled", async () => {
        const state = stateWithBlocks([3, 4])
        state.nextCompressBlockId = 5
        const staged = stageBlocks(state, [{ blockId: 3, anchorMessageId: "m_anchor_3" }])

        const prepared = prepareDegradedCommitCandidate(
            state,
            prepareStagedQueue(state, blockRaw(state), noopLogger as any),
            null,
        )

        // B-1 — the candidate deliberately leaves `compressSummaries` ALONE. The removal is
        // performed in `installBoundCommit`, coupled to the record, so a degraded batch that
        // writes no record cannot drop the block from the flat cache while the journal goes on
        // rendering it. Where the removal DOES land is pinned by the B-1 suite below.
        assert.deepEqual(
            prepared.candidate.compressSummaries.map((s: any) => s.blockId),
            [3, 4],
            "the candidate leaves the flat cache untouched",
        )
        // The effects are held separable so a degrade can withhold all of them at once.
        assert.deepEqual(prepared.candidate.blockRemovals.seqs, [staged.operation.seq])
        assert.deepEqual(prepared.candidate.blockRemovals.blockIds, [3])
        // The removal takes a REAL id from the monotonic high-water, because replay is one
        // ascending-`createdBlockId` pass and every structural gate keys on that field.
        assert.equal(prepared.candidate.removalBlockIdBySeq.get(staged.operation.seq), 5)
        assert.equal(prepared.candidate.nextCompressBlockId, 6, "the counter only moves forward")
    })

    it("drafts a REMOVAL, not an output revision — the silent-drop site", () => {
        // The defect the staged shape exists to make impossible: a block prune falling into
        // `compileQueue`'s output-revision branch drafts nothing at all (its callID target list
        // is correctly empty), so bind writes no record, replay never retires the block, and the
        // agent is told the prune was queued.
        const state = stateWithBlocks([3])
        state.nextCompressBlockId = 4
        stageBlocks(state, [{ blockId: 3, anchorMessageId: "m_anchor_3" }])

        // Driving `compileQueue` directly rather than reading `state.composedPlan`: staging does
        // not populate that field — `recomposeStagedPlan` does, and only the tools call it — so
        // reading it here would have tested a field this fixture never filled. This also drives
        // the exact producer whose branch is under test.
        const compiled: any = compileQueue([] as any, new Map() as any, state.stagedOps, {
            ordinaryCounterId: "oc",
            ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
            reading: { messageId: "m1", tokens: 0 },
            overflowCounterId: "fc",
            provider: "p",
            model: "m",
            tokenizer: "t",
        } as any)
        assert.equal(compiled?.valid, true, "the queue compiled")
        assert.equal(compiled.plan.commitDraft.blockRemovalDrafts.length, 1)
        assert.deepEqual(compiled.plan.commitDraft.blockRemovalDrafts[0].blockIds, [3])
        assert.equal(
            compiled.plan.commitDraft.outputRevisionDrafts.length,
            0,
            "a block has no ToolRevision to draft",
        )
    })
})

describe("CP-033 §4.5 — one call is domain-homogeneous", () => {
    /** Reaches the domain check, which runs BEFORE any message fetch — so the client is a trap. */
    const pruneCtx = (state: any): any => ({
        client: {
            session: {
                messages: async () => {
                    throw new Error("the domain check must reject before any I/O")
                },
            },
        },
        config: makeConfig(),
        workingDirectory: "/w",
        logger: { forSession: () => noopLogger },
        getState: () => state,
    })

    it("rejects a call mixing compound refs and block IDs, before staging", async () => {
        const state = stateWithBlocks([3])
        await assert.rejects(
            () =>
                executePruneOperation(
                    pruneCtx(state),
                    { sessionID: SES, messageID: "m1" },
                    ["msg0005-01NFqK", "b3"],
                    "noise" as any,
                    "Prune",
                ),
            /not both/,
        )
        assert.equal(state.stagedOps.length, 0, "nothing staged")
    })
})

describe("CP-033 §4.5 — the inline result line renders a block", () => {
    it("counts and renders a block as its canonical bN", () => {
        // The CP's named behavioral obligation. Before the collection was discriminated, both
        // interpolations were driven by a callID list a block could not enter, so a block prune
        // rendered `Queued prune for 0 target(s): []` — a true count of the wrong collection.
        const targets = [
            { kind: "block" as const, blockId: 3 },
            { kind: "block" as const, blockId: 12 },
        ]
        assert.equal(targets.length, 2, "the count is the collection's length")
        assert.equal(formatInlineManagedTargets(targets, new Map()), "b3, b12")
    })

    it("POSITIVE CONTROL: tool outputs still render through their metadata, unchanged", () => {
        // Proves the generalization preserved the incumbent rendering rather than flattening
        // every target to a bare ref.
        const metadata = new Map<string, any>([
            ["call_a", { tool: "read", parameters: { filePath: "/w/lib/a.ts" } }],
        ])
        assert.equal(
            formatInlineManagedTargets(toolOutputTargets(["call_a"]), metadata, "/w"),
            "read: lib/a.ts",
        )
    })

    it("renders `none` for an empty collection", () => {
        assert.equal(formatInlineManagedTargets([], new Map()), "none")
    })
})

// ===========================================================================
// B-1 — a degraded block prune must be a true no-op, not a silent non-effect
// ===========================================================================

describe("CP-033 §4.7 (B-2) — the identity-only guard runs at APPLY time", () => {
    const guardEvidence = {
        inRangeBlockCount: 1,
        carriedBlockCount: 1,
        replacedAny: false,
        inRangeBlockAnchors: ["m_a"],
        authoredBodyEmpty: true,
    }
    const stagedCompress = (over: any = {}): any => ({
        seq: 1,
        tool: "compress",
        anchorMessageId: "m_a",
        expandedSummary: "(carried body)",
        consumedBlockIds: [1],
        manageableToolIds: [],
        // Legitimately staged: the carried block's anchor PLUS real conversation to consolidate.
        manageableMessageIds: ["m_a", "m_live"],
        preserveCallIds: [],
        newSummaryTokens: 10,
        liveRemoved: 100,
        plannedDelta: 90,
        origins: new Map(),
        guardCurrentTurn: true,
        authoredKey: authoredKey(1),
        semanticGuard: guardEvidence,
        ...over,
    })
    const userMsg = (id: string): any => ({
        info: { id, role: "user" },
        parts: [{ id: `p_${id}`, type: "text", text: "x" }],
    })
    // `m_live` is the message that BECAME the current turn; `m_a` is the block's anchor.
    const messages = [userMsg("m_a"), userMsg("m_live")]
    const derive = (op: any) => deriveEffectiveOps([op], messages, noopLogger as any, () => 50)

    it("drops a compress that CP-037's exclusion degenerated into a pure re-wrap", () => {
        // THE TRANSITION, not a static fixture. The operation was valid at stage time; CP-037's
        // apply-time current-turn exclusion strips `m_live`, leaving only the block's own
        // anchor — so it now removes nothing and merely re-wraps the carried block under a new
        // ID, which is exactly what §4.7 forbids.
        assert.equal(derive(stagedCompress()).length, 0, "it must not reach bind")
    })

    it("POSITIVE CONTROL: real raw relief surviving the exclusion is kept", () => {
        // Without this the drop above would pass equally against a guard that rejected every
        // compress carrying a block.
        const effective = derive(stagedCompress({ manageableMessageIds: ["m_a", "m_live", "m_x"] }))
        assert.equal(effective.length, 1, "consolidating real conversation is not a re-wrap")
        assert.deepEqual((effective[0] as any).manageableMessageIds, ["m_a", "m_x"])
    })

    it("POSITIVE CONTROL: absent evidence does not fire the guard", () => {
        assert.equal(derive(stagedCompress({ semanticGuard: undefined })).length, 1)
    })

    it("a REPLACED block is never an identity re-wrap", () => {
        const op = stagedCompress({ semanticGuard: { ...guardEvidence, replacedAny: true } })
        assert.equal(derive(op).length, 1)
    })
})

describe("CP-033 B-1 — a degraded block prune applies nothing", () => {
    /** One block that is BOTH journaled (so replay renders it) and in the flat cache. */
    const stateWithJournaledBlock = (): any => {
        const state = stateWithBlocks([1])
        state.outputAuthority.nextCompressBlockId = 2
        const { inducedOutputIds, ...old } = exactRecord(1, "m_a", "call_a")
        assert.deepEqual(inducedOutputIds, [])
        const record = { ...old, outputEffects: [], preserveEvidence: [] }
        record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
        state.outputAuthority.records = [record]
        // Anchor and stored bytes match the record's, or the two stores would be describing
        // different blocks before the test even begins.
        state.compressSummaries = [
            { blockId: 1, anchorMessageId: "m_a", summary: "summary b1" },
        ]
        return state
    }

    /** RENDER authority: the journal. This is what the model actually sees. */
    const renders = (state: any): boolean =>
        replayCompressionJournal({
            journal: composeCompressionJournal(state),
            legacyCompressedMessageIds: [],
            commitSurvives: () => true,
        }).activeBlocks.has(1)

    /** Actual address resolver, over the same current raw/graph as rendering. */
    const addressable = (state: any): boolean =>
        buildSearchContext(state, blockRaw(state)).summaryByBlockId.has(1)

    /** Minimal bound commit — only the fields `installBoundCommit` reads. */
    // `any` on both sides, so the compiler enforces NOTHING here: this fixture is a hand-written
    // mirror of `BoundCommit`'s install-relevant collections and has to be maintained as one.
    // CP-040 §3.5.2 added two more that `installBoundCommit` iterates, and their absence surfaced
    // as `bound.regionRevisions is not iterable` rather than as a type error. Empty is the honest
    // value — these cases commit no region work — but the fields must be PRESENT, because install
    // deliberately does not defend against a malformed candidate with `?? []`: a bound candidate
    // missing a collection is a bug to surface, not a shape to tolerate.
    const boundWith = (state: any, removalRecords: any[], prepared: any): any => ({
        outputAuthority: { ...structuredClone(state.outputAuthority), records: [...structuredClone(state.outputAuthority.records), ...removalRecords] },
        outputRevisions: [],
        compressRecords: [],
        removalRecords,
        regionRevisions: [],
        regionEvidence: [],
        materializedLegacyRecords: [],
        // Bind always emits both currency arms, and install now reads them: statistics take
        // the bound ordinary credit (Gate C B2b) and the reported aggregates come off the
        // sealed staged arm (Gate C B2a). Mirror the prepared candidate's own figures so this
        // stub stays the shape production really produces for this batch rather than a shape
        // no binder emits.
        ordinaryEffects: { nonnegativeManagedCredit: prepared.candidate.creditedTokens },
        stagedApplicationEffects: {
            representation: "staged-placeholder",
            totalDelta: prepared.candidate.totalDelta,
            preAnchorDelta: prepared.candidate.preAnchorDelta,
            postAnchorDelta: prepared.candidate.postAnchorDelta,
            legacyTotalDelta: prepared.candidate.legacyTotalDelta,
            legacyPreAnchorDelta: prepared.candidate.legacyPreAnchorDelta,
            legacyPostAnchorDelta: prepared.candidate.legacyPostAnchorDelta,
        },
    })

    it("leaves the block rendered AND addressable — the two stores agree", () => {
        const state = stateWithJournaledBlock()
        stageBlocks(state, [{ blockId: 1, anchorMessageId: "m_a" }])
        const prepared = prepareStagedQueue(state, blockRaw(state), noopLogger as any)

        // The degrade: no commit boundary resolved, so no bound candidate exists.
        const result = installStagedQueue(
            state,
            prepareDegradedCommitCandidate(state, prepared, null),
            null,
        )

        assert.equal(renders(state), true, "the journal still creates b1")
        assert.equal(addressable(state), true, "b1 still has canonical public reach")
        // THE PROPERTY THAT FAILED BEFORE. Previously the flat cache dropped b1 while the
        // journal kept creating it, so the block was visible in context and unreachable by
        // promote / prune / replace / (bN) — persisted, and undetectable by the agent.
        assert.equal(
            renders(state),
            addressable(state),
            "rendered and addressable must AGREE; divergence IS the B-1 defect",
        )
        assert.equal(
            state.outputAuthority.records.filter((r: any) => r.kind === "block-removal").length,
            0,
            "no removal record was written, which is why nothing may have been applied",
        )
        // ...and it must not be REPORTED as applied either.
        assert.equal(result.opCount, 0, "a withheld operation is not counted as applied")
        assert.equal(result.totalDelta, 0, "and is credited nothing")
        assert.equal(result.perOpSummaries.length, 0, "no line item claims it applied")
    })

    it("POSITIVE CONTROL: with a bound commit the block leaves BOTH stores", () => {
        // Without this the assertions above would pass just as well against an implementation
        // that had simply stopped removing blocks at all.
        const state = stateWithJournaledBlock()
        stageBlocks(state, [{ blockId: 1, anchorMessageId: "m_a" }])
        const prepared = prepareStagedQueue(state, blockRaw(state), noopLogger as any)
        const removal = removalRecord(2, composeCompressionJournal(state)[0], "call_r")

        const result = installStagedQueue(state, prepared, boundWith(state, [removal], prepared))

        assert.equal(addressable(state), false, "b1 no longer has canonical public reach")
        assert.equal(renders(state), false, "b1 no longer renders")
        assert.equal(result.opCount, 1, "the applied operation IS counted")
        assert.equal(result.perOpSummaries.length, 1)
    })

    it("address removal is driven by the RECORD, not by the staged operation", () => {
        // Coupling check: a bound commit carrying no removal record must not drop the block,
        // even though a block prune was staged and prepared. This is what makes the two stores
        // unable to disagree — the record is the single source for both.
        const state = stateWithJournaledBlock()
        stageBlocks(state, [{ blockId: 1, anchorMessageId: "m_a" }])
        const prepared = prepareStagedQueue(state, blockRaw(state), noopLogger as any)

        installStagedQueue(state, prepared, boundWith(state, [], prepared))

        assert.equal(addressable(state), true)
        assert.equal(renders(state), true)
    })
})

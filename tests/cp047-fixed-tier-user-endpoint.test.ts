/**
 * CP-ctx-047 audit S5 - the `fixed` tier's USER endpoint: AUTHORED, not merely non-synthetic.
 *
 * THE DEFECT. `topology-adapter.ts` re-derived §2.6's "earliest real user message" locally and
 * rejected any message carrying a synthetic part (`parts.some(p => p.synthetic)`). A genuine
 * instruction that shares its message with a host-added expansion carries BOTH kinds, so the
 * opening prompt was refused and the tier's subtraction moved to a later message - or, with no
 * later authored message, the tier went `unavailable` outright.
 *
 * WHY THE QUANTIFIER IS THE WHOLE BUG. CP-040 §3.1 already retired this proxy as its ROOT repair:
 * "This asked *is every part synthetic?* and treated yes as *this is ICM's own, skip it* - a
 * question about AUTHORSHIP answered with a proxy for it" (`utils.ts:284-289`). Host-produced
 * messages - async callbacks, compaction continuations, command summaries, shell wrappers - are
 * ALL-synthetic; a human message with an attachment is not. This module reintroduced the proxy in
 * a STRONGER form, `some` rather than `every`, which refuses the mixed case the original allowed.
 * The repair is to ask the named shared class, `isUserAuthoredMessage`.
 *
 * WHY COMPONENT-LEVEL IS RIGHT HERE, stated because the recent audit findings turned on the
 * opposite call. The defect lives entirely inside a pure function of the STORED array, and `raw`
 * IS that array - a production shape, not something a producer computes and a fixture imitates.
 * The wiring that delivers `raw` to `buildTopologyBlock` is already driven end-to-end by
 * `cp047-transform-join` and `cp047-region-wire-transform`. What could not be reached from those
 * files is the endpoint arithmetic, which is what this one measures.
 *
 * THE ASSERTIONS ARE EXACT FIGURES, NOT "NOT ZERO". `countText` here is `ceil(length / 4)`, so
 * every expected tier is computed from the fixture rather than observed from the output. That is
 * what makes the EXTRACTION half testable: admitting the mixed message but still counting all of
 * its text would move the defect instead of fixing it, and only an exact figure catches that -
 * the tier would still render, just wrong.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"

import {
    createTestSessionState as createRawSessionState,
    establishTestOrdinaryEpoch,
    TEST_REQUEST_OBSERVATION,
    recordAliasProvenance,
} from "./ordinary-epoch-fixture.js"
import { buildTopologyBlock } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"

const TEST_XDG = join(tmpdir(), `icm-cp047-s5-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp047_s5"
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

/** The harness's counter, reproduced so every expectation below is COMPUTED, never observed. */
const countText = (t: string) => Math.ceil(t.length / 4)

/** 204 chars -> 51 tokens. The only text a human actually wrote. */
const GENUINE = "REAL INSTRUCTION ".repeat(12)
/** A host-added file expansion riding the SAME message. Large enough to move the tier visibly. */
const EXPANSION = "<file-expansion path=/src/big.ts>" + "X".repeat(2_000) + "</file-expansion>"
/** The first assistant's input side. Chosen so the correct tier stays under 1K and renders plainly. */
const READING = 900

const EXPECTED_TIER = READING - countText(GENUINE)
const CONTAMINATED_TIER = READING - countText(GENUINE + "\n" + EXPANSION)

const userMessage = (id: string, parts: any[], time: number): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: time }, ...PROMPT_FIELDS },
    parts,
})

const textPart = (text: string, extra: Record<string, unknown> = {}): any => ({
    type: "text",
    id: `prt_${Math.random().toString(36).slice(2, 12)}`,
    text,
    ...extra,
})

/** The assistant that supplies `fixed`'s OTHER endpoint. Without it the tier is unavailable. */
const assistantWithReading = (time: number): any => ({
    info: {
        id: `a_${time}`,
        sessionID: SES,
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-opus-5",
        time: { created: time, completed: time + 1 },
        finish: "stop",
        tokens: { input: READING, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ type: "text", id: `prt_a_${time}`, text: "ASSISTANT REPLY" }],
})

function blockFor(raw: any[]): string {
    // `createSessionState`'s FIRST parameter is the ordinary-counter REGISTRY, not a session id.
    // Passing the id here makes `state.ordinaryCounters` a string and the epoch throws.
    const state: any = createRawSessionState()
    state.sessionId = SES // must match every message's sessionID
    establishTestOrdinaryEpoch(state)
    // §2.7 needs BOTH endpoints: an accepted reading AND a current request to screen it against.
    // Without this the counter answers `unavailable (no current request to screen against)` - a
    // correct product answer that would make every assertion below exercise the degenerate path.
    state.modelLimitsFor = TEST_REQUEST_OBSERVATION
    // CP-ctx-058 L4 fixes 2 (R2): the first-reading gate requires ATTRIBUTION, and an alias on
    // `info` is not attribution. Production records a corroborated identity at `chat.params` for
    // every request; this fixture predates the gate and supplied only the alias, so its reading was
    // `unknown` and the tier withheld. Duty unchanged — see `recordAliasProvenance`.
    recordAliasProvenance(state, raw as any)
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    assignMessageRefs(state, raw as any)
    const activeTable = buildManagementActiveView(state, raw as any, state.toolParameters.keys())
    return buildTopologyBlock({
        state,
        presented: raw as any,
        raw: raw as any,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        enabled: { prune: true, distill: true },
        protectedTools: [],
        countText,
    } as any)
}

/** The `fixed` line, isolated. It always renders (§2.6/D-12), so its absence is itself a failure. */
function fixedLine(block: string): string {
    for (const line of block.split("\n")) {
        if (line.trimStart().startsWith("fixed")) return line.trim()
    }
    assert.fail(`no \`fixed\` line in the block - the tier must always render:\n${block}`)
}

describe("CP-ctx-047 S5 - the fixed tier selects the AUTHORED opening prompt", () => {
    it("FIXTURE GUARD: the expected and contaminated tiers are genuinely different numbers", () => {
        // If these ever coincide, every assertion below passes for both the right and the wrong
        // extraction, and the file silently stops testing the half it exists to test.
        assert.notEqual(
            EXPECTED_TIER,
            CONTAMINATED_TIER,
            "fixture is degenerate - the expansion must move the tier",
        )
        assert.ok(EXPECTED_TIER > 0 && CONTAMINATED_TIER > 0, "both tiers must stay positive, or " +
            "`notPositive` would mask the difference behind one shared unavailable cause")
    })

    it("THE DEFECT: an instruction sharing its message with a host expansion IS the endpoint", () => {
        const block = blockFor([
            userMessage("u_open", [textPart(GENUINE), textPart(EXPANSION, { synthetic: true })], 100),
            assistantWithReading(200),
        ])
        const line = fixedLine(block)

        // Pre-fix this message was refused and, with no other authored message, the tier reported
        // this exact cause. Asserting the cause STRING is what makes the old behaviour nameable.
        assert.doesNotMatch(
            line,
            /no first user message in this session/,
            `the opening prompt was refused for carrying a synthetic co-part:\n${line}`,
        )
        assert.match(line, new RegExp(`~${EXPECTED_TIER}\\b`), `expected ~${EXPECTED_TIER}:\n${line}`)
    })

    it("EXTRACTION: the endpoint counts only the authored parts, not the host expansion", () => {
        const block = blockFor([
            userMessage("u_open", [textPart(GENUINE), textPart(EXPANSION, { synthetic: true })], 100),
            assistantWithReading(200),
        ])
        const line = fixedLine(block)

        // Admitting the message and then counting ALL its text is the half-fix: the tier renders,
        // so a presence check passes, and the number is wrong by the whole expansion.
        assert.doesNotMatch(
            line,
            new RegExp(`~${CONTAMINATED_TIER}\\b`),
            `the host expansion was counted into the endpoint:\n${line}`,
        )
        assert.match(line, new RegExp(`~${EXPECTED_TIER}\\b`))
    })

    it("an ignored authored-looking part is not counted either", () => {
        const block = blockFor([
            userMessage(
                "u_open",
                [textPart(GENUINE), textPart(EXPANSION, { ignored: true })],
                100,
            ),
            assistantWithReading(200),
        ])
        assert.match(fixedLine(block), new RegExp(`~${EXPECTED_TIER}\\b`))
    })

    it("an ALL-synthetic host message is skipped, and the authored one after it is chosen", () => {
        // The class the original predicate was aiming at - a delivered Task callback. It must still
        // be skipped, or this repair would have traded one wrong endpoint for another.
        const block = blockFor([
            userMessage("u_callback", [textPart("<task_result>DELIVERED</task_result>", { synthetic: true })], 50),
            userMessage("u_open", [textPart(GENUINE)], 100),
            assistantWithReading(200),
        ])
        assert.match(fixedLine(block), new RegExp(`~${EXPECTED_TIER}\\b`))
    })

    it("ICM's own injected carrier is skipped by OWNERSHIP, not by its markers", () => {
        // `info.hidden === true` - the old local test - is not what marks these. The shared class
        // asks `isIcmGeneratedMessage`, which reads the id prefix, so a carrier that happens to
        // carry ordinary-looking parts is still excluded.
        //
        // THE PREFIX IS READ FROM SOURCE, NOT INVENTED (`utils.ts:248`). A plausible-looking id
        // that does not match makes this test pass a MESSAGE THROUGH, and the resulting figure
        // reads exactly like a product defect - the first draft here used `icm-generated-...` and
        // reported `~896`, which is the carrier's own 4 tokens subtracted instead of the prompt's.
        const block = blockFor([
            { ...userMessage("msg_icm_summary_0001", [textPart("ICM STATUS LINE")], 50), info: {
                id: "msg_icm_summary_0001",
                sessionID: SES,
                role: "user",
                time: { created: 50 },
                ...PROMPT_FIELDS,
            } },
            userMessage("u_open", [textPart(GENUINE)], 100),
            assistantWithReading(200),
        ])
        assert.match(fixedLine(block), new RegExp(`~${EXPECTED_TIER}\\b`))
    })

    it("an empty-parts user message is not a zero-token endpoint", () => {
        // The old predicate returned TRUE for it (`[].some()` is false), so the tier subtracted a
        // fabricated zero and reported the reading itself as the system prompt. `deriveFixedTier`
        // cannot tell that from a genuinely empty opening prompt, which is why it must not arise.
        const block = blockFor([
            userMessage("u_empty", [], 50),
            userMessage("u_open", [textPart(GENUINE)], 100),
            assistantWithReading(200),
        ])
        const line = fixedLine(block)
        assert.doesNotMatch(line, new RegExp(`~${READING}\\b`), `an empty message was treated as ` +
            `the endpoint, so the whole reading was reported as fixed:\n${line}`)
        assert.match(line, new RegExp(`~${EXPECTED_TIER}\\b`))
    })

    it("with NO authored message the tier is unavailable, and says why", () => {
        // The conjugate: the repair must not admit host content as a fallback endpoint. This is
        // also the control proving the cause string above is reachable in this harness at all.
        const block = blockFor([
            userMessage("u_callback", [textPart("<task_result>DELIVERED</task_result>", { synthetic: true })], 50),
            assistantWithReading(200),
        ])
        // CP-ctx-058 L10d — the row no longer names the cause, so this asserts the tier is
        // WITHHELD and that no cause leaked into the block. The leaf's subject is unchanged and
        // the discriminating pair still holds: the authored case above asserts an exact figure,
        // this one asserts no figure at all, so a repair that admitted host content as a
        // fallback endpoint still fails here.
        //
        // WHAT THIS LEAF CAN NO LONGER SEE, stated rather than left implicit: WHICH cause was
        // recorded. This harness drives `buildTopologyBlock`, which returns only the rendered
        // string; `TopologyView.fixedCause` carries the identity and is asserted in
        // `cp058-l10d-fixed-cause-render.test.ts`. Converting this file's harness to the view
        // would be a wider change than the claim warrants.
        assert.match(fixedLine(block), /^fixed\s+unavailable\s+system prompt, tool definitions$/)
        assert.equal(block.includes("no first user message in this session"), false)
    })
})

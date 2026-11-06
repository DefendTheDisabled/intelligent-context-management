/**
 * CP-ctx-058 L10e item 4 — what the AGENT reads when a batch refuses, and what it can DO.
 *
 * THE STANDARD, and it cuts both ways. The user's 2026-09-18 ruling — *"it provides no
 * information upon which an agent or a user may act"* — struck text nobody could act on. L10d
 * applied it here by collapsing three throws to one fixed sentence, reasoning by analogy to the
 * `fixed` row's six causes. THE ANALOGY DOES NOT HOLD. For the `fixed` row the tier itself is
 * unmanageable, so every cause is equally inert. Here the affected output IS the lever: the agent
 * staged this compress and can re-stage it around that one output. Dropping the handle removed
 * the only fact it could act on — the same test, failed in the other direction.
 *
 * And the retry clause was false advice: *"Re-stage or run execute-management again"* is
 * deterministic failure for both targeted guards, which re-raise identically on the same queue.
 *
 * WHAT EACH LEAF DISCRIMINATES:
 *
 *   §A  THE END-TO-END DRIVE. The real `execute-management` tool, a real staged batch, a real
 *       refusal — and the agent-facing sentence pinned BYTE FOR BYTE. Not an injected error:
 *       `cp058-l5b-certified-closure-valuation.test.ts` holds that form and says so.
 *   §B  the ref is not decoration — it ROUND-TRIPS through the production resolver back to the
 *       output that was refused, so an agent copying it into `preserve` names the right thing.
 *   §C  the split holds in BOTH directions: internals stay in `detail`, never in `message`.
 *   §D  the no-target form, and the parameter-order regression it guards.
 *   §E  CONTROL: no retry advice survives anywhere in the agent's text.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    CERTIFIED_CLOSURE_AGENT_TEXT,
    certifiedClosureAgentText,
    CertifiedClosurePresentationError,
} from "../lib/messages/certified-closure-valuation.js"
import { createToolOutputRefResolver } from "../lib/messages/tool-output-ref-resolution.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import {
    BODYLESS_CALL_ID,
    OPERATOR_ONLY_DIAGNOSIS,
    stageBodylessSiblingRefusal,
} from "./cp058-l10e-bodyless-sibling.js"

/** The parent of the refused output is `P`, the third message — so `msg0002` by allocation. */
const EXPECTED_REF = "msg0002-editCC"

const EXPECTED_AGENT_TEXT =
    "ICM could not value one tool output this compress would prune (msg0002-editCC); " +
    "nothing was applied and your queue is retained. Re-stage with that output in " +
    "`preserve`, or with its message outside the range."

async function refuse(): Promise<any> {
    const f = await stageBodylessSiblingRefusal()
    try {
        await f.execute()
    } catch (error) {
        return { f, error }
    }
    assert.fail("the staged batch must refuse — the fixture's premises say it certifies a sibling")
}

describe("CP-ctx-058 L10e §A — the end-to-end drive", () => {
    it("the REAL execute-management refusal names the output, in the agent's own grammar", async () => {
        const { error } = await refuse()

        // BYTE FOR BYTE. A regex would pass against a sentence that had lost the handle again,
        // which is the exact regression this leaf exists to stop.
        assert.equal(error.message, EXPECTED_AGENT_TEXT)

        // And the shape is the agent's: `msgNNNN-fragment`, never a raw CallID. `toolu_`-style
        // prefixes are what D-11's mint strips, and a raw id is not addressable in `preserve`.
        assert.match(error.message, /\(msg\d{4}-[A-Za-z0-9_]+\)/)
    })
})

describe("CP-ctx-058 L10e §B — the ref round-trips", () => {
    it("an agent copying the ref into `preserve` names the output that was refused", async () => {
        const { f, error } = await refuse()

        const ref = String(error.message).match(/\((msg\d{4}-[A-Za-z0-9_]+)\)/)?.[1]
        assert.equal(ref, EXPECTED_REF, "premise: the sentence carries a parseable ref")

        // THROUGH THE PRODUCTION RESOLVER — the same one `compress.preserve` uses (CP-ctx-061's
        // identity seam). A ref that renders but does not resolve is decoration, and the agent
        // would spend a management step discovering it.
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: f.state.messageRefs.byRef,
            raw: buildRawMessageIndex(f.raw),
        })
        const parent: any = resolver.resolveParent(ref!)
        assert.equal(parent.kind, "parent", `the ref must resolve to a parent, got ${parent.kind}`)
        const output: any = resolver.resolveOutput(parent.target)
        assert.equal(output.kind, "resolved", `the ref must resolve to an output, got ${output.kind}`)
        assert.equal(
            output.callID,
            BODYLESS_CALL_ID,
            "and it must name the output the batch actually refused over",
        )
    })
})

describe("CP-ctx-058 L10e §C — the split holds in both directions", () => {
    it("internals stay in `detail`; the agent's sentence carries none of them", async () => {
        const { error } = await refuse()

        assert.match(
            String(error.detail),
            new RegExp(OPERATOR_ONLY_DIAGNOSIS),
            "the operator keeps the exact diagnosis",
        )

        // The vocabulary CP-038's prompt contract excludes from agent-facing text, checked over
        // the whole serialized result rather than a chosen field — a wrapper that serialized the
        // error's own properties is how `detail` could leak, and that fails here too.
        const rendered = JSON.stringify({ message: error.message })
        for (const internal of [
            "certified sibling",
            "certified-closure valuer",
            "presented representation",
            "bodyless current form",
            "journal-part-removed",
            "withholding disabled",
            "CP-ctx-058",
        ]) {
            assert.equal(
                rendered.includes(internal),
                false,
                `the agent-facing sentence leaks '${internal}'`,
            )
        }
        // POSITIVE CONTROL — without it the loop passes against an empty message.
        assert.ok(error.message.length > 60, "the agent must actually have been told something")
    })
})

describe("CP-ctx-058 L10e §F — a captured sibling ref is never offered as the move", () => {
    it("when the refused output's minted ref is another sibling's whole raw CallID, the agent gets the queue-level move", async () => {
        // A mints `call_abcdef` (C forces the length), which is also B's whole raw CallID, so the
        // resolver refuses it as ambiguous. Advising `preserve` with it would be advice that cannot succeed.
        const collide = ["call_call_abcdef111", "call_abcdef", "call_call_abcdeg222"]
        assert.equal(mintCallIdFragment(collide[0], collide), "call_abcdef", "PREMISE: the refused output mints the captured fragment")
        const f = await stageBodylessSiblingRefusal({ bodyless: collide[0], retaining: [collide[1], collide[2]] })
        let error: any
        try {
            await f.execute()
        } catch (caught) {
            error = caught
        }
        assert.ok(error, "the staged batch must refuse")
        assert.equal(error.message, CERTIFIED_CLOSURE_AGENT_TEXT)
        assert.doesNotMatch(error.message, /call_abcdef/, "no unusable handle reaches the agent")
    })
})

describe("CP-ctx-058 L10e §D — the no-target form", () => {
    it("the unnamed case gets the queue-level move, not a handle it cannot use", () => {
        // Constructed directly: the outer wrap fires on whatever the materialization raised, which
        // is not attributable to one member, and manufacturing that is not what this leaf is for.
        const wrapped = new CertifiedClosurePresentationError(
            "the certified sibling closure could not be resolved at its presented representation",
            null,
            new Error("underlying"),
        )
        assert.equal(wrapped.message, CERTIFIED_CLOSURE_AGENT_TEXT)
        assert.match(
            wrapped.message,
            /icm-cmd queue-clear compress/,
            "with no output to name, the actionable move is the queue-level one",
        )
        assert.equal(wrapped.cause instanceof Error, true, "the cause is still carried")
    })

    it("REGRESSION GUARD: a thrown value never reaches the agent's sentence", () => {
        // The outer wrap used to pass its `cause` as the SECOND argument. That position is now
        // `outputRef`, so an un-updated call site would compose `...would prune ([object Error])`
        // straight into the text the agent reads. This is the one-line mistake that change could
        // have made, pinned.
        const wrapped = new CertifiedClosurePresentationError(
            "detail",
            null,
            new Error("SECRET-INTERNAL-VALUE"),
        )
        assert.doesNotMatch(wrapped.message, /SECRET-INTERNAL-VALUE|\[object/)
    })
})

describe("CP-ctx-058 L10e §E — CONTROL: no advice that cannot succeed", () => {
    it("neither form tells the agent to retry the batch that just failed", () => {
        for (const text of [certifiedClosureAgentText(null), certifiedClosureAgentText("msg0007-01NFqK")]) {
            assert.doesNotMatch(
                text,
                /run execute-management again|try again|retry/i,
                "both targeted guards re-raise identically on the same queue, so a retry " +
                    "instruction spends a management step to learn what ICM already knew",
            )
            // And each still says what DID happen, which is the part the agent needs to trust.
            assert.match(text, /nothing was applied and your queue is retained/)
        }
    })
})

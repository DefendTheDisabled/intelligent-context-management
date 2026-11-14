/**
 * CP-ctx-084 T-7 - NEGATIVE CONTROL: PRESERVED THINKING BILLED, HISTORY UNCHANGED. COUNTING IS NOT CHANGED.
 *
 * CP-ctx-084 changes removal CREDIT only (§3.1); it deliberately leaves counting alone (§0 non-goals, §3.3,
 * D-5). Its §2.2 refit shows why: what separates billed from unbilled Claude thinking is whether the block's
 * prefix and predecessor are unchanged since production, not turn position. Valid earlier-turn thinking is
 * billed at about 2.5 times its summary text (2.50 +/- 0.013), so F1 - the builder's first proposal, which
 * values reasoning from turns before the last user message at 0 in counts - would under-count exactly there.
 *
 * The fixture is modelled on the field case the CP names (ses_e42603918ffe 22:06:52.993): earlier
 * valid-labelled reasoning 9,868, invalid 539, unknown 20,242 (30,649 together), counted 583,846 against an
 * estimated input of 582,314, and 553,197 with the earlier reasoning zeroed. Scaled to fixture size it keeps
 * the field's two shares: earlier reasoning is 5.25% of the count, split about 33:2:65, and the F1 figure is
 * 94.75% of the count. Labels name the field class a block stands for; counting is label-blind, so they only
 * shape the mix. A current-turn reasoning block (after the last user message) is present too, so F1 is
 * distinguishable from zeroing all reasoning.
 *
 * The count runs through v2's real counting path: the accounting's preparation and projection of a request
 * with no reading in the enrollment (R-88's full view), on an Anthropic route, so CP-ctx-084's removal-credit
 * policy holds on it. `canonicalCountingView` puts reasoning text into the counted body
 * (lib/host/v2/canonical-counting.ts, the `text`/`reasoning` branch) and `projectOverflow` counts the whole
 * view. The figure is compared with a FIXED literal obtained by running this same file before CP-ctx-084, in
 * the base worktree icm3-cp084-base at 9df9e8ab (the rebase of 5b0885c0; lib/ is identical), where all three
 * tests pass unchanged. Nothing here imports CP-ctx-084 code except the optional policy premise, which is
 * skipped where that module is absent.
 *
 * BILLED INPUT. The fixture's billed input is a stated parameter, not a measurement: the field case's
 * estimated-input-to-count ratio (582,314 / 583,846) applied to this fixture's pre-change count.
 *
 * Mutants: scripts/cp084-preview-guard-controls.json, CP084-T7-F1 (the CP's F1 in the counted body) and
 * CP084-T7-zero-all-reasoning.
 *
 * Author: Associate-Opus (ses_e286bdf4bffeFCgmHtSk9u7x7E) 2026-11-13T19:33-06:00, for Partner-Opus ses_e42603918ffe
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { PreRenderFacts } from "../lib/host/v2/owner-contract"
import type { Sources } from "../lib/host/v2/canonical-counting"
import { setup, id, canonical, request } from "./instruments/icm3-accounting-fixture"

/** The serving route: Anthropic, so the removal-credit policy holds where CP-ctx-084 is present. */
const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" } as PreRenderFacts["model"]

// ---- Fixed expectations (obtained before CP-ctx-084 at 9df9e8ab; the candidate 15e05551 / 2f9102d9 gives the same) ----
/** The whole request counted as sent, pre-change: the candidate must equal it (counting unchanged). */
const PRE_CHANGE_FULL_VIEW = 38_186
/** The same request with F1 applied to the counted body (earlier-turn reasoning text valued 0). */
const F1_FULL_VIEW = 36_180
/** Stated billed input: round(PRE_CHANGE_FULL_VIEW x 582,314 / 583,846). */
const FIELD_INPUT_RATIO = 582_314 / 583_846
const BILLED_INPUT = Math.round(PRE_CHANGE_FULL_VIEW * FIELD_INPUT_RATIO)
/** The counter the full view is denominated in on this route and fixture (a premise of the literals). */
const COUNTER = "claude2x1.35"

const lines = (tag: string, n: number, body: string) =>
    Array.from({ length: n }, (_, i) => `${tag} ${i}: ${body}`).join("\n")
const VALID = lines("valid-labelled", 20, "the earlier plan still holds, so the next read checks the same invariant before any edit.")
const INVALID = lines("invalid-labelled", 2, "a later edit changed this block's prefix.")
const UNKNOWN = lines("unknown-labelled", 40, "imported history whose producing request is not in the captures, so its billing is unknown.")
const CURRENT = lines("current-turn", 12, "this turn's own thinking, after the last user message, which F1 would keep.")
const BODY = (n: number) => lines(`file-${n}`, 285, `export const value${n} = compute(${n}) // accounting fixture line, ordinary tool output`)

/** Four turns. Reasoning in the first three precedes the last user message (F1's "earlier"); the fourth's follows it. */
function history() {
    const turn = (n: number, reasoning: string) => {
        const call = `call_t7_${n}`
        return [
            canonical("assistant", id(`t7_a${n}`), [{ type: "reasoning", text: reasoning },
                { type: "text", text: `Reading file ${n}.` }, { type: "tool-call", id: call, name: "read", input: { path: `file-${n}.ts` } }]),
            canonical("tool", undefined, [{ type: "tool-result", id: call, name: "read", result: { type: "text", value: BODY(n) } }]),
        ]
    }
    const user = (n: number, text: string) => canonical("user", id(`t7_u${n}`), [{ type: "text", text }])
    const messages: Message[] = [
        user(0, "Investigate the accounting evidence."), ...turn(1, VALID),
        user(1, "Continue with the second file."), ...turn(2, INVALID),
        user(2, "Now the imported history."), ...turn(3, UNKNOWN),
        user(3, "Summarise what you found."), ...turn(4, CURRENT),
    ]
    const sources: Sources = new Map(messages.map((message, index) => [message, message.role === "tool"
        ? { row: messages[index - 1].id as any, item: 2 }
        : message.role === "assistant" ? { row: message.id as any, item: 2 } : { row: message.id as any }]))
    return { messages, sources }
}

/** F1 applied to the request before counting: earlier-turn reasoning text becomes empty; nothing else moves. */
function withF1(messages: Message[], sources: Sources) {
    const lastUser = messages.map((message) => message.role).lastIndexOf("user")
    const changed = messages.map((message, index) => message.role !== "assistant" || index > lastUser ? message :
        ({ ...message, content: message.content.map((part: any) => part.type === "reasoning" ? { ...part, text: "" } : part) } as Message))
    return { messages: changed, sources: new Map(changed.map((message, index) => [message, sources.get(messages[index])!])) as Sources }
}

/** v2's real counting path for a request with no reading in the enrollment: the R-88 full view. */
async function fullView(messages: Message[], sources: Sources) {
    const t = await setup()
    const facts = { ...t.f, model: CLAUDE, apiModelID: CLAUDE.id, reading: undefined }
    await t.accounting.preRender(facts)
    const answer = await t.accounting.project({ ...facts, assistantMessageID: id("t7_next"), attempt: 0, request: request(messages), sources })
    const frame = t.accounting.getFrame(SESSION)!
    // Premises: a whole count on the stated counter, with no base out of a reading and no carry.
    assert.equal(frame.view.anchorIndex, -1, "PREMISE: R-88 counts the whole request, with no reading")
    assert.equal(frame.reading, undefined)
    assert.equal(frame.projection!.components.baseTokens, 0, "PREMISE: nothing in a whole count comes from a reading")
    assert.equal(frame.projection!.components.reasoningCarry, 0)
    assert.equal(frame.counter.kind, COUNTER, "PREMISE: the literals are denominated in this counter")
    assert.equal(answer.figure, frame.figure)
    return { figure: answer.figure, frame, policy: t.slot.policy! }
}

test("T-7 premise: the serving route is one where CP-ctx-084's removal-credit policy holds", async () => {
    const { messages, sources } = history()
    const { policy } = await fullView(messages, sources)
    assert.deepEqual(policy.requestContext.servingModel, { providerID: "anthropic", modelID: "claude-opus-5" })
    // CP-ctx-084's own predicate. (When this file was also run at the pre-change base, where the module is absent,
    // this check was skipped there; on the candidate it is required, so a moved or missing module fails here.)
    const credit = await import("../lib/messages/reasoning-credit")
    assert.equal(credit.omitsReasoningCredit(policy.requestContext.servingModel), true)
})

test("T-7: the full-view count of a history with earlier Claude reasoning equals the fixed pre-change expectation", async () => {
    const { messages, sources } = history()
    const { figure } = await fullView(messages, sources)
    assert.equal(figure, PRE_CHANGE_FULL_VIEW, "counting is unchanged by CP-ctx-084: earlier-turn reasoning stays in the count")
    assert.ok(figure >= BILLED_INPUT, `as in the field case, the unchanged count is not below the billed input (${figure} < ${BILLED_INPUT})`)
})

test("T-7 F1: zeroing earlier-turn reasoning in the count gives the fixed lower expectation, below the billed input", async () => {
    const { messages, sources } = history()
    const pre = (await fullView(messages, sources))
    const f1 = withF1(messages, sources)
    const { figure } = await fullView(f1.messages, f1.sources)
    assert.equal(figure, F1_FULL_VIEW)
    assert.ok(figure < BILLED_INPUT, `F1 under-counts the billed input (${figure} >= ${BILLED_INPUT})`)
    assert.equal(BILLED_INPUT, 38_086, "the stated billed input of this fixture")
    // What F1 removed is the earlier reasoning alone (within the one-batch join seam), not the current turn's.
    const counter = pre.frame.counter
    const earlier = counter.count(VALID) + counter.count(INVALID) + counter.count(UNKNOWN)
    const removed = PRE_CHANGE_FULL_VIEW - figure
    assert.ok(removed <= earlier && removed >= earlier - 8, `F1 removed ${removed}; the earlier reasoning counts ${earlier}`)
    assert.ok(removed < earlier + counter.count(CURRENT), "the current turn's reasoning stays counted under F1")
    // Modelled on the field case: the same reasoning share of the count, the same mix and the same F1 ratio.
    assert.ok(Math.abs(removed / PRE_CHANGE_FULL_VIEW - 30_649 / 583_846) < 0.0025, "earlier reasoning is ~5.25% of the count")
    assert.ok(Math.abs(figure / PRE_CHANGE_FULL_VIEW - 553_197 / 583_846) < 0.0025, "F1 keeps ~94.75% of the count")
    const share = (part: string) => counter.count(part) / earlier
    assert.ok(Math.abs(share(VALID) - 9_868 / 30_649) < 0.03 && Math.abs(share(INVALID) - 539 / 30_649) < 0.01 &&
        Math.abs(share(UNKNOWN) - 20_242 / 30_649) < 0.03, "the valid/invalid/unknown mix follows the field case")
})

/**
 * CP-040 §4.8 (DR-8) — Tier-A accounting for a classified async Task callback.
 *
 * WHAT DR-8 REQUIRES, and why each clause needs its own test:
 *
 *   - "the classified callback PART's exact active envelope + body bytes count in Tools, not User
 *     or Assistant residual" (§4.8 bullet 2) — the callback body is the output of its Task
 *     operation, so it belongs in the Tools category.
 *   - "any non-ignored, model-visible co-located reminder/other host text keeps its ORDINARY
 *     USER-CATEGORY BYTES while present; individually ignored parts count nowhere" (§4.8 bullet 3).
 *   - "the unique Task/tool-call count therefore remains one" (§4.8 bullet 1) — reclassifying the
 *     callback's bytes must not mint a second tool-call.
 *
 * The same part/message split is stated at four further sites, which is why it is treated here as
 * the CP's settled contract rather than one section's phrasing: the §0.9 matrix row
 * (`callback bytes -> Tools; co-part bytes -> User while present ... Callback first part only`),
 * §3.1.1 (`Only message.parts[0] may be the callback candidate ... Nonmatching co-parts remain
 * byte-preserved and independently governed`), and two FMEA rows requiring `preserve/count
 * co-parts independently` and naming `co-content loses independent ... accounting` as the failure.
 *
 * THE INSTRUMENT IS A DELTA, NOT AN ABSOLUTE. Every co-part assertion compares a decorated
 * fixture against the same fixture undecorated and asserts WHERE the difference landed. That is
 * deliberate: asserting `tools === countTokens(...)` would re-derive the expected value with the
 * same tokenizer the subject uses, so a routing bug and its expectation would move together. A
 * delta cannot do that — the reminder's bytes are either in the Tools bucket or the User bucket,
 * and no tokenizer arithmetic can hide which.
 *
 * TWO-SIDED BY CONSTRUCTION. `co-part stays User` fails if too much is routed to Tools;
 * `an uncorrelated callback falls back to User` fails if too little is. A change that satisfies
 * one direction by sacrificing the other turns the opposite group red.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { analyzeTokens } from "../lib/commands/context.js"
import { createSessionState } from "../lib/state/state.js"
import { countTokens } from "../lib/token-utils.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"))

const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

/** Real bytes captured by executing OpenCode's own render path — never a transcribed template. */
const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

const STARTED_STUB = bytes("running.started")
const COMPLETED = bytes("completed.plain")

let seq = 0
const partId = () => `prt_fixture${String(++seq).padStart(20, "0")}`

/** The reminder text is deliberately distinctive and multi-token so its contribution cannot be
 *  confused with rounding noise in either bucket. */
const REMINDER = "<system-reminder>Remember to keep the working set small and cite your sources.</system-reminder>"

const callbackMessage = (text: string, extraParts: any[] = []): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    // The Task producer submits exactly one text part; reminder processing may append co-parts
    // afterwards, so a genuine callback is always at index 0 (§1.4, §3.1.1).
    parts: [{ id: partId(), type: "text", synthetic: true, text }, ...extraParts],
})

const taskStartMessage = (over: { callId?: string; childSessionId?: string } = {}): any => {
    const child = over.childSessionId ?? CHILD
    return {
        info: {
            id: `msg_assistant${String(++seq).padStart(17, "0")}`,
            role: "assistant",
            sessionID: PARENT,
            time: { created: 1_756_000_050_000 },
        },
        parts: [
            {
                id: partId(),
                type: "tool",
                tool: "task",
                callID: over.callId ?? `toolu_start${++seq}`,
                state: {
                    status: "completed",
                    input: { description: "run the analysis" },
                    metadata: { background: true, sessionId: child, jobId: child, parentSessionId: PARENT },
                    output: STARTED_STUB,
                },
            },
        ],
    }
}

/** An assistant message carrying provider usage, so `breakdown.total` is realistic. It holds no
 *  parts, so it contributes nothing to the User/Tools split under test. */
const tokenizedAssistant = (): any => ({
    info: {
        id: `msg_usage${String(++seq).padStart(21, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_200_000 },
        tokens: { input: 4000, output: 250, reasoning: 0, cache: { read: 1000, write: 0 } },
    },
    parts: [],
})

const stateFor = (): any => {
    const state: any = createSessionState()
    state.sessionId = PARENT
    return state
}

/** Build one scenario and return its breakdown. `extraParts` decorates the callback message. */
const analyze = (extraParts: any[] = [], opts: { withSource?: boolean; withCallback?: boolean } = {}) => {
    const withSource = opts.withSource ?? true
    const withCallback = opts.withCallback ?? true
    const messages: any[] = []
    if (withSource) messages.push(taskStartMessage())
    if (withCallback) messages.push(callbackMessage(COMPLETED, extraParts))
    messages.push(tokenizedAssistant())
    return analyzeTokens(stateFor(), messages as any)
}

const reminderPart = (over: { ignored?: boolean } = {}): any => ({
    id: partId(),
    type: "text",
    synthetic: true,
    ...(over.ignored === undefined ? {} : { ignored: over.ignored }),
    text: REMINDER,
})

describe("CP-040 §4.8 — a classified callback's bytes are Tools; its co-parts are not", () => {
    it("CONTROL: the callback's own bytes reach Tools and add nothing to User (§4.8 bullet 2)", () => {
        // Positive control for the whole file, expressed as a delta against the SAME session
        // without the callback message. An absolute `tools >= countTokens(COMPLETED)` was tried
        // first and proved inert under mutation: the Task start's own input and stub already
        // exceed that floor, so the assertion held even when the callback body was routed
        // nowhere near Tools. A delta cannot be satisfied by bytes the callback did not add.
        const withCallback = analyze()
        const withoutCallback = analyze([], { withCallback: false })

        assert.ok(
            withCallback.tools > withoutCallback.tools,
            `the callback body added no Tools bytes — classification or routing failed, so the rest of this file proves nothing (${withCallback.tools} vs ${withoutCallback.tools})`,
        )
        assert.equal(
            withCallback.user,
            withoutCallback.user,
            "the callback body must add NO User bytes — it is the output of a tool operation",
        )
        assert.equal(withCallback.user, 0, "an undecorated callback contributes no User bytes")
    })

    it("NEGATIVE CONTROL: with no correlatable source Task, the same bytes fall back to User", () => {
        // The opposite error direction. This is what pins `callback -> Tools` as a real routing
        // decision rather than an artifact: remove only the source Task and the identical bytes
        // must move buckets. A change that stopped routing the callback to Tools would leave this
        // test green and turn the CONTROL above red — the two cannot both be satisfied by accident.
        const unpaired = analyze([], { withSource: false })
        assert.ok(unpaired.user >= countTokens(COMPLETED), "an unclassified callback's bytes belong to User")
        assert.equal(unpaired.tools, 0, "no Task operation is present, so nothing is Tools")
    })

    it("a non-ignored reminder co-part keeps its ordinary User bytes (§4.8 bullet 3)", () => {
        const plain = analyze()
        const decorated = analyze([reminderPart()])

        // WHERE the difference landed is the whole assertion.
        assert.equal(
            decorated.tools,
            plain.tools,
            "the reminder co-part was routed into Tools — DR-8 bullet 3 requires it keep User-category bytes",
        )
        assert.equal(
            decorated.user,
            countTokens(REMINDER),
            "the reminder co-part's bytes must appear in User, undiluted by the callback body",
        )
        assert.ok(decorated.user > plain.user, "decorating the message must increase User")
    })

    it("an individually ignored co-part counts nowhere (§4.8 bullet 3, second clause)", () => {
        const plain = analyze()
        const withIgnored = analyze([reminderPart({ ignored: true })])

        assert.equal(withIgnored.tools, plain.tools, "an ignored part reaches no request and must not be Tools")
        assert.equal(withIgnored.user, plain.user, "an ignored part reaches no request and must not be User")
        assert.equal(withIgnored.user, 0, "the ignored-part scenario has no other User content")
    })

    it("container visibility does not authorize the whole message: ignored and non-ignored co-parts split", () => {
        // Both co-parts ride one visible message. The message-level and part-level questions are
        // separate, so exactly one of them may contribute.
        const mixed = analyze([reminderPart({ ignored: true }), reminderPart()])
        assert.equal(mixed.user, countTokens(REMINDER), "exactly one of the two co-parts may be counted")
    })

    it("the unique Task/tool-call count remains one (§4.8 bullet 1)", () => {
        // The callback is the OUTPUT of an operation already counted at its Task start. Routing its
        // bytes to the Tools category must not also mint a second tool-call.
        assert.equal(analyze().toolCount, 1, "undecorated")
        assert.equal(analyze([reminderPart()]).toolCount, 1, "reminder-decorated")
        assert.equal(analyze([reminderPart({ ignored: true })]).toolCount, 1, "ignored-decorated")
    })
})

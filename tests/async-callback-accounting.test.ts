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
import { assignMessageRefs, insertMessageIdContext } from "./message-refs-fixture.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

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

// ============================================================================================
// §4.8 part 3, bullet 4 — "the overflow message-ID tag budget uses the same predicate as actual
// tag insertion".
//
// WHY THIS IS WORTH A TEST WHEN THE CODE IS ALREADY CORRECT. Both sites were routed to
// `isVisibleHostUserMessage` by lane 4a, in one commit, so they agree today. What is unpinned is
// the COUPLING: they are two functions in two modules with no compile-time link, and the failure
// mode of divergence is silent and one-directional. If a later lane narrows insertion without
// narrowing the budget, the projection reads HIGH and the gate fires early (safe). If it widens
// insertion without widening the budget, the projection reads LOW and the overflow gate fires
// LATE — the exact class of miss that overflow protection exists to prevent, and nothing in the
// suite would say so. `estimateMessageIdTagBudget`'s own comment records that this pair had
// already diverged once before CP-040, undetected.
//
// SCOPE, stated so this is not read as more than it is. DR-8 cites `message-ids.ts:161-206` —
// the USER-ROLE gate, which is what CP-040 changed. The assistant branch carries further
// conditions the budget does not model (missing ref, non-completed tool part, non-string output,
// compress permission `deny`). Those predate this CP and every one of them makes the budget an
// OVER-count, i.e. conservative. This test pins the user-role predicate parity, not an exact
// identity across all roles, and the fixture keeps the assistant messages on their tagging path
// so the comparison stays about the gate under test.
// ============================================================================================

/** `MESSAGE_ID_TAG_BUDGET`, private to overflow-protection.ts. The suite already carries this
 *  literal at `reasoning-token-overflow.test.ts` ("messageIdTags(2*10)"). */
const PER_TAG = 10

const ordinaryUser = (text: string): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

/** ICM's own injected message — excluded by IDENTITY (`msg_icm_summary` prefix), never by
 *  syntheticity. Its parts are deliberately NOT marked synthetic, so a predicate that regressed
 *  to the old all-synthetic proxy would wrongly treat it as host content. */
const icmOwnedMessage = (): any => ({
    info: {
        id: `msg_icm_summary${String(++seq).padStart(14, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1_756_000_110_000 },
    },
    parts: [{ id: partId(), type: "text", text: "[context: 40K/1000K tokens (4%)]" }],
})

/** Excluded by its own clause: every part ignored, so it reaches no request. */
const allIgnoredUserMessage = (): any => ({
    info: {
        id: `msg_ignored${String(++seq).padStart(19, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_120_000 },
    },
    parts: [{ id: partId(), type: "text", ignored: true, text: "not on the wire" }],
})

const overflowState = (messages: any[]): any => {
    const state: any = createSessionState()
    state.sessionId = PARENT
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 40_000
    state.contextAwareness.lastUsagePct = 4
    state.resolvedMode = "optimize"
    // Production assigns refs before insertion, and insertion skips a message without one.
    assignMessageRefs(state, messages)
    return state
}

/** Cloned from the real defaults, never hand-enumerated: a hand-built config drifts silently
 *  from `defaultConfig` and is this suite's known systemic fixture trap. */
const overflowConfig = (): any => {
    const cfg: any = deepCloneConfig(defaultConfig)
    // Only a literal `false` keeps the boundary at the true model input limit.
    cfg.compactionAuto = false
    return cfg
}

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/** How many messages actually carry an `<icm-id>` tag, across BOTH carriers (own text part for
 *  user/text-only-assistant messages, appended tool output for tool-bearing assistants). */
const taggedMessageCount = (messages: any[]): number =>
    messages.filter((m: any) =>
        (Array.isArray(m.parts) ? m.parts : []).some((p: any) => {
            const text = typeof p?.text === "string" ? p.text : ""
            const output = typeof p?.state?.output === "string" ? p.state.output : ""
            return text.includes("<icm-id>") || output.includes("<icm-id>")
        }),
    ).length

const budgetedTagCount = (messages: any[]): number => {
    const projection = projectOverflow(
        overflowState(messages),
        overflowConfig(),
        messages as any,
        new Set<string>(),
    )
    assert.ok(projection, "projectOverflow returned null — the fixture never reached the budget")
    assert.equal(projection!.components.messageIdTags % PER_TAG, 0, "budget is a whole number of tags")
    return projection!.components.messageIdTags / PER_TAG
}

/** Every class the user-role gate must decide, in one array. */
const mixedFixture = (): any[] => [
    ordinaryUser("please analyse this"),
    taskStartMessage(),
    callbackMessage(COMPLETED),
    icmOwnedMessage(),
    allIgnoredUserMessage(),
    tokenizedAssistant(),
]

describe("CP-040 §4.8 — tag budget and tag insertion decide the same messages", () => {
    it("budgets exactly the tags insertion adds, over every user-role class", () => {
        const forBudget = mixedFixture()
        const forInsertion = structuredClone(forBudget)

        const budgeted = budgetedTagCount(forBudget)
        insertMessageIdContext(overflowState(forInsertion), overflowConfig(), noopLogger, forInsertion)
        const inserted = taggedMessageCount(forInsertion)

        assert.ok(inserted > 0, "CONTROL: insertion tagged nothing — the comparison would be vacuous")
        assert.equal(
            budgeted,
            inserted,
            "the overflow tag budget and actual tag insertion disagree about which messages are tagged; " +
                "a budget below insertion makes the overflow projection read LOW and the gate fire LATE",
        )
    })

    it("the async callback is on the tagged side of that agreement (the class CP-040 changed)", () => {
        const messages = mixedFixture()
        const callbackId = messages[2].info.id
        insertMessageIdContext(overflowState(messages), overflowConfig(), noopLogger, messages)

        assert.equal(
            taggedMessageCount([messages[2]]),
            1,
            "a visible host callback must be addressable — every host message the model pays for gets a tag",
        )
        assert.ok(callbackId.startsWith("msg_callback"), "fixture sanity: index 2 is the callback")
    })

    it("both sides skip ICM-owned and all-ignored messages — proven as a delta, not an absolute", () => {
        // Removing exactly the two excluded messages must change NEITHER side. An absolute count
        // could be matched by a wrong predicate that happened to total the same; a delta of zero
        // on removal can only hold if neither side was counting them.
        const full = mixedFixture()
        const trimmed = full.filter((_m, i) => i !== 3 && i !== 4)

        assert.equal(budgetedTagCount(full), budgetedTagCount(trimmed), "budget counted an excluded message")

        const fullCopy = structuredClone(full)
        const trimmedCopy = structuredClone(trimmed)
        insertMessageIdContext(overflowState(fullCopy), overflowConfig(), noopLogger, fullCopy)
        insertMessageIdContext(overflowState(trimmedCopy), overflowConfig(), noopLogger, trimmedCopy)

        assert.equal(
            taggedMessageCount(fullCopy),
            taggedMessageCount(trimmedCopy),
            "insertion tagged an ICM-owned or all-ignored message",
        )
        assert.equal(taggedMessageCount([fullCopy[3]]), 0, "ICM's own message must never be tagged")
        assert.equal(taggedMessageCount([fullCopy[4]]), 0, "an all-ignored message must never be tagged")
    })
})

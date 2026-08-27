import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { createSessionState } from "../lib/state/state.js"
import { generateStableId } from "../lib/messages/utils.js"
import { applyRequestPresentation } from "../lib/messages/request-presentation.js"
import { assignMessageRefs, insertMessageIdContext } from "../lib/message-ids.js"
import type { RequestPresentationPlan } from "../lib/state/types.js"

/**
 * CP-038 §4.16 / §15 step 9 — the request-presentation boundary, behaviourally.
 *
 * WHY THIS FILE EXISTS, and it is not the boundary gate (that is
 * `presentation-boundary.test.ts`). Rerouting the three live presentation paths through one
 * module is only safe if it is behaviour-preserving, and the 1318-test suite was the evidence
 * offered for that. For two of the three paths it genuinely is: `insertManagementContext` and
 * `applyOverflowProtection` are exercised by 130+ existing cases between them.
 *
 * For the third it was NOT. Before this file, `insertMessageIdContext` had **zero** direct
 * behavioural coverage — the only two matches in `tests/` were a comment and a string literal
 * inside an unrelated source-order assertion. A green suite across that path was silence, not
 * evidence, and silence is the failure mode this program has paid for repeatedly. Part A is
 * that missing coverage, written against the tag insertion's real branches so the reroute has
 * something to be preserved *against*.
 *
 * Part B pins the applier's own contract, including the two places it deliberately does not
 * behave like a naive lookup.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function capturingLogger(): { logger: any; warns: any[]; debugs: any[] } {
    const warns: any[] = []
    const debugs: any[] = []
    const logger: any = {
        info() {},
        error() {},
        debug: (message: string, data?: any) => debugs.push({ message, data }),
        warn: (message: string, data?: any) => warns.push({ message, data }),
        forSession() {
            return logger
        },
    }
    return { logger, warns, debugs }
}

function makeConfig(permission: "allow" | "deny" = "allow"): any {
    return {
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission, showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
    }
}

const SESSION = "ses_presentation"

function userMessage(id: string, opts: { synthetic?: boolean } = {}): any {
    return {
        info: { id, sessionID: SESSION, role: "user", time: { created: 100 } },
        parts: [
            {
                id: `prt_${id}`,
                sessionID: SESSION,
                messageID: id,
                type: "text",
                text: "go",
                ...(opts.synthetic ? { synthetic: true } : {}),
            },
        ],
    }
}

function toolPart(opts: { id: string; callID: string; status?: string; output?: any }): any {
    const status = opts.status ?? "completed"
    return {
        type: "tool",
        id: opts.id,
        callID: opts.callID,
        tool: "read",
        state: {
            status,
            input: { filePath: "target.txt" },
            ...(status === "completed" ? { output: opts.output ?? "RAW OUTPUT" } : {}),
        },
    }
}

function assistantMessage(id: string, parts: any[]): any {
    return {
        info: { id, sessionID: SESSION, role: "assistant", time: { created: 200 } },
        parts,
    }
}

/** Real state: refs are allocated by the production allocator, never hand-seeded. */
function stateFor(messages: any[]): any {
    const state: any = createSessionState()
    assignMessageRefs(state, messages)
    return state
}

function tagFor(state: any, messageId: string): string {
    return `\n<icm-id>${state.messageRefs.byRawId.get(messageId)}</icm-id>`
}

// =============================================================================
// PART A — `insertMessageIdContext`: the previously-uncovered producer
// =============================================================================

describe("CP-038 §4.16 — <icm-id> tag placement (previously untested path)", () => {
    it("carries the tag on a user message's own text part, with a deterministic id", () => {
        const messages = [userMessage("u1")]
        const state = stateFor(messages)

        insertMessageIdContext(state, makeConfig(), noopLogger, messages)

        assert.equal(messages[0].parts.length, 2)
        const added = messages[0].parts[1]
        assert.equal(added.type, "text")
        assert.equal(added.text, tagFor(state, "u1"))
        assert.equal(added.messageID, "u1")
        assert.equal(added.sessionID, SESSION)
        assert.equal(
            added.id,
            generateStableId("prt_icm_text", `u1:message-id:${state.messageRefs.byRawId.get("u1")}`),
            "the part identity is the seed-derived one, which is what makes it byte-stable",
        )
    })

    it("carries the tag on an assistant message's LAST completed tool output", () => {
        const messages = [
            userMessage("u1"),
            assistantMessage("a1", [
                toolPart({ id: "p-first", callID: "call-1", output: "FIRST" }),
                { type: "text", text: "thinking" },
                toolPart({ id: "p-last", callID: "call-2", output: "LAST" }),
            ]),
        ]
        const state = stateFor(messages)

        insertMessageIdContext(state, makeConfig(), noopLogger, messages)

        const tag = tagFor(state, "a1")
        assert.equal(messages[1].parts.length, 3, "no part is added when a tool output can carry it")
        assert.equal(messages[1].parts[0].state.output, "FIRST", "earlier tool outputs untouched")
        assert.equal(messages[1].parts[2].state.output, `LAST${tag}`)
    })

    it("carries the tag on a text-only assistant message's own text part", () => {
        const messages = [userMessage("u1"), assistantMessage("a1", [{ type: "text", text: "hi" }])]
        const state = stateFor(messages)

        insertMessageIdContext(state, makeConfig(), noopLogger, messages)

        assert.equal(messages[1].parts.length, 2)
        assert.equal(messages[1].parts[1].text, tagFor(state, "a1"))
    })

    it("adds NOTHING to an assistant message whose last tool part is not completed", () => {
        // The Session-30 guard: a message holding tool_use blocks must not receive a loose text
        // part, so when the tool output cannot carry the tag the message goes untagged. The
        // reroute preserves this by not emitting an operation at all — if it emitted one and
        // let the applier decline, the applier would report an unmatched target on an
        // ordinary, expected condition.
        const messages = [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", status: "pending" })]),
        ]
        const state = stateFor(messages)
        const { logger, warns } = capturingLogger()

        insertMessageIdContext(state, makeConfig(), logger, messages)

        assert.equal(messages[1].parts.length, 1)
        assert.equal(messages[1].parts[0].state.output, undefined)
        assert.deepEqual(warns, [], "a pending tail is not an unmatched-target defect")
    })

    it("skips ICM's OWN message and any message with no allocated ref; TAGS a host synthetic one", () => {
        // CP-040 §4.1. This test previously asserted that a host-shaped synthetic message
        // (`u-synth`) went untagged, and labelled that "ICM's own injected message". It was not:
        // `u-synth` carries no `msg_icm_summary` prefix, so what the assertion pinned was the
        // `allSynthetic` proxy rather than the ownership guarantee it claimed. Both halves are
        // now exercised separately, and on different messages.
        const messages = [
            userMessage("u1"),
            userMessage("u-synth", { synthetic: true }),
            userMessage("msg_icm_summary_0123456789abcdef", { synthetic: true }),
        ]
        const state = stateFor(messages)
        // Drop one ref so the "no ref" branch is exercised on a real, otherwise-eligible message.
        state.messageRefs.byRawId.delete("u1")

        // FIXTURE GUARD: ICM's own message DOES hold a ref, so its exclusion below is the
        // ownership gate firing and not the no-ref branch it would otherwise be confused with.
        assert.ok(
            state.messageRefs.byRawId.get("msg_icm_summary_0123456789abcdef"),
            "the ICM-owned message has an allocated ref",
        )

        insertMessageIdContext(state, makeConfig(), noopLogger, messages)

        assert.equal(messages[0].parts.length, 1, "no ref → no tag")
        assert.equal(
            messages[1].parts.length,
            2,
            "host synthetic (async callback, continuation) → TAGGED: the model pays for it",
        )
        assert.equal(messages[2].parts.length, 1, "ICM's own → no tag, by identity")
    })

    it("is idempotent: a second pass over the same request adds no second tag", () => {
        const messages = [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", output: "OUT" })]),
        ]
        const state = stateFor(messages)

        insertMessageIdContext(state, makeConfig(), noopLogger, messages)
        const afterFirst = JSON.parse(JSON.stringify(messages))
        insertMessageIdContext(state, makeConfig(), noopLogger, messages)

        assert.deepEqual(messages, afterFirst, "re-stamping must be byte-identical, not additive")
    })

    it("emits byte-identical tags across two independent requests", () => {
        // The property the cache depends on: the same conversation rebuilt fresh from storage
        // next step must serialize to the same bytes, part ids included.
        const build = () => [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", output: "OUT" })]),
            assistantMessage("a2", [{ type: "text", text: "done" }]),
        ]

        const first = build()
        insertMessageIdContext(stateFor(first), makeConfig(), noopLogger, first)
        const second = build()
        insertMessageIdContext(stateFor(second), makeConfig(), noopLogger, second)

        assert.deepEqual(second, first)
    })

    it("does nothing at all when compress permission is denied", () => {
        const messages = [userMessage("u1")]
        const before = JSON.parse(JSON.stringify(messages))

        insertMessageIdContext(stateFor(messages), makeConfig("deny"), noopLogger, messages)

        assert.deepEqual(messages, before)
    })
})

// =============================================================================
// PART B — the applier's own contract
// =============================================================================

describe("CP-038 §2.13 — applyRequestPresentation", () => {
    const synthetic = (id: string, text: string): any => ({
        info: { id, sessionID: SESSION, role: "user", time: { created: 300 } },
        parts: [{ id: `prt_${id}`, sessionID: SESSION, messageID: id, type: "text", text, synthetic: true }],
    })

    it("appends messages in plan order and returns the same array object", () => {
        const messages: any[] = [userMessage("u1")]
        const plan: RequestPresentationPlan = {
            operations: [
                { kind: "append-message", message: synthetic("m-u1", "U1"), reason: "phase" },
                { kind: "append-message", message: synthetic("m-u2", "U2"), reason: "status" },
            ],
        }

        const returned = applyRequestPresentation(messages, plan, noopLogger)

        assert.equal(returned, messages, "in-place: AM-7 forbids a full-context clone")
        assert.deepEqual(
            messages.map((m: any) => m.info.id),
            ["u1", "m-u1", "m-u2"],
            "U1 innermost, U2 after it — the §3.4 ordering invariant rides the operation order",
        )
    })

    it("replaces a completed tool output and leaves a non-completed sibling alone", () => {
        const messages: any[] = [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", output: "BIG" })]),
            assistantMessage("a2", [toolPart({ id: "p2", callID: "call-2", status: "running" })]),
        ]

        applyRequestPresentation(
            messages,
            {
                operations: [
                    { kind: "replace-tool-output", callID: "call-1", text: "NOTICE", reason: "overflow-withheld" },
                    { kind: "replace-tool-output", callID: "call-2", text: "NOTICE", reason: "overflow-withheld" },
                ],
            },
            noopLogger,
        )

        assert.equal(messages[1].parts[0].state.output, "NOTICE")
        assert.equal(messages[2].parts[0].state.output, undefined, "a running call has nothing to replace")
    })

    it("replaces a completed output that is not a string", () => {
        // Deliberate, and the one place the applier is looser than a defensive lookup would be:
        // the withheld-notice reapplication never gated on the output's type, and a stored
        // output that is not a string is exactly the one that must still become a notice.
        const part = toolPart({ id: "p1", callID: "call-1" })
        part.state.output = { unexpected: true }
        const messages: any[] = [userMessage("u1"), assistantMessage("a1", [part])]

        applyRequestPresentation(
            messages,
            {
                operations: [
                    { kind: "replace-tool-output", callID: "call-1", text: "NOTICE", reason: "overflow-withheld" },
                ],
            },
            noopLogger,
        )

        assert.equal(messages[1].parts[0].state.output, "NOTICE")
    })

    it("reports an unmatched target and still applies the rest of the plan", () => {
        // Before the reroute a miss was unconstructable — each producer held the part it was
        // about to write. Addressing by id makes one possible, so a miss must be visible
        // rather than swallowed, and must not abort the request.
        const messages: any[] = [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", output: "BIG" })]),
        ]
        const { logger, warns } = capturingLogger()

        applyRequestPresentation(
            messages,
            {
                operations: [
                    { kind: "replace-tool-output", callID: "ghost", text: "N", reason: "overflow-withheld" },
                    {
                        kind: "append-part-text",
                        messageId: "nobody",
                        partId: "p9",
                        text: "\n<icm-id>msg0009</icm-id>",
                        reason: "message-id",
                        carrier: "text-part",
                    },
                    { kind: "replace-tool-output", callID: "call-1", text: "NOTICE", reason: "overflow-withheld" },
                ],
            },
            logger,
        )

        assert.equal(messages[1].parts[0].state.output, "NOTICE", "a miss does not abort the plan")
        assert.equal(warns.length, 1)
        assert.equal(warns[0].data.count, 2)
        assert.deepEqual(warns[0].data.operations, [
            "replace-tool-output(ghost, overflow-withheld)",
            "append-part-text(nobody#p9, text-part)",
        ])
    })

    it("touches nothing and says nothing on an empty plan", () => {
        const messages: any[] = [userMessage("u1")]
        const before = JSON.parse(JSON.stringify(messages))
        const { logger, warns } = capturingLogger()

        applyRequestPresentation(messages, { operations: [] }, logger)

        assert.deepEqual(messages, before)
        assert.deepEqual(warns, [])
    })

    it("declines a tool-output carrier whose addressed part is not a completed tool part", () => {
        const messages: any[] = [
            userMessage("u1"),
            assistantMessage("a1", [{ id: "p-text", type: "text", text: "hi" }]),
        ]
        const { logger, warns } = capturingLogger()

        applyRequestPresentation(
            messages,
            {
                operations: [
                    {
                        kind: "append-part-text",
                        messageId: "a1",
                        partId: "p-text",
                        text: "\n",
                        reason: "message-id",
                        carrier: "tool-output",
                    },
                ],
            },
            logger,
        )

        assert.equal(messages[1].parts.length, 1, "no part invented on the wrong carrier")
        assert.equal(warns.length, 1, "a mis-addressed carrier is a producer defect and is reported")
    })
})

/* ============================================================================================= *
 * CP-040 §4.7 (lane B7b) — the `replace-async-region-part-text` arm.
 *
 * INERT AS LANDED: no producer exists yet, so these exercise the applier directly. That is the
 * point of landing the arm separately — a half-routed overflow path is worse than the open gap,
 * so the applier is proved before anything can reach it.
 *
 * EVERY NEGATIVE HERE RENDERS BOTH WAYS (Do-No-Harm 26). An assertion that "nothing changed"
 * cannot distinguish "this guard rejected it" from "the arm never ran at all", so each decline
 * is paired with the same scene minus its disqualifying condition, in the same test.
 * ============================================================================================= */
describe("CP-040 §4.7 — applyRequestPresentation, async-region arm", () => {
    const CHILD = "ses_child0000000000000000000000000"
    const ENVELOPE_PREFIX = `<task id="${CHILD}" state="completed">\n<task_result>\n`
    const ENVELOPE_SUFFIX = `\n</task_result>\n</task>`
    const rawPart = `${ENVELOPE_PREFIX}THE FULL SUBAGENT RETURN${ENVELOPE_SUFFIX}`
    const withNotice = `${ENVELOPE_PREFIX}[ICM withheld this task return — …]${ENVELOPE_SUFFIX}`

    /** A callback message: one synthetic text part, exactly as the host renders one. */
    const callback = (id: string, partId: string, text: string): any => ({
        info: { id, sessionID: SESSION, role: "user", time: { created: 400 } },
        parts: [{ id: partId, sessionID: SESSION, messageID: id, type: "text", synthetic: true, text }],
    })

    const regionOp = (messageId: string, partId: string, text: string): any => ({
        kind: "replace-async-region-part-text",
        messageId,
        partId,
        text,
        reason: "overflow-withheld",
    })

    it("writes the COMPLETE part text at message+part, leaving every other part alone", () => {
        const messages: any[] = [
            userMessage("u1"),
            callback("cb1", "prt_cb1", rawPart),
            callback("cb2", "prt_cb2", rawPart),
        ]

        applyRequestPresentation(messages, { operations: [regionOp("cb1", "prt_cb1", withNotice)] }, noopLogger)

        assert.equal(messages[1].parts[0].text, withNotice)
        assert.ok(
            messages[1].parts[0].text.startsWith(ENVELOPE_PREFIX) &&
                messages[1].parts[0].text.endsWith(ENVELOPE_SUFFIX),
            "DR-7: the envelope survives — the producer hands over prefix + notice + suffix",
        )
        assert.equal(messages[2].parts[0].text, rawPart, "an unaddressed sibling callback is untouched")
        assert.equal(messages[0].parts[0].text, "go", "and so is an ordinary user message")
    })

    it("assigns rather than appends, so a second application is byte-identical", () => {
        // The contrast with `append-part-text` is deliberate: that arm needs an explicit
        // idempotence guard because appending twice doubles the tag. Assignment needs none.
        const messages: any[] = [callback("cb1", "prt_cb1", rawPart)]
        const plan = { operations: [regionOp("cb1", "prt_cb1", withNotice)] }

        applyRequestPresentation(messages, plan, noopLogger)
        const afterFirst = messages[0].parts[0].text
        applyRequestPresentation(messages, plan, noopLogger)

        assert.equal(messages[0].parts[0].text, afterFirst)
        assert.equal(messages[0].parts[0].text, withNotice)
    })

    it("fails closed on a NON-TEXT part — and the same op succeeds on the text part beside it", () => {
        const messages: any[] = [
            {
                info: { id: "mix", sessionID: SESSION, role: "user", time: { created: 400 } },
                parts: [
                    toolPart({ id: "prt_tool", callID: "call-x", output: "OUT" }),
                    { id: "prt_text", sessionID: SESSION, messageID: "mix", type: "text", text: rawPart },
                ],
            },
        ]
        const { logger, warns } = capturingLogger()

        // NEGATIVE: addressed at the tool part.
        applyRequestPresentation(messages, { operations: [regionOp("mix", "prt_tool", withNotice)] }, logger)

        assert.equal(messages[0].parts[0].state.output, "OUT", "the tool part is untouched")
        assert.equal((messages[0].parts[0] as any).text, undefined, "and no stray `text` property is minted")
        assert.equal(warns.length, 1, "a mis-typed address is a producer defect and is reported")
        assert.deepEqual(warns[0].data.operations, [
            "replace-async-region-part-text(mix#prt_tool, overflow-withheld)",
        ])

        // POSITIVE CONTROL, same scene, same message, only the part type differing. Without this
        // the negative above would pass equally if the arm did nothing at all.
        applyRequestPresentation(messages, { operations: [regionOp("mix", "prt_text", withNotice)] }, logger)
        assert.equal(messages[0].parts[1].text, withNotice, "the arm DOES write when the part is text")
        assert.equal(warns.length, 1, "and reports nothing further")
    })

    it("fails closed on an unknown message and on an unknown part — with the hit as control", () => {
        const messages: any[] = [callback("cb1", "prt_cb1", rawPart)]
        const { logger, warns } = capturingLogger()

        applyRequestPresentation(
            messages,
            {
                operations: [
                    regionOp("ghost-message", "prt_cb1", withNotice),
                    regionOp("cb1", "prt_ghost", withNotice),
                ],
            },
            logger,
        )

        assert.equal(messages[0].parts[0].text, rawPart, "neither miss wrote anything")
        assert.equal(warns.length, 1)
        assert.deepEqual(warns[0].data.operations, [
            "replace-async-region-part-text(ghost-message#prt_cb1, overflow-withheld)",
            "replace-async-region-part-text(cb1#prt_ghost, overflow-withheld)",
        ])

        // CONTROL: the correct address on the identical scene does write, so the two declines
        // above are address-discriminating rather than arm-absent.
        applyRequestPresentation(messages, { operations: [regionOp("cb1", "prt_cb1", withNotice)] }, logger)
        assert.equal(messages[0].parts[0].text, withNotice)
    })

    it("a miss does not abort a mixed plan carrying the other three kinds", () => {
        const messages: any[] = [
            userMessage("u1"),
            assistantMessage("a1", [toolPart({ id: "p1", callID: "call-1", output: "BIG" })]),
            callback("cb1", "prt_cb1", rawPart),
        ]
        const { logger, warns } = capturingLogger()

        applyRequestPresentation(
            messages,
            {
                operations: [
                    regionOp("ghost", "prt_ghost", withNotice),
                    { kind: "replace-tool-output", callID: "call-1", text: "NOTICE", reason: "overflow-withheld" },
                    regionOp("cb1", "prt_cb1", withNotice),
                ],
            },
            logger,
        )

        assert.equal(messages[1].parts[0].state.output, "NOTICE", "the tool-output arm still applied")
        assert.equal(messages[2].parts[0].text, withNotice, "and the later region op still applied")
        assert.equal(warns[0].data.count, 1)
    })
})

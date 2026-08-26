/**
 * CP-040 4c — async-callback message-ref promotion and the region grant (§4.2, §4.4, §10.4).
 *
 * SUBJECT, stated exactly because proximity is not coverage: these drive `handlePromote` with a
 * MESSAGE ref and assert what lands in the ONE grant datum. They do NOT drive body tools —
 * consuming the region grant is Tier B, and no read of a `region:` key exists yet. A test here
 * that appeared to show a body tool honouring the grant would be testing a fiction.
 *
 * FIXTURE FAITHFULNESS. Envelopes come from `fixtures/opencode-task-return-envelopes.json`,
 * captured from OpenCode's own render path, and config is derived with
 * `deepCloneConfig(defaultConfig)` rather than hand-enumerated. Both choices are deliberate:
 * hand-written envelope bytes would assert against a template rather than the artifact, and a
 * hand-listed config is the failure class that has now cost this wave two lanes — it throws the
 * moment a change drives a previously-skipped path, and repairing one section just moves the
 * throw to the next.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { handlePromote } from "../lib/commands/promote.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import {
    getInstructionBeingExecuted,
    isUserAuthoredMessage,
    messageGrantKey,
    regionGrantKey,
} from "../lib/messages/utils.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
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

let seq = 0
const partId = () => `prt_fixture${String(++seq).padStart(20, "0")}`

const callbackMessage = (text: string, over: { extraParts?: any[] } = {}): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [
        { id: partId(), type: "text", synthetic: true, text },
        ...(over.extraParts ?? []),
    ],
})

const taskStartMessage = (over: { status?: string } = {}): any => ({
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
            callID: `toolu_start${++seq}`,
            state: {
                status: over.status ?? "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

const humanMessage = (text: string): any => ({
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

const makeConfig = (): any => deepCloneConfig(defaultConfig)

function stateFor(messages: any[]): any {
    const state: any = createRawSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    return state
}

const cmdCtx = (state: any, config: any, messages: any[], args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: PARENT,
    messages,
    args,
})

/** Build the standard three-message conversation: instruction, task start, callback. */
const conversation = (callbackText: string, over: { status?: string; extraParts?: any[] } = {}) => {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage({ status: over.status }),
        callbackMessage(callbackText, { extraParts: over.extraParts }),
    ]
    return { messages, state: stateFor(messages), callbackRef: "msg0002" }
}

// ===========================================================================
// 0. The instrument checks itself before it is trusted
// ===========================================================================

describe("CP-040 4c — fixture and config faithfulness", () => {
    it("the derived config actually protects `task`, so the grant has something to grant past", () => {
        // If this ever goes false, every "the grant was inserted" assertion below would be
        // passing through the `already eligible` branch instead, and would report green while
        // testing nothing.
        const config = makeConfig()
        const protectedSomewhere =
            config.tools.settings.protectedTools.includes("task") ||
            config.tools.compress.protectedTools.includes("task")
        assert.equal(protectedSomewhere, true)
    })

    it("a classified callback is NOT user-authored — the premise the branch split rests on", () => {
        const { messages } = conversation(bytes("completed.plain"))
        const callback = messages[2]
        assert.equal(isUserAuthoredMessage(callback), false)

        // POSITIVE CONTROL: the same predicate, the same instrument, on the message that IS
        // authored. Without this, a predicate returning false to everything would satisfy the
        // assertion above.
        assert.equal(isUserAuthoredMessage(messages[0]), true)
    })
})

// ===========================================================================
// 1. The grant — one call, one canonical key, keyed on durable identity
// ===========================================================================

describe("CP-040 §4.2/§4.4 — promoting a callback message grants its one region", () => {
    it("inserts exactly one key, and it is the region key over raw MessageID/PartID", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const callback = messages[2]

        const before = state.promotedCallIds.size
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.size - before, 1, "exactly one grant key")

        const expected = regionGrantKey(callback.info.id, callback.parts[0].id, "task_result")
        assert.equal(state.promotedCallIds.has(expected), true)

        // NEVER the rendered label (§3.3): a fork rebuilds every msgNNNN, so a grant keyed on
        // one would silently point elsewhere afterwards.
        assert.equal(state.promotedCallIds.has(callbackRef), false)
        assert.equal(state.promotedCallIds.has(`${callbackRef}-task_result`), false)
        // And never the message-scale key — that is a different class with a different effect.
        assert.equal(state.promotedCallIds.has(messageGrantKey(callback.info.id)), false)
    })

    it("names the addressable COMPOUND ref in its result, because that is the form a body tool takes", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.match(result.message, /msg0002-task_result: task return/)
    })

    it("a second promote of the same callback reports already eligible and adds nothing", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const size = state.promotedCallIds.size

        const again = await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        assert.equal(again.success, false)
        assert.match(again.message, /already eligible/)
        assert.equal(state.promotedCallIds.size, size)
    })

    it("the grant is phase-scoped — exiting the phase clears it", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(state.promotedCallIds.size, 1, "precondition")

        exitManagementPhase(state)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

// ===========================================================================
// 2. State selects the region, and the mapping is NOT a bijection (§10.4)
// ===========================================================================

describe("CP-040 §3.3 — resolved state selects the region tag", () => {
    // `completed` -> task_result; `error` AND `cancelled` -> task_error (task-return.ts:235).
    // A two-state fixture would pass while leaving a whole terminal state untested, which §10.4
    // calls out by name.
    const cases: Array<[string, string, string]> = [
        ["completed.plain", "completed", "task_result"],
        ["error.E1_classified", "error", "task_error"],
        ["cancelled.plain", "cancelled", "task_error"],
    ]

    for (const [fixtureName, state_, expectedTag] of cases) {
        it(`${state_} exposes ${expectedTag}`, async () => {
            const { messages, state, callbackRef } = conversation(bytes(fixtureName))
            const callback = messages[2]

            const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
            assert.equal(result.success, true, result.message)

            const expected = regionGrantKey(callback.info.id, callback.parts[0].id, expectedTag)
            assert.equal(state.promotedCallIds.has(expected), true, `expected ${expectedTag}`)
            assert.equal(state.promotedCallIds.size, 1, "one region, one key")

            // THE RENDERED REF TOO, not just the key — added after mutation testing showed this
            // loop could not see a hardcoded tag in the result line. The key is built from
            // `classification.regionTag` directly, so pinning only the key leaves the ref the
            // agent is actually told to type unasserted. An agent handed `msg0002-task_result`
            // for a cancelled callback would type a ref whose region does not exist.
            assert.match(
                result.message,
                new RegExp(`${callbackRef}-${expectedTag}: task return`),
                `result line must name ${expectedTag}`,
            )
            assert.doesNotMatch(
                result.message,
                new RegExp(`${callbackRef}-${expectedTag === "task_result" ? "task_error" : "task_result"}`),
                "result line must not name the other region",
            )
        })
    }

    it("error and cancelled produce the same TAG but never the same KEY", () => {
        // The non-bijection is real at the tag level and must not become one at the key level:
        // the key carries the durable IDs, which differ per callback.
        const a = conversation(bytes("error.E1_classified"))
        const b = conversation(bytes("cancelled.plain"))
        const ka = regionGrantKey(a.messages[2].info.id, a.messages[2].parts[0].id, "task_error")
        const kb = regionGrantKey(b.messages[2].info.id, b.messages[2].parts[0].id, "task_error")
        assert.notEqual(ka, kb)
    })
})

// ===========================================================================
// 3. The C-2 interaction — the finding this lane owes an answer for
// ===========================================================================

describe("CP-040 §4.1 — a callback is never 'the instruction being executed', in either direction", () => {
    it("a delivered callback does not displace the real instruction", async () => {
        // The fail-open direction. The callback is the LAST user-role message; if the guards
        // still selected positionally, the human instruction would stop being current and
        // become promotable — which is exactly the defect 4a-close repaired.
        const { messages } = conversation(bytes("completed.plain"))
        const instruction = getInstructionBeingExecuted(messages)
        assert.equal(instruction?.info.id, messages[0].info.id, "the AUTHORED message is current")
        assert.notEqual(instruction?.info.id, messages[2].info.id)
    })

    it("the real instruction stays refused while a callback sits after it", async () => {
        const { messages, state } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(result.success, false)
        assert.match(result.message, /instruction you are currently executing/)
        assert.equal(state.promotedCallIds.size, 0, "no grant leaked")
    })

    it("the callback itself is NOT refused as the current instruction", async () => {
        // The over-protection direction. C-2 lives inside the user-authored branch, which a
        // pure callback never enters; and even if it did, `getInstructionBeingExecuted` selects
        // on authorship so it could not name one. Promotion therefore succeeds.
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(result.success, true, result.message)
        assert.doesNotMatch(result.message, /instruction you are currently executing/)
    })
})

// ===========================================================================
// 4. The decorated callback — region only, never also the message
// ===========================================================================

describe("CP-040 §4.4 step 3 before step 4 — a decorated callback grants the region only", () => {
    const authoredCoPart = () => ({ id: partId(), type: "text", text: "TYPED BY THE USER" })

    it("is both classified AND user-authored — the fixture's premise", () => {
        const { messages } = conversation(bytes("completed.plain"), {
            extraParts: [authoredCoPart()],
        })
        assert.equal(isUserAuthoredMessage(messages[2]), true, "the non-synthetic co-part authors it")
    })

    it("grants the region key and NOT the message key", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            extraParts: [authoredCoPart()],
        })
        const callback = messages[2]

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(result.success, true, result.message)

        assert.equal(
            state.promotedCallIds.has(
                regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
            ),
            true,
            "the region is reachable",
        )
        // The load-bearing negative: a `msg:` key here would release the step-4 anchor and make
        // the user's own typed text foldable, contradicting §4.6's required outcome that a
        // non-synthetic co-part anchors the parent regardless of promotion.
        assert.equal(
            state.promotedCallIds.has(messageGrantKey(callback.info.id)),
            false,
            "the message-scale grant must NOT be minted",
        )
        assert.equal(state.promotedCallIds.size, 1)
    })
})

// ===========================================================================
// 5. Non-classified outcomes teach three different corrections
// ===========================================================================

describe("CP-040 §4.3 — decline and retryable are distinct from each other and from failure", () => {
    it("a prior-output callback is DECLINED, with its own text and no grant", async () => {
        const { messages, state, callbackRef } = conversation(bytes("error.E1_prior"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, false)
        assert.match(result.message, /carries prior output/)
        assert.match(result.message, /still compressible as a whole message/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("a non-finalized source task is RETRYABLE, with different text", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            status: "running",
        })
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, false)
        assert.match(result.message, /has not finalized yet/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("the three rejection texts are pairwise distinct", async () => {
        // They teach different corrections, so a shared string is a defect (§4.2). Asserting
        // this directly is cheaper than discovering later that two collapsed.
        const config = makeConfig()
        const declined = conversation(bytes("cancelled.prior"))
        const retryable = conversation(bytes("completed.plain"), { status: "running" })
        const alreadyDone = conversation(bytes("completed.plain"))

        const a = await handlePromote(
            cmdCtx(declined.state, config, declined.messages, [declined.callbackRef]),
        )
        const b = await handlePromote(
            cmdCtx(retryable.state, config, retryable.messages, [retryable.callbackRef]),
        )
        await handlePromote(
            cmdCtx(alreadyDone.state, config, alreadyDone.messages, [alreadyDone.callbackRef]),
        )
        const c = await handlePromote(
            cmdCtx(alreadyDone.state, config, alreadyDone.messages, [alreadyDone.callbackRef]),
        )

        const texts = [a.message, b.message, c.message]
        assert.equal(new Set(texts).size, 3, `expected three distinct texts, got ${texts}`)
    })
})

// ===========================================================================
// 6. Regression — the paths this branch inserted itself in front of
// ===========================================================================

describe("CP-040 4c — the pre-existing message-ref meanings are unchanged", () => {
    it("an ordinary human message still promotes as a whole message with a msg: key", async () => {
        // Not the current instruction: a later human message is.
        const messages = [
            humanMessage("AN EARLIER INSTRUCTION"),
            taskStartMessage(),
            callbackMessage(bytes("completed.plain")),
            humanMessage("THE CURRENT INSTRUCTION"),
        ]
        const state = stateFor(messages)

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(messageGrantKey(messages[0].info.id)), true)
    })

    it("a message with no promotable content still reports the unchanged tool-part failure", async () => {
        const messages = [humanMessage("INSTRUCTION"), { ...taskStartMessage(), parts: [] }]
        const state = stateFor(messages)
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0001"]))
        assert.equal(result.success, false)
        assert.match(result.message, /no promotable tool parts/)
    })
})

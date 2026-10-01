import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { isCompleteClosurePair } from "../lib/messages/closure-record.js"

const model = { providerID: "openai", modelID: "gpt-6-astra" }
const user = (id: string, created: unknown, identity = model): any => ({
    info: { id, role: "user", time: { created }, model: identity },
    parts: [],
})
const reasoning = (payload = "opaque", text = "title"): any => ({
    type: "reasoning",
    text,
    metadata: { openai: { reasoningEncryptedContent: payload } },
})
const finish = (tokens = 100): any => ({ type: "step-finish", tokens: { reasoning: tokens } })
const assistant = (parts: any[] = [reasoning(), finish()]): any => ({
    info: { id: "a", role: "assistant", providerID: model.providerID, modelID: model.modelID },
    parts,
})
const load = () => import("../lib/accounting/replayed-reasoning.js")

describe("CP-ctx-067 T10 — the host's encrypted replay rule", () => {
    it("selects the newest dated user, raw-ID ties, not compacted array order", async () => {
        const { selectReplayedRequestModel } = await load()
        const old = user("z", 1, { ...model, modelID: "old" })
        const current = user("a", 2)
        assert.deepEqual(selectReplayedRequestModel([current, old]), model)
        assert.deepEqual(
            selectReplayedRequestModel([user("Z", 2, { ...model, modelID: "Z" }), user("a", 2)]),
            model,
        )
        assert.deepEqual(
            selectReplayedRequestModel([
                current,
                user("zz", NaN, { ...model, modelID: "unknown" }),
            ]),
            model,
        )
        assert.equal(
            selectReplayedRequestModel([old, { ...current, info: { ...current.info, model: {} } }]),
            null,
        )
    })
    it("excludes ICM-owned and complete closure messages, not malformed lookalikes", async () => {
        const { selectReplayedRequestModel } = await load()
        const closure = user("closure", 3, { ...model, modelID: "closure" })
        closure.info.sessionID = "s"
        closure.parts = [
            {
                type: "text",
                synthetic: true,
                sessionID: "s",
                messageID: "closure",
                text: "[Branch closure] Requested Session s: Its in-scope Task branch reached conversational quiescence.",
                metadata: {
                    "acf.branch_closure": {
                        version: 1,
                        freeze_owner_operation_id: "o",
                        generation: 1,
                        fact_key: "f",
                        identity_source: "session_identity",
                        record_kind: "root",
                        subject_session_id: "s",
                        requested_root_session_id: "s",
                        branch_outcome: "quiesced",
                    },
                },
            },
        ]
        assert.equal(isCompleteClosurePair(closure), true)
        assert.deepEqual(
            selectReplayedRequestModel([user("real", 1), closure, user("msg_icm_notice", 4)]),
            model,
        )
        closure.parts[0].text += " malformed"
        assert.equal(selectReplayedRequestModel([user("real", 1), closure])?.modelID, "closure")
    })
    it("counts each finish once, not once per encrypted part, and ignores message-last usage", async () => {
        const api = await load()
        const message = assistant([
            { type: "step-start" },
            reasoning(),
            reasoning(),
            finish(100),
            { type: "step-start" },
            reasoning(),
            finish(200),
        ])
        message.info.tokens = { reasoning: 200 }
        assert.equal(api.replaysEncrypted(message, model), true)
        assert.deepEqual(api.replayedReasoning(message), { kind: "reported", tokens: 300 })
        assert.equal(api.replayedReasoningTokens(message, model, "removal"), 240)
        assert.equal(api.replayedReasoningTokens(message, model, "addition"), 300)
        assert.equal(api.replayedReasoningTokens(message, model, "information"), 300)
    })
    it("declines other models, empty payload, Claude signatures and host-skipped errors", async () => {
        const api = await load()
        const m = assistant()
        assert.equal(
            api.replayedReasoningTokens(m, { ...model, modelID: "another-alias" }, "removal"),
            0,
        )
        assert.equal(api.replaysEncrypted(assistant([reasoning("")]), model), false)
        assert.equal(
            api.replaysEncrypted(
                assistant([
                    {
                        type: "reasoning",
                        text: "thinking",
                        metadata: { anthropic: { signature: "signature" } },
                    },
                    finish(),
                ]),
                model,
            ),
            false,
        )
        m.info.error = { name: "APIError" }
        assert.equal(api.replaysEncrypted(m, model), false)
        m.info.error = { name: "MessageAbortedError" }
        assert.equal(api.replaysEncrypted(m, model), true) // finish is host content
        assert.equal(api.replaysEncrypted(assistantOnlyAbort(), model), false)
        assert.equal(
            api.replayedReasoningTokens(user("msg_icm_summary_x", 4), model, "information"),
            0,
        )
    })
    it("missing step usage is unknown; only additions/information read payload lengths", async () => {
        const api = await load()
        const m = assistant([{ type: "step-start" }, reasoning("x".repeat(81)), { type: "tool" }])
        m.info.error = { name: "MessageAbortedError" }
        assert.deepEqual(api.replayedReasoning(m), { kind: "unknown", payloadCharacters: 81 })
        assert.equal(api.replayedReasoningTokens(m, model, "removal"), 0)
        assert.equal(api.replayedReasoningTokens(m, model, "addition"), 11)
        assert.equal(api.replayedReasoningTokens(m, model, "information"), 11)
        m.parts.unshift(reasoning(), finish(30), { type: "step-start" })
        assert.equal(
            api.replayedReasoning(m).kind,
            "unknown",
            "one finished step does not establish an unfinished step",
        )
        assert.deepEqual(api.replayedReasoning(assistant([reasoning(), finish(0)])), {
            kind: "reported",
            tokens: 0,
        })
    })
    it("derives the replay after restart with empty process stores", async () => {
        const api = await load()
        const state = createSessionState()
        assert.equal(state.ordinaryRequestObservations.size, 0)
        assert.equal(state.firstReadingIdentityMemo, null)
        const raw = [user("u", 1), assistant()]
        assert.equal(
            api.replayedReasoningTokens(raw[1], api.selectReplayedRequestModel(raw), "information"),
            100,
        )
    })
})

function assistantOnlyAbort() {
    const m = assistant([{ type: "step-start" }, reasoning()])
    m.info.error = { name: "MessageAbortedError" }
    return m
}

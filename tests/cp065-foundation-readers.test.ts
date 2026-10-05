import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    historyHoldsNotice,
    isContextNoticeMessage,
    isNoticeInfo,
    isNoticeMessage,
    readNoticeMarker,
} from "../lib/messages/notice.js"
import {
    effectiveDelivery,
    hostSuppliesPolicy,
    readTransformInput,
} from "../lib/request-context.js"

const user = (extra: Record<string, unknown> = {}, parts: any[] = []): any => ({
    info: { id: "m", role: "user", sessionID: "s", ...extra },
    parts,
})

describe("CP-ctx-065 H1 - notice marker readers", () => {
    it("classifies exactly as the host's MessageV2.isNotice: user role and a defined marker", () => {
        assert.equal(isNoticeMessage(user({ notice: { producer: "icm", key: "k" } })), true)
        assert.equal(isNoticeMessage(user()), false, "an ordinary user message is not a notice")
        assert.equal(
            isNoticeMessage({ info: { role: "assistant", notice: { producer: "icm", key: "k" } } }),
            false,
            "the marker counts only on a user record",
        )
        assert.equal(isNoticeInfo(null), false)
    })

    it("never consults parts: wrapper-imitating text is not a notice, a partless record is", () => {
        const imitation = user({}, [
            { type: "text", text: '<notice producer="icm">\nICM · WORK PHASE\n</notice>' },
        ])
        assert.equal(isNoticeMessage(imitation), false)
        assert.equal(isNoticeMessage(user({ notice: { producer: "sams", key: "k" } }, [])), true)
    })

    it("normalizes kind: only an explicit 'context' is context; absent or unknown reads as event", () => {
        assert.equal(
            readNoticeMarker(user({ notice: { producer: "sams", key: "k", kind: "context" } }).info)
                ?.kind,
            "context",
        )
        assert.equal(
            readNoticeMarker(user({ notice: { producer: "icm", key: "k" } }).info)?.kind,
            "event",
        )
        assert.equal(
            readNoticeMarker(user({ notice: { producer: "x", key: "k", kind: "standing" } }).info)
                ?.kind,
            "event",
        )
        assert.equal(isContextNoticeMessage(user({ notice: { producer: "x", key: "k" } })), false)
        assert.equal(
            isContextNoticeMessage(
                user({ notice: { producer: "sams", key: "k", kind: "context" } }),
            ),
            true,
        )
    })

    it("a malformed marker is still a notice for non-turn rules, never a context notice", () => {
        const malformed = user({ notice: "yes" })
        assert.equal(isNoticeMessage(malformed), true)
        assert.deepEqual(readNoticeMarker(malformed.info), { producer: "", key: "", kind: "event" })
        assert.equal(isContextNoticeMessage(malformed), false)
    })

    it("historyHoldsNotice detects any stored notice", () => {
        assert.equal(historyHoldsNotice([user(), user()]), false)
        assert.equal(
            historyHoldsNotice([user(), user({ notice: { producer: "icm", key: "k" } })]),
            true,
        )
    })
})

describe("CP-ctx-065 H4 - transform input reader", () => {
    it("today's empty input yields an empty context and request-only delivery", () => {
        for (const input of [{}, undefined, null, "x", 3]) {
            const ctx = readTransformInput(input)
            assert.deepEqual(ctx, {})
            assert.equal(effectiveDelivery(ctx), "allow")
            assert.equal(hostSuppliesPolicy(ctx), false)
        }
    })

    it("reads every contract field from a full H4 input", async () => {
        const declared: string[][] = []
        const ctx = readTransformInput({
            sessionID: "ses_1",
            responseID: "msg_r",
            model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
            notices: { requestOnly: "refuse", store: async () => "stored" },
            presentation: { declare: (ids: string[]) => declared.push(ids) },
            purpose: "prompt",
        })
        assert.equal(ctx.sessionID, "ses_1")
        assert.equal(ctx.responseID, "msg_r")
        assert.deepEqual(ctx.servingModel, { providerID: "anthropic", modelID: "claude-opus-5-5" })
        assert.equal(ctx.requestOnly, "refuse")
        assert.equal(effectiveDelivery(ctx), "refuse")
        assert.equal(hostSuppliesPolicy(ctx), true)
        assert.equal(await ctx.store!({ producer: "icm", key: "k", text: "t" }), "stored")
        ctx.declare!(["a"])
        assert.deepEqual(declared, [["a"]])
        assert.equal(ctx.purpose, "prompt")
    })

    it("an explicit allow is a supplied policy; malformed fields read as absent", () => {
        const allow = readTransformInput({ notices: { requestOnly: "allow" } })
        assert.equal(effectiveDelivery(allow), "allow")
        assert.equal(hostSuppliesPolicy(allow), true)

        const junk = readTransformInput({
            sessionID: "",
            model: { providerID: "anthropic" },
            notices: { requestOnly: "REFUSE", store: "not a function" },
            presentation: { declare: 1 },
            purpose: "other",
        })
        assert.deepEqual(junk, {})
        assert.equal(effectiveDelivery(junk), "allow", "an unrecognized policy never refuses")
    })

    it("a compaction preparation carries no writer", () => {
        const ctx = readTransformInput({
            notices: { requestOnly: "refuse" },
            purpose: "compaction",
        })
        assert.equal(ctx.store, undefined)
        assert.equal(ctx.purpose, "compaction")
    })
})

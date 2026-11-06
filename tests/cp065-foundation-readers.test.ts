import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    historyHoldsNotice,
    isContextNoticeMessage,
    isNoticeInfo,
    isNoticeMessage,
    readNoticeMarker,
} from "../lib/messages/notice.js"
import { effectiveDelivery } from "../lib/request-context.js"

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

// v1's transform-input parser (`readTransformInput`) and its `hostSuppliesPolicy` probe left the
// 3.x line with the v1 transform: v2's request driver builds the request context field by field
// from its event (host/v2/request-driver.ts). The delivery rule every producer applies stays.
describe("CP-ctx-065 4.1 - effective delivery", () => {
    it("refuses only on an explicit refuse; absent, allow and unrecognized values allow", () => {
        assert.equal(effectiveDelivery({}), "allow")
        assert.equal(effectiveDelivery({ requestOnly: "allow" }), "allow")
        assert.equal(effectiveDelivery({ requestOnly: "refuse" }), "refuse")
        assert.equal(effectiveDelivery({ requestOnly: "REFUSE" as any }), "allow", "an unrecognized policy never refuses")
    })
})

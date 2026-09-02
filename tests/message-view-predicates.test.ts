import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    isMessageCompacted,
    isMessageOutsideModelView,
    isNativelyCompacted,
} from "../lib/shared-utils.js"

const state = (lastCompaction: number, flat: string[] = []): any => ({
    lastCompaction,
    manage: { messageIds: new Set(flat) },
})

const message = (id: string, created: number): any => ({
    info: { id, time: { created } },
    parts: [],
})

describe("CP-ctx-051 §4.2 — explicit message-view predicates", () => {
    it("isNativelyCompacted reads only host compaction chronology", () => {
        const s = state(100, ["flat-only"])

        assert.equal(isNativelyCompacted(s, message("old", 99)), true)
        assert.equal(isNativelyCompacted(s, message("at-boundary", 100)), false)
        assert.equal(
            isNativelyCompacted(s, message("flat-only", 101)),
            false,
            "flat omission state cannot change the native answer",
        )
    })

    it("isMessageOutsideModelView is exactly native OR the required replay set", () => {
        const s = state(100, ["stale-flat"])
        const replayOmissions = new Set(["journal-omitted"])

        assert.equal(isMessageOutsideModelView(s, message("old", 99), replayOmissions), true)
        assert.equal(
            isMessageOutsideModelView(s, message("journal-omitted", 101), replayOmissions),
            true,
        )
        assert.equal(isMessageOutsideModelView(s, message("visible", 101), replayOmissions), false)
        assert.equal(
            isMessageOutsideModelView(s, message("stale-flat", 101), replayOmissions),
            false,
            "the explicit replay set has no hidden fallback to live flat state",
        )
    })

    it("the transitional isMessageCompacted wrapper preserves incumbent flat behavior for lane C", () => {
        const s = state(100, ["flat-omitted"])

        assert.equal(isMessageCompacted(s, message("old", 99)), true)
        assert.equal(isMessageCompacted(s, message("flat-omitted", 101)), true)
        assert.equal(isMessageCompacted(s, message("visible", 101)), false)
    })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { isMessageOutsideModelView, isNativelyCompacted } from "../lib/shared-utils.js"

const state = (lastCompaction: number): any => ({ lastCompaction })

const message = (id: string, created: number): any => ({
    info: { id, time: { created } },
    parts: [],
})

describe("CP-ctx-051 §4.2 — explicit message-view predicates", () => {
    it("isNativelyCompacted reads only host compaction chronology", () => {
        const s = state(100)

        assert.equal(isNativelyCompacted(s, message("old", 99)), true)
        assert.equal(isNativelyCompacted(s, message("at-boundary", 100)), false)
        assert.equal(
            isNativelyCompacted(s, message("fresh", 101)),
            false,
            "only host compaction chronology can change the native answer",
        )
    })

    it("isMessageOutsideModelView is exactly native OR the required replay set", () => {
        const s = state(100)
        s.legacyCompressedMessageIds = ["floor-only"]
        const replayOmissions = new Set(["journal-omitted"])

        assert.equal(isMessageOutsideModelView(s, message("old", 99), replayOmissions), true)
        assert.equal(
            isMessageOutsideModelView(s, message("journal-omitted", 101), replayOmissions),
            true,
        )
        assert.equal(isMessageOutsideModelView(s, message("visible", 101), replayOmissions), false)
        assert.equal(
            isMessageOutsideModelView(s, message("unlisted", 101), replayOmissions),
            false,
            "the explicit replay set is the sole non-native omission input",
        )
        assert.equal(
            isMessageOutsideModelView(s, message("floor-only", 101), new Set()),
            false,
            "the required replay set has no hidden fallback to the durable floor",
        )
    })
})

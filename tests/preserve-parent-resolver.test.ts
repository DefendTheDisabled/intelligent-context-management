import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolvePreserveParents } from "../lib/state/preserve-parent-resolver.js"
import type { RawMessageIndex } from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.2 A2 — the pure preserve-parent resolver.
// Inert: nothing in production wires this except `staged-queue.ts#prepareStagedQueue`'s
// application precondition and `lib/tools/queue-result.ts`'s stage-time guards (both tested in
// their own files). This suite proves the resolver itself in isolation.
// ================================================================

function rawIndexFrom(entries: ReadonlyArray<readonly [string, string]>): RawMessageIndex {
    return {
        orderedMessageIds: [],
        messagesById: new Map(),
        toolsByCallId: new Map(
            entries.map(([callId, parentMessageId], index) => [
                callId,
                { parentMessageId, partIndex: index, partId: `p-${callId}` },
            ]),
        ),
    }
}

describe("resolvePreserveParents", () => {
    it("resolves every call ID to its current parent, in the caller's own order", () => {
        const raw = rawIndexFrom([
            ["call-a", "m-1"],
            ["call-b", "m-2"],
            ["call-c", "m-3"],
        ])
        const result = resolvePreserveParents(raw, ["call-c", "call-a", "call-b"])
        assert.equal(result.resolved, true)
        assert.deepEqual(
            result.resolved ? result.pairs : null,
            [
                { callId: "call-c", parentMessageId: "m-3" },
                { callId: "call-a", parentMessageId: "m-1" },
                { callId: "call-b", parentMessageId: "m-2" },
            ],
        )
    })

    it("resolves trivially to an empty pairs array for an empty request — not the forbidden empty sentinel", () => {
        const raw = rawIndexFrom([["call-a", "m-1"]])
        const result = resolvePreserveParents(raw, [])
        assert.equal(result.resolved, true)
        assert.deepEqual(result.resolved ? result.pairs : null, [])
    })

    it("NO EMPTY SENTINEL: an unresolved call ID never appears in `pairs` with an empty parentMessageId", () => {
        const raw = rawIndexFrom([["call-a", "m-1"]])
        const result = resolvePreserveParents(raw, ["call-missing"])
        assert.equal(result.resolved, false)
        assert.deepEqual(result.resolved ? null : result.unresolvedCallIds, ["call-missing"])
        // Structural guarantee, not just this instance: the failure arm has no `pairs` field at
        // all a caller could misread as containing a `""`-parented entry.
        assert.equal((result as { pairs?: unknown }).pairs, undefined)
    })

    it("names EVERY unresolved call ID, not just the first, when several fail together", () => {
        const raw = rawIndexFrom([["call-ok", "m-1"]])
        const result = resolvePreserveParents(raw, ["call-missing-1", "call-ok", "call-missing-2"])
        assert.equal(result.resolved, false)
        assert.deepEqual(result.resolved ? null : result.unresolvedCallIds, ["call-missing-1", "call-missing-2"])
    })

    it("restoring mutation: an unresolved call ID fails; the same raw index extended with that call ID resolves", () => {
        const raw = rawIndexFrom([["call-a", "m-1"]])
        const failing = resolvePreserveParents(raw, ["call-a", "call-b"])
        assert.equal(failing.resolved, false)

        const extended = rawIndexFrom([
            ["call-a", "m-1"],
            ["call-b", "m-2"],
        ])
        const passing = resolvePreserveParents(extended, ["call-a", "call-b"])
        assert.equal(passing.resolved, true)
        assert.deepEqual(
            passing.resolved ? passing.pairs : null,
            [
                { callId: "call-a", parentMessageId: "m-1" },
                { callId: "call-b", parentMessageId: "m-2" },
            ],
        )
    })

    it("two calls sharing the same parent resolve independently, each with that parent", () => {
        const raw = rawIndexFrom([
            ["call-a", "m-shared"],
            ["call-b", "m-shared"],
        ])
        const result = resolvePreserveParents(raw, ["call-a", "call-b"])
        assert.equal(result.resolved, true)
        assert.deepEqual(
            result.resolved ? result.pairs : null,
            [
                { callId: "call-a", parentMessageId: "m-shared" },
                { callId: "call-b", parentMessageId: "m-shared" },
            ],
        )
    })
})

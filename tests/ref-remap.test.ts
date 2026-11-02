import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    buildForkTargetIndex,
    remapAuthoredKey,
    remapCommitBoundary,
    remapRevision,
    type SessionForkInfo,
} from "../lib/state/ref-remap"
import { buildRawMessageIndex, commitSurvives } from "../lib/messages/active-representation"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints"
import type { AuthoredMutationKey, ToolRevision, WithParts } from "../lib/state/types"

// These are retained address kernels, not a replacement fork handler, sidecar
// custodian, native lifecycle, or historical converter. In particular, these
// cases do not discharge the unrelated obligations in fork-state.test.ts.
const input: SessionForkInfo = {
    sourceSessionID: "source",
    targetSessionID: "target",
    messageIDMap: { source_row: "target_row" },
    partIDMap: { source_tool: "target_tool", source_tail: "target_tail" },
    copiedCallIDs: [],
}
const messages = [{
    info: { id: "target_row", sessionID: "target", role: "assistant", time: { created: 222 } },
    parts: [
        { id: "target_prefix", type: "text", text: "prefix" },
        { id: "target_tool", type: "tool", callID: "authoring_call", tool: "prune",
            state: { status: "completed", input: {}, output: "done", time: { start: 1, end: 2 } } },
        { id: "target_tail", type: "text", text: "tail" },
    ],
}] as WithParts[]
const authored: AuthoredMutationKey = {
    messageOrdinal: 7,
    messageCreatedAt: 111,
    messageId: "source_row",
    partIndex: 9,
    partId: "source_tool",
    callId: "authoring_call",
}
const revision: ToolRevision = {
    representation: { kind: "prune" },
    source: "prune",
    authoredKey: authored,
    commit: { kind: "tool-call", messageId: "source_row", partId: "source_tool", callId: "authoring_call" },
}

describe("neutral fork address kernels (component, not native custody)", () => {
    it("derives target authored coordinates even when the author is not a managed-output call", () => {
        const target = buildForkTargetIndex(messages)
        assert.deepEqual(remapAuthoredKey(authored, input, target), {
            messageOrdinal: 0,
            messageCreatedAt: 222,
            messageId: "target_row",
            partIndex: 1,
            partId: "target_tool",
            callId: "authoring_call",
        })
        const mapped = remapRevision(revision, input, target)
        assert.ok(mapped)
        const raw = buildRawMessageIndex(messages)
        assert.equal(commitSurvives(mapped.commit, raw, computeOrderedPartIdsFingerprint), true)
        assert.equal(commitSurvives(revision.commit, raw, computeOrderedPartIdsFingerprint), false)
        assert.equal(revision.authoredKey, authored, "the source revision is not mutated")
    })

    it("drops an unmappable authored key instead of turning it into an unkeyed legacy revision", () => {
        const target = buildForkTargetIndex(messages)
        const foreign = { ...revision, authoredKey: { ...authored, callId: "not_copied" } }
        assert.equal(remapRevision(foreign, input, target), null)
        assert.equal(remapRevision(revision, { ...input, messageIDMap: {} }, target), null)
        assert.equal(remapRevision({ ...revision, authoredKey: undefined }, input, target)?.authoredKey, undefined)
    })

    it("rebuilds a request-tail index and fingerprint from the target's actual prefix", () => {
        const boundary = {
            kind: "request-tail" as const,
            messageId: "source_row",
            messageCreatedAt: 111,
            tailPartId: "source_tail",
            tailPartIndex: 9,
            orderedPartIdsFingerprint: "stale-source-sequence",
        }
        const target = buildForkTargetIndex(messages)
        const mapped = remapCommitBoundary(boundary, input, target)
        assert.ok(mapped && mapped.kind === "request-tail")
        assert.equal(mapped.messageId, "target_row")
        assert.equal(mapped.messageCreatedAt, 222)
        assert.equal(mapped.tailPartId, "target_tail")
        assert.equal(mapped.tailPartIndex, 2)
        assert.equal(mapped.orderedPartIdsFingerprint,
            computeOrderedPartIdsFingerprint(["target_prefix", "target_tool", "target_tail"]))
        assert.equal(commitSurvives(mapped, buildRawMessageIndex(messages), computeOrderedPartIdsFingerprint), true)
        assert.equal(remapCommitBoundary(boundary, { ...input, partIDMap: {} }, target), null)
        assert.equal(remapCommitBoundary(boundary, {
            ...input, partIDMap: { source_tail: "mapped_but_not_in_raw" },
        }, target), null)
    })

    it("resolves tool boundaries by logical call ownership, not a misleading part map", () => {
        const target = buildForkTargetIndex(messages)
        const misleading = { ...input, partIDMap: { source_tool: "target_tail" } }
        assert.deepEqual(remapCommitBoundary(revision.commit, misleading, target), {
            kind: "tool-call", messageId: "target_row", partId: "target_tool", callId: "authoring_call",
        })
        assert.equal(remapCommitBoundary({
            kind: "tool-call", messageId: "source_row", partId: "source_tool", callId: "not_copied",
        }, misleading, target), null)
    })
})

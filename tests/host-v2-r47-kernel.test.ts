import assert from "node:assert/strict"
import { test } from "node:test"
import { formatBlockIdTag, parseBoundaryId } from "../lib/boundary-refs"
import { formatCompressedBlockFooter } from "../lib/tools/compress-utils"
import { applyRequestPresentation } from "../lib/messages/request-presentation"
import { resetInvokerEvidence } from "../lib/messages/reset-carrier"

test("R47: neutral boundary parsing and stored block-header bytes survive without a label allocator", () => {
    assert.equal(formatBlockIdTag(17), "\n<icm-id>b17</icm-id>")
    assert.equal(formatCompressedBlockFooter(17), "\n<icm-id>b17</icm-id>")
    assert.deepEqual(parseBoundaryId(" MSG10000 "), { kind: "message", ref: "msg10000", index: 10000 })
    assert.deepEqual(parseBoundaryId(" B17 "), { kind: "compressed-block", ref: "b17", blockId: 17 })
    assert.equal(parseBoundaryId("msg00017"), null)
    assert.equal(parseBoundaryId("b0"), null)
    assert.throws(() => formatBlockIdTag(0), /Invalid block ID/)
})

test("C13: allow tail preserves order, carrier identity and historical bytes without cloning", () => {
    const history: any = { info: { id: "row-1" }, parts: [{ type: "text", text: "unchanged" }] }
    const first: any = { info: { id: "tail-1" }, parts: [{ type: "text", text: "phase" }] }
    const second: any = { info: { id: "tail-2" }, parts: [{ type: "text", text: "status" }] }
    const messages = [history]
    assert.equal(applyRequestPresentation(messages, { operations: [
        { kind: "append-message", message: first, reason: "phase" },
        { kind: "append-message", message: second, reason: "status" },
    ] }), messages)
    assert.deepEqual(messages, [history, first, second])
    assert.equal(messages[0], history)
    assert.equal(messages[1], first)
    assert.deepEqual(history.parts, [{ type: "text", text: "unchanged" }])
    assert.equal(applyRequestPresentation(messages, { operations: [] }), messages)
    assert.equal(messages.length, 3)
})

test("R47: reset survival consumes explicit host evidence, not label-numbering outcomes", () => {
    const invoker: any = { kind: "tool-call", messageId: "author", partId: "part", callId: "call" }
    const intact: any = [{ info: { id: "author", role: "assistant" }, parts: [
        { id: "part", type: "tool", callID: "call" },
    ] }]
    assert.equal(resetInvokerEvidence(invoker, intact, undefined, "prompt"), "survives")
    assert.equal(resetInvokerEvidence(invoker, [], undefined, undefined), "no-evidence")
    assert.equal(resetInvokerEvidence(invoker, [], { partialView: true }, undefined), "no-evidence")
    assert.equal(resetInvokerEvidence(invoker, [], { deletedMessageIds: ["author"] }, undefined), "gone")
    assert.equal(resetInvokerEvidence(invoker, [], { deletedMessageIds: ["other"] }, undefined), "no-evidence")
    assert.equal(resetInvokerEvidence(invoker, [], undefined, "compaction", "gone"), "no-evidence")
})

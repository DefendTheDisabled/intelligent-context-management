import assert from "node:assert/strict"
import { test } from "node:test"
import { parseBoundaryId } from "../lib/boundary-refs"
import { appliedCompressNote } from "../lib/messages/applied-call-note"
import { isBlockRef, parseBlockRef } from "../lib/ref-grammar"
import { parseBlockPlaceholders } from "../lib/tools/compress-utils"

test("CP-ctx-095: bare block refs stay strict; endpoints retain trim and case tolerance", () => {
    const cases: readonly [ref: string, bare: number | null, endpoint: number | null][] = [
        ["b1", 1, 1],
        ["b42", 42, 42],
        ["b9007199254740991", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
        ["B17", null, 17],
        [" \tB17\r\n\u00a0", null, 17],
        ["b3\u2028", null, 3],
        ["\ufeffb3", null, 3],
        ["b3\u200b", null, null],
        ["", null, null],
        ["b", null, null],
        ["b0", null, null],
        ["b07", null, null],
        ["b000", null, null],
        ["b+7", null, null],
        ["b-7", null, null],
        ["b 7", null, null],
        ["b7.0", null, null],
        ["b7e2", null, null],
        ["b0x7", null, null],
        ["b1_000", null, null],
        ["b7x", null, null],
        ["b７", null, null],
        ["b٧", null, null],
        ["(b7)", null, null],
        ["msg0003-01NFqK", null, null],
        ["b9007199254740992", null, null],
        [" B9007199254740993 ", null, null],
        [`b${"9".repeat(310)}`, null, null],
    ]
    for (const [ref, bare, endpoint] of cases) {
        assert.equal(parseBlockRef(ref), bare, JSON.stringify(ref))
        assert.deepEqual(
            parseBoundaryId(ref),
            endpoint === null ? null : { kind: "compressed-block", ref: `b${endpoint}`, blockId: endpoint },
            JSON.stringify(ref),
        )
    }
    // Dispatch remains a syntax classifier, so a well-shaped but impossible block stays in
    // the block-specific refusal path (as opposed to looking like invalid compound syntax).
    assert.equal(isBlockRef("b9007199254740992"), true)
    assert.equal(isBlockRef("B17"), false)
    assert.equal(isBlockRef("b07"), false)
    assert.deepEqual(parseBoundaryId(" MSG0017 "), { kind: "message", ref: "msg0017", index: 17 })
    assert.equal(parseBoundaryId("msg00017"), null)
})

test("CP-ctx-095: carry parsing keeps the line and case boundary and refuses bad numeric IDs", () => {
    const ids = (summary: string) => parseBlockPlaceholders(summary).map((p) => p.blockId)
    assert.deepEqual(ids("carried forward: (b1)\t\r\n(b14)\u00a0\n(b9007199254740991)"), [
        1, 14, Number.MAX_SAFE_INTEGER,
    ])
    assert.deepEqual(ids("(B7)\n( b7 )\n(b+7)\n(b٧)\n(b7) prose\n(b07) prose\n(b0) prose"), [])
    for (const marker of ["(b0)", "(b00)", "(b07)", "(b9007199254740992)", `(b${"9".repeat(310)})`]) {
        assert.throws(() => ids(`choose this: ${marker}\u00a0\n`), /malformed block carry marker/)
    }
    const long = `(b${"9".repeat(310)})`
    assert.throws(() => ids(long), (err: Error) =>
        err.message.includes(`\`${long.slice(0, 31)}…\``) && !err.message.includes(long),
    )
})

test("CP-ctx-095: applied notes retain their display tolerance but never round unsafe refs", () => {
    const input = { topic: "test", content: { startId: " B1 ", endId: "msg0007" }, replace: [" B1 "] }
    assert.match(appliedCompressNote(input, 2) ?? "", /range b1 to msg0007, replace b1/)
    for (const ref of ["b01", "b9007199254740993"]) {
        assert.equal(appliedCompressNote({ ...input, replace: [ref] }, 2), undefined)
    }
    assert.equal(appliedCompressNote({ ...input, content: { ...input.content, startId: "b9007199254740993" } }, 2), undefined)
})

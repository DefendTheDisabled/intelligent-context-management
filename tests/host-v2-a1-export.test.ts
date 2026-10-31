import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fakeRun } from "./instruments/icm3-a1-export"
import { match } from "../.c0/packages/core/test/acf/context/suite"

test("A1 preserves known v1 differences and catches confusable byte/order errors on C0", async (t) => {
    const data = JSON.parse(
        readFileSync(new URL("./fixtures/icm3-a1.json", import.meta.url), "utf8"),
    )
    const baseline = await fakeRun(data)
    assert.deepEqual(
        baseline.failures.map((f) => f.name),
        ["drop_empty", "hidden_raw_tail"],
    )
    for (const failure of baseline.failures) assert.match(failure.error, /present\.rows\.length/)
    t.diagnostic(
        "A1 is NOT READY: two unwaived v1 label-only-row differences remain RED; this test verifies their preservation, not acceptance.",
    )
    assert.equal(
        baseline.passed.length + baseline.failures.length,
        data.cases.filter((c: any) => c.slice === "M1").length,
    )
    assert.equal(baseline.external.length, data.cases.filter((c: any) => c.slice !== "M1").length)
    // Format/presentation qualification only: these never become M1 acceptance.
    const external = await fakeRun(
        { ...data, cases: data.cases.filter((c: any) => c.slice !== "M1") },
        true,
    )
    assert.deepEqual(external.failures, [])
    assert.equal(external.passed.length, baseline.external.length)
    assert.equal(data.cases.filter((c: any) => c.name.startsWith("cs2_")).length, 13)
    const hidden = data.cases.find((c: any) => c.name === "hidden_raw_tail")
    const second = hidden.steps.filter((s: any) => s.op === "commit")[1].input.records
    assert.deepEqual(
        second.map((r: any) => r.target?.callID),
        ["call_body"],
        "production-normalized prefix must not re-emit call_tail under preparation",
    )
    const lineage = data.cases.find((c: any) => c.name === "lineage_revert_tail")
    const presentations = lineage.steps.filter((s: any) => s.op === "present")
    assert.equal(presentations.length, 6, "P, consumed P/U, reverted P: both models at each point")
    const body = (step: any) =>
        step.expect.rows
            .find((r: any) => r.id.endsWith("lineage_revert_tail_body"))
            .tools.find((tool: any) => tool.id === "call_body").content
    assert.deepEqual(body(presentations[0]), body(presentations[1]))
    assert.notDeepEqual(
        body(presentations[2]),
        body(presentations[3]),
        "U is outside native90 but inside fallback40: the induced effect must change with population",
    )
    assert.deepEqual(body(presentations[4]), body(presentations[5]))
    assert.deepEqual(
        body(presentations[0]),
        body(presentations[4]),
        "revert at U's executor restores P on both models",
    )
    for (const number of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
        assert.ok(
            data.cases.some(
                (c: any) =>
                    c.name === `ds${String(number).padStart(2, "0")}` ||
                    c.name.startsWith(`ds${number}_`),
            ),
        )

    const wrongByte = structuredClone(data)
    wrongByte.cases = [
        wrongByte.cases.find((c: any) => c.name === "matrix_read_completed_extract-distill"),
    ]
    const present = wrongByte.cases[0].steps.find((s: any) => s.op === "present")
    present.expect.rows.find((r: any) =>
        r.tools?.some((t: any) => t.id === "call_body"),
    ).tools[0].content[0].text += "!"
    const byteResult = await fakeRun(wrongByte)
    assert.equal(byteResult.failures.length, 1)
    assert.match(byteResult.failures[0].error, /present\.rows.*content/)

    const wrongOrder = structuredClone(data)
    wrongOrder.cases = [wrongOrder.cases.find((c: any) => c.name === "carrier_before_keep_goal")]
    const rows = wrongOrder.cases[0].steps.find((s: any) => s.op === "present").expect.rows
    ;[rows[0], rows[1]] = [rows[1], rows[0]]
    const orderResult = await fakeRun(wrongOrder)
    assert.equal(orderResult.failures.length, 1)
    assert.match(orderResult.failures[0].error, /present\.rows/)

    match({ field: undefined }, { field: "absent" }, "positive absent")
    assert.throws(() => match({ field: "absent" }, { field: "absent" }, "negative absent"))
})

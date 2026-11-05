// Edited by: Associate-GPT 2026-11-04T15:32-06:00 — Part 2 reachability and regenerated producer checks; preserve independent discrimination.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fakeRun } from "./instruments/icm3-a1-export"
import { match } from "../.c0/packages/core/test/acf/context/suite"
import { template } from "../.c0/packages/core/test/acf/context/suite"
import {
    caseSpecs,
    preEnrollmentCheckpointCases,
    retiredPart2Cases,
} from "./instruments/icm3-a1-spec"
import manifest from "../.c0/packages/core/test/acf/context/manifest.json" with { type: "json" }
import pin from "../c0-pin.json" with { type: "json" }
import { v2Form } from "./instruments/icm3-a1-v2"
import { expectedSpec, executeNativeSubstory, summarizePresented } from "./instruments/icm3-a1-v1"
import { compileSpec } from "./instruments/icm3-a1-commit"
import {
    assertExpectedImports,
    expectedImportGuardProof,
    expectedRoots,
} from "./instruments/icm3-a1-import-guard"

test("A1 independent packet validates all compiled cases and catches confusable expectation errors", async () => {
    const data = JSON.parse(
        readFileSync(new URL("./fixtures/icm3-a1.json", import.meta.url), "utf8"),
    )
    const baseline = await fakeRun(data)
    assert.equal(data.cases.length, 99)
    assert.equal(data.cases.filter((c: any) => c.note.startsWith("v1-parity:")).length, 67)
    const beforePart2 = JSON.parse(
        execFileSync("git", ["show", `${data.source.commit}:tests/fixtures/icm3-a1.json`], {
            cwd: new URL("..", import.meta.url),
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
        }),
    )
    const parityNames = (packet: typeof data) =>
        packet.cases
            .filter((fixture: any) => fixture.note.startsWith("v1-parity:"))
            .map((fixture: any) => fixture.name)
            .sort()
    assert.deepEqual(
        parityNames(data),
        parityNames(beforePart2),
        "preserve all 67 actual v1-parity cases, not just their count",
    )
    assert.equal(data.cases.filter((c: any) => c.note.startsWith("contract-only:")).length, 32)
    assert.equal(baseline.passed.length, 87)
    assert.ok(
        data.source.note.includes(`C0 ${pin.commit}`),
        "packet must name its actual C0 producer pin",
    )
    assert.equal(/gated on Core D-1|real use gated/i.test(JSON.stringify(data)), false)
    for (const [name, reason] of Object.entries(retiredPart2Cases)) {
        assert.equal(
            data.cases.some((fixture: any) => fixture.name === name),
            false,
            reason,
        )
        assert.equal(
            data.rows.some((row: any) => row.message.id.includes(name)),
            false,
            "retired inputs are not exported coverage",
        )
    }
    assert.deepEqual(
        data.cases
            .filter((fixture: any) => fixture.checkpointClass === "native-before-enrollment")
            .map((fixture: any) => fixture.name)
            .sort(),
        [...preEnrollmentCheckpointCases].sort(),
    )
    for (const name of preEnrollmentCheckpointCases) {
        const fixture = data.cases.find((fixture: any) => fixture.name === name)
        assert.ok(fixture.note.includes("before ICM enrollment"), name)
        const checkpointIDs = data.rows
            .filter(
                (row: any) =>
                    row.message.type === "compaction" && fixture.rows.includes(row.message.id),
            )
            .map((row: any) => row.message.id)
        assert.ok(
            checkpointIDs.length > 0,
            `${name}: checkpoint must be in the initial stored population`,
        )
        assert.equal(
            fixture.steps.some(
                (step: any) =>
                    step.op === "append" &&
                    data.rows.some(
                        (row: any) =>
                            row.message.id === step.id && row.message.type === "compaction",
                    ),
            ),
            false,
            name,
        )
    }
    assert.deepEqual(baseline.failures, [])
    assert.equal(
        baseline.passed.length + baseline.failures.length,
        data.cases.filter((c: any) => c.slice === "M1").length,
    )
    assert.equal(baseline.external.length, data.cases.filter((c: any) => c.slice !== "M1").length)
    const realCoreOnly = data.cases.flatMap((c: any) => {
        const steps = c.steps.flatMap((s: any, index: number) =>
            s.op === "convert" ? [index] : [],
        )
        return steps.length ? [{ name: c.name, steps }] : []
    })
    assert.deepEqual(baseline.realCoreOnly, realCoreOnly)
    assert.ok(realCoreOnly.length > 0)
    for (const item of realCoreOnly)
        assert.ok(baseline.passed.includes(item.name), "convert must not skip a whole M1 case")
    for (const fixture of data.cases)
        for (const step of fixture.steps)
            if (step.op === "convert")
                assert.equal(step.population, undefined, "convert must represent a real request")
    console.info(
        `A1 fake: ${baseline.passed.length} passed, ${baseline.failures.length} failed, ${baseline.external.length} external; real-Core-only: ${realCoreOnly.length} cases, ${realCoreOnly.reduce((sum: number, item: any) => sum + item.steps.length, 0)} converts`,
    )
    // Format/presentation qualification only: these never become M1 acceptance.
    const external = await fakeRun(
        { ...data, cases: data.cases.filter((c: any) => c.slice !== "M1") },
        true,
    )
    assert.deepEqual(external.failures, [])
    assert.equal(external.passed.length, baseline.external.length)
    assert.equal(data.cases.filter((c: any) => c.name.startsWith("cs2_")).length, 13)
    const hidden = data.cases.find((c: any) => c.name === "hidden_raw_tail")
    const storedStage = data.rows
        .find((r: any) => r.message.id === "msg_a1_hidden_raw_tail_body")
        .message.content.find((p: any) => p.id === "call_stage1")
    assert.deepEqual(
        hidden.steps
            .find((s: any) => s.op === "present")
            .expect.rows.find((r: any) => r.id === "msg_a1_hidden_raw_tail_body")
            .tools.find((p: any) => p.id === "call_stage1").input,
        storedStage.state.input,
        "I-3: the first observation must use the final exported staging input",
    )
    const second = hidden.steps.filter((s: any) => s.op === "commit")[1].input.records
    assert.deepEqual(
        second.map((r: any) => r.target?.callID),
        ["call_body"],
        "production-normalized prefix must not re-emit call_tail under preparation",
    )
    for (const index of [2, 5]) {
        assert.equal(hidden.steps[index].op, "convert")
        assert.equal(
            hidden.steps[index].expect.converted.some(
                (m: any) => m.id === "msg_a1_hidden_raw_tail_tail",
            ),
            false,
            "accepted host difference: a terminal label-only turn is not sent",
        )
    }
    const hiddenPresents = hidden.steps.filter((s: any) => s.op === "present")
    for (const present of hiddenPresents.slice(0, 2))
        assert.ok(present.expect.rows.some((r: any) => r.id === "msg_a1_hidden_raw_tail_tail"))
    assert.deepEqual(
        hiddenPresents[0].expect.labels,
        hiddenPresents[1].expect.labels,
        "conversion suppression must not renumber or remove presented labels",
    )
    const refuse = data.cases.find((c: any) => c.name === "byte_equality_refuse")
    const refuseRunner = data.cases.find((c: any) => c.name === "byte_equality_refuse_runner")
    assert.equal(refuse.slice, "M1")
    assert.deepEqual(
        refuse.steps.map((s: any) => s.op),
        ["commit", "present", "present"],
    )
    assert.deepEqual(refuse.steps[1].expect, refuse.steps[2].expect)
    assert.equal(refuseRunner.slice, "M2")
    assert.deepEqual(
        refuseRunner.rows,
        refuse.rows.map((id: string) =>
            id.replace("byte_equality_refuse_", "byte_equality_refuse_runner_"),
        ),
    )
    assert.deepEqual(
        refuseRunner.steps.map((s: any) => s.op),
        ["preRender"],
    )
    assert.equal(refuseRunner.steps[0].notices.requestOnly, "refuse")
    assert.deepEqual(refuseRunner.steps[0].expect, refuseRunner.steps[0].notices)
    assert.ok(baseline.external.includes(refuseRunner.name))
    const handover = data.cases.find((fixture: any) => fixture.name === "row_compaction")
    assert.equal(handover.checkpointClass, "handover-return")
    assert.ok(handover.note.startsWith("contract-only:"))
    assert.ok(
        handover.steps.some((step: any) => step.op === "handover"),
        "use the real handover producer, not a native append while owned",
    )
    assert.equal(
        handover.steps.some((step: any) => step.op === "append"),
        false,
    )
    const handoverPresentations = handover.steps.filter((step: any) => step.op === "present")
    const nativeRows = handoverPresentations[1].expect.rows
    assert.ok(nativeRows[0].metadata.acf.handover.owner === "icm")
    assert.equal(nativeRows[0].metadata.keepID, undefined)
    assert.ok(nativeRows.slice(1).every((row: any) => typeof row.metadata.acf.copyOf === "string"))
    assert.deepEqual(
        handover.steps
            .filter((step: any) => step.op === "status")
            .map((step: any) => step.expect.mode),
        ["native", "managed"],
    )
    assert.equal(handover.steps.find((step: any) => step.op === "return").expect, true)
    assert.deepEqual(
        handoverPresentations[2].expect,
        handoverPresentations[3].expect,
        "returned local presentation survives cold restart",
    )
    for (const [name, restored] of [
        ["ds02", 2],
        ["ds03", 1],
    ] as const) {
        const presentations = data.cases
            .find((c: any) => c.name === name)
            .steps.filter((s: any) => s.op === "present")
        assert.ok(presentations[2].expect.rows.some((row: any) => row.id === `ctx_a1_${name}_b3`))
        assert.ok(
            presentations[3].expect.rows.some(
                (row: any) => row.id === `ctx_a1_${name}_b${restored}`,
            ),
        )
    }
    for (const fixture of data.cases.filter((c: any) => c.name.startsWith("compaction_"))) {
        assert.equal(fixture.checkpointClass, "native-before-enrollment")
        assert.equal(
            fixture.note.startsWith("contract-only:"),
            fixture.name === "compaction_marker_start",
        )
        const converted = fixture.steps.findLast((s: any) => s.op === "convert").expect.converted
        const checkpoint = data.rows.find(
            (row: any) =>
                fixture.rows.includes(row.message.id) && row.message.type === "compaction",
        ).message.id
        assert.ok(
            converted
                .find((message: any) => message.id === checkpoint)
                .content.some((part: any) => part.type === "text" && part.text.trim().length > 0),
            "empty summary still produces a nonempty host wrapper",
        )
    }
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

    for (const name of ["strip_labels", "strip_deny"]) {
        const skillCase = data.cases.find((c: any) => c.name === name)
        const actual = skillCase.steps
            .find((s: any) => s.op === "present")
            .expect.rows.find((r: any) => r.id === `msg_a1_${name}_goal`).skills
        const raw = data.rows.find((r: any) => r.message.id === `msg_a1_${name}_goal`).message
            .skills[0].text
        assert.equal(actual[0].text, "inline skill ")
        assert.notEqual(raw, actual[0].text, "the source must contain a real echo to strip")
        const wrongSkill = structuredClone(data)
        wrongSkill.cases = [wrongSkill.cases.find((c: any) => c.name === name)]
        wrongSkill.cases[0].steps
            .find((s: any) => s.op === "present")
            .expect.rows.find((r: any) => r.id === `msg_a1_${name}_goal`).skills[0].text = raw
        const skillResult = await fakeRun(wrongSkill)
        assert.equal(skillResult.failures.length, 1)
        assert.match(skillResult.failures[0].error, /present\.rows.*skills.*text/)
    }

    const converted = (name: string) =>
        data.cases.find((c: any) => c.name === name).steps.find((s: any) => s.op === "convert")
            .expect.converted
    for (const [name, id] of [
        ["drop_empty", "msg_a1_drop_empty_body"],
        ["converter_original_empty", "msg_a1_converter_original_empty_empty"],
    ]) {
        const turn = converted(name).find((m: any) => m.id === id)
        assert.equal(turn.role, "assistant")
        assert.equal(turn.content.length, 1)
        assert.equal(turn.content[0].type, "text")
        assert.notEqual(
            turn.content[0].text,
            "",
            "v1's labelled empty turn must survive conversion",
        )
    }
    const pair = converted("cs2_tool-pair-adjacent-edge")
    assert.ok(
        pair.some(
            (m: any) =>
                m.role === "assistant" &&
                m.content.some((p: any) => p.type === "tool-call" && p.toolCallId === "call_3"),
        ),
    )
    assert.ok(
        pair.some(
            (m: any) =>
                m.role === "tool" &&
                m.content.some((p: any) => p.type === "tool-result" && p.toolCallId === "call_3"),
        ),
    )
    assert.ok(
        converted("cs2_native-inside-omission").some((m: any) =>
            m.content.some((p: any) => p.text === "NATIVE WINDOW"),
        ),
    )
    assert.ok(
        converted("cs2_compaction-edge-and-kept-text").some((m: any) =>
            m.content.some((p: any) => p.text?.includes("[User]: kept before boundary")),
        ),
    )
    for (const name of ["label_hosted_only", "label_hosted_last"]) {
        const row = data.rows.find((r: any) => r.message.id === `msg_a1_${name}_body`).message
        const hosted = row.content.find((p: any) => p.type === "tool" && p.executed)
        assert.ok(hosted, "the hosted conversion control needs a provider-executed call")
        const messages = converted(name)
        assert.ok(
            messages.some(
                (m: any) =>
                    m.role === "assistant" &&
                    m.content.some(
                        (p: any) => p.type === "tool-result" && p.toolCallId === hosted.id,
                    ),
            ),
            "a hosted result must remain inside its assistant turn",
        )
        assert.equal(
            messages.some(
                (m: any) =>
                    m.role === "tool" && m.content.some((p: any) => p.toolCallId === hosted.id),
            ),
            false,
        )
    }
    const wrongConverted = structuredClone(pair)
    const text = wrongConverted
        .flatMap((m: any) => m.content)
        .find((p: any) => typeof p.text === "string")
    text.text += "!"
    match(pair, structuredClone(pair), "positive converted projection")
    assert.throws(() => match(pair, wrongConverted, "negative converted projection"))

    match({ field: undefined }, { field: "absent" }, "positive absent")
    assert.throws(() => match({ field: "absent" }, { field: "absent" }, "negative absent"))
})

test("A1 independent expected module graph rejects a confusable indirect lib import", () => {
    const graph = assertExpectedImports(expectedRoots())
    assert.equal(
        graph.c0FilesVerified,
        manifest.paths.length,
        "a trust boundary requires full file hashes, not pin-marker agreement",
    )
    assert.ok(graph.modules.some((path) => path.endsWith("icm3-a1-v2.ts")))
    assert.deepEqual(expectedImportGuardProof(), {
        positive: true,
        plantedIndirectImportRejected: true,
    })
})

test("A1 real-v1 handler witnesses independently match compiler commits on C0", async () => {
    const specs = caseSpecs()
    for (const name of [
        "matrix_read_completed_prune",
        "matrix_read_completed_extract-distill",
        "ds01",
        "region_prune",
        "compaction_summary_start",
        "compaction_r73_older_live_at_r",
    ]) {
        const spec = specs.find((entry) => entry.name === name)!
        const expected = await expectedSpec(spec)
        const compiled = await compileSpec(spec)
        const steps = structuredClone(compiled.steps)
        for (const [key, index] of compiled.observations) {
            const projection = expected.observations.get(key)!
            steps[index].expect = {
                rows: projection.rows.map((row) => summarizePresented(row.message)),
                labels: projection.labels,
            }
        }
        const form = v2Form(spec)
        const result = await fakeRun({
            source: {
                commit: "cc8e637666985e64dc63c89fee8eb50eea9ebe4f",
                note: "Independent handler witness, not a full export",
            },
            template,
            rows: form.all,
            cases: [
                {
                    name,
                    slice: "M1",
                    rows: form.initial.map((row) => row.message.id),
                    steps: steps as any,
                    note: "v1-parity witness",
                },
            ],
        })
        assert.deepEqual(result.failures, [], name)
    }
    const handover = specs.find((entry) => entry.name === "row_compaction")!
    const substory = await executeNativeSubstory(handover)
    assert.ok(substory)
    const prefix = substory.observations.get("native-substory-only")!
    const output = (rows: any[]) =>
        rows
            .find((row) => row.message.id.endsWith("_body"))
            .message.content.find((part: any) => part.id === "call_body").state.content
    assert.notDeepEqual(
        output(prefix.rows),
        output(handover.rows),
        "the handover-only case retains its real native prune/execute substory",
    )
    const planted = structuredClone(specs[0])
    ;(planted.actions[0] as any).rejects = true
    await assert.rejects(
        () => expectedSpec(planted),
        /actual v1 handler rejection/,
        "a returned success must not be swallowed as expected rejection",
    )
})

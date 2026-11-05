import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { setup, id, logger } from "./instruments/icm3-accounting-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { selectWithholdingHeads } from "../lib/host/v2/records/read"
import type { CoreRecord, CoreRecordView, CoreView, RecordCore } from "../lib/host/v2/records/types"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { applicationBasisAt, renderApplicationViews } from "../lib/host/v2/application-accounting"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import type { RecordApplicationValuation } from "../lib/host/v2/records/tool-bridge"

const meta = { v: ICM_RECORD_META_VERSION, kind: "withholding", tier: "rerun-safe", withheldTokens: 1 }
const record = (name: string, value: string, field: "tool.output" | "text", ordinal = 0): CoreRecord => {
    const common = { id: name, kind: "replace" as const, value, recoverable: true as const, meta }
    return field === "tool.output" ? { ...common, field, target: { messageID: id("body"), callID: "call_body" } } :
        { ...common, field, target: { messageID: id("body"), ordinal } }
}
function body(messages: Awaited<ReturnType<typeof readPolicyView>>["messages"]) {
    const message = messages.find((message) => message.info.id === id("body"))
    return { text: message?.parts.filter((part) => part.type === "text").map((part) => part.text),
        output: message?.parts.find((part) => part.type === "tool" && part.callID === "call_body") }
}
function rendered(read: Awaited<ReturnType<typeof readPolicyView>>, slot: Awaited<ReturnType<typeof setup>>["slot"], config: Awaited<ReturnType<typeof setup>>["config"]) {
    const ordinary = activeOrdinaryCounter(slot.policy!)
    const input: RecordApplicationValuation = { basis: read.basis,
        finished: { graph: read.basis.policyGraph.graph, regions: read.basis.policyGraph.regions, state: slot.ownerState },
        counter: { kind: ordinary.profileId, count: (text) => ordinary.count(text), countBatch: (texts) => ordinary.countBatch(texts) },
        effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
            perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() }, beforeInputs: [], afterInputs: [] }
    return renderApplicationViews(input, slot.policy!, config, logger)
}

for (const variant of ["revision", "retired newer", "masked newer", "outside population"] as const)
test(`A7 stored withholding heads: ${variant}, both reader/valuer orders`, async () => {
    for (const reverse of [false, true]) {
        const t = await setup()
        const source = t.fake.drive.snapshot().rows.find((row) => row.message.id === id("body"))!.message
        assert.equal(source.type, "assistant")
        if (source.type !== "assistant") return
        Object.assign(source, { content: [{ type: "text", text: "raw first" }, { type: "text", text: "raw second" }, ...source.content] })
        const first = await t.fake.domain.commit(SESSION, { base: (await t.fake.domain.view(SESSION, { presented: false })).revision,
            author: { kind: "preparation" }, records: [record("wh_z_old_tool", "old tool", "tool.output"),
                record("wh_z_old_text", "old first", "text"), record("wh_other_text", "independent second", "text", 1)] })
        assert.ok(first.ok, JSON.stringify(first)); if (!first.ok) return
        const stored = await t.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        const newer: CoreRecordView[] = stored.records.filter((entry) => entry.id.startsWith("wh_z_old")).map((entry) => {
            const name = entry.id.replace("wh_z_old", "wh_a_new")
            const original = entry.record!; assert.equal(original.kind, "replace")
            return { ...entry, id: name, createdSeq: first.revision + 1,
                masked: variant === "masked newer", ...(variant === "retired newer" ? { retired: { reason: "owner", rev: first.revision + 2 } as const } : {}),
                record: { ...original, id: name, value: original.kind === "replace" && original.field === "tool.output" ? "new tool" : "new first" } as CoreRecord }
        })
        // New contract readback, not a claim that the old fake's fork/revert can
        // produce two live siblings. Actual lifecycle qualification awaits the accepted pin.
        const entries = [...stored.records, ...newer], before = structuredClone(entries)
        const view: CoreView = { ...stored, revision: first.revision + 2, records: reverse ? [...entries].reverse() : entries,
            ...(variant === "outside population" ? { population: { ...stored.population!, boundary: 2 } } : {}) }
        const heads = selectWithholdingHeads(view.records)
        const liveNewer = variant !== "retired newer" && variant !== "masked newer"
        for (const entry of newer) assert.equal(heads.some((head) => head.id === entry.id), liveNewer,
            "the selector itself rejects inactive maxima, independently of caller population filtering")
        assert.equal(heads.length, 3)
        let writes = 0
        const core: RecordCore = { ...t.fake.domain, view: async () => view,
            commit: async () => { writes++; throw new Error("a reader must not clean up stored siblings") } }
        const read = await readPolicyView(core, SESSION, t.slot, t.config, logger)
        const actual = body(read.messages), application = rendered(read, t.slot, t.config)
        if (variant === "outside population") {
            assert.equal(actual.output, undefined)
            // Unlinked recoverable records have target lifetime, not a unit's
            // population gate (Core applies, lines 48–56). The target itself is absent.
            assert.ok(read.basis.policyGraph.withholding.some((entry) => entry.id === "wh_z_old_tool"))
            assert.equal(body(application.before).output, undefined)
            assert.equal(body(application.after).output, undefined)
        } else {
            const wins = variant === "revision"
            assert.deepEqual(actual.text, [wins ? "new first" : "old first", "independent second"])
            assert.ok(actual.output?.type === "tool" && actual.output.state.status === "completed")
            assert.equal(actual.output.state.output, wins ? "new tool" : "old tool")
            assert.equal(read.basis.history.withholding.some((entry) => entry.id === "wh_z_old_tool"), true)
            assert.equal(read.basis.history.withholding.some((entry) => entry.id === "wh_z_old_text"), true)
            for (const messages of [application.before, application.after]) assert.deepEqual(body(messages), actual)
            if (variant === "revision") {
                const earlier = await applicationBasisAt(read.basis, first.revision, t.slot.ownerState.blockLabelHighWater)
                assert.deepEqual(body(rendered({ ...read, basis: earlier }, t.slot, t.config).before).text,
                    ["old first", "independent second"], "a later head cannot enter an earlier revision's valuation")
            }
        }
        assert.deepEqual(entries, before, "history, masks, values and retirement facts are not rewritten")
        assert.equal(writes, 0)
    }
})

test("A7 head selection does not collapse ordinary/AP records or conflate ordinal zero with row text", () => {
    const entry = (name: string, value: CoreRecord): CoreRecordView => ({ id: name, kind: value.kind,
        targets: [id("body")], createdSeq: 1, supersedes: [], masked: false, meta: value.meta, record: value })
    const ordinary = ["a", "b"].map((name) => entry(`ordinary_${name}`, { id: `ordinary_${name}`, kind: "replace", field: "text",
        target: { messageID: id("body"), ordinal: 0 }, value: name, meta: { v: 2, kind: "tool" } }))
    const ap: CoreRecordView[] = ["a", "b"].map((name) => entry(`ap_${name}`, { id: `ap_${name}`, kind: "replace", field: "tool.input",
        target: { messageID: id("body"), callID: "call_body" }, value: { name }, meta: { v: 2, kind: "applied-call" } }))
    const ordinal = entry("ordinal_zero", record("ordinal_zero", "zero", "text", 0))
    const rowText = entry("row_text", { id: "row_text", kind: "replace", field: "text", target: { messageID: id("body") },
        value: "row", recoverable: true, meta })
    const unrelated = ["a", "b"].map((name) => entry(`other_${name}`, { id: `other_${name}`, kind: "replace", field: "text",
        target: { messageID: id("body"), ordinal: 0 }, value: name, recoverable: true, meta: { kind: "other-recovery" } }))
    const values = [...ordinary, ...ap, ordinal, rowText, ...unrelated], before = structuredClone(values)
    assert.deepEqual(selectWithholdingHeads(values), values,
        "selector-level contract negative; no claim that these ordinary/AP pairs are a valid committed ICM graph")
    assert.deepEqual(values, before)
})

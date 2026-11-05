import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts, tokens } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow, PreparedInput } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"

// Contract witnesses only. drive.retire simulates Core detecting content change;
// this file does not invent a charging policy or claim native-host execution.
const id = (name: string) => `msg_${name}` as StoredRow["message"]["id"]
const row = (seq: number, name: string, text: string): StoredRow => ({
    seq, message: decodeRow({ id: id(name), type: "synthetic", text, time: { created: seq } }),
})
const assistant = (seq: number): StoredRow => ({
    seq, message: decodeRow({
        id: id(`reading${seq}`), type: "assistant", agent: "build",
        model: { providerID: "test", id: "model" },
        content: [{ type: "text", text: "answer" }],
        time: { created: seq, completed: seq + 1 },
        tokens: { ...tokens(100), output: 1 },
    }),
})
const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
async function setup() {
    const core = createFake([row(1, "source", "restored source"), row(20, "tail", "tail")], {
        sessionID: SESSION,
    })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    return core
}
async function prepareReading(core: Awaited<ReturnType<typeof setup>>, seq: number) {
    const revision = (await core.domain.view(SESSION, { presented: false })).revision
    core.drive.append(assistant(seq))
    await core.drive.prepared({
        sessionID: SESSION, assistantMessageID: id(`reading${seq}`),
        attempt: 0, revision, boundary: "latest", request,
    })
    return (await core.domain.readings(SESSION, {})).find((reading) => reading.seq === seq)!
}

test("T-RET scope witness: content retirement keeps a measured pre-retirement reading", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const applied = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" }, records: [
            { id: "summary", kind: "carrier", anchor: id("source"), text: "short summary" },
            { id: "omission", kind: "omit", intervals: [{ lo: 1, hi: 1 }], unit: "summary" },
        ], delta: { total: 50, pre: 50, post: 0 },
    })
    assert.ok(applied.ok, JSON.stringify(applied))
    const before = await prepareReading(core, 30)
    assert.equal(before.revision, applied.revision)
    assert.equal((await core.domain.bodies(SESSION, undefined, {
        presented: true, boundary: "latest",
    })).some((body) => body.id === id("source")), false)
    await core.drive.retire(["omission"])
    const view = await core.domain.view(SESSION, { presented: false })
    const after = (await core.domain.readings(SESSION, {})).find((reading) => reading.seq === 30)!
    assert.deepEqual(after, before)
    assert.ok(view.revision > before.revision!)
    assert.deepEqual(view.records.map((record) => record.retired?.reason), ["content-changed", "content-changed"])
    assert.equal(view.commits.at(-1)?.revision, applied.revision) // retirement is not an ICM commit
    assert.equal((await core.domain.bodies(SESSION, undefined, {
        presented: true, boundary: "latest",
    })).some((body) => body.id === id("source")), true)
    // This shape witnesses the surviving reading, not distinct U-1 closure:
    // the carrier anchor also lies inside the omit. Real-Core binding is not run.
})

test("T-RET carrier witness: an older carrier was masked at the reading, but appears after retirement", async () => {
    const core = await setup()
    const base = (await core.domain.view(SESSION, { presented: false })).revision
    const first = await core.domain.commit(SESSION, {
        base, author: { kind: "operator" },
        records: [{ id: "old", kind: "carrier", anchor: id("source"), text: "old summary" }],
    })
    assert.ok(first.ok)
    const second = await core.domain.commit(SESSION, {
        base: first.revision, author: { kind: "operator" },
        records: [{ id: "new", kind: "carrier", anchor: id("source"), text: "new summary" }],
        supersede: [{ by: "new", ids: ["old"] }],
    })
    assert.ok(second.ok, JSON.stringify(second))
    const reading = await prepareReading(core, 30)
    const before = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    assert.equal(before.some((body) => body.id === "ctx_old"), false)
    assert.equal(before.some((body) => body.id === "ctx_new"), true)
    await core.drive.retire(["new"])
    const after = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    assert.equal(after.some((body) => body.id === "ctx_old"), true)
    assert.equal(after.some((body) => body.id === "ctx_new"), false)
    const old = (await core.domain.view(SESSION, { presented: false })).records.find((record) => record.id === "old")!
    assert.ok(old.createdSeq <= reading.revision!)
    assert.equal(old.retired, undefined)
    assert.equal(old.masked, false)
})

// Author: Partner-GPT 2026-10-31T20:48-05:00
// Fake Core and the actual v1 range renderer; no mapper-produced oracle.
import assert from "node:assert/strict"
import { createFake } from "../.c0/packages/core/test/acf/context/fake.ts"
import { SESSION, facts, decodeRow, template } from "../.c0/packages/core/test/acf/context/suite.ts"
import { v1RangeRenderer } from "../tests/host-v2-m1f-v1.ts"
const filter = await v1RangeRenderer()
const model = { providerID: "test", id: "model" }
const row = (seq, name, type, extra = {}) => ({
    seq,
    message: decodeRow({
        id: `msg_${name}`,
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model, content: [] } : {}),
        ...extra,
    }),
})
const tool = (id) => ({
    type: "tool",
    id,
    name: "compress",
    state: { status: "completed", input: {}, content: [{ type: "text", text: "staged" }] },
    time: { created: 1, completed: 2 },
})
const rows = () => [
    row(0, "goal", "user", { text: "Goal" }),
    row(1, "checkpoint", "compaction", {
        status: "completed",
        reason: "manual",
        summary: "SUMMARY",
    }),
    row(2, "r", "assistant", { content: [{ type: "text", text: "R" }] }),
    row(3, "old", "assistant", { content: [tool("old")] }),
    row(4, "new", "assistant", { content: [tool("new")] }),
    row(5, "instruction", "user", { text: "Continue" }),
]
const id = (name) => `msg_${name}`
const nativeText = (id, text) => ({
    id: `prt_${id}`,
    sessionID: SESSION,
    messageID: id,
    type: "text",
    text,
})
const user = (id, parts) => ({
    info: {
        id,
        sessionID: SESSION,
        role: "user",
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        time: { created: 1 },
    },
    parts,
})
const assistant = (id, summary = false) => ({
    info: {
        id,
        sessionID: SESSION,
        role: "assistant",
        summary,
        parentID: "msg_uc",
        finish: "stop",
        time: { created: 2, completed: 3 },
    },
    parts: [nativeText(id, summary ? "SUMMARY" : "R")],
})
const blocks = (texts) => texts.filter((text) => text === "OLD_R_BLOCK" || text === "NEW_AS_BLOCK")
async function observe(withOld) {
    const core = createFake(rows(), { sessionID: SESSION, caller: "probe" })
    await core.domain.register({
        owner: "probe",
        api: 1,
        labels: template,
        owns: async () => true,
        hooks: {},
    })
    assert.equal(await core.drive.enroll(facts()), true)
    async function commit(author, records) {
        const view = await core.domain.view(SESSION, { presented: false })
        const result = await core.domain.commit(SESSION, {
            base: view.revision,
            author: { kind: "tool-call", messageID: id(author), callID: author },
            records,
        })
        assert.equal(result.ok, true, JSON.stringify(result))
    }
    if (withOld)
        await commit("old", [
            { id: "old_r", kind: "carrier", anchor: id("r"), text: "OLD_R_BLOCK" },
            { id: "old_omit", kind: "omit", unit: "old_r", intervals: [{ lo: 2, hi: 2 }] },
        ])
    await commit("new", [
        { id: "new_as", kind: "carrier", anchor: id("r"), text: "NEW_AS_BLOCK" },
        {
            id: "new_hide",
            kind: "replace",
            unit: "new_as",
            field: "text",
            target: { messageID: id("checkpoint") },
            value: "",
        },
    ])
    const coreShown = await core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    const native = [
        user("msg_uc", [
            {
                id: "prt_uc",
                sessionID: SESSION,
                messageID: "msg_uc",
                type: "compaction",
                auto: false,
            },
        ]),
        assistant("msg_as", true),
        assistant("msg_r"),
    ]
    const activeBlocks = new Map([
        [2, { blockId: 2, anchorMessageId: "msg_as", summary: "NEW_AS_BLOCK" }],
    ])
    if (withOld)
        activeBlocks.set(1, { blockId: 1, anchorMessageId: "msg_r", summary: "OLD_R_BLOCK" })
    filter({}, { info() {}, warn() {} }, native, {
        activeBlocks,
        omittedMessageIds: new Set(["msg_as", ...(withOld ? ["msg_r"] : [])]),
    })
    const v1Order = blocks(
        native.flatMap((message) =>
            message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])),
        ),
    )
    const coreOrder = blocks(
        coreShown.flatMap((message) => (message.type === "synthetic" ? [message.text] : [])),
    )
    return {
        v1Order,
        coreOrder,
        equal: JSON.stringify(v1Order) === JSON.stringify(coreOrder),
        coreRows: coreShown.map((message) => message.id),
    }
}
const positive = await observe(false)
const collision = await observe(true)
assert.equal(positive.equal, true, "one As-start carrier agrees")
assert.deepEqual(collision.v1Order, ["NEW_AS_BLOCK", "OLD_R_BLOCK"])
assert.deepEqual(collision.coreOrder, ["OLD_R_BLOCK", "NEW_AS_BLOCK"])
assert.equal(collision.equal, false, "a pre-existing next-row carrier discriminates the order")
console.log(
    JSON.stringify(
        {
            scope: "Actual pinned v1 private range renderer and real helpers versus accepted C0 fake, without mapRows or a converter; no queue/kernel or model call",
            positive,
            collision,
        },
        null,
        2,
    ),
)

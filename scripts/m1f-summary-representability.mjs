// Author: Partner-GPT 2026-10-31T19:39-05:00
// Edited by: Partner-GPT 2026-10-31T21:13-05:00 — R68 settles the one-address interpretation; retain the count characterization at v0.26.
// Real v1 tagging versus Core's row-level ordinals; no converter or build acceptance certificate.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { ordinals, plan } from "../.c0/packages/core/src/acf/context/labels.ts"
import { fixtureRows } from "../.c0/packages/core/test/acf/context/suite.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const oracle = process.argv[2]
if (!oracle) throw new Error("Supply the read-only canonical v1 repository path")
const v1Pin = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
// Read-only comparison of tracked source/package content. Installed dependencies,
// tsx configuration and ignored/generated files are not certified by this check.
execFileSync(
    "git",
    ["diff", "--exit-code", v1Pin, "--", "lib", "package.json", "package-lock.json"],
    {
        cwd: oracle,
        encoding: "utf8",
        stdio: "pipe",
    },
)
const v1 = await import(pathToFileURL(join(oracle, "lib/message-ids.ts")).href)
const predicates = await import(pathToFileURL(join(oracle, "lib/messages/utils.ts")).href)
const c0 = JSON.parse(readFileSync(join(root, "c0-pin.json"), "utf8"))
assert.equal(c0.commit, "db902cbb716001a9fe8cc6ba1e9cf4c6c5d1b025")
const logger = { debug() {}, warn() {}, info() {}, error() {} }
const template = {
    emit: true,
    separator: "\n",
    open: "<icm-id>",
    prefix: "msg",
    blockPrefix: "b",
    minDigits: 4,
    close: "</icm-id>",
}
// Emit parsed refs, not raw tags: the running ICM legitimately strips echoed tags from tool output.
const labels = (text) =>
    [...text.matchAll(/<icm-id>(msg\d{4,})<\/icm-id>/g)].map((match) => match[1])
assert.deepEqual(labels(template.separator + template.open + "msg0000" + template.close), [
    "msg0000",
])
assert.deepEqual(labels(template.separator + template.open + "msg000" + template.close), [])
const sessionID = "ses_m1f_representability"
const base = (id) => ({
    id,
    sessionID,
    time: { created: 1 },
    agent: "build",
    model: { providerID: "p", modelID: "m" },
})
const text = (id, value) => ({
    id: `${id}_text`,
    sessionID,
    messageID: id,
    type: "text",
    text: value,
})
const user = (id, value) => ({ info: { ...base(id), role: "user" }, parts: [text(id, value)] })
const assistant = (id, summary = false) => ({
    info: {
        id,
        sessionID,
        role: "assistant",
        parentID: summary ? "uc" : "ordinary_user",
        summary,
        finish: "stop",
        mode: summary ? "compaction" : "build",
        agent: summary ? "compaction" : "build",
        modelID: "m",
        providerID: "p",
        path: { cwd: "", root: "" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 2, completed: 3 },
    },
    parts: [text(id, summary ? "NATIVE SUMMARY" : "ordinary")],
})
const marker = {
    info: { ...base("uc"), role: "user" },
    parts: [{ id: "uc_compaction", sessionID, messageID: "uc", type: "compaction", auto: false }],
}
function v1Observation(source) {
    const messages = structuredClone(source)
    const state = { messageRefs: { byRawId: new Map(), byRef: new Map(), nextRef: 0 } }
    v1.assignMessageRefs(state, messages)
    v1.insertMessageIdContext(
        state,
        { tools: { compress: { permission: "allow" } } },
        logger,
        messages,
    )
    return {
        refs: [...state.messageRefs.byRawId],
        messages: messages.map((message) => ({
            id: message.info.id,
            role: message.info.role,
            summary: message.info.summary ?? false,
            partTypes: message.parts.map((part) => part.type),
            labels: message.parts.flatMap((part) =>
                part.type === "text" ? labels(part.text) : [],
            ),
        })),
    }
}
function coreObservation(rows) {
    const resolved = ordinals(rows)
    return {
        ordinals: [...resolved],
        plan: plan(rows, resolved, template).map(({ messageID, kind, text }) => ({
            messageID,
            kind,
            labels: labels(text),
        })),
    }
}
// Use the real C0 decoded vocabulary, not a mapper-produced expected side.
const fixtures = fixtureRows()
const coreUser = fixtures.find((row) => row.message.type === "user")
const coreAssistant = fixtures.find(
    (row) =>
        row.message.type === "assistant" &&
        row.message.content.every((item) => item.type !== "tool"),
)
const checkpoint = fixtures.find(
    (row) =>
        row.message.type === "compaction" &&
        row.message.status === "completed" &&
        row.message.native?.messages === undefined,
)
assert.ok(coreUser && coreAssistant && checkpoint)
const ordinary = {
    v1: v1Observation([user("ordinary_user", "hello"), assistant("ordinary_assistant")]),
    core: coreObservation([
        { seq: 1, message: structuredClone(coreUser.message) },
        { seq: 2, message: structuredClone(coreAssistant.message) },
    ]),
}
assert.equal(ordinary.v1.refs.length, ordinary.core.plan.length)
assert.deepEqual(
    ordinary.v1.messages.map((message) => message.labels),
    [["msg0000"], ["msg0001"]],
)
assert.deepEqual(
    ordinary.core.plan.map((entry) => entry.labels),
    [["msg0000"], ["msg0001"]],
)
const summaryCompactionPair = {
    v1: v1Observation([marker, assistant("as", true), user("next", "next")]),
    core: coreObservation([
        { seq: 1, message: structuredClone(checkpoint.message) },
        { seq: 2, message: structuredClone(coreUser.message) },
    ]),
}
assert.deepEqual(summaryCompactionPair.v1.refs, [
    ["uc", "msg0000"],
    ["as", "msg0001"],
    ["next", "msg0002"],
])
assert.deepEqual(
    summaryCompactionPair.v1.messages.map((message) => message.labels),
    [["msg0000"], ["msg0001"], ["msg0002"]],
)
assert.deepEqual(
    summaryCompactionPair.core.ordinals.map(([, ordinal]) => ordinal),
    [0, 1],
)
assert.deepEqual(
    summaryCompactionPair.core.plan.map((entry) => entry.labels),
    [["msg0000"], ["msg0001"]],
)
const holds = {
    marker: predicates.isProtectedUserMessage(marker),
    summary: predicates.isProtectedUserMessage(assistant("as", true)),
}
assert.equal(holds.marker, true)
assert.equal(holds.summary, false)
const sameLabelCardinality = (observation) =>
    observation.v1.messages.flatMap((message) => message.labels).length ===
    observation.core.plan.flatMap((entry) => entry.labels).length
assert.equal(sameLabelCardinality(ordinary), true)
assert.equal(sameLabelCardinality(summaryCompactionPair), false)
console.log(
    JSON.stringify(
        {
            verdict:
                "CHARACTERIZATION — R68 assigns the one checkpoint address to As; the v1 pair's two refs are a settled host-representation difference",
            scope: "Real v1 allocation/tag/hold functions versus C0 ordinal/label functions; no mapRows, conversion or application-model call",
            v1Pin,
            c0Pin: c0.commit,
            calibration: {
                ordinaryLabelCardinalityEqual: sameLabelCardinality(ordinary),
                summaryCompactionLabelCardinalityEqual: sameLabelCardinality(summaryCompactionPair),
            },
            ordinary,
            summaryCompactionPair,
            holds,
        },
        null,
        2,
    ),
)

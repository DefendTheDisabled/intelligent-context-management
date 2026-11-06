import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { captureSweepAfterPartBoundary, prepareSweepCandidateAtBoundary } from "../lib/state/output-authority-sweep-candidate.js"
import { buildRawMessageIndex, commitSurvives } from "../lib/messages/active-representation.js"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import type { WithParts } from "../lib/state/types.js"

function raw(): WithParts[] {
    return [
        { info: { id: "user", role: "user" }, parts: [{ id: "prompt", type: "text", text: "instruction" }] },
        { info: { id: "result", role: "assistant" }, parts: [{ id: "tool", type: "tool", callID: "read", tool: "read", state: { status: "completed", input: {}, output: "body" } }, { id: "tail", type: "text", text: "done" }] },
    ] as unknown as WithParts[]
}
it("captures actual tail and constructs graded sweep effects without mutating raw or message-origin evidence", () => {
    const messages = raw(), before = structuredClone(messages), origin = { source: "sweep", originMessageId: "user" }
    const candidate = prepareSweepCandidateAtBoundary(() => messages, ["read"])
    assert.equal(candidate.status, "prepared")
    if (candidate.status !== "prepared") throw Error("not prepared")
    assert.equal(candidate.installable, false)
    const revision = candidate.revisions.get("read")!
    assert.deepEqual(revision.commit, { kind: "after-part", messageId: "result", partId: "tail" })
    assert.equal(revision.source, "sweep")
    assert.equal(revision.authoredKey, undefined, "no fabricated exact invocation")
    assert.equal(commitSurvives(revision.commit, buildRawMessageIndex(messages), computeOrderedPartIdsFingerprint), true)
    validateOutputAuthorityCandidateGraph({ records: [], outputs: { outputRepresentationAuthority: "journal", unresolvedLegacyOutputBaselines: [], revisions: { read: { revisions: [revision], renderFrom: 0 } } }, legacyCompressedMessageIds: [], nextCompressBlockId: 1 }, buildRawMessageIndex(messages))
    assert.deepEqual(messages, before)
    assert.equal(origin.originMessageId, "user")
    messages[1].parts.pop()
    assert.equal(commitSurvives(revision.commit, buildRawMessageIndex(messages), computeOrderedPartIdsFingerprint), false)
})
for (const failure of ["empty", "empty-tail", "missing-part", "missing-message", "duplicate-part", "duplicate-message"] as const) {
    it(`refuses ${failure} boundary, never falling back to an older part or message`, () => {
        const messages = raw()
        if (failure === "empty") messages.length = 0
        if (failure === "empty-tail") messages.push({ info: { id: "empty" }, parts: [] } as unknown as WithParts)
        if (failure === "missing-part") messages[1].parts[1].id = ""
        if (failure === "missing-message") messages[1].info.id = ""
        if (failure === "duplicate-part") messages[1].parts[0].id = "tail"
        if (failure === "duplicate-message") messages[0].info.id = "result"
        const before = structuredClone(messages)
        const result = prepareSweepCandidateAtBoundary(() => messages, ["read"])
        assert.equal(result.status, "refused")
        assert.equal("revisions" in result, false)
        assert.deepEqual(messages, before)
    })
}
it("rechecks fresh raw immediately before candidate construction; a raced tail refuses", () => {
    const messages = raw(), captured = captureSweepAfterPartBoundary(messages)
    if (captured.status !== "captured") throw Error("no capture")
    let reads = 0
    messages[1].parts.push({ id: "later", type: "text", text: "later" } as any)
    assert.deepEqual(prepareSweepCandidateAtBoundary(() => { reads++; return messages }, ["read"], captured.boundary), {
        status: "refused", reason: "sweep-boundary-changed", installable: false,
    })
    assert.equal(reads, 1)
    assert.equal(prepareSweepCandidateAtBoundary(() => messages, ["read"]).status, "prepared", "fresh capture is a new candidate, not an old grant")
})
it("missing/raced target and failed raw read return specific refusal, no partial effect map", () => {
    const messages = raw()
    assert.equal(prepareSweepCandidateAtBoundary(() => messages, ["ghost"]).status, "refused")
    assert.deepEqual(prepareSweepCandidateAtBoundary(() => { throw Error("unavailable") }, ["read"]), { status: "refused", reason: "sweep-raw-read-failed", installable: false })
})
it("live sweep uses fresh-bound canonical revisions and persists before install", () => {
    const source = readFileSync(new URL("../lib/commands/sweep.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    const flatWrite = /state\.manage\.toolIds\.add\(id\)/
    assert.match("state.manage.toolIds.add(id)", flatWrite)
    assert.doesNotMatch("state.outputAuthority.outputs.revisions[id]", flatWrite)
    assert.doesNotMatch(source, flatWrite)
    // The necessity slice split the v1 command into shared pieces (the native /icm sweep reuses
    // selection and crediting), so the authority order is checked per function body: the v1
    // command fetches, credits, persists and only then installs; crediting prepares the
    // fresh-bound candidate, writes its revisions and validates the graph, in that order.
    const body = (start: string, end: string) => {
        const from = source.indexOf(start), to = source.indexOf(end, from + 1)
        assert.ok(from >= 0 && to > from, `cannot isolate ${start}`)
        return source.slice(from, to)
    }
    const ordered = (text: string, steps: string[]) => {
        let previous = -1
        for (const step of steps) {
            const index = text.indexOf(step)
            assert.ok(index > previous, `missing or reordered sweep authority step: ${step}`)
            previous = index
        }
    }
    ordered(body("export async function handleSweepCommand(", "\nexport "), ["await client.session.messages(",
        "creditSweepCandidate(", "await saveSessionState(", "Object.assign(ctx.state, state)"])
    ordered(body("export function creditSweepCandidate(", "\n}\n"), ["prepareSweepCandidateAtBoundary(",
        "state.outputAuthority.outputs.revisions[id]", "validateOutputAuthorityCandidateGraph("])
    // The native sweep persists through Core before it installs anything (CP-ctx-074 C-33).
    const native = readFileSync(new URL("../lib/host/v2/sweep.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    assert.doesNotMatch(native, flatWrite)
    ordered(native, ["creditSweepCandidate(", "persist: async", "bridge.commitPolicyGraph(", "install: (candidate)",
        "accepted?.beforeInstall?.()"])
})

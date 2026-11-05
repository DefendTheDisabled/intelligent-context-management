import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { applyRequestPresentation, type RequestTailPlan } from "../lib/messages/request-presentation.js"

// CP-R2 / R47 / C13 retirement map: this applier owns ALLOW tails only.
// Retired 17 v1 host-contract cases: 8 tag-placement, 4 historical-part/tool-output
// writer cases, and 5 async-region writer cases. Core owns those writes now.
// Replacement witnesses: host-v2-a1-export (independent pinned-v1 label equality),
// host-v2-label-accounting (real Core label enrollment/replay), and host-v2-floor
// (actual label exactly once; shell/subagent replacement preserves full envelopes;
// fallback commit/refusal). Those are component witnesses, not native acceptance.
// The two tail-applier contracts below remain; no kernel policy assertion was retired.

const SESSION = "ses_presentation"
const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const userMessage = (id: string): any => ({
    info: { id, sessionID: SESSION, role: "user", time: { created: 100 } },
    parts: [{ id: `prt_${id}`, sessionID: SESSION, messageID: id, type: "text", text: "go" }],
})
const synthetic = (id: string, text: string): any => ({
    info: { id, sessionID: SESSION, role: "user", time: { created: 300 } },
    parts: [{ id: `prt_${id}`, sessionID: SESSION, messageID: id, type: "text", text, synthetic: true }],
})

describe("CP-038 / C13 — applyRequestPresentation ALLOW tail", () => {
    it("appends messages in plan order and returns the same array object", () => {
        const messages: any[] = [userMessage("u1")]
        const original = messages[0], bytes = structuredClone(original)
        const plan: RequestTailPlan = {
            operations: [
                { kind: "append-message", message: synthetic("m-u1", "U1"), reason: "phase" },
                { kind: "append-message", message: synthetic("m-u2", "U2"), reason: "status" },
            ],
        }
        const returned = applyRequestPresentation(messages, plan, noopLogger)
        assert.equal(returned, messages, "in-place: AM-7 forbids a full-context clone")
        assert.deepEqual(
            messages.map((m: any) => m.info.id),
            ["u1", "m-u1", "m-u2"],
            "U1 innermost, U2 after it — the §3.4 ordering invariant rides the operation order",
        )
        assert.equal(messages[0], original)
        assert.deepEqual(original, bytes, "tail presentation does not rewrite historical bytes")
        assert.equal(messages[1], plan.operations[0].message)
        assert.equal(messages[2], plan.operations[1].message)
    })

    it("touches nothing and says nothing on an empty plan", () => {
        const messages: any[] = [userMessage("u1")]
        const before = JSON.parse(JSON.stringify(messages))
        const warns: unknown[] = []
        const logger: any = { ...noopLogger, warn: (...args: unknown[]) => warns.push(args) }
        applyRequestPresentation(messages, { operations: [] }, logger)
        assert.deepEqual(messages, before)
        assert.deepEqual(warns, [])
    })
})

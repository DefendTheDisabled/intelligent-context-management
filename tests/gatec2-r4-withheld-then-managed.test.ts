/** Gate C2 R4 — real accepted withholding → compound-preserve induced prune.
 * RETIRE_H: applyManagement→the deleted v1 overflow writer and its whole-step
 * 432/417 totals. RETAIN_M: actual bytes have one owner THIS request, and the
 * certified sibling saving prices the presented notice rather than hidden raw.
 * C0 + current assembly/bridge/floor, not a Native runner or replacement host.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { recordsToolBridge, type RecordApplicationValued } from "../lib/host/v2/records/tool-bridge.js"
import { readPolicyView } from "../lib/host/v2/policy-view.js"
import { labelSuffix } from "../lib/host/v2/canonical-counting.js"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/apply-management.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import type { ManageToolContext } from "../lib/tools/types.js"
import type { StagedCompressOperation } from "../lib/state/types.js"

const PARENT = "msg_c2_parent", KEEP = "callKeepAA", BODY = "callBodyBB"
const RAW = "RAW LARGE WITHHELD BODY ".repeat(4000)
const KEEP_RAW = "RAW keepAA ".repeat(400)
const INPUT = { path: "large-fixture.txt", offset: 17 }

async function scenario(withheld: boolean) {
    const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.accumulationInterval.optimize = 10000000
            config.contextAwareness.thresholds.managementPhase = 0
            config.tools.compress.protectedTools = []
            config.tools.settings.protectedTools = []
        } })
    try {
        await h.prepare("msg_c2_warm")
        h.append({ id: PARENT, type: "assistant", agent: "build", model: { providerID: "openai", id: "gpt-6.1-sol" },
            finish: "tool-calls", time: { created: 1000, completed: 1001 }, content: [
                tool(KEEP, KEEP_RAW, "read", { path: "keep.txt" }), tool(BODY, RAW, "read", INPUT),
            ] })
        h.window(16000)
        const first = await h.prepare("msg_c2_floor", 0, { finish: false })
        assert.equal(first.projection.overTrigger, true, "both input scenes really reach the floor")
        if (withheld) {
            const outcome = await h.floor(first)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
            await h.prepare("msg_c2_floor", 0, { finish: false })
            const view = await h.core.domain.view(h.sid, { presented: false, bodies: true })
            const frame = h.services.accounting.getFrame(h.sid)!
            const diagnostic = { outcome, editable: [frame.canWithhold(`${PARENT}#0`), frame.canWithhold(`${PARENT}#1`)],
                records: view.records.map((entry) => ({ id: entry.id, targets: entry.targets, meta: entry.meta })),
                addresses: [...frame.view.addresses].map(([id, address]) => ({ id, row: address.row,
                    callID: address.callID, item: address.item, addressable: address.addressable })), logs: h.logs.slice(-8) }
            for (const callID of [BODY, KEEP]) assert.ok(view.records.some((record) =>
                record.record?.kind === "replace" && record.record.field === "tool.output" &&
                record.record.target.callID === callID && (record.meta as any)?.kind === "withholding"),
            `the actual floor must have withheld ${callID}; no seeded registry is allowed: ${JSON.stringify(diagnostic)}`)
        }
        // Phase is an explicit tool-invocation precondition, not a claimed init-command test.
        h.window(1000000)
        h.state().contextAwareness.managementPhaseActive = true
        h.state().phaseReason = "capacity-threshold"
        await h.prepare("msg_c2_stage")
        const before = await readPolicyView(h.context, h.sid, h.entry(), h.config, h.toolContext.logger)
        const beforeParent = before.messages.find((message) => message.info.id === PARENT)!
        const beforeBody = beforeParent.parts.find((part) => part.type === "tool" && part.callID === BODY) as any
        const keepBefore = beforeParent.parts.find((part) => part.type === "tool" && part.callID === KEEP) as any
        assert.equal(beforeBody.state.output.includes("RAW LARGE"), !withheld)
        assert.equal(keepBefore.state.output.includes("RAW keepAA"), !withheld)
        assert.deepEqual(beforeBody.state.input, INPUT, "withholding changes the result, never its input")
        const ref = h.state().messageRefs.byRawId.get(PARENT)!
        assert.ok(ref)
        const args = { topic: "C2 retained parent", content: { startId: ref, endId: ref, summary: "The retained result supports these findings." },
            preserve: [`${ref}-${mintCallIdFragment(KEEP, [KEEP, BODY])}`] }
        h.append({ id: "msg_c2_stage", type: "assistant", agent: "build", model: { providerID: "openai", id: "gpt-6.1-sol" },
            finish: "tool-calls", time: { created: 1100, completed: 1101 }, content: [tool("call_c2_compress", "staged", "compress", args)] })
        await createCompressTool(h.toolContext).execute(args, h.invocation("msg_c2_stage", "call_c2_compress"))
        assert.equal(h.state().stagedOps.length, 1, "the real compress must stage")
        const op = h.state().stagedOps[0] as StagedCompressOperation
        assert.deepEqual(op.preserveCallIds, [KEEP])
        assert.ok(op.manageableToolIds.includes(BODY), "compound preserve induces a sibling effect")

        await h.prepare("msg_c2_execute")
        h.append({ id: "msg_c2_execute", type: "assistant", agent: "build", model: { providerID: "openai", id: "gpt-6.1-sol" },
            content: [{ type: "tool", id: "call_c2_execute", name: "execute-management",
                state: { status: "running", input: {}, metadata: {} }, time: { created: 1200 } }] })
        let original: RecordApplicationValued | undefined, expectedSibling: number | undefined, rawSibling: number | undefined
        let valueCalls = 0
        // Same actual kernel/selector/bridge as the service. Observe its original
        // answer before the write; do not replace effects, counts, state or callbacks.
        const bridge = recordsToolBridge(h.context, (sid) => {
            const entry = h.runtime.owner.sessions.get(sid as typeof h.sid)
            assert.ok(entry)
            return entry
        }, h.config, h.toolContext.logger, { select: h.services.select, revalue: h.services.accounting.revalue,
            applied: h.services.accounting.applied, valueApplication: async (...input) => {
                const counter = input[0].counter
                const afterTexts = [JSON.stringify(INPUT), REMOVED_TOOL_OUTPUT_REPLACEMENT]
                // Independent field-level oracle: known input plus actual Core-presented
                // body, not the closure valuer/pricer/delta being checked.
                expectedSibling = counter.countBatch([JSON.stringify(INPUT), beforeBody.state.output]) - counter.countBatch(afterTexts)
                rawSibling = counter.countBatch([JSON.stringify(INPUT), RAW]) - counter.countBatch(afterTexts)
                const result = await h.services.accounting.valueApplication(...input)
                original = structuredClone(result)
                valueCalls++
                return result
            } })
        const context: ManageToolContext = { ...h.toolContext, readPolicyView: bridge.readPolicyView, commitPolicyGraph: bridge.commitPolicyGraph }
        await createExecuteTool(context).execute({}, h.invocation("msg_c2_execute", "call_c2_execute"))
        assert.equal(h.state().stagedOps.length, 0, "Core proof/adoption, not reported transport, settles the queue")
        assert.equal(valueCalls, 1)
        assert.ok(original)
        assert.equal(original.effects.perIntentSiblingDelta.get(op.seq), expectedSibling,
            "the certified closure must value exactly the presented form")
        if (withheld) assert.notEqual(expectedSibling, rawSibling, "pricing hidden raw would fail this exact contrast")
        else assert.equal(expectedSibling, rawSibling)

        const rows = await h.core.domain.bodies(h.sid, [PARENT as any], { presented: true, boundary: "latest" })
        const shown = (rows[0] as any).content.find((part: any) => part.type === "tool" && part.id === BODY)
        const coreBody = shown.state.content.map((part: any) => part.text).join("\n\n")
        assert.equal(coreBody, REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(coreBody.includes("RAW LARGE"), false)
        const after = await readPolicyView(h.context, h.sid, h.entry(), h.config, h.toolContext.logger)
        const managed = after.messages.find((message) => message.info.id === PARENT)!.parts.find((part) => part.type === "tool" && part.callID === BODY) as any
        assert.equal(managed.state.output, coreBody, "policy readback and Core actual presentation agree THIS step")
        assert.equal(h.state().overflowWithheldCallIds.has(BODY), false)
        assert.equal((await h.core.domain.bodies(h.sid, [PARENT as any], { presented: false }))[0].type, "assistant")
        const raw = (await h.core.domain.bodies(h.sid, [PARENT as any], { presented: false }))[0] as any
        assert.equal(raw.content.find((part: any) => part.id === BODY).state.content[0].text, RAW)
        const next = await h.prepare("msg_c2_after", 0, { finish: false })
        const frame = h.services.accounting.getFrame(h.sid)!
        const priced = frame.view.messages.find((message) => message.info.id === PARENT)!.parts.find((part) => part.type === "tool" && part.callID === BODY) as any
        const sent = next.request.messages.flatMap((message) => message.content).find((part) => part.type === "tool-result" && part.id === BODY)
        assert.ok(sent?.type === "tool-result" && sent.result.type === "text")
        assert.ok(typeof sent.result.value === "string")
        const sentText = sent.result.value
        // Core owns the emitted label, separately from its result body. Validate
        // that exact known suffix rather than trimming, dropping arbitrary text,
        // or imposing raw-Core/whole-request byte identity (PR05/A4).
        const template = (await h.core.domain.view(h.sid, { presented: false })).template
        assert.ok(template?.emit)
        const suffix = labelSuffix(sentText, template)
        assert.equal(suffix, `${template.separator}${template.open}${ref}${template.close}`)
        assert.equal(sentText, coreBody + suffix)
        assert.equal(priced.state.output, sentText, "the final-request projector sees exactly the sent managed body, never restored raw")
        assert.ok(next.projection.figure > 0)
        return { coreBody, sibling: expectedSibling!, rawSibling: rawSibling!, keepBefore: keepBefore.state.output }
    } finally { await h.close() }
}

describe("C2 current Core composition — withholding then management owns bytes and price", () => {
    it("an actual withheld sibling and the never-withheld control reach the same stub with different, correctly priced closures", async () => {
        const withheld = await scenario(true), control = await scenario(false)
        assert.equal(withheld.coreBody, control.coreBody)
        assert.ok(control.sibling > withheld.sibling + 1000,
            "control removes the large raw body; the withheld arm removes only its actual notice")
        assert.ok(control.keepBefore.includes("RAW keepAA"))
        assert.equal(withheld.keepBefore.includes("RAW keepAA"), false,
            "the retained sibling is a real independent presented-form difference, not hidden raw")
    })
})

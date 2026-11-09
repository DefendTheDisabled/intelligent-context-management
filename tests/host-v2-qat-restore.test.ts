/**
 * Q-AT (CP-ocp-097 v0.73 §17.32) with applied-call placeholders on, the shipped default
 * (lib/config.ts): a stored receipt note must not break restore selection's row/body pairing,
 * warm or cold, with or without the stored-row index. Review ses_e42339509ffekDkqOof9gnbdeP F-1
 * reproduced `ICM raw read and view disagree` on every note arm before the fix; the no-note arms
 * are the controls. Expected outcomes are the controls' own: preparation succeeds and restores.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { harness, row } from "./host-v2-services-fixture"
import { compressed, rows } from "./host-v2-costfix-s2-scene"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { readPolicyView } from "../lib/host/v2/policy-view"

const receipt = (h: Awaited<ReturnType<typeof harness>>, name: string, mark: unknown = true) =>
    h.core.drive.append(row(h.core.drive.snapshot().clock + 1, name, "synthetic", {
        description: "ICM · Executed management queue: 1 op, ~1.2K recovered", text: `receipt ${name}`,
        metadata: { acf: { userOnly: mark } },
    }))

for (const cold of [false, true]) for (const index of [false, true]) for (const withNote of [true, false])
    test(`Q-AT restore selection with placeholders on: ${cold ? "cold restore" : "warm"}, index ${index ? "on" : "off"}, ${withNote ? "receipt stored" : "control, no receipt"}`, async () => {
        setHostToolBinding(V2_HOST_BINDING)
        const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, {
            rows: rows(), produceReadingAfterEnrollment: true, rowIndex: index,
        })
        try {
            const sid = await compressed(h)
            if (index && !cold) await h.primeIndex(sid)
            if (withNote) receipt(h, "qat_receipt")
            if (cold) {
                h.services.forget(sid as never)
                h.owner.sessions.clear()
            }
            h.clearCalls()
            await h.prepare()
            const slot = h.owner.sessions.get(sid as never)
            assert.ok(slot?.policy, "the session's policy is installed")
            assert.equal(slot.policy!.messageRefs.byRawId.has("msg_qat_receipt"), false, "a note takes no ref")
            if (index && !cold) assert.equal(h.calls.allBodies, 0, "the published index served the warm preparation")
            const policy = await readPolicyView(h.context as never, sid as never, slot as never, h.config, h.logger)
            assert.ok(!policy.messages.some((message) => message.info.id === "msg_qat_receipt"), "the receipt is not model input")
            if (withNote) assert.ok(h.core.drive.snapshot().rows.some((stored) => stored.message.id === "msg_qat_receipt"), "the receipt stays stored")
        } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
    })

test("Q-AT indexed policy read: an exact note leaves the model view and stays in the physical index; a string mark is ordinary input", async () => {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = false }, {
        rows: rows(), produceReadingAfterEnrollment: true, rowIndex: true,
    })
    try {
        const sid = await compressed(h)
        await h.primeIndex(sid)
        receipt(h, "qat_index_note")
        receipt(h, "qat_index_plain", "true")
        const slot = h.owner.sessions.get(sid as never)!
        const policy = await readPolicyView(h.context as never, sid as never, slot as never, h.config, h.logger,
            undefined, undefined, undefined, false, true, h.services.rowIndex)
        assert.ok(policy.indexed, "the read used the published index, not a full read")
        for (const result of [policy.basis.view.rows, policy.basis.mapped.messages, policy.rawMessages, policy.messages]) {
            const ids = result.map((entry: any) => entry.info?.id ?? entry.id)
            assert.ok(!ids.includes("msg_qat_index_note"), "the exact mark is a note")
            assert.ok(ids.includes("msg_qat_index_plain"), "a string mark is ordinary input")
        }
        assert.ok(!slot.policy!.messageRefs.byRawId.has("msg_qat_index_note"))
        assert.ok(slot.policy!.messageRefs.byRawId.has("msg_qat_index_plain"))
        assert.ok(h.services.rowIndex!.entries(sid)?.has("msg_qat_index_note"), "the physical index keeps the note (S14 catch-up)")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

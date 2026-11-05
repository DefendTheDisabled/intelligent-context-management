import assert from "node:assert/strict"
import { fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const WARNING = "[ICM] OpenCode auto-compaction detected; it needs to be disabled for ICM to function optimally. If left enabled, it will reduce agent context windows and degrade ICM performance."

/** Actual assembly -> activation-owned operator sink; native lifecycle, not the v1 prompt port.
 * Empty-memory restore measures the existing process-only warning scope, not a real restart. */
export async function witnessCompactionWarning() {
    const sent: string[] = []
    const h = await createA3Fixture({ capacityAuto: true, toast: async (body) => { sent.push(body.message) } })
    try {
        assert.equal(h.config.compactionAuto, false, "a legacy setup key is not observed Core capacity")
        await h.prepare("msg_warning_first")
        await h.prepare("msg_warning_second")
        const state = h.state()
        assert.deepEqual(sent.filter((message) => message.startsWith("[ICM] OpenCode auto-compaction detected;")), [WARNING])
        assert.equal(state.compactionMisconfigWarned, true)
        const template = fixtureRows().find((row) => row.message.id === "msg_compaction")!.message
        const checkpoint = h.append({ ...template, id: "msg_warning_compaction", time: { created: 2000 } })
        await h.core.drive.lifecycle({ type: "compaction", sessionID: h.sid, boundary: checkpoint.seq })
        await h.prepare("msg_warning_after_compaction")
        assert.equal(h.state(), state, "ordinary compaction retains this live policy instance")
        assert.equal(state.compactionMisconfigWarned, true)
        assert.deepEqual(sent.filter((message) => message.startsWith("[ICM] OpenCode auto-compaction detected;")), [WARNING],
            "completed compaction cannot repeat this human warning; unrelated operator channels are not this claim")
        h.runtime.owner.sessions.clear()
        await h.prepare("msg_warning_cold")
        assert.notEqual(h.state(), state, "empty-memory restoration has a fresh transient warning scope")
        assert.deepEqual(sent.filter((message) => message.startsWith("[ICM] OpenCode auto-compaction detected;")), [WARNING, WARNING])
    } finally { await h.close() }

    const off: string[] = []
    const quiet = await createA3Fixture({ capacityAuto: false,
        change(config) { config.compactionAuto = true }, toast: async (body) => { off.push(body.message) } })
    try {
        await quiet.prepare("msg_warning_off")
        assert.deepEqual(off.filter((message) => message.startsWith("[ICM] OpenCode auto-compaction detected;")), [],
            "explicit observed auto:false wins over an unrelated setup key")
        assert.equal(quiet.state().compactionMisconfigWarned, false)
    } finally { await quiet.close() }
}

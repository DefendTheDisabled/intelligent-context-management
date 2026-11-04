import assert from "node:assert/strict"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

/** Any operator message about OpenCode auto-compaction, not only the retired sentence, so a reworded warning fails too. */
const AUTO_COMPACTION = /auto-compaction/i

/** Part 2: native compaction is off in every accepted session, so Core's capacity.auto:true is not an ICM setup
 * error and ICM no longer warns about it, whatever the legacy setup key says. Actual assembly -> activation-owned
 * operator sink. The old trigger IS present (the production driver is handed the observed auto:true) and the effect
 * must be absent for a first and a later preparation and for empty-memory restoration. That the sink delivers
 * assembly warnings at all is established through the same `toast` option by host-v2-assembly.test.ts ("cold
 * preparation failed" reaches it); before the warning was removed, this witness failed on exactly that sentence. */
export async function witnessNoCompactionWarning() {
    const sent: string[] = []
    const h = await createA3Fixture({ capacityAuto: true, toast: async (body) => { sent.push(body.message) } })
    try {
        assert.equal(h.config.compactionAuto, false, "a legacy setup key is not observed Core capacity")
        const first = await h.prepare("msg_warning_first")
        assert.equal(first.f.capacity.auto, true, "the production driver is handed the observed auto:true that used to warn")
        await h.prepare("msg_warning_second")
        h.runtime.owner.sessions.clear()
        await h.prepare("msg_warning_cold") // empty-memory restoration has no warning scope to repeat or reset
        assert.deepEqual(sent.filter((message) => AUTO_COMPACTION.test(message)), [],
            "no preparation with observed auto:true produces an auto-compaction operator message")
    } finally { await h.close() }

    // The retired setup key is equally inert: neither configured nor observed auto-compaction warns.
    const off: string[] = []
    const quiet = await createA3Fixture({ capacityAuto: false,
        change(config) { config.compactionAuto = true }, toast: async (body) => { off.push(body.message) } })
    try {
        const prepared = await quiet.prepare("msg_warning_off")
        assert.equal(prepared.f.capacity.auto, false)
        assert.deepEqual(off.filter((message) => AUTO_COMPACTION.test(message)), [])
    } finally { await quiet.close() }
}

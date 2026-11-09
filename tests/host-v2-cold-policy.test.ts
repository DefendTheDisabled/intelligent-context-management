/** F-1 (A6 rehearsal): a cold applied-call restore selection is built before the owner resolves its per-process
 * enrolled policy, so it always lacked one and logged "Reconstructed missing enrolled context-awareness policy",
 * resolved without the serving model. It now resolves the owner's own policy, silently; a genuinely missing
 * policy on a live state still warns. */
import assert from "node:assert/strict"
import { it } from "node:test"
import { createA3Fixture, model } from "./host-v2-a3-phaseb-fixture"
import { refreshIcmV2CriticalOnOverflowFigure } from "../lib/host/v2/phases"

const RECONSTRUCTED = "Reconstructed missing enrolled context-awareness policy"
// The serving model's mode differs from the global one, so a model-less resolution is distinguishable.
const withModelMode = (config: any) => {
    config.tools.settings.appliedCallPlaceholders = true
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = { [model.id]: "compact" }
}

it("F-1: a cold restore selection uses the owner's enrolled policy and logs no reconstruction", async () => {
    const h = await createA3Fixture({ carrier: "refuse", change: withModelMode })
    try {
        await h.prepare("msg_one")
        await h.prepare("msg_two")
        assert.ok(h.selectionViews.length >= 1, "control: the cold restore selection actually ran")
        const currency = h.logs.filter((log) => log.message === "ICM restore selection reading currency")
        assert.ok(currency.length >= 1, "control: the read-model priced a reading")
        assert.equal(h.entry().policy!.enrolledContextAwareness!.configuredMode, "compact", "the owner's own policy")
        for (const log of currency) assert.equal(log.data.mode, "compact", "the read-model's policy is the owner's, not a model-less one")
        assert.deepEqual(h.logs.filter((log) => log.message === RECONSTRUCTED), [])
    } finally { await h.close() }
})

it("F-1 control: a live state that has genuinely lost its enrolled policy still warns and is repaired", async () => {
    const h = await createA3Fixture({ carrier: "refuse", change: withModelMode })
    try {
        await h.prepare("msg_one")
        const state = h.state(), before = h.logs.length
        delete (state as any).enrolledContextAwareness
        refreshIcmV2CriticalOnOverflowFigure(state, h.config, h.toolContext.logger, 1000, 1_000_000)
        const warned = h.logs.slice(before).filter((log) => log.message === RECONSTRUCTED)
        assert.equal(warned.length, 1)
        assert.equal(warned[0].level, "warn")
        assert.ok(state.enrolledContextAwareness, "the existing repair still runs")
    } finally { await h.close() }
})

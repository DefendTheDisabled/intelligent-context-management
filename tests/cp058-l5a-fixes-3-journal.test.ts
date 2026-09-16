import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, toolPart } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation.js"
import { updateContextUsage } from "../lib/hooks.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import type { OverflowTokenCounter } from "../lib/token-utils.js"

/**
 * CP-ctx-058 L5a fixes 3 — B9, the DISPLACED REPLACEMENT valuation.
 *
 * `displacedReplacementSize` reached `counter.count(...)` unguarded on both its arms — the
 * extract-distill representation text, and the prune stub constant. It is called from the
 * owner-death restoration branch as `restored - displacedReplacementSize(displaced, counter)`, and
 * that whole expression sits inside a `try` whose catch RETHROWS anything that is not a
 * `MalformedJournalError`. So a counter that fails on the displaced stub alone rejected the entire
 * request hook, with no degradation recorded and the transport floor never reached.
 *
 * This drives the REAL producer chain — distill → execute → compress-induced prune → execute →
 * genuine reading → a fresh management baseline → owner death by tail rewind — because the defect
 * only exists on the path where a dead newer revision reveals a surviving older one.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

const healthyCounter = resolveOverflowTokenCounter({
    modelId: "claude-opus-5",
    anthropicTokenFactor: 1,
})

/** Counts normally, except on the exact text named — the narrowest possible injected failure. */
function counterFailingOn(needle: string): OverflowTokenCounter {
    return {
        count(text: string): number {
            if (text.includes(needle)) throw new Error("injected count failure")
            return healthyCounter.count(text)
        },
        countBatch(texts: readonly string[]): number {
            if (texts.some((t) => t.includes(needle))) throw new Error("injected count failure")
            return healthyCounter.countBatch(texts as string[])
        },
        kind: healthyCounter.kind,
    }
}

async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

const reconcileWith = (f: any, counter: OverflowTokenCounter) =>
    computeJournalReconciliation({
        state: f.state,
        messages: f.raw,
        counter,
        cutoff: { messageId: "compress-author", partId: "p-compress-call" },
    })

async function genuineReading(f: any, id: string, created: number, input: number, parts: any[] = []) {
    const next: any = message(id, created, [...parts, { id: `${id}-finish`, type: "step-finish" }])
    Object.assign(next.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    f.raw.push(next)
    await f.own(id)
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
}

/** The owner-death scene: a dead newer prune revealing a surviving older distillation. */
async function displacedScene() {
    const f = await fixture()

    f.ready()
    await f.own("body-author")
    await createDistillTool(f.context).execute(
        { targets: [{ id: f.outputRef("bodyBB"), distillation: "LARGE PRIOR BODY ".repeat(2000) }] },
        f.callContext("body-author", "distill-call"),
    )
    await f.execute(true, true)
    const prior = observe(f, f.raw).output("bodyBB")!
    assert.match(prior, /LARGE PRIOR BODY/, "fixture: the distillation is live")

    await f.compress([f.outputRef("keepAA")], "P", "P")
    await f.execute(true)
    assert.doesNotMatch(
        observe(f, f.raw).output("bodyBB")!,
        /LARGE PRIOR BODY/,
        "fixture: bodyBB is now the induced stub",
    )

    await genuineReading(f, "measured-stub", 10, 8000, [toolPart("tailDD")])

    const later: any = message("later-management", 11, [
        toolPart("later-prune", "prune", ""),
        toolPart("later-execute", "execute-management", ""),
    ])
    Object.assign(later.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
    })
    f.raw.push(later)
    f.ready()
    await f.own("later-management")
    await createPruneTool(f.context).execute(
        { ids: [f.outputRef("tailDD")] },
        f.callContext("later-management", "later-prune"),
    )
    await createExecuteTool(f.context).execute({}, f.callContext("later-management", "later-execute"))

    // Tail rewind kills the compress executor, revealing the distillation under a DEAD prune.
    f.raw = f.raw.slice(0, f.raw.findIndex((m: any) => m.info.id === "execute-author"))
    const old: any = f.raw.find((m: any) => m.info.id === "compress-author")!
    old.info.tokens = { input: 39_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
    await f.own("compress-author")
    assert.equal(
        observe(f, f.raw).output("bodyBB"),
        prior,
        "fixture: the real representation restores the prior live body byte-for-byte",
    )
    return f
}

describe("CP-058 L5a fixes 3 B9 — displaced replacement valuation is guarded", () => {
    it("HEALTHY CONTROL — the restoration is charged normally when every count succeeds", async () => {
        const f = await displacedScene()
        const result = reconcileWith(f, healthyCounter)
        assert.ok(
            result.restoredOutputGrowth > 0,
            "fixture premise: this scene really does charge a restoration",
        )
    })

    it("a counter failing ONLY on the displaced prune stub does not reject the hook", async () => {
        // PROBE, as observed at `5b7b6f7`: this threw out of `computeJournalReconciliation`
        // entirely — `displacedReplacementSize` counted the stub constant unguarded, and the
        // surrounding catch deliberately rethrows non-`MalformedJournalError`.
        const f = await displacedScene()
        const counter = counterFailingOn(REMOVED_TOOL_OUTPUT_REPLACEMENT)
        // ⚠ CONFUSABLE NEGATIVE first: the injected failure must be REAL and NARROW.
        assert.throws(() => counter.count(REMOVED_TOOL_OUTPUT_REPLACEMENT), /injected count failure/)
        assert.ok(counter.count("LARGE PRIOR BODY") > 0, "ordinary text still counts")

        let result: any
        assert.doesNotThrow(() => {
            result = reconcileWith(f, counter)
        }, "a counter failure must degrade, never reject the request hook")
        assert.ok(result, "the reconciliation still produces a result")
    })
})

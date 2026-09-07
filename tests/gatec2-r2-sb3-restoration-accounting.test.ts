import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, toolPart } from "./cp054-production-fixture.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { updateContextUsage } from "../lib/hooks.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createExecuteTool } from "../lib/tools/execute.js"

/**
 * Gate C re-audit — R2 and S-B3, the two halves of owner-death OUTPUT restoration accounting.
 *
 * R2 (under-charge). B3 closed only the both-null case: every revision dead, body back to RAW.
 * The other normal outcome is a dead NEWER revision revealing a surviving OLDER one — an
 * extract-distill lands a large body, a later compress-induced prune stubs it, a reading is taken
 * against that stub, then the compress owner dies. RJ-2 selects the older distillation, and the
 * backward scan selects it too, because the prune's commit is unlocatable and `classifyRelation`
 * calls it `post-reading`. `from === to` non-null, and the equality skipped a target whose
 * rendered body had just grown from a stub back to 16,012 tokens of distillation while the
 * carried baseline was denominated against the stub. Under-projection against the hard model
 * input limit — the direction §9.4's prefer-overestimation stance cannot absorb.
 *
 * S-B3 (over-charge, the opposite direction, same branch). The restoration charge was summed
 * unconditionally, and unlike its self-clearing sibling it never retires: a dead commit is
 * unlocatable forever, so `classifyRelation` keeps calling it `post-reading` no matter how many
 * genuine readings arrive. Measured as a permanent 164-token surcharge against three successive
 * honestly measured readings, each of which had already counted the restored body. That is lost
 * usable context, not a safety margin.
 *
 * ONE REPAIR, because the two are the same term: separate owner-death restoration into
 * `restoredOutputGrowth`, charge the non-null predecessor case into it, and let the caller scope
 * it to a CARRIED estimate exactly as it already scopes `compressionUndoGrowth`. The split is not
 * cosmetic — `postReadingOutputGrowth` must stay unconditional (ordinary post-reading growth is
 * real on a measured reading too), so the restoration term cannot be gated while sharing its
 * field.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

/** A real overflow counter, as an Anthropic session resolves it. */
const counter = resolveOverflowTokenCounter({ modelId: "claude-opus-5", anthropicTokenFactor: 1 })

async function fixture() {
    const selected = createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (t) => LEGACY_BODY_COUNTER.count(t) + 1,
    )
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { info() {}, debug() {}, warn() {}, error() {} } as any,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
    })
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

const reconcile = (f: any, cutoff = "compress-author") =>
    computeJournalReconciliation({
        state: f.state,
        messages: f.raw,
        counter,
        cutoff: { messageId: cutoff, partId: "p-compress-call" },
    })

/** Append a genuinely tokenized assistant reading and run the real accounting transition. */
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

describe("Gate C2 R2/S-B3 — owner-death output restoration is charged once, and only when owed", () => {
    it("R2: charges a restored EARLIER live distillation against the carried stub-valued baseline", async () => {
        const f = await fixture()

        // (1) A large distillation, executed from `prior-execute`.
        f.ready()
        await f.own("body-author")
        await createDistillTool(f.context).execute(
            { targets: [{ id: f.outputRef("bodyBB"), distillation: "LARGE PRIOR BODY ".repeat(2000) }] },
            f.callContext("body-author", "distill-call"),
        )
        await f.execute(true, true)
        const prior = observe(f, f.raw).output("bodyBB")!
        assert.match(prior, /LARGE PRIOR BODY/, "fixture: the distillation is live")
        const priorCost = counter.count(prior)
        assert.ok(priorCost > 10_000, `fixture: the distilled body is large (${priorCost})`)

        // (2) A compress compound-preserving keepAA over P..P induces a prune of sibling bodyBB.
        await f.compress([f.outputRef("keepAA")], "P", "P")
        await f.execute(true)
        assert.doesNotMatch(
            observe(f, f.raw).output("bodyBB")!,
            /LARGE PRIOR BODY/,
            "fixture: bodyBB is now the induced stub",
        )

        // (3) A genuine reading of that STUB view is accepted...
        await genuineReading(f, "measured-stub", 10, 8000, [toolPart("tailDD")])
        assert.equal(f.state.contextAwareness.lastTokenCount, 8100)
        // Bound to a local: `assert.equal(x, null)` narrows its ARGUMENT, and asserting the
        // property path directly would narrow it to `never` for the rest of the test — the
        // re-arm assertion below reads the same path and must still see its real type.
        const releasedBaseline = f.state.contextAwareness.postManagementBaseline
        assert.equal(releasedBaseline, null, "the genuine reading released the prior baseline")

        // (4) ...then a separate real management arms a fresh baseline from that stub-valued view.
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
        assert.equal(
            f.state.contextAwareness.postManagementBaseline?.anchorMessageId,
            "later-management",
            "fixture: a fresh baseline is armed from the stub-valued view",
        )

        // (5) A contiguous tail rewind kills the compress executor, revealing the distillation.
        f.raw = f.raw.slice(0, f.raw.findIndex((m: any) => m.info.id === "execute-author"))
        const old: any = f.raw.find((m: any) => m.info.id === "compress-author")!
        old.info.tokens = { input: 39_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
        await f.own("compress-author")
        assert.equal(
            observe(f, f.raw).output("bodyBB"),
            prior,
            "fixture: the real representation restores the prior live body byte-for-byte",
        )

        const result = reconcile(f)
        updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
        assert.equal(
            f.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "fixture: the old reading HOLDs the stub-valued baseline — a carried count",
        )

        // The charge is the restored body less the stub it displaced, never zero and never more
        // than the body itself.
        assert.ok(
            result.restoredOutputGrowth > 10_000,
            `the carried stub-valued baseline must charge its larger predecessor ` +
                `(got ${result.restoredOutputGrowth}, body ${priorCost})`,
        )
        assert.ok(
            result.restoredOutputGrowth <= priorCost,
            `never more than the restored body itself (${result.restoredOutputGrowth} vs ${priorCost})`,
        )
        // Both currencies: the charge reaches whichever base `getProjectionBase` selects.
        const base = projectOverflow(f.state, f.config, f.raw, new Set())!.components.baseTokens
        assert.ok(
            base > (f.state.contextAwareness.lastTokenCount ?? 0),
            `the projection base carries the restoration charge (${base})`,
        )
    })

    it("S-B3: a qualifying genuine reading retires the surcharge instead of repeating it", async () => {
        const f = await fixture()
        await f.compress([f.outputRef("keepAA")], "P", "P")
        await f.execute(true)
        f.raw = f.raw.filter((m: any) => m.info.id !== "execute-author")
        assert.match(
            observe(f, f.raw).output("bodyBB")!,
            /RAW bodyBB/,
            "fixture: owner death restored the raw body",
        )
        // FIXTURE GUARD — the producer must actually emit a restoration charge, or the
        // retirement below is vacuous.
        assert.ok(reconcile(f).restoredOutputGrowth > 0, "fixture: a restoration charge exists")

        for (let i = 0; i < 3; i++) {
            await genuineReading(f, `fresh-${i}`, 100 + i, 15_000)
            assert.equal(
                f.state.contextAwareness.postManagementBaseline,
                null,
                "a qualifying reading RELEASES the baseline",
            )
            assert.equal(f.state.contextAwareness.lastTokenCountProvenance, "measured")
            assert.equal(f.state.contextAwareness.lastTokenCount, 15_100)
            assert.equal(
                f.state.overflowBoundEffects.growthCharge,
                0,
                `reading ${i}: a genuine reading already includes the restored body; no surcharge`,
            )
            assert.equal(
                projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())!.components.baseTokens,
                15_100,
                `reading ${i}: the projection base is the measured count, unsurcharged`,
            )
        }
    })

    it("CONTROL surviving owner: nothing restored, nothing charged", async () => {
        const f = await fixture()
        await f.compress([f.outputRef("keepAA")], "P", "P")
        await f.execute(true)
        // No cleanup — the exact owner lives, so the stub stands.
        assert.doesNotMatch(observe(f, f.raw).output("bodyBB")!, /RAW bodyBB/, "control: still stubbed")
        assert.equal(reconcile(f).restoredOutputGrowth, 0, "a surviving owner restores nothing")
    })

    it("CONTROL never-managed: an untouched session is charged nothing", async () => {
        const f = await fixture()
        f.ready()
        assert.equal(reconcile(f).restoredOutputGrowth, 0, "no management means no restoration")
    })

    it("CONTROL ordinary post-reading growth is NOT gated by the restoration scoping", async () => {
        // The split's whole justification: `postReadingOutputGrowth` must keep being charged on a
        // MEASURED reading, because ordinary post-reading growth is real regardless of provenance.
        // Gating it alongside restoration would silently under-project.
        const f = await fixture()
        f.ready()
        await f.own("body-author")
        await createDistillTool(f.context).execute(
            { targets: [{ id: f.outputRef("bodyBB"), distillation: "GROWN BODY ".repeat(3000) }] },
            f.callContext("body-author", "distill-call"),
        )
        await f.execute(true)
        const result = reconcile(f, "opening")
        assert.ok(
            result.postReadingOutputGrowth > 0,
            `ordinary growth is still charged (${result.postReadingOutputGrowth})`,
        )
        assert.equal(result.restoredOutputGrowth, 0, "and it is not the restoration term")
    })
})

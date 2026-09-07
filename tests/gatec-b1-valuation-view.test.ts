import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { setContextCount } from "../lib/state/context-count.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture, observe } from "./cp054-production-fixture.js"

/**
 * Gate C / B1 — a compress estimate must not resurrect a raw body whose managing revision is
 * still alive in the full transcript.
 *
 * The estimator clones only the messages the compress removes. Commit survival was derived from
 * that subset, so an exact distill/prune whose executor message lies OUTSIDE the removal set
 * looked dead and the output was valued at its host-raw body in both M and L. The discriminator
 * therefore compares the staged pair against the same removed population valued through the FULL
 * certified current presentation, with two controls that must stay raw for the right reasons.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const REMOVED = new Set(["R1", "P", "R2"])
const BIG_BODY = "raw bodyBB payload that a live prior revision has already replaced ".repeat(400)

const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

async function counters() {
    // One extra primitive token per batch keeps ordinary M and legacy L discriminating while the
    // registered production descriptor and its selection path stay untouched.
    const selected = createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
    return createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
    })
}

type Mode = "prior-revision" | "never-managed" | "dead-executor"

/** The population this compress removes, valued through the full certified current presentation. */
function presentedPair(f: ReturnType<typeof productionFixture>) {
    const model = observe(f, f.raw).model
    const omitted = deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds
    return {
        ordinary: sumRemovedMessages(f.state, REMOVED, model, omitted, activeOrdinaryCounter(f.state)),
        legacy: sumRemovedMessages(f.state, REMOVED, model, omitted, f.state.ordinaryCounters.legacy),
    }
}

async function scenario(registry: Awaited<ReturnType<typeof counters>>, mode: Mode) {
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    const parent = f.raw.find((message) => message.info.id === "P")!
    const part = parent.parts.find((candidate: any) => candidate.callID === "bodyBB") as any
    assert.ok(part)
    part.state.output = BIG_BODY
    // A modern selected counter requires a same-view legacy counterpart before any application
    // path may arm a baseline; supply the ordinary provider-measured pair the runtime would hold.
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })

    if (mode !== "never-managed") {
        // Executed through `prior-execute` (raw index 6): strictly outside the R1..R2 range this
        // compress removes, which is exactly the membership the estimator used to key survival on.
        await f.body("extract-distill", "bodyBB")
        await f.execute(true, true)
        assert.equal(f.state.stagedOps.length, 0, "the prior body operation applied")
        assert.ok(f.state.outputAuthority.outputs.revisions.bodyBB, "a real revision stream exists")
        const priorCommit = f.state.outputAuthority.outputs.revisions.bodyBB.revisions.at(-1)!.commit
        assert.ok("messageId" in priorCommit, "the revision's commit boundary carries a messageId")
        assert.equal(
            priorCommit.messageId,
            "prior-execute",
            "the revision's commit is anchored at the executor, not at P",
        )
    }
    if (mode === "dead-executor") {
        // Genuine owner death: the executor is gone from the authoritative transcript, so the
        // revision really is dead and raw valuation is the correct answer.
        f.raw = f.raw.filter((message) => message.info.id !== "prior-execute")
    }

    const expected = presentedPair(f)
    await f.compress()
    const op = f.state.stagedOps.at(-1) as StagedCompressOperation
    assert.equal(op?.tool, "compress")
    assert.ok(op.legacyTokens)
    assert.deepEqual([...op.manageableMessageIds].sort(), ["P", "R1", "R2"])
    return { f, op, expected }
}

describe("Gate C B1 — compress valuation consults full-transcript commit survival", () => {
    it("values a live prior revision at its managed form, in both M and L", async () => {
        const registry = await counters()
        const managed = await scenario(registry, "prior-revision")
        const control = await scenario(registry, "never-managed")

        // FIXTURE GUARD — the discriminator is void unless the two forms differ materially and
        // the two counters disagree.
        assert.ok(
            control.expected.ordinary > managed.expected.ordinary + 1_000,
            "raw and managed presentations must differ materially",
        )
        assert.notEqual(managed.expected.ordinary, managed.expected.legacy, "M and L stay distinct")

        assert.equal(managed.op.liveRemoved, managed.expected.ordinary, "M values the managed form")
        assert.equal(
            managed.op.legacyTokens!.removed,
            managed.expected.legacy,
            "L values the same managed form",
        )

        // NEGATIVE CONTROL — a never-managed output has no stream at all and must stay raw.
        assert.equal(control.op.liveRemoved, control.expected.ordinary)
        assert.equal(control.op.legacyTokens!.removed, control.expected.legacy)
        assert.ok(control.op.liveRemoved > managed.op.liveRemoved + 1_000)
    })

    it("still values raw when the executor is genuinely gone (no global survival assumption)", async () => {
        const registry = await counters()
        const dead = await scenario(registry, "dead-executor")
        const control = await scenario(registry, "never-managed")

        assert.equal(dead.op.liveRemoved, dead.expected.ordinary)
        assert.equal(dead.op.legacyTokens!.removed, dead.expected.legacy)
        // Owner death restores the raw body, so the dead-executor case must match the
        // never-managed control rather than the managed form.
        assert.equal(dead.op.liveRemoved, control.op.liveRemoved)
        assert.equal(dead.op.legacyTokens!.removed, control.op.legacyTokens!.removed)
    })
})

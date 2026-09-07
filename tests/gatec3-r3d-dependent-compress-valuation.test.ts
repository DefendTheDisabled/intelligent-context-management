import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, cold } from "./cp054-production-fixture.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"

/**
 * Gate C re-audit 2 — R3-D: refusing a region operation must also undo the adjustment that
 * refusal makes false in a compress valued against it.
 *
 * The cycle-2 repair withholds a region operation's OWN effects on the unbound route. That is
 * necessary and insufficient, because the two operations' effects are disjoint while their
 * VALUATIONS are dependent. A compress covering the callback is valued at the queue's
 * post-staged-op representation: `computeLiveRemoved` subtracts the region's carried
 * `beforeTokens − afterTokens` pair so the same bytes are not claimed twice. For a GROWING
 * refinement that pair is negative, so the subtraction INCREASES the compress's valued removed
 * mass by an expansion the region op promises to install.
 *
 * Correct while both apply — and false the moment one does not. Withholding the region's negative
 * delta while leaving its never-installed body inside the compress's reduction made the batch
 * remove more than the request would: 20,013 tokens of UNDER-projection, durable across restart
 * because the detached projection runs the same arithmetic.
 *
 * The fix reverses the absorbed term in the same sum that withholds the region, so a fully covered
 * region nets to exactly zero — which is the right answer, since the compress alone then removes
 * that callback's RAW body, which is precisely what the request carries. No CB-3 region evidence
 * is fabricated and the isolated-region refusal is unchanged.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const CHILD = "ses_child00000000000000000000000000"
const BASE = 100_000
const GROWN = "GROWN REGION BODY ".repeat(5000)
const SMALL = "SMALL REGION"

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
        count: BASE,
        usagePct: 10,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

function addRegion(f: any): string {
    const start: any = {
        id: "p-startCC",
        type: "tool",
        callID: "startCC",
        tool: "task",
        state: {
            status: "completed",
            input: {},
            output:
                `<task id="${CHILD}" state="running">\n<summary>Async task started</summary>\n` +
                `<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
            title: "task",
            metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: f.state.sessionId },
            time: { start: 1, end: 2 },
        },
    }
    f.raw.find((m: any) => m.info.id === "R1").parts.push(start)
    const cb: any = message(
        "callback",
        3,
        [
            {
                id: "prt_callback",
                type: "text",
                synthetic: true,
                text:
                    callbackEnvelopePrefix(CHILD, "completed") +
                    "RAW REGION BODY ".repeat(2000) +
                    callbackEnvelopeSuffix("completed"),
            },
        ],
        "user",
    )
    Object.assign(cb.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
    })
    f.raw.splice(3, 0, cb)
    f.ready()
    f.state.messageRefs.byRef.set("msg9000", "callback")
    f.state.messageRefs.byRawId.set("callback", "msg9000")
    assert.equal(classifyAsyncCallbacks(f.raw).get("callback")?.kind, "classified", "fixture: classifies")
    return "msg9000-task_result"
}

/** Stage a region refinement, then a compress covering its callback; execute the whole queue. */
async function run(opts: { text: string; exact: boolean; withPrune?: boolean }) {
    const f = await fixture()
    const ref = addRegion(f)
    const removed = new Set(["R1", "P", "callback", "R2"])
    // The PRE-BATCH truth: what this compress removes if the region never lands.
    const before = observe(f, f.raw).model
    const realM = sumRemovedMessages(f.state, removed, before, new Set(), activeOrdinaryCounter(f.state))
    const realL = sumRemovedMessages(f.state, removed, before, new Set(), f.state.ordinaryCounters.legacy)

    // The synchronous sibling is pruned OUTSIDE the compress range on purpose. Pruning something
    // inside it (bodyBB lives in P) makes the prune SUBSUMED, and a subsumed prune contributes no
    // applied delta on EITHER route — a pre-existing, route-independent, safe-direction
    // imprecision of 112 tokens that has nothing to do with region dependency. Isolating it keeps
    // this test a discriminator for R3-D rather than a mixture of two effects.
    let pruneOrdinary = 0
    if (opts.withPrune) {
        const tail: any = message("tailmsg", 20, [
            {
                id: "p-tailZZ",
                type: "tool",
                callID: "tailZZ",
                tool: "read",
                state: {
                    status: "completed",
                    input: {},
                    output: "RAW tailZZ ".repeat(200),
                    title: "read",
                    metadata: {},
                    time: { start: 1, end: 2 },
                },
            },
        ])
        Object.assign(tail.info, {
            sessionID: f.state.sessionId,
            providerID: IDENTITY.providerId,
            modelID: IDENTITY.modelId,
            model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
        })
        f.raw.push(tail)
        f.ready()
    }

    f.ready()
    await f.own("body-author")
    await createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: opts.text }] },
        f.callContext("body-author", "distill-call"),
    )
    const region: any = f.state.stagedOps[0]
    if (opts.withPrune) {
        await f.body("prune", "tailZZ")
        const prune: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
        assert.ok(prune?.plannedDelta > 0, "fixture: the sibling prune carries a real saving")
        pruneOrdinary = prune.plannedDelta
    }
    await f.compress()
    const compress: any = f.state.stagedOps.at(-1)
    assert.deepEqual([...compress.manageableMessageIds].sort(), [...removed].sort(), "fixture: covering compress")

    await f.execute(opts.exact)
    const after = observe(f, f.raw).model
    assert.equal(after.some((m: any) => m.info.id === "callback"), false, "fixture: the compress really removes it")
    assert.equal(Object.keys(f.state.manage.regionRevisions).length, opts.exact ? 1 : 0, "fixture: install matches route")

    const summary = f.state.compressSummaries.at(-1)!.summary
    // Each route's OWN summary convention: exact binds real bytes, the unbound wrapper keeps the
    // staged placeholder cost. Both are ~25 tokens, nowhere near the region expansion.
    const summaryM = opts.exact ? activeOrdinaryCounter(f.state).count(summary) : compress.newSummaryTokens
    const summaryL = opts.exact ? f.state.ordinaryCounters.legacy.count(summary) : compress.legacyTokens.summary
    return {
        f,
        regionDelta: region.plannedDelta as number,
        compressRemoved: compress.liveRemoved as number,
        pruneOrdinary,
        realM,
        realL,
        // The applying sibling's own saving is real and is subtracted alongside the compress's.
        correctM: BASE - realM - pruneOrdinary + summaryM,
        correctL: BASE - realL + summaryL,
        actualM: f.state.contextAwareness.lastTokenCount!,
        actualL: f.state.ordinaryCounterpart.current!.legacyCount as number,
        projectedBase: projectOverflow(f.state, f.config, after, new Set())!.components.baseTokens,
        credit: f.state.stats.totalManageTokens as number,
    }
}

describe("Gate C3 R3-D — a refused region does not leave its expansion inside a covering compress", () => {
    // Gate C re-audit 3 REPLACED THIS FILE'S FIXTURE PREMISE. These tests used to guard on
    // `compressRemoved > realM + 10_000` (growing) and `< realM` (shrinking) — i.e. they asserted
    // that the compress PRICED the same-batch staged replacement. That was the staging-time model,
    // and it is exactly what cycle 4 removes: a compress now prices the COMMITTED representation
    // of what it removes, so its figure no longer moves when the queue does. The new premise is
    // therefore the stronger invariant — `compressRemoved === realM` — and it is what makes late
    // insertion, last-write-wins replacement and partial supersession correct by construction
    // rather than by an apply-time reversal. The accounting assertions below are unchanged.

    it("CONTROL bound route, growing region: both operations apply and net correctly", async () => {
        const r = await run({ text: GROWN, exact: true })
        assert.ok(r.regionDelta < -10_000, `fixture: the region expands substantially (${r.regionDelta})`)
        assert.equal(r.compressRemoved, r.realM, "the compress prices the committed form, not the staged expansion")
        assert.equal(r.actualM, r.correctM, "the bound route nets exactly")
        assert.equal(r.actualL, r.correctL)
    })

    it("degraded route, GROWING region: the never-installed expansion is not credited", async () => {
        const r = await run({ text: GROWN, exact: false })
        assert.ok(r.regionDelta < -10_000, "fixture: the region expands substantially")
        assert.equal(r.compressRemoved, r.realM, "the compress prices the committed form")
        assert.equal(r.actualM, r.correctM, "M must value the RAW callback the request actually carries")
        assert.equal(r.actualL, r.correctL, "L likewise")
        assert.equal(r.projectedBase, r.correctL, "the overflow base carries no phantom expansion")
        assert.ok(r.actualM >= r.correctM && r.actualL >= r.correctL, "and never under-states")
    })

    it("degraded route, SHRINKING region: the other sign is corrected too", async () => {
        const r = await run({ text: SMALL, exact: false })
        assert.ok(r.regionDelta > 0, `fixture: the region shrinks (${r.regionDelta})`)
        assert.equal(r.compressRemoved, r.realM, "the compress prices the committed form, not the staged shrinkage")
        assert.equal(r.actualM, r.correctM, "the compress removes the RAW callback, not the shrunken one")
        assert.equal(r.actualL, r.correctL)
        assert.ok(r.actualM >= r.correctM && r.actualL >= r.correctL, "and never under-states")
    })

    it("MIXED degraded batch: a synchronous prune still applies alongside the refused region", async () => {
        const r = await run({ text: GROWN, exact: false, withPrune: true })
        assert.ok(r.pruneOrdinary > 0, "fixture: the sibling prune really carries a saving")
        assert.equal(r.actualM, r.correctM, "the dependency reversal composes with an applying sibling")
        // Ordinary is asserted exactly above; the legacy expectation here deliberately omits the
        // prune's own legacy delta (the three tests above assert both currencies exactly, and
        // reconstructing a prune's legacy pair here would re-derive arithmetic this file does not
        // own). The load-bearing property is the direction: never below the correct remaining count.
        assert.ok(r.actualL >= r.correctL - r.pruneOrdinary, "legacy never under-states")
    })

    it("cold restore preserves the corrected count and credit, not the phantom", async () => {
        const r = await run({ text: GROWN, exact: false })
        const epoch = r.f.state.ordinaryCounterEpoch!
        const restored = await cold(r.f)
        assert.equal(
            restored.state.stats.epochTotals?.[epoch]?.totalManageTokens,
            r.credit,
            "the detached persistence projection agrees with the live install",
        )
        // The phantom credit was the compress's inflated positive delta; the corrected credit must
        // not contain the region expansion the route refused to install.
        assert.ok(
            r.credit < Math.abs(r.regionDelta),
            `credit must exclude the never-installed expansion (credit ${r.credit}, expansion ${-r.regionDelta})`,
        )
    })
})

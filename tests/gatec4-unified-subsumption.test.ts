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
import { createPruneTool } from "../lib/tools/prune.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"

/**
 * Gate C re-audit 3 — the UNIFIED SUBSUMPTION RULE, derived at compile from the surviving
 * effective set, replacing the staging-time absorption model.
 *
 * THE MODEL THAT WAS REPLACED. A compress used to be valued at the queue's post-staged-op
 * representation: `buildStagedEstimateState` overlaid same-batch prune/extract-distill
 * replacements, and `stagedRegionCreditWithin` subtracted a same-batch region's carried pair.
 * That froze a dependency at staging, and `absorbedRegionCreditWithin` then tried to reverse it at
 * application by scanning CURRENT queue membership. Writing the compress's delta as `R − a₀ − s`
 * (absorbed `a₀`, pre-batch removable mass `R`, summary `s`), the reversal is correct only when
 * the currently refused sum `a₁` equals `a₁ = a₀`. Public queue changes falsify that:
 *
 *   · late insertion — a region staged AFTER the compress was never absorbed (`a₀ = 0`);
 *   · last-write-wins replacement — the old absorbed value leaves with the superseded operation
 *     while the compress keeps it (`a₀ ≠ a₁`), and the old value is not observable from the
 *     surviving array.
 *
 * THE RULE THAT REPLACES IT has two halves and no frozen state:
 *
 *   1. A compress values every message it removes at the COMMITTED representation — never a
 *      same-batch staged replacement, and never a stub that cannot exist because the message
 *      carrying it is being removed. Its figure is therefore queue-INDEPENDENT.
 *   2. Every same-batch operation whose target lives in that compress's removal population is
 *      subsumed: zero credit and zero count effect in both currencies. Synchronous targets go
 *      through `intentDispositions`; region targets go through `regionSubsumedPortion`, which is
 *      per-TARGET so a region prune spanning a compress boundary keeps its survivors' refinements.
 *
 * Because nothing is frozen, late insertion, replacement, partial supersession and degraded-route
 * withholding all resolve through the same survivor-derived pass, on both routes, and in the
 * detached persistence projection.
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

async function distillRegion(f: any, ref: string, text: string, callID = "distill-call") {
    f.ready()
    await f.own("body-author")
    return createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: text }] },
        f.callContext("body-author", callID),
    )
}

/** The pre-batch committed mass of a removal set — what a correct compress must price. */
function preBatch(f: any, removed: Set<string>) {
    const view = observe(f, f.raw).model
    return {
        m: sumRemovedMessages(f.state, removed, view, new Set(), activeOrdinaryCounter(f.state)),
        l: sumRemovedMessages(f.state, removed, view, new Set(), f.state.ordinaryCounters.legacy),
    }
}

function applied(f: any, real: { m: number; l: number }, compress: any, exact: boolean) {
    const summary = f.state.compressSummaries.at(-1)!.summary
    const summaryM = exact ? activeOrdinaryCounter(f.state).count(summary) : compress.newSummaryTokens
    const summaryL = exact ? f.state.ordinaryCounters.legacy.count(summary) : compress.legacyTokens.summary
    return {
        correctM: BASE - real.m + summaryM,
        correctL: BASE - real.l + summaryL,
        actualM: f.state.contextAwareness.lastTokenCount!,
        actualL: f.state.ordinaryCounterpart.current!.legacyCount as number,
        base: projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())!.components.baseTokens,
        credit: f.state.stats.totalManageTokens as number,
    }
}

const RANGE = ["R1", "P", "callback", "R2"]

describe("Gate C4 — subsumption derived at compile, not absorbed at staging", () => {
    for (const exact of [true, false]) {
        it(`LATE INSERTION: a region staged AFTER the compress is subsumed, exact=${exact}`, async () => {
            const f = await fixture()
            const ref = addRegion(f)
            const real = preBatch(f, new Set(RANGE))

            // Compress FIRST — it never absorbed anything (a₀ = 0).
            await f.compress()
            const compress: any = f.state.stagedOps.at(-1)
            assert.equal(compress.liveRemoved, real.m, "the compress priced the true raw mass")
            // ...then a first-ever region operation inside its range.
            await distillRegion(f, ref, SMALL)
            assert.ok(
                (f.state.stagedOps.find((o: any) => o.tool === "extract-distill") as any)?.plannedDelta > 0,
                "fixture: the late region carries a real positive delta",
            )

            await f.execute(exact)
            const r = applied(f, real, compress, exact)
            assert.equal(r.actualM, r.correctM, "the late region earns no count effect")
            assert.equal(r.actualL, r.correctL)
            assert.equal(r.base, r.correctL, "and no phantom reaches the overflow base")
            assert.ok(r.actualM >= r.correctM, "never under-states")
        })

        it(`REPLACEMENT: superseding an absorbed growing region re-resolves, exact=${exact}`, async () => {
            const f = await fixture()
            const ref = addRegion(f)
            const real = preBatch(f, new Set(RANGE))

            await distillRegion(f, ref, GROWN)
            await f.compress()
            const compress: any = f.state.stagedOps.at(-1)
            assert.equal(compress.liveRemoved, real.m, "the compress priced the committed form, not the staged growth")
            // Last-write-wins replaces the growing region with a shrinking one.
            await distillRegion(f, ref, SMALL)
            const regions = f.state.stagedOps.filter((o: any) => o.tool === "extract-distill")
            assert.equal(regions.length, 1, "fixture: LWW really replaced the earlier region operation")
            assert.ok((regions[0] as any).plannedDelta > 0, "fixture: the replacement shrinks")

            await f.execute(exact)
            const r = applied(f, real, compress, exact)
            assert.equal(r.actualM, r.correctM, "the compress does not carry a superseded absorbed value")
            assert.equal(r.actualL, r.correctL)
            assert.equal(r.base, r.correctL)
            assert.ok(r.actualM >= r.correctM, "never under-states")
        })
    }

    // --- C3-B2: subsumed synchronous prune, both signs -----------------------------------
    //
    // The stub a prune installs is not always smaller than the body it replaces. For a SHORT
    // output it is larger, so pricing the staged form made a whole-parent compress earn temporary
    // mass that was never in the pre-batch view — under-projection. `plannedDelta >= 0` is no
    // evidence to the contrary: the producer clamps each difference at zero, so a growing
    // representation hides behind the clamp. Both directions are asserted here, in both
    // currencies and at the projection base.
    for (const exact of [true, false]) {
        for (const [label, body, count] of [
            ["one large output", `RAW bodyBB `.repeat(40), 1],
            ["one short output", "x", 1],
            ["48 short outputs", "x", 48],
        ] as const) {
            it(`SUBSUMED PRUNE ${label}: no temporary stub mass, exact=${exact}`, async () => {
                const f = await fixture()
                const parent: any = f.raw.find((m: any) => m.info.id === "P")
                const targets: string[] = []
                if (count === 1) {
                    parent.parts.find((p: any) => p.callID === "bodyBB").state.output = body
                    targets.push("bodyBB")
                } else {
                    for (let i = 0; i < count; i++) {
                        const callID = `tiny${i}`
                        parent.parts.push({
                            id: `p-${callID}`,
                            type: "tool",
                            callID,
                            tool: "read",
                            state: {
                                status: "completed",
                                input: {},
                                output: body,
                                title: "read",
                                metadata: {},
                                time: { start: 1, end: 2 },
                            },
                        })
                        targets.push(callID)
                    }
                }
                f.ready()
                const real = preBatch(f, new Set(RANGE))

                await f.own("body-author")
                const staged: any = await createPruneTool(f.context).execute(
                    { ids: targets.map((t) => f.outputRef(t)) },
                    f.callContext("body-author", "prune-call"),
                )
                assert.ok(!staged?.isError, `fixture: prune staged (${JSON.stringify(staged)?.slice(0, 200)})`)
                assert.equal(
                    (f.state.stagedOps.find((o: any) => o.tool === "prune") as any).callIDs.length,
                    count,
                    "fixture: every intended target staged",
                )

                await f.compress()
                const compress: any = f.state.stagedOps.at(-1)
                assert.equal(
                    compress.liveRemoved,
                    real.m,
                    "the compress prices the PRE-BATCH form, never the stub that will not exist",
                )

                await f.execute(exact)
                const r = applied(f, real, compress, exact)
                assert.equal(r.actualM, r.correctM, "M carries no temporary stub mass")
                assert.equal(r.actualL, r.correctL, "L likewise")
                assert.equal(r.base, r.correctL, "and neither does the overflow base")
                assert.ok(r.actualM >= r.correctM && r.actualL >= r.correctL, "never under-states")
            })
        }
    }

    it("MIXED batch: region inside, synchronous prune inside, and a surviving sibling outside", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        // A prunable output OUTSIDE the compress range, which must genuinely apply.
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
        const real = preBatch(f, new Set(RANGE))

        await distillRegion(f, ref, GROWN)
        await f.body("prune", "tailZZ")
        const outside: any = f.state.stagedOps.find(
            (o: any) => o.tool === "prune" && o.callIDs?.includes("tailZZ"),
        )
        assert.ok(outside?.plannedDelta > 0, "fixture: the outside sibling carries a real saving")
        await f.compress()
        const compress: any = f.state.stagedOps.at(-1)
        assert.equal(compress.liveRemoved, real.m, "the compress prices the committed form")

        await f.execute(false)
        const r = applied(f, real, compress, false)
        assert.equal(
            r.actualM,
            r.correctM - outside.plannedDelta,
            "the outside sibling applies; only the in-range region is subsumed",
        )
        assert.ok(r.actualM >= r.correctM - outside.plannedDelta, "never under-states")
    })

    it("COLD RESTORE parity: the corrected count and credit survive a restart", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        const real = preBatch(f, new Set(RANGE))
        await f.compress()
        const compress: any = f.state.stagedOps.at(-1)
        await distillRegion(f, ref, SMALL)
        await f.execute(false)
        const r = applied(f, real, compress, false)
        assert.equal(r.actualM, r.correctM)

        const epoch = f.state.ordinaryCounterEpoch!
        const restored = await cold(f)
        assert.equal(
            restored.state.stats.epochTotals?.[epoch]?.totalManageTokens,
            r.credit,
            "the detached persistence projection agrees with the live install",
        )
    })
})

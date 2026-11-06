import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import { createDistillTool } from "./kernel-tool-context.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"

/**
 * Gate C re-audit — R1: a committed callback-region replacement was valued as RAW whenever the
 * operation's executor sat outside the removal subset.
 *
 * B1 fixed this for synchronous outputs by separating two domains: `messages` is the population
 * being rendered and counted, while commit survival is a fact about the AUTHORITATIVE transcript.
 * The async-region writer was B1's remaining consumer — `writeCanonicalAsyncRegions` passed the
 * SUBSET raw to `canonicalRegionWriteFor`, and `selectSurvivingRegionRevision` re-derived survival
 * from it. Every region operation executed from a message outside the compress range therefore
 * read as a dead commit, the callback materialized `raw`, and `computeLiveRemoved` priced the host
 * body an already-committed revision had replaced — over-crediting the compress in BOTH currencies
 * and reducing the projection by mass the request no longer carries.
 *
 * THE FIX IS THE DOMAIN, NOT A FALLBACK. `applyManagement` now hands the region writer the same
 * `replaySnapshot.commitSurvives` closure it already gives the synchronous active table. Because
 * the speculative arm's `speculativeSurvivalSource` is REQUIRED, that closure is authoritative by
 * construction rather than by convention. Real survival is still evaluated — the dead-executor
 * control below proves a genuinely absent executor still prices raw.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const CHILD = "ses_child00000000000000000000000000"

async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return f
}

/** Task-start stub in R1 (INSIDE the default R1..R2 range); callback message right after it. */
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
    assert.equal(
        classifyAsyncCallbacks(f.raw).get("callback")?.kind,
        "classified",
        "fixture: the producer shape really classifies as an async callback",
    )
    return "msg9000-task_result"
}

async function distillRegion(f: any, ref: string) {
    f.ready()
    await f.own("body-author")
    return createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: "SMALL REGION" }] },
        f.callContext("body-author", "distill-call"),
    )
}

/** What the same removal set costs when valued through the FULL certified current presentation. */
function certifiedExpectation(f: any, removed: Set<string>) {
    const presented = observe(f, f.raw).model
    const omits = deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds
    return {
        presented,
        ordinary: sumRemovedMessages(f.state, removed, presented, omits, activeOrdinaryCounter(f.state)),
        legacy: sumRemovedMessages(f.state, removed, presented, omits, f.state.ordinaryCounters.legacy),
    }
}

describe("Gate C2 R1 — region valuation asks survival of the authoritative transcript", () => {
    it("values a committed region at its replacement when the executor is outside the range", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        await distillRegion(f, ref)
        // Executed from `prior-execute` — OUTSIDE the R1..R2 range compressed below.
        await f.execute(true, true)

        const removed = new Set(["R1", "P", "callback", "R2"])
        const expected = certifiedExpectation(f, removed)
        assert.match(
            (expected.presented.find((m: any) => m.info.id === "callback")!.parts[0] as any).text,
            /SMALL REGION/,
            "fixture: the committed replacement really renders in the current presentation",
        )
        // FIXTURE GUARD — the foil must differ from the figure under test, or the equality below
        // is satisfiable by the WRONG counter. CP-ctx-058 L6b retired the op's own `legacyTokens`
        // (§5.5 row 3), so this is no longer "the two currencies the op reports": `expected.legacy`
        // is now a CONFUSABLE FOIL computed directly from the registry's surviving Claude-2 counter
        // over the identical removal set and view. Keeping it is what stops `op.liveRemoved ===
        // expected.ordinary` passing on a staging path that counted in the discarded currency.
        assert.notEqual(expected.ordinary, expected.legacy, "fixture: the foil discriminates")

        await f.compress()
        const op: any = f.state.stagedOps.at(-1)
        assert.deepEqual(
            [...op.manageableMessageIds].sort(),
            [...removed].sort(),
            "fixture: the Task stub's message is INSIDE the removal set, isolating survival from correlation",
        )
        assert.equal(op.liveRemoved, expected.ordinary, "M values the committed region, not raw")
        // CP-ctx-058 L6b RETIRED the second assertion here — `op.legacyTokens.removed ===
        // expected.legacy`, "L values it too". §5.5 row 3 removes per-target `legacyTokens` from
        // every staged operation, so the op no longer reports a second figure to compare. Its
        // duty (the survival domain is the same whichever counter prices it) is not lost: it was
        // always a statement about the REMOVAL SET and the VIEW, both of which the surviving foil
        // above is computed over, and the foil now discriminates the one figure that remains.
    })

    it("CONTROL unmanaged region: still priced as raw", async () => {
        const f = await fixture()
        addRegion(f)
        const expected = certifiedExpectation(f, new Set(["R1", "P", "callback", "R2"]))
        assert.ok(expected.ordinary > 10_000, "fixture: an unmanaged region is genuinely large")

        await f.compress()
        const op: any = f.state.stagedOps.at(-1)
        assert.equal(op.liveRemoved, expected.ordinary, "nothing was managed, so raw is the right price")
    })

    it("CONTROL dead executor: a genuinely absent executor still prices raw", async () => {
        // The fix must not become "assume every commit survives". With the executor DELETED from
        // the authoritative transcript the revision is genuinely dead, the callback restores raw,
        // and raw is the correct valuation.
        const f = await fixture()
        const ref = addRegion(f)
        await distillRegion(f, ref)
        await f.execute(true, true)
        f.raw = f.raw.filter((m: any) => m.info.id !== "prior-execute")

        const expected = certifiedExpectation(f, new Set(["R1", "P", "callback", "R2"]))
        assert.doesNotMatch(
            (expected.presented.find((m: any) => m.info.id === "callback")!.parts[0] as any).text,
            /SMALL REGION/,
            "fixture: owner death genuinely restored the raw callback body",
        )
        assert.ok(expected.ordinary > 10_000, "fixture: the restored raw body is large")

        await f.compress()
        const op: any = f.state.stagedOps.at(-1)
        assert.equal(op.liveRemoved, expected.ordinary, "a dead commit is still priced at raw")
    })

    it("Task-stub-OUTSIDE selection: the separate correlation imprecision, bounded and documented", async () => {
        // Astra's RED deliberately kept the Task stub INSIDE the removal set so that SURVIVAL
        // alone was under test. This is the other selection, and it exercises a DIFFERENT and
        // already-documented limitation: `compress.ts` supplies `speculativeSurvivalSource` but no
        // `preManagementClassifications`, so correlation still runs over the subset clone. With
        // the correlated Task-start stub outside that clone the callback does not classify, the
        // canonical region writer never runs on it, and the estimate prices it raw
        // (`writeCanonicalAsyncRegions` docblock, "KNOWN IMPRECISION").
        //
        // Pinned rather than fixed: closing it means widening the CORRELATION domain, a separate
        // change from this one. What is asserted here is the property that makes it tolerable —
        // it can only ever OVER-state a compress saving, never under-state one, and it never
        // changes what is removed. An under-statement is the direction the model input limit
        // cannot absorb, so the sign is the thing worth pinning.
        const f = await fixture()
        const ref = addRegion(f)
        await distillRegion(f, ref)
        await f.execute(true, true)

        // Range excludes R1, where the Task-start stub lives.
        const removed = new Set(["callback", "R2"])
        const expected = certifiedExpectation(f, removed)

        await f.compress([], "callback", "R2")
        const op: any = f.state.stagedOps.at(-1)
        assert.deepEqual(
            [...op.manageableMessageIds].sort(),
            [...removed].sort(),
            "fixture: the Task stub's message is OUTSIDE the removal set",
        )
        assert.ok(
            op.liveRemoved >= expected.ordinary,
            `the residual imprecision may only over-state (staged ${op.liveRemoved} vs certified ${expected.ordinary})`,
        )
    })
})

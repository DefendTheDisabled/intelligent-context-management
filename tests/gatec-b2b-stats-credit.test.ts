import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import { setContextCount } from "../lib/state/context-count.js"
import type { StagedCompressOperation, StagedOperation } from "../lib/state/types.js"
import { productionFixture, cold } from "./cp054-production-fixture.js"

/**
 * Gate C / B2b — statistics must record the BOUND ordinary credit, not the pre-bind estimate.
 *
 * `installQueueApplication` credited `candidate.creditedTokens`, a sum of every staged
 * `max(0, plannedDelta)`. That diverges from `bound.ordinaryEffects.nonnegativeManagedCredit`
 * in two independent ways, and this fixture exercises both at once:
 *
 *   1. SUMMARY BYTES — the staged estimate renders its summary through the placeholder block
 *      ID, bind through the real one, so `after` differs.
 *   2. COUNTED DISPOSITIONS — a prune whose parent this compress removes is SUBSUMED and earns
 *      zero bound credit, while the staged sum counts its `plannedDelta` in full. The compress
 *      already values that output at its staged stub, so crediting both counts one saving twice.
 *
 * CP-053: "every application path records stats from bound modern/fallback ordinary credit"
 * (proposal line 776). The detached persistence projection runs the same install, so a cold
 * restore must carry the same number.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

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

const positive = (op: StagedOperation) => Math.max(0, op.plannedDelta)

describe("Gate C B2b — installed statistics take the bound V1 credit", () => {
    it("credits bound V1, not the staged sum, and persists that same value", async () => {
        const registry = await counters()
        const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
        setContextCount(f.state, {
            count: 19_999,
            usagePct: 100,
            provenance: "measured",
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })

        // A prune of an output inside P, then a compress that removes P: the prune is subsumed.
        await f.body("prune", "bodyBB")
        await f.compress()
        assert.equal(f.state.stagedOps.length, 2, "both intents are staged")
        const pruneOp = f.state.stagedOps.find((op) => op.tool === "prune")!
        const compressOp = f.state.stagedOps.find(
            (op) => op.tool === "compress",
        ) as StagedCompressOperation
        assert.ok(pruneOp && compressOp)
        assert.ok(positive(pruneOp) > 0, "the subsumed intent carries real staged credit")

        // The value installation used to credit.
        const stagedSum = positive(compressOp) + positive(pruneOp)
        assert.equal(f.state.stats.totalManageTokens, 0)
        assert.equal(f.state.stats.manageTokenCounter, 0)

        await f.execute()

        const record = f.state.outputAuthority.records.find(
            (entry: any) => entry.kind === "exact-compress",
        ) as any
        assert.ok(record, "the compress bound an exact record")
        // Independent expectation: rebuilt from the record's REAL stored bytes, never read back
        // out of the arithmetic under test. A subsumed intent contributes zero.
        const boundAfter = countBody(activeOrdinaryCounter(f.state), record.storedSummary)
        const expected = Math.max(0, compressOp.liveRemoved! - boundAfter)

        // FIXTURE GUARD — the assertion below is vacuous unless the two values genuinely differ.
        assert.notEqual(
            stagedSum,
            expected,
            "the staged sum and the bound credit must differ for this to discriminate",
        )
        assert.equal(
            f.state.stats.totalManageTokens,
            expected,
            "durable statistics record the bound V1 credit",
        )

        // The detached persistence projection runs the same install over cloned containers.
        //
        // Read the EPOCH-SCOPED total, not the flat one: under modern arithmetic
        // `persistence.ts:519-525` deliberately persists `totalManageTokens: 0` and folds the
        // live counters into `epochTotals[counterEpoch]`, so the flat field is 0 by design and
        // asserting on it would test the wrong surface rather than the projection.
        const epoch = f.state.ordinaryCounterEpoch!
        assert.ok(epoch, "the fixture established a modern counter epoch")
        const restored = await cold(f)
        assert.equal(
            restored.state.stats.epochTotals?.[epoch]?.totalManageTokens,
            expected,
            "the persisted projection carries the same credit the live install recorded",
        )
    })

    it("NEGATIVE CONTROL: an unsubsumed single compress credits exactly the bound value", async () => {
        // Guards the ordinary path against the fix over-correcting: with nothing subsumed, the
        // credit must still land on the bound value rather than being reduced by the repair.
        const registry = await counters()
        const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
        setContextCount(f.state, {
            count: 19_999,
            usagePct: 100,
            provenance: "measured",
            counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
        })

        await f.compress()
        const compressOp = f.state.stagedOps[0] as StagedCompressOperation
        await f.execute()

        const record = f.state.outputAuthority.records.find(
            (entry: any) => entry.kind === "exact-compress",
        ) as any
        const boundAfter = countBody(activeOrdinaryCounter(f.state), record.storedSummary)
        const expected = Math.max(0, compressOp.liveRemoved! - boundAfter)

        assert.equal(f.state.stats.totalManageTokens, expected)
        // Fixture property, asserted rather than assumed: for THIS summary the placeholder and
        // real block-ID renderings happen to count alike, so the extra digits wash out at the
        // estimator's rounding boundary. The discriminator in the first test is therefore
        // isolating the counted-disposition component, not the summary-bytes one — recorded so
        // a later reader does not credit this file with coverage it does not have.
        assert.equal(
            compressOp.newSummaryTokens,
            boundAfter,
            "placeholder and real summary renderings agree in this fixture",
        )
    })
})

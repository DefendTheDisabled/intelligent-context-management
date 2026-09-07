import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * Gate C / B2a — the bound authority must seal the V2 arithmetic overflow preflight consumes.
 *
 * For one counted pre-anchor compress with legacy removed mass `r`, staged placeholder summary
 * `p` and real summary `s`:
 *
 *     V2 consumed by preflight = r - p
 *     V3 hashed by bind        = (r - p) - (s - p) = r - s
 *
 * so perturbing ONLY `p` moved the applied preflight legacy base while leaving V1, the overflow
 * arm and V3 — every arm the digest covered — untouched. Two candidates with different applied
 * L arithmetic could therefore carry the same bound fingerprint.
 *
 * The perturbation holds ordinary primitives, raw identities, topology, real summary bytes,
 * descriptors and generations fixed, so the fixture guard below (the base MUST move) is what
 * makes the identity assertion mean anything.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999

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

/** Apply one queue through overflow preflight, perturbing only the carried L placeholder `p`. */
async function preflightRun(
    registry: Awaited<ReturnType<typeof counters>>,
    placeholderShift: number,
) {
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 100,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    await f.compress()
    const op = f.state.stagedOps[0] as StagedCompressOperation
    assert.ok(op.legacyTokens, "the staged compress carries a legacy pair")
    const ordinaryBefore = op.plannedDelta
    // The ONLY perturbation. `p` is the staged placeholder legacy summary; V2 is r - p and V3
    // is r - s, so this moves V2 and cannot move V3, V1 or the overflow arm. Replaces the whole
    // object rather than mutating `summary` in place (that member is readonly) — `op` is the
    // same array element either way, so the reassignment is visible identically to a mutation.
    op.legacyTokens = { ...op.legacyTokens!, summary: op.legacyTokens!.summary + placeholderShift }
    assert.equal(op.plannedDelta, ordinaryBefore, "ordinary primitives are untouched")

    assert.ok(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()))
    const record = f.state.outputAuthority.records[0]
    assert.equal(record.kind, "exact-compress")
    const originProof = (record as any).originProof
    assert.equal(originProof.kind, "bound-candidate")
    const current = f.state.ordinaryCounterpart.current
    assert.equal(current?.source, "preflight-v2", "the V2 preflight path is the one under test")
    return {
        legacyBase: current!.legacyCount,
        ordinaryBase: current!.ordinaryCount,
        fingerprint: originProof.originBoundFingerprint as string,
        realSummaryBytes: (record as any).storedSummary as string,
    }
}

describe("Gate C B2a — the bound fingerprint seals the V2 arm preflight applies", () => {
    it("a placeholder-only perturbation moves the applied L base AND the sealed identity", async () => {
        const registry = await counters()
        const baseline = await preflightRun(registry, 0)
        const shifted = await preflightRun(registry, 250)

        // FIXTURE GUARD — without this the identity assertion below could pass vacuously,
        // proving only that the perturbation never reached the applied arithmetic.
        assert.notEqual(
            baseline.legacyBase,
            shifted.legacyBase,
            "the perturbation must actually move the applied preflight L base",
        )
        assert.equal(
            baseline.ordinaryBase,
            shifted.ordinaryBase,
            "V1 is untouched, so only the legacy arm may move",
        )
        assert.equal(
            baseline.realSummaryBytes,
            shifted.realSummaryBytes,
            "real summary bytes are held fixed, so V3 cannot move",
        )

        assert.notEqual(
            baseline.fingerprint,
            shifted.fingerprint,
            "two candidates with different applied V2 arithmetic must not share a bound identity",
        )
    })

    it("NEGATIVE CONTROL: two identical applications agree on both the base and the identity", async () => {
        // Without this, a fingerprint that varied for an unrelated reason (a nonce, a clock)
        // would satisfy the discriminator above while sealing nothing.
        const registry = await counters()
        const first = await preflightRun(registry, 0)
        const second = await preflightRun(registry, 0)

        assert.equal(first.legacyBase, second.legacyBase)
        assert.equal(first.ordinaryBase, second.ordinaryBase)
        assert.equal(first.fingerprint, second.fingerprint)
    })
})

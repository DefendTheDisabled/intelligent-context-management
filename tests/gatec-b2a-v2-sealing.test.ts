import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * Gate C / B2a — the bound authority must seal the arithmetic overflow preflight consumes.
 *
 * For one counted pre-anchor compress with legacy removed mass `r`, staged placeholder summary
 * `p` and committed summary `s`:
 *
 *     staged-placeholder = r - p
 *     bound-real         = (r - p) - (s - p) = r - s
 *
 * ⚠ SUPERSEDED DUTY, NAMED (CP-ctx-058 §5.3 step 5 / §6 row 8).
 *
 * The original case here asserted that perturbing ONLY `p` **moves** the applied preflight legacy
 * base — true while preflight consumed the staged placeholder arm, and measured passing at
 * `ccc3a71` (2/2) immediately before this landing. L5b makes preflight consume the **bound-real**
 * arm, whose value is `r - s` and therefore invariant to `p`; the old assertion then failed with
 * `actual: 19482, expected: 19482`, which is the change working rather than a regression.
 *
 * The duty it served — *"two candidates with different applied arithmetic must not share one
 * bound identity"* — is NOT retired, only re-pointed. `p` no longer discriminates because it no
 * longer reaches the applied arithmetic, so the discriminator moves to `s`, which does. The pair
 * below is what establishes the new contract: the placeholder is inert at the application seam,
 * and the committed summary is what moves both the applied base and the sealed identity.
 *
 * Both cases run through the REAL producer chain (compress tool -> prepare -> bind -> install ->
 * preflight credit), never a hand-written queue shape.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999
const SUMMARY = "SUMMARY PROOF"

async function counters() {
    return (await injectedModernRegistry()).registry
}

/**
 * Apply one queue through overflow preflight.
 *
 * `placeholderShift` perturbs ONLY the carried staged placeholder `p`; `summary` perturbs the
 * committed bytes `s`. Exactly one of the two is moved per comparison, so each case names a
 * single independent variable.
 */
async function preflightRun(
    registry: Awaited<ReturnType<typeof counters>>,
    placeholderShift: number,
    summary = SUMMARY,
) {
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    await f.compress([], "R1", "R2", false, summary)
    const op = f.state.stagedOps[0] as StagedCompressOperation
    assert.ok(op.legacyTokens, "the staged compress carries a legacy pair")
    const ordinaryBefore = op.plannedDelta
    const placeholderBefore = op.legacyTokens!.summary
    // Replaces the whole object rather than mutating `summary` in place (that member is
    // readonly) — `op` is the same array element either way, so the reassignment is visible
    // identically to a mutation.
    op.legacyTokens = { ...op.legacyTokens!, summary: placeholderBefore + placeholderShift }
    assert.equal(op.plannedDelta, ordinaryBefore, "ordinary primitives are untouched")
    // PERTURBATION GUARD — the shift must actually be present on the operation the producer
    // reads. Without it, "the applied base did not move" could pass because nothing was ever
    // perturbed, which is the degenerate reading of this whole file.
    assert.equal(
        op.legacyTokens!.summary,
        placeholderBefore + placeholderShift,
        "the placeholder shift is present on the staged operation",
    )

    assert.ok(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()))
    const record = f.state.outputAuthority.records[0]
    assert.equal(record.kind, "exact-compress")
    const originProof = (record as any).originProof
    assert.equal(originProof.kind, "bound-candidate")
    const current = f.state.ordinaryCounterpart.current
    assert.equal(current?.source, "preflight-v2", "the autonomous preflight path is under test")
    return {
        legacyBase: current!.legacyCount,
        ordinaryBase: current!.ordinaryCount,
        fingerprint: originProof.originBoundFingerprint as string,
        realSummaryBytes: (record as any).storedSummary as string,
    }
}

describe("Gate C B2a — the bound fingerprint seals the arm preflight applies", () => {
    it("a placeholder-only perturbation is INERT at the application seam (bound-real)", async () => {
        // SUPERSEDES the pre-L5b assertion that this perturbation moves the applied L base.
        // Duty preserved and re-pointed: the discriminating perturbation is now `s`, below.
        const registry = await counters()
        const baseline = await preflightRun(registry, 0)
        const shifted = await preflightRun(registry, 250)

        assert.equal(
            baseline.legacyBase,
            shifted.legacyBase,
            "preflight consumes r - s, so the staged placeholder cannot move the applied L base",
        )
        assert.equal(baseline.ordinaryBase, shifted.ordinaryBase, "V1 is untouched")
        assert.equal(
            baseline.realSummaryBytes,
            shifted.realSummaryBytes,
            "committed bytes are held fixed, so this case varies the placeholder alone",
        )
        assert.equal(
            baseline.fingerprint,
            shifted.fingerprint,
            "with the applied arithmetic unmoved, the sealed identity must not move either",
        )
    })

    it("a COMMITTED-SUMMARY perturbation moves the applied L base AND the sealed identity", async () => {
        // The seal's live discriminator, and the confusable positive for the case above: if the
        // harness could not move the applied base at all, that case would pass vacuously.
        const registry = await counters()
        const baseline = await preflightRun(registry, 0)
        const longer = await preflightRun(registry, 0, `${SUMMARY} ${"EXTENDED BODY ".repeat(40)}`)

        // FIXTURE GUARD — the committed bytes must genuinely differ, or the assertions below
        // describe a perturbation that never happened.
        assert.notEqual(
            baseline.realSummaryBytes,
            longer.realSummaryBytes,
            "the committed summary bytes must actually differ between the two runs",
        )
        assert.notEqual(
            baseline.legacyBase,
            longer.legacyBase,
            "a larger committed summary means a smaller real saving, so the applied L base moves",
        )
        assert.notEqual(
            baseline.fingerprint,
            longer.fingerprint,
            "two candidates with different applied arithmetic must not share a bound identity",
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

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * Gate C / B2a — the bound authority must seal the arithmetic an application consumes.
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
 * applied credit), never a hand-written queue shape.
 *
 * ICM 3.x port: v1's overflow preflight (`applyQueueOnOverflowPreflight`) was removed from this
 * line. The application seam is now driven through explicit `execute-management`
 * (`createExecuteTool`, the tool v2 registers in `host/v2/activation-services.ts`), which seals
 * through the same `bindPreparedQueue` bound-real arm. Measured at the port: base 19,999 applies
 * to 9,490 for both placeholder shifts 0 and 250 (fingerprints differ), and to 9,650 with the
 * longer committed summary. The v2 floor's own tier zero is covered in `host-v2-floor.test.ts`.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999
const SUMMARY = "SUMMARY PROOF"

async function counters() {
    return (await injectedModernRegistry()).registry
}

/**
 * Apply one queue through explicit execute (formerly overflow preflight; see the header).
 *
 * `placeholderShift` perturbs ONLY the carried staged placeholder `p`; `summary` perturbs the
 * committed bytes `s`. Exactly one of the two is moved per comparison, so each case names a
 * single independent variable.
 */
async function applyRun(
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
    })
    await f.compress([], "R1", "R2", false, summary)
    const op = f.state.stagedOps[0] as StagedCompressOperation
    // CP-ctx-058 L6b — the carried placeholder `p` this file perturbs was the LEGACY one
    // (`legacyTokens.summary`), retired by §5.5 row 3. `newSummaryTokens` is the surviving
    // ordinary placeholder and plays exactly the same role: it is carried on the staged op, it
    // feeds the staged-placeholder arm `r - p`, and it is absent from the bound-real arm `r - s`.
    // The contract at the top of this file is arithmetic, not currency-specific, so it transfers
    // unchanged. `plannedDelta` stays untouched here for the same reason it always did — it is a
    // scalar frozen at staging, not the carried placeholder.
    const plannedBefore = op.plannedDelta
    const placeholderBefore = op.newSummaryTokens
    op.newSummaryTokens = placeholderBefore + placeholderShift
    assert.equal(op.plannedDelta, plannedBefore, "the frozen staged scalar is untouched")
    // PERTURBATION GUARD — the shift must actually be present on the operation the producer
    // reads. Without it, "the applied base did not move" could pass because nothing was ever
    // perturbed, which is the degenerate reading of this whole file.
    assert.equal(
        op.newSummaryTokens,
        placeholderBefore + placeholderShift,
        "the placeholder shift is present on the staged operation",
    )

    const applied = String(await f.execute())
    assert.equal(f.state.stagedOps.length, 0, `explicit execute applied the queue: ${applied}`)
    const record = f.state.outputAuthority.records[0]
    assert.equal(record.kind, "exact-compress")
    const originProof = (record as any).originProof
    assert.equal(originProof.kind, "bound-candidate")
    return {
        appliedBase: f.state.contextAwareness.lastTokenCount,
        fingerprint: originProof.originBoundFingerprint as string,
        realSummaryBytes: (record as any).storedSummary as string,
    }
}

describe("Gate C B2a — the bound fingerprint seals the arm an application applies", () => {
    it("a placeholder-only perturbation is INERT at the application seam (bound-real)", async () => {
        // SUPERSEDES the pre-L5b assertion that this perturbation moves the applied L base.
        // Duty preserved and re-pointed: the discriminating perturbation is now `s`, below.
        const registry = await counters()
        const baseline = await applyRun(registry, 0)
        const shifted = await applyRun(registry, 250)

        assert.equal(
            baseline.appliedBase,
            shifted.appliedBase,
            "the application consumes r - s, so the staged placeholder cannot move the applied base",
        )
        assert.equal(
            baseline.realSummaryBytes,
            shifted.realSummaryBytes,
            "committed bytes are held fixed, so this case varies the placeholder alone",
        )
        // ⚠ CP-ctx-058 L6b — MEASURED, AND IT CORRECTS THIS CASE'S SECOND CLAIM. The equality
        // asserted here ("with the applied arithmetic unmoved, the sealed identity must not move
        // either") was true of the LEGACY placeholder and is FALSE of the ordinary one: the same
        // perturbation leaves the applied base identical (asserted above) while the digest moves.
        //
        // The asymmetry is real and PRE-EXISTING, not introduced here. The v6 payload's
        // `legacyPathEffects` carried bound-real figures only, so a legacy-p shift could not reach
        // it; the ordinary side of the payload has always been finer, and this file never
        // perturbed the ordinary placeholder, so it could not observe that.
        //
        // It is not a defect, and the reason is in `fingerprints.ts`'s own standing property: a
        // bound fingerprint is WRITE-ONCE PROVENANCE — one production call site, every read a
        // write or a shape check, "nothing recomputes a bound fingerprint; nothing compares a
        // stored one against a fresh one". A digest finer than the applied arithmetic therefore
        // has no behavioural consequence, and the duty this file exists for is the DISCRIMINATING
        // direction — different applied arithmetic must not share an identity — which the case
        // below still establishes.
        assert.notEqual(
            baseline.fingerprint,
            shifted.fingerprint,
            "the seal covers CANDIDATE identity, which includes the staged placeholder, so it is " +
                "strictly finer than the applied arithmetic",
        )
    })

    it("a COMMITTED-SUMMARY perturbation moves the applied base AND the sealed identity", async () => {
        // The seal's live discriminator, and the confusable positive for the case above: if the
        // harness could not move the applied base at all, that case would pass vacuously.
        const registry = await counters()
        const baseline = await applyRun(registry, 0)
        const longer = await applyRun(registry, 0, `${SUMMARY} ${"EXTENDED BODY ".repeat(40)}`)

        // FIXTURE GUARD — the committed bytes must genuinely differ, or the assertions below
        // describe a perturbation that never happened.
        assert.notEqual(
            baseline.realSummaryBytes,
            longer.realSummaryBytes,
            "the committed summary bytes must actually differ between the two runs",
        )
        assert.notEqual(
            baseline.appliedBase,
            longer.appliedBase,
            "a larger committed summary means a smaller real saving, so the applied base moves",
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
        const first = await applyRun(registry, 0)
        const second = await applyRun(registry, 0)

        assert.equal(first.appliedBase, second.appliedBase)
        assert.equal(first.fingerprint, second.fingerprint)
    })
})

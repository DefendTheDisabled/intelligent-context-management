import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import {
    applyOverflowProtection,
    projectOverflow,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import type { WithParts } from "../lib/state/types.js"

/**
 * Gate C re-audit — R4: an already-withheld output that subsequently becomes ordinarily managed
 * must be sent as its MANAGED form, in this request's bytes.
 *
 * THE SEQUENCE IS REACHABLE THROUGH PUBLIC TOOLS even though neither body tool can target a
 * withheld output (§7.6.1): compress compound-preserves a sibling in the same message, and exact
 * binding writes a `compress-induced` prune of the retained parent's OTHER outputs. So the
 * mutation arrives at an occurrence transport had already hidden.
 *
 * THE PRE-FIX FAILURE, stated as the two correct decisions that composed wrongly. Withholding
 * outranks the revision in AM-5 precedence, so the canonical table reported
 * `external-bodyless{overflow-withheld}` and `modelPartDispositionFor` left the host raw bytes in
 * place for a notice writer. The reapply walk then read the UNWITHHELD table, saw `journal-prune`,
 * concluded the record was obsolete, deleted it — and continued without rendering anything. The
 * provider received 48,000 characters of raw body, and new candidacy could not take it back
 * (`candidateOverflowRecoverable` is false for a managed form). Both sides were locally right;
 * the handoff left one request's bytes unowned.
 *
 * WHAT THIS PINS is therefore a BYTE claim plus its accounting twin, not a registry claim: the
 * pre-fix run also cleared `overflowWithheldCallIds`, so asserting the registry proves nothing.
 */

const ID = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

/** 48,000 characters — large enough that raw-vs-stub cannot be a rounding difference. */
const LARGE_BODY = "RAW LARGE WITHHELD BODY ".repeat(2000)

/** The modern M != L registry, so the projection base travels the ordinary/legacy pair the
 *  production overflow path actually uses (`getProjectionBase` reads the legacy counterpart
 *  whenever the count is `derived`, which the first overflow event makes it). */
async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: ID, ordinaryCounters: registry })
    f.state.modelContextLimit = f.state.modelInputLimit = 50_000
    f.state.contextAwareness.usableCapacity = 50_000
    setContextCount(f.state, {
        count: 49_999,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    const part: any = f.raw
        .find((m) => m.info.id === "P")!
        .parts.find((p: any) => p.callID === "bodyBB")!
    part.state.output = LARGE_BODY
    return f
}

type Scenario = {
    shown: string
    stillWithheld: boolean
    growth: number
    projected: number
    inducedForm: string | undefined
    /**
     * CP-ctx-058 §5.3 step 4 — THE MECHANISM, captured so the scenario split below is pinned to
     * its cause rather than to a pair of bare numbers. Once the certified closure is valued, the
     * two runs recover different amounts (the control prunes a 48,000-character raw body; the
     * withheld run prunes a notice), so they can reach different withholding decisions — and a
     * test that asserted only the totals could not say which.
     */
    triggered: boolean
    newlyWithheld: number
    /**
     * `keepAA`'s PRESENTED form — the actual cause of the two runs' content-term difference.
     * `bodyBB` renders as the identical induced stub in both scenarios, so it cannot be the 15
     * tokens; `keepAA` can, because it is raw in one run and already a notice in the other.
     */
    keepAAShown: string
}

/**
 * One production-order step: queue application is already done by `execute`, then canonical
 * render, then overflow presentation — with the SAME returned unwithheld resolver the transform
 * hands over (`hooks.ts`: applyManagement -> applyOverflowProtection).
 */
async function runScenario(withheld: boolean): Promise<Scenario> {
    const f = await fixture()

    if (withheld) {
        // The real overflow producer selects and withholds. No hand-seeded overlap.
        const first = structuredClone(f.raw) as WithParts[]
        const snap = applyManagement(f.state, f.logger, f.config, first)
        applyOverflowProtection(
            f.state,
            f.logger,
            f.config,
            first,
            snap.view.omittedMessageIds,
            classifyAsyncCallbacks(f.raw),
            snap.resolveUnwithheldActive,
        )
        assert.equal(
            f.state.overflowWithheldCallIds.has("bodyBB"),
            true,
            "fixture: the actual overflow producer withheld bodyBB",
        )
        const presented: any = first
            .flatMap((m) => m.parts)
            .find((p: any) => p.callID === "bodyBB")
        assert.ok(
            !presented.state.output.includes("RAW LARGE"),
            "fixture: the withheld request already carried a notice rather than the raw body",
        )
    }

    // Compress P..P compound-preserving keepAA: P is retained, so bodyBB takes an exact
    // surviving-parent (`compress-induced`) prune effect while its message stays in view.
    const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
    assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 300)})`)
    const applied: any = await f.execute(true)
    assert.ok(!applied?.isError, `fixture: execute applied (${JSON.stringify(applied)?.slice(0, 300)})`)

    const next = structuredClone(f.raw) as WithParts[]
    const snap = applyManagement(f.state, f.logger, f.config, next)
    const inducedForm = snap.resolveUnwithheldActive().get("bodyBB")?.kind
    const result = applyOverflowProtection(
        f.state,
        f.logger,
        f.config,
        next,
        snap.view.omittedMessageIds,
        classifyAsyncCallbacks(f.raw),
        snap.resolveUnwithheldActive,
    )
    const shown: string = (
        next.flatMap((m) => m.parts).find((p: any) => p.callID === "bodyBB") as any
    ).state.output

    // The projection term that counts message content, measured in the mode that counts EVERY
    // part of every in-view message. `fullProjectionRequired` is the transition's own instruction
    // for "no reading may anchor growth this step" (PA-3), so this is the production path rather
    // than a test-only counting mode. Without it the anchor sits after P and the restored raw
    // body is invisible to the projection — which is precisely why the byte assertion above
    // cannot be replaced by a projection assertion, and why both belong here.
    f.state.overflowBoundEffects = {
        ...(f.state.overflowBoundEffects as any),
        fullProjectionRequired: true,
    } as any
    const projection = projectOverflow(
        f.state,
        f.config,
        next,
        snap.view.omittedMessageIds,
        resolveStepOverflowCounter(f.state, f.config, next),
    )
    assert.ok(projection, "fixture: the projection resolves")

    return {
        shown,
        stillWithheld: f.state.overflowWithheldCallIds.has("bodyBB"),
        growth: projection!.components.postReadingGrowth,
        projected: result.projectedAfter,
        inducedForm,
        triggered: result.triggered,
        newlyWithheld: result.withheldCount,
        keepAAShown: (
            next.flatMap((m) => m.parts).find((p: any) => p.callID === "keepAA") as any
        ).state.output,
    }
}

describe("Gate C2 R4 — withheld-then-managed renders the managed form", () => {
    it("sends the managed stub, not host raw, in the request that retires the withholding", async () => {
        const scenario = await runScenario(true)

        assert.equal(
            scenario.inducedForm,
            "journal-prune",
            "fixture: the exact induced effect exists on the unwithheld table",
        )
        assert.equal(
            scenario.shown.includes("RAW LARGE"),
            false,
            "management must win in the bytes sent THIS step, not merely in the cleared registry; " +
                `rendered ${scenario.shown.length} characters`,
        )
        assert.ok(
            scenario.shown.length < 200,
            `the rendered form is the prune stub, got ${scenario.shown.length} characters`,
        )
        assert.equal(
            scenario.stillWithheld,
            false,
            "the obsolete withholding record is retired in the same step",
        )
    })

    it("CONTROL never-withheld: the identical compress renders the identical stub", async () => {
        const control = await runScenario(false)
        assert.equal(control.inducedForm, "journal-prune", "control: the same induced effect exists")
        assert.equal(control.shown.includes("RAW LARGE"), false, "control: never raw")

        const withheld = await runScenario(true)
        assert.equal(
            withheld.shown,
            control.shown,
            "a prior withholding must not change what management renders",
        )
    })

    it("the overflow projection counts the managed form, not the restored raw body", async () => {
        const control = await runScenario(false)
        const withheld = await runScenario(true)

        // ⚠ SUPERSEDED EXPECTATION, with its duty preserved rather than relaxed.
        //
        // This assertion used to be `withheld.growth === control.growth` (both 417). It was
        // correct while the certified closure was UNVALUED, and CP-ctx-058 §5.3 step 4 makes the
        // two runs legitimately differ. Measured in both directions, by zeroing the closure and
        // re-running:
        //
        //            | closure unvalued              | closure valued
        //   control  | g 417, triggered TRUE,  w 1   | g 432, triggered false, w 0
        //   withheld | g 417, triggered false, w 0   | g 417, triggered false, w 0
        //
        // THE CAUSE. In the control run `bodyBB` is a 48,000-character RAW body, so valuing the
        // closure recovers its true cost (~17,992) and the projection falls far enough that
        // overflow no longer triggers — `keepAA` is therefore never newly withheld, survives into
        // the presented set, and the content term rises 417 -> 432. In the withheld run `bodyBB`
        // is already presented as its ~113-token NOTICE, so the same closure is worth only ~102;
        // the projection barely moves and nothing changes.
        //
        // THE DIVERGENCE IS THE EVIDENCE, which is why it is pinned rather than smoothed away. If
        // a withheld sibling were priced at its hidden raw body instead of its notice, this run
        // would have moved by ~17,992 too, BOTH runs would have flipped together, and the old
        // equality would still have passed while the accounting was wrong.
        assert.equal(control.growth, 432, "control: keepAA survives, so its content is counted")
        assert.equal(withheld.growth, 417, "withheld: the notice is worth ~102, so nothing moves")
        assert.deepEqual(
            { triggered: control.triggered, newlyWithheld: control.newlyWithheld },
            { triggered: false, newlyWithheld: 0 },
            "control: the corrected recovery means overflow does not withhold at this step",
        )
        assert.deepEqual(
            { triggered: withheld.triggered, newlyWithheld: withheld.newlyWithheld },
            { triggered: false, newlyWithheld: 0 },
            "withheld: unchanged — the existing notice is retained, not re-withheld",
        )

        // THE CAUSAL CONTRAST (audit gap 3). The assertions above pin the two END STATES; these pin
        // WHY they differ, which is what makes the split explanatory rather than merely recorded.
        //
        // `bodyBB` renders as the IDENTICAL induced stub in both runs — the sibling-rendering test
        // above asserts exactly that — so it cannot account for the 15-token difference. `keepAA`
        // can, and does: the control never withholds it, so its raw body is counted; the withheld
        // run already replaced it with a notice during that run's FIRST overflow pass, and
        // `newlyWithheld: 0` means the notice is retained rather than re-issued.
        assert.ok(
            control.keepAAShown.includes("RAW keepAA"),
            `control: keepAA must remain RAW, so its full content is what the projection counts ` +
                `(got ${control.keepAAShown.length} characters)`,
        )
        assert.ok(
            !withheld.keepAAShown.includes("RAW keepAA"),
            `withheld: keepAA must already be its NOTICE, which is why the same message set costs ` +
                `less here (got ${withheld.keepAAShown.length} characters)`,
        )
        assert.notEqual(
            control.keepAAShown,
            withheld.keepAAShown,
            "and the two presented forms genuinely differ — the located cause of the 15 tokens",
        )
        // THE ORIGINAL DUTY, preserved in a form that survives the split: the projection must not
        // be blind to the 48,000 characters it is about to send. That defect showed as the two
        // content terms differing by ROUGHLY THE RAW BODY (~12,000 tokens). The legitimate
        // difference is 15.
        assert.ok(
            Math.abs(withheld.growth - control.growth) < 1_000,
            `the content terms must not differ by a restored raw body ` +
                `(withheld ${withheld.growth} vs control ${control.growth})`,
        )
    })
})

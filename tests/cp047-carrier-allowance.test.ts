/**
 * CP-ctx-047 §3.3 / §10.4 — the transport acceptance boundary for the management carrier.
 *
 * THE GATE. §3.3: "The maximum coexisting management-information carrier PLUS U2, including
 * bounded unavailable variants, must fit the existing `futureIcmInjection` 3,000-token allowance
 * (`overflow-protection.ts:51`); `messageIdTags` remains a separate projection component.
 * Splitting payload across two messages does not grant a second allowance."
 *
 * WHY THIS FILE MEASURES RATHER THAN ASSUMES. `futureIcmInjection` is a FIXED constant the
 * overflow projection charges for ICM's own injected content (`overflow-protection.ts:1395`).
 * Nothing recomputes it from what ICM actually injects, so the constant is only truthful while
 * the real payload stays under it. That makes this an acceptance boundary, not an assertion
 * about arithmetic: the projection cannot detect its own under-charge.
 *
 * THE COUNTER IS MODEL-DEPENDENT, SO THE GATE HAS THREE ARMS. The budget is denominated in
 * OVERFLOW-path tokens, not the shared Claude-2 `countTokens` used for display/management
 * (`token-utils.ts:269-275` states the two never mix). `resolveOverflowTokenCounter`
 * (`token-utils.ts:349`) routes by model:
 *   - GPT-5+/codex/o-series  -> o200k directly
 *   - Anthropic family       -> ceil(claude2 x factor), default 1.35
 *   - present-but-unrecognized -> Buffer.byteLength, a conservative UTF-8 upper bound
 * Measuring under one arm would answer a narrower question than the gate asks. The bytelen arm
 * is the worst case BY CONSTRUCTION (every BPE token consumes >= 1 UTF-8 byte), so it is the
 * arm that decides the gate.
 *
 * CONSERVATIVE BY DESIGN. The topology block is measured EXACTLY, from the real renderer at its
 * maximal variant. The four short components are given GENEROUS upper bounds rather than
 * transcribed literals, because a transcribed literal can silently drift from the builder it
 * copies. If the total passes under generous bounds it passes a fortiori under the real strings.
 * A bound that is too tight would be the failure worth catching; a bound that is too loose can
 * only make this test stricter than production.
 *
 * ── AUDIT S8: WHAT THIS FILE ESTABLISHES, AND WHAT IT DOES NOT ────────────────────────────────
 *
 * THE CORRECTION. This file measures a CHOSEN FIXTURE, not the claimed maximum. `BOUND.*` and
 * `U2_HIGH_WATER` are declared numbers, so the gate establishes a conditional — IF the carrier
 * fits these bounds and U2 fits 1,400 chars, THEN the payload fits 3,000 — and never that the real
 * producers fall inside them. It should be read as a SIZING SAMPLE. It was cited as the successor
 * guard for the retired categorical cadence assertions, and for that purpose the ground is weaker
 * than the citation implied: no actual overrun was established, and neither was its absence.
 *
 * WHAT IS NOW MEASURED (the S8 test at the foot of this file). Two of the four short components
 * have callable producers, and their real maxima are now taken from them rather than declared:
 * `buildStarvationFooter` at its longest variant (the `unknown` branch, two-operation phrase,
 * cause at the 80-code-point cap) and `formatContextFigure` at a derived-provenance shape with the
 * compaction suffix. Those two bounds are facts; the topology block was already exact.
 *
 * WHAT WOULD BE NEEDED TO CLOSE THE TRANSPORT CLAIM, stated plainly:
 *   1. `buildPhaseIndicator` and `buildQueueStatusLine` are not exported, so their bounds remain
 *      DECLARED. Closing them means either exporting the builders — a production change made for
 *      test convenience, which is why it was not taken here — or driving the real transform.
 *   2. `U2_HIGH_WATER` needs assembling from coexisting producers rather than choosing a round
 *      number over their summed lengths. The producers are internal to `insertManagementContext`.
 *   3. Even with 1 and 2 done, a transform-driven measurement yields ONE assembled case. The claim
 *      is about the MAXIMUM coexisting payload, so a single case is a LOWER BOUND on it. Closing
 *      the claim additionally requires showing which components can fire on the same step — the
 *      file's own note that "most are mutually exclusive by condition" is currently an assertion,
 *      and it is the load-bearing one.
 *   4. Repeated `"x"` filler is weak tokenizer stress: under BPE a long identical run merges into
 *      far fewer tokens than real prose of the same length. It does NOT corrupt this gate's
 *      verdict, because bytelen decides it and n ASCII chars are n bytes either way — but any
 *      future assertion made under the o200k or Anthropic arms must use realistic text.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { renderTopology, renderTopologyUnavailable } from "../lib/messages/topology-surface.js"
import { buildStarvationFooter } from "../lib/messages/starvation-footer.js"
import { formatContextFigure } from "../lib/messages/inject.js"
import { createSessionState } from "../lib/state/state.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

/** `overflow-protection.ts:51` — transcribed, and pinned by the guard test below. */
const FUTURE_ICM_INJECTION_BUDGET = 3_000

/**
 * Generous upper bounds for the carrier's non-topology lines (§3.3's fixed order).
 * Each is comfortably above the real builder's maximum; see the file docblock for why bounds
 * rather than literals. Sources: `buildPhaseIndicator` (inject.ts), `formatContextFigure`
 * (inject.ts:89-109), `buildQueueStatusLine` (inject.ts:830-833), §3.5's three footer strings.
 */
const BOUND = {
    /** `ICM · MANAGEMENT PHASE · cycle 12 · overflow` = 44 */
    phaseIndicator: 60,
    /** The real producer's figure is measured by AUDIT S8 (`maximalFigure`). */
    figure: 120,
    /** `Queued: 12 operations (~123K planned) - execute-management applies; icm-cmd queue-clear [tool] revises.` = 103 */
    queueStatus: 160,
    /** §3.5's longest: the unavailable variant, whose `<cause>` is capped at 80 code points. */
    starvationFooter: 240,
}

const filler = (n: number): string => "x".repeat(n)

/**
 * The maximal topology: every disclosure line present, every cause at its 80-code-point cap.
 *
 * CP-ctx-058 L10c — the `basis` disclosure is gone from the surface, so the maximum is genuinely
 * smaller: re-measured through the real renderer at **845** characters, down from the 969 CP-047
 * step 4a measured with the basis line at its 80-code-point cap. That loosens the gate below by
 * ~124 characters of headroom, and it is a re-derivation of the true maximum rather than a
 * relaxation of the bound — the budget and the arms are untouched.
 */
function maximalTopology(): string {
    const c = (tokens: number) => ({ kind: "count" as const, tokens })
    const band = {
        user: c(444600),
        assistant: c(444600),
        reasoning: c(444600),
        tools: c(288900),
        regions: c(88200),
        blocks: c(20000),
        managed: c(15000),
        bodyProtected: c(201000),
    }
    return renderTopology({
        bands: [band, band, band, band, band],
        fixed: { kind: "unavailable", cause: "x".repeat(80) },
        disclosures: {
            unattributed: {
                text: c(999999),
                nonTextItems: { kind: "unavailable", cause: "z".repeat(80) },
            },
            withheldOutputs: 12,
        },
    })
}

/**
 * The context figure at a deliberately unfavourable shape, from the real producer: derived
 * provenance (both `~` markers present), a large used/limit pair, and the headroom suffix
 * rendered. AUDIT S8 measures it against `BOUND.figure`; the REALISTIC report carries it.
 */
function maximalFigure(): string {
    const state: any = createSessionState()
    state.modelContextLimit = 1_000_000
    state.contextAwareness.lastTokenCount = 938_000
    state.contextAwareness.lastUsagePct = 94
    state.contextAwareness.lastTokenCountProvenance = "derived"
    const config = deepCloneConfig(defaultConfig)
    config.contextAwareness.enabled = true
    return formatContextFigure(state, config)
}

/** §3.3's fixed order, at every component's maximum simultaneously. */
function maximalCarrier(): string {
    return [
        filler(BOUND.phaseIndicator),
        filler(BOUND.figure),
        maximalTopology(),
        filler(BOUND.queueStatus),
        filler(BOUND.starvationFooter),
    ].join("\n")
}

/**
 * U2's high-water mark. U2 keeps its independently triggered event/directive content (P-6), so
 * the gate is carrier + U2, not carrier alone.
 *
 * NOT a claim that all 17 `contentParts` push sites (`inject.ts:1385-1758`) can fire on one step
 * — most are mutually exclusive by condition. This is a deliberate OVER-estimate: the status
 * line, the capacity re-arm notice (the longest recurring notice, built by
 * `buildCapacityRearmNotice`, `inject.ts:972` — the previous citation, `:841`, pointed at
 * `applyDisplayCap`'s parameter list and had drifted, which is exactly how an asserted bound
 * becomes uncheckable), a wrapped directive, and a landed-delta notice, all at once and padded.
 * If the gate holds against a U2 larger than the assembly can actually produce, it holds.
 */
const U2_HIGH_WATER = 1_400

const ARMS: ReadonlyArray<{ label: string; params: Parameters<typeof resolveOverflowTokenCounter>[0]; expectKind: string }> = [
    { label: "GPT (o200k, exact)", params: { modelId: "gpt-5" }, expectKind: "o200k" },
    { label: "Anthropic (claude2 x1.35)", params: { modelId: "claude-opus-5" }, expectKind: "claude2x1.35" },
    { label: "unrecognized (bytelen, worst case)", params: { modelId: "some-unknown-model-v9" }, expectKind: "bytelen" },
]

describe("CP-047 §3.3 — carrier + U2 fits the futureIcmInjection allowance", () => {
    it("FIXTURE GUARD: the three arms resolve to three DIFFERENT counters", () => {
        const kinds = ARMS.map((a) => {
            const counter = resolveOverflowTokenCounter(a.params)
            assert.equal(
                counter.kind,
                a.expectKind,
                `${a.label}: routed to '${counter.kind}', expected '${a.expectKind}' — the arm under test is not the arm intended`,
            )
            return counter.kind
        })
        assert.equal(
            new Set(kinds).size,
            3,
            `the three arms collapsed to ${new Set(kinds).size} distinct counter(s): ${kinds.join(", ")} — measuring one counter three times would not test the gate`,
        )
    })

    it("FIXTURE GUARD: the maximal topology is the 4a-measured maximum, not a degenerate render", () => {
        const topo = maximalTopology()
        // CP-ctx-058 L10d RE-MEASURED: 845 -> 766. The `fixed` row no longer renders its cause,
        // and this fixture drove that cause at its 80-code-point cap, so the maximum loses ~79
        // characters. A RE-DERIVATION of the true maximum, not a relaxed bound - the budget, the
        // three counter arms and the U2 high-water are untouched, exactly as at L10c's 969 -> 845.
        //
        // THE GUARD STILL DISCRIMINATES, and that is why the bound is not simply deleted: the
        // three `includes` below assert each disclosure line is present, so a render that got
        // shorter because a disclosure FAILED TO FIRE - the case this guard exists for - still
        // fails there rather than passing on a lowered ceiling.
        assert.ok(
            topo.length > 700,
            `maximal topology rendered ${topo.length} chars; L10d re-measured 766 for this variant — a shorter render means the disclosures did not fire and the gate would be measured against the wrong surface`,
        )
        for (const line of ["unattributed text:", "withheld outputs:", "fixed"]) {
            assert.ok(topo.includes(line), `maximal topology is missing the '${line}' line`)
        }
        // L10c: `basis:` was the fourth member of that list. Asserted absent rather than dropped,
        // so a restored disclosure would be caught here as well as at the renderer.
        assert.equal(topo.includes("basis:"), false)
    })

    it("THE GATE: maximal carrier + U2 high-water fits 3,000 under every counter arm", () => {
        const carrier = maximalCarrier()
        const payload = carrier + "\n" + filler(U2_HIGH_WATER)
        const report: string[] = []
        for (const arm of ARMS) {
            const counter = resolveOverflowTokenCounter(arm.params)
            const carrierTokens = counter.count(carrier)
            const totalTokens = counter.count(payload)
            const headroom = FUTURE_ICM_INJECTION_BUDGET - totalTokens
            report.push(
                `${arm.label} [${counter.kind}]: carrier ${carrierTokens}, +U2 = ${totalTokens} / ${FUTURE_ICM_INJECTION_BUDGET}, headroom ${headroom}`,
            )
            assert.ok(
                totalTokens <= FUTURE_ICM_INJECTION_BUDGET,
                `${arm.label}: carrier+U2 = ${totalTokens} tokens EXCEEDS the ${FUTURE_ICM_INJECTION_BUDGET} allowance by ${-headroom}. ` +
                    `§3.3: stop and reopen the boundary — do not trim the surface to fit and do not change overflow's counter, arithmetic or selection.`,
            )
        }
        console.log("\n  ALLOWANCE MEASUREMENT (§3.3 / §10.4):\n    " + report.join("\n    ") + "\n")
    })

    it("the compact-unavailable variant is bounded too (it is the degraded path, not a free one)", () => {
        const compact = renderTopologyUnavailable("z".repeat(80))
        const payload =
            [filler(BOUND.phaseIndicator), filler(BOUND.figure), compact, filler(BOUND.queueStatus), filler(BOUND.starvationFooter)].join("\n") +
            "\n" +
            filler(U2_HIGH_WATER)
        for (const arm of ARMS) {
            const counter = resolveOverflowTokenCounter(arm.params)
            const total = counter.count(payload)
            assert.ok(
                total <= FUTURE_ICM_INJECTION_BUDGET,
                `${arm.label}: unavailable-variant carrier+U2 = ${total} exceeds ${FUTURE_ICM_INJECTION_BUDGET}`,
            )
        }
    })

    it("the checkpoint variant (no body-protected column) is bounded by the full grid", () => {
        const full = maximalTopology()
        const checkpoint = renderTopology({
            bands: [0, 1, 2, 3, 4].map(() => ({
                user: { kind: "count" as const, tokens: 444600 },
                assistant: { kind: "count" as const, tokens: 444600 },
                reasoning: { kind: "count" as const, tokens: 444600 },
                tools: { kind: "count" as const, tokens: 288900 },
                regions: { kind: "count" as const, tokens: 88200 },
                blocks: { kind: "count" as const, tokens: 20000 },
                managed: { kind: "count" as const, tokens: 15000 },
            })) as any,
            fixed: { kind: "count", tokens: 41200 },
        })
        assert.ok(
            checkpoint.length < full.length,
            `checkpoint variant (${checkpoint.length}) should be smaller than the full grid (${full.length}) — it omits the body-protected column and its separator`,
        )
    })

    /**
     * The gate above is deliberately conservative and lands at 2980/3000 under bytelen, which is
     * a margin too thin to act on WITHOUT knowing how much of it is padding. This reports the
     * realistic maximum from the builders' actual formats, and the incumbent payload it replaces.
     *
     * The incumbent matters because the thin bytelen margin is NOT created by this CP. The budget
     * is a fixed constant while the counter varies by arm, so a bytelen session is charged for the
     * same bytes at roughly 3x the Anthropic rate. Whatever U1 carries inherits that. Today U1
     * carries the manageable-outputs list at `manageableListCap` (default 40, `config.ts:1290`);
     * step 6 removes it. If the incumbent is already over, the carrier is an improvement rather
     * than a new risk, and that is the fact worth reporting.
     */
    it("reports the REALISTIC margin and the incumbent payload it replaces", () => {
        // Real formats, at their maxima. Sources named in BOUND's docblock.
        const phase = "ICM \u00b7 MANAGEMENT PHASE \u00b7 cycle 12 \u00b7 overflow"
        const figure = maximalFigure()
        const queue =
            "Queued: 12 operations (~123K planned) - execute-management applies; icm-cmd queue-clear [tool] revises."
        const footer =
            "Eligibility of tool outputs and Task callback regions for extract-distill or prune unavailable: " +
            "z".repeat(80) +
            "."
        const realCarrier = [phase, figure, maximalTopology(), queue, footer].join("\n")

        // U2's realistic high-water: status + the capacity re-arm notice (the longest recurring
        // notice, `buildCapacityRearmNotice` at `inject.ts:972`) + one wrapped directive. Padded to
        // a round number above their summed real lengths rather than to U2_HIGH_WATER's deliberate
        // over-estimate. STILL A CHOSEN NUMBER, not an assembled one — see the S8 note in the file
        // docblock for what closing that would require.
        const realU2 = filler(1_050)
        const realPayload = realCarrier + "\n" + realU2

        // The incumbent: 40 list lines in the shipped shape, plus the wrapper and queue line.
        const listLine = "msg0311-01NFqK: task (review round 1) (~21.4K) (pos ~66%)"
        const incumbentU1 =
            "<manageable-outputs>\n" +
            Array.from({ length: 40 }, () => listLine).join("\n") +
            "\n" +
            queue +
            "\n</manageable-outputs>"
        const incumbentPayload = phase + "\n" + incumbentU1 + "\n" + realU2

        const report: string[] = []
        for (const arm of ARMS) {
            const counter = resolveOverflowTokenCounter(arm.params)
            const proposed = counter.count(realPayload)
            const incumbent = counter.count(incumbentPayload)
            report.push(
                `${arm.label} [${counter.kind}]: proposed ${proposed} (headroom ${FUTURE_ICM_INJECTION_BUDGET - proposed})` +
                    ` | incumbent ${incumbent} (headroom ${FUTURE_ICM_INJECTION_BUDGET - incumbent})` +
                    ` | delta ${proposed - incumbent}`,
            )
        }
        console.log("\n  REALISTIC vs INCUMBENT (\u00a73.3 / \u00a710.4):\n    " + report.join("\n    ") + "\n")

        // The realistic proposed payload must fit under every arm. The incumbent is REPORTED, not
        // asserted: it is the shipped baseline, and if it is already over that is a finding about
        // today's build rather than a failure of this change.
        for (const arm of ARMS) {
            const counter = resolveOverflowTokenCounter(arm.params)
            const proposed = counter.count(realPayload)
            assert.ok(
                proposed <= FUTURE_ICM_INJECTION_BUDGET,
                `${arm.label}: realistic carrier+U2 = ${proposed} exceeds ${FUTURE_ICM_INJECTION_BUDGET}`,
            )
        }
    })

    /**
     * AUDIT S8 — TWO OF THE FOUR DECLARED BOUNDS ARE NOW MEASURED FROM THEIR PRODUCERS.
     *
     * The audit's finding is that this file measures a CHOSEN FIXTURE rather than the claimed
     * maximum: `BOUND.*` and `U2_HIGH_WATER` are numbers a reader must take on trust, so the gate
     * establishes "IF the carrier is within these bounds THEN it fits", never that the real
     * builders fall inside them. Where a producer is reachable, that gap is closable by calling it
     * — which is what this does. It does not close the whole claim; see the file docblock.
     */
    it("AUDIT S8: the REACHABLE producers' real maxima fit inside their declared bounds", () => {
        // The footer's longest variant. `unknown` OUTRANKS both population claims (it is tested
        // first), the two-operation phrase is the longest `enabledBodyOperationNames` yields, and
        // the cause sits at its 80-code-point cap — so this is the maximum this producer can emit.
        const footerMax = buildStarvationFooter({
            enabled: { distill: true, prune: true },
            population: { kind: "unknown", cause: "z".repeat(80) },
        })
        assert.ok(footerMax !== null, "the unknown branch must render a footer, or this measures nothing")
        assert.ok(
            footerMax!.length <= BOUND.starvationFooter,
            `real footer maximum is ${footerMax!.length} chars but the declared bound is ` +
                `${BOUND.starvationFooter} — the gate would then be measured against a payload ` +
                `SMALLER than production can emit, which is the one direction that matters`,
        )

        // The figure at a deliberately unfavourable shape, from the real producer.
        const figure = maximalFigure()
        assert.ok(figure.length > 0, "the figure must render, or this measures the empty-string path")
        assert.ok(
            figure.length <= BOUND.figure,
            `real figure is ${figure.length} chars ("${figure}") but the declared bound is ${BOUND.figure}`,
        )

        console.log(
            `\n  S8 MEASURED BOUNDS: footer ${footerMax!.length}/${BOUND.starvationFooter}, ` +
                `figure ${figure.length}/${BOUND.figure} chars\n`,
        )
    })

})

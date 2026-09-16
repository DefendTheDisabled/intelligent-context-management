import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, toolPart } from "./cp054-production-fixture.js"
import {
    injectedModernRegistry,
    INJECTED_OPUS_ALIAS_IDENTITY,
} from "./cp058-injected-modern-registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import {
    applyOverflowProtection,
    resolveQueueCurrencyIdentity,
} from "../lib/messages/overflow-protection.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import {
    createCertifiedSiblingValuer,
    CertifiedClosurePresentationError,
} from "../lib/messages/certified-closure-valuation.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { prepareStagedQueue } from "../lib/state/staged-queue.js"
import { measureMessageTokenPairFor } from "../lib/tools/compress.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import type { WithParts } from "../lib/state/types.js"

/**
 * CP-ctx-058 §5.3 step 4 — THE CERTIFIED-CLOSURE SIBLING VALUATION, valued half.
 *
 * CI-1: a compress that compound-preserves one output leaves its parent standing and prunes that
 * parent's OTHER outputs. Until (b2-ii) NOTHING valued those: `computeLiveRemoved` counts removed
 * parents and consumed-block summaries only, so a batch reported its summary cost and none of the
 * body cost of the siblings it pruned.
 *
 * WHAT DISCRIMINATES HERE, stated so a later reader does not mistake bulk for coverage:
 *
 *  1. PARITY ALONE IS SATISFIED BY THE DEFECT. `credits.degraded === credits.bound` holds just as
 *     well when BOTH routes omit the closure — that is exactly the state this file's base commit
 *     was in. So every parity case below also PINS its value and asserts the closure is non-zero
 *     with its expected SIGN. (SAMS technique 4: an equality whose two sides degrade together.)
 *
 *  2. THE SIGN MUST BE TESTED IN BOTH DIRECTIONS. A large sibling yields a SAVING; a short one
 *     yields GROWTH, because the induced prune stub can exceed the body it replaces. Growth is the
 *     direction the transport floor cannot absorb, and a clamped valuer would pass a
 *     saving-only suite while silently discarding it.
 *
 *  3. A WITHHELD SIBLING IS THE REASON THE SEAM EXISTS. Its candidate-table form is
 *     `external-bodyless{overflow-withheld}` and `candidateValuationText` returns null, so a
 *     candidate-only valuer prices it at nothing — and a raw-body valuer prices it at bytes
 *     transport is NOT going to send. Only the presented NOTICE is correct.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

/** Large enough that a raw-versus-notice confusion cannot be a rounding difference. */
const LARGE_BODY = "RAW LARGE SIBLING BODY ".repeat(2000)

async function fixture(prepare?: (f: any) => void) {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 100_000,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    prepare?.(f)
    return f
}

/** Replace one output's body in place, before any management runs. */
function setBody(f: any, callID: string, output: string) {
    const part: any = f.raw
        .flatMap((m: any) => m.parts)
        .find((p: any) => p.callID === callID)
    assert.ok(part, `fixture: ${callID} exists`)
    part.state.output = output
}

/**
 * The certifier's own verdict for one staged compress, through the real producer.
 *
 * Single-homed because every case below needs it and a second spelling would be free to disagree
 * with the one the writers actually consume.
 */
async function certifyFor(f: any, op: any) {
    const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
    assert.ok(derived.valid, `fixture: the topology certifies (${derived.error?.message ?? ""})`)
    return derived
}

/** The certified sibling call IDs for one staged compress, asserted as a fixture premise. */
async function siblingsOf(f: any, op: any): Promise<string[]> {
    const derived = await certifyFor(f, op)
    return derived.topology.outputEffects
        .filter((e: any) => e.disposition === "surviving-revision")
        .map((e: any) => e.callId)
}

/**
 * Run one queue through BOTH application routes and report what each credited.
 *
 * `exact=true` is explicit execute (binds a commit); `exact=false` is the degraded/automatic
 * route. One staged plan, two routes, so a divergence is the routes' and not the plan's.
 */
async function bothRoutes(stage: (f: any) => Promise<void>) {
    const out: Record<string, { credit: number }> = {}
    for (const exact of [true, false]) {
        const f = await fixture()
        await stage(f)
        const before = f.state.stats.totalManageTokens as number
        await f.execute(exact)
        out[exact ? "bound" : "degraded"] = {
            credit: (f.state.stats.totalManageTokens as number) - before,
        }
    }
    return out
}

describe("CP-ctx-058 §5.3 step 4 — certified-closure sibling valuation", () => {
    describe("the valuer itself, driven directly", () => {
        it("prices a certified sibling at its PRESENTED form, signed, in both currencies", async () => {
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()

            // The certifier's own effects for a compress that retains P by preserving keepAA.
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 200)})`)
            const op: any = f.state.stagedOps.at(-1)
            const derived = await certifyFor(f, op)
            // PREMISE: there is exactly one certified sibling, and it is the large one.
            assert.deepEqual(
                await siblingsOf(f, op),
                ["bodyBB"],
                "fixture: keepAA is preserved, so bodyBB is the sibling",
            )

            const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
            // A 48,000-character body replaced by a short stub is a large SAVING, and both
            // currencies must carry it independently rather than one being relabelled.
            assert.ok(
                value.ordinary > 5_000,
                `a large sibling must price as a large saving, got ${value.ordinary}`,
            )
            assert.ok(
                value.legacy > 5_000,
                `and the legacy currency is counted by the legacy counter, got ${value.legacy}`,
            )
        })

        it("returns a genuine zero — never a silent one — when there is no certified sibling", async () => {
            const f = await fixture()
            f.ready()
            const value = createCertifiedSiblingValuer(f.state, f.raw)([])
            assert.deepEqual(value, { ordinary: 0, legacy: 0 })
        })

        it("FAILS CLOSED when a certified member's presented form cannot be resolved", async () => {
            const f = await fixture()
            f.ready()
            // A certified effect naming an occurrence that is not in the transcript at all: the
            // producer mints a revision for it, and no table can resolve a presented form. The
            // contrast that matters is against the zero above — an unresolvable member must NOT
            // come back as "valued at nothing".
            const valuer = createCertifiedSiblingValuer(f.state, f.raw)
            assert.throws(
                () =>
                    valuer([
                        {
                            callId: "no-such-call",
                            parentMessageId: "P",
                            disposition: "surviving-revision",
                        } as any,
                    ]),
                CertifiedClosurePresentationError,
                "an unresolvable member must fail closed, not credit zero",
            )
        })
    })

    describe("parity — one queue, two routes, one closure", () => {
        it("a LARGE sibling: both routes credit the same, and the closure is a saving", async () => {
            const routes = await bothRoutes(async (f) => {
                setBody(f, "bodyBB", LARGE_BODY)
                f.ready()
                const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
                assert.ok(!staged?.isError, "fixture: compress staged")
            })
            assert.equal(
                routes.degraded.credit,
                routes.bound.credit,
                "the two routes must credit one queue identically",
            )
            // PREMISE — the value is pinned, not merely equal. A large sibling dominates the
            // batch, so the credit must be far above what the summary alone could produce.
            assert.ok(
                routes.bound.credit > 5_000,
                `the closure must reach the credit, got ${routes.bound.credit}`,
            )
        })

        it("a SHORT sibling: the induced stub exceeds the body, and the GROWTH is carried", async () => {
            // THE DIRECTION A CLAMPING VALUER SILENTLY DISCARDS, asserted at the valuer rather
            // than through credit. Credit is `max(0, before − after)` per intent, so a growth term
            // can legitimately clamp to zero there — which would make a credit-only assertion
            // pass for a valuer that never carried the sign at all.
            const f = await fixture()
            setBody(f, "bodyBB", "x")
            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            const op: any = f.state.stagedOps.at(-1)
            const derived = await certifyFor(f, op)
            assert.deepEqual(
                derived.topology.outputEffects
                    .filter((e: any) => e.disposition === "surviving-revision")
                    .map((e: any) => e.callId),
                ["bodyBB"],
                "fixture premise: the short output is the certified sibling",
            )
            const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
            assert.ok(
                value.ordinary < 0,
                `a one-character body replaced by a stub is GROWTH, got ${value.ordinary}`,
            )
            assert.ok(
                value.legacy < 0,
                `and the legacy currency carries the same sign, got ${value.legacy}`,
            )

            // Parity still holds in this direction, through both real application routes.
            const routes = await bothRoutes(async (g) => {
                setBody(g, "bodyBB", "x")
                g.ready()
                const s: any = await g.compress([g.outputRef("keepAA")], "P", "P")
                assert.ok(!s?.isError, "fixture: compress staged")
            })
            assert.equal(
                routes.degraded.credit,
                routes.bound.credit,
                "parity holds in the growth direction too",
            )
        })
    })

    describe("withholding-aware presentation (D2b)", () => {
        it("prices an already-withheld sibling at its NOTICE, not its hidden raw body", async () => {
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.state.modelContextLimit = f.state.modelInputLimit = 50_000
            f.state.contextAwareness.usableCapacity = 50_000
            setContextCount(f.state, {
                count: 49_999,
                usagePct: 100,
                provenance: "measured",
                basis: { kind: "establish" },
                counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
            })

            // The REAL overflow producer selects and withholds — no hand-seeded registry.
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

            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            const op: any = f.state.stagedOps.at(-1)
            const derived = await certifyFor(f, op)
            assert.deepEqual(
                await siblingsOf(f, op),
                ["bodyBB"],
                "fixture premise: the WITHHELD output is the certified sibling",
            )

            const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)

            // THE DEFINING ASSERTION. The raw body is ~48,000 characters — thousands of tokens.
            // The presented form is a short notice. If this priced the hidden raw body, the
            // saving would be in the thousands; priced at the notice it is small.
            assert.ok(
                value.ordinary < 1_000,
                `a withheld sibling must price at its NOTICE, not its hidden raw body ` +
                    `(got ${value.ordinary}; the raw body is worth thousands)`,
            )
            // And it is genuinely valued rather than skipped: the notice still costs more than
            // the stub that replaces it, so the term is a real, non-zero saving.
            assert.ok(
                value.ordinary > 0,
                `the notice is still larger than the induced stub, got ${value.ordinary}`,
            )
        })
    })

    describe("the term's CURRENCY is discriminated (audit gap 2)", () => {
        /**
         * Astra's audit found the committed sibling tests could not tell the two currencies apart.
         * `gatec6`'s complete-part prices are ordinary 123 -> 11 and legacy 122 -> 10: the counters
         * differ by one primitive token per body, but that offset CANCELS in `before - after`, so
         * both deltas are 112. Independently copying ordinary into legacy in the evaluator — and the
         * reverse — therefore survived all 4,224 tests. The CI-1 fixture cannot help either: it
         * genuinely resolves to legacy (`unknown-provider/unknown-model/null`), which is why -8/-8
         * is correct there rather than a collapse, but equal-by-construction cannot discriminate.
         *
         * THE FIX IS A SCALING RULE, NOT A LARGER OFFSET. Ordinary is pinned to exactly TWICE
         * legacy on every body, so the relationship survives subtraction:
         * `ΔE = 2 · Δlegacy` for any sibling, whatever its size. That is asserted as a
         * RELATIONSHIP rather than a pair of magic numbers, so the case keeps discriminating if the
         * fixture's bodies ever change — and any mutation that copies one currency over the other
         * collapses `ΔE = 2 · Δlegacy` into `ΔE = Δlegacy` and dies.
         */
        const DOUBLE_LEGACY = (text: string): number => 2 * LEGACY_BODY_COUNTER.count(text)

        async function doubledFixture() {
            const { registry } = await injectedModernRegistry({ primitive: DOUBLE_LEGACY })
            const f = productionFixture({
                identity: INJECTED_OPUS_ALIAS_IDENTITY,
                ordinaryCounters: registry,
            })
            setContextCount(f.state, {
                count: 100_000,
                usagePct: 10,
                provenance: "measured",
                basis: { kind: "establish" },
                counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
            })
            return f
        }

        it("values a sibling in TWO currencies whose deltas are unequal by construction", async () => {
            const f = await doubledFixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            const op: any = f.state.stagedOps.at(-1)
            assert.deepEqual(
                await siblingsOf(f, op),
                ["bodyBB"],
                "fixture premise: exactly one certified sibling",
            )

            const derived = await certifyFor(f, op)
            const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)

            // THE DISCRIMINATING PREMISE, asserted before anything downstream is believed.
            assert.notEqual(
                value.ordinary,
                value.legacy,
                "the fixture must make the two currencies genuinely distinguishable",
            )
            assert.ok(value.legacy > 0, `legacy must be a real saving, got ${value.legacy}`)
            assert.equal(
                value.ordinary,
                2 * value.legacy,
                "ordinary is pinned to exactly twice legacy, so a copied currency cannot pass",
            )
        })

        it("carries BOTH currencies through to the applied arm, still unequal", async () => {
            const f = await doubledFixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            assert.deepEqual(
                await siblingsOf(f, f.state.stagedOps.at(-1)),
                ["bodyBB"],
                "fixture premise: exactly one certified sibling",
            )
            await f.execute(true)

            const executed = f.events.find((e: any) => e.message === "Queue executed")
            assert.ok(executed, "fixture: the queue executed")
            const fields = executed.fields as any
            // The legacy arm is counted by the legacy counter, never the ordinary number under a
            // legacy label (§5.4: "no number from X is reported solely as Y").
            assert.notEqual(
                fields.preAnchorDelta,
                fields.legacyPreAnchorDelta,
                "the applied arm must report two genuinely separate currencies",
            )
            assert.ok(
                fields.preAnchorDelta > fields.legacyPreAnchorDelta,
                `the doubled ordinary counter must exceed legacy, got ` +
                    `${fields.preAnchorDelta} vs ${fields.legacyPreAnchorDelta}`,
            )
        })

        it("parity holds in both currencies across the two routes", async () => {
            const credits: Record<string, number> = {}
            const legacyDeltas: Record<string, number> = {}
            for (const exact of [true, false]) {
                const f = await doubledFixture()
                setBody(f, "bodyBB", LARGE_BODY)
                f.ready()
                const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
                assert.ok(!staged?.isError, "fixture: compress staged")
                const before = f.state.stats.totalManageTokens as number
                await f.execute(exact)
                const key = exact ? "bound" : "degraded"
                credits[key] = (f.state.stats.totalManageTokens as number) - before
                const executed = f.events.find((e: any) => e.message === "Queue executed")
                // `legacyPlannedTokens`, NOT `legacyTotalDelta` — the latter does not exist on this
                // log line, and the premise assertion below is what caught the wrong name rather
                // than letting `undefined === undefined` pass as agreement.
                legacyDeltas[key] = (executed?.fields as any)?.legacyPlannedTokens
            }
            assert.equal(credits.degraded, credits.bound, "ordinary credit agrees across routes")
            assert.equal(
                legacyDeltas.degraded,
                legacyDeltas.bound,
                "and so does the LEGACY total, which is the currency the committed tests could not see",
            )
            assert.ok(
                Number.isFinite(legacyDeltas.bound) && legacyDeltas.bound !== 0,
                `premise: the legacy delta is non-zero, got ${legacyDeltas.bound}`,
            )
        })
    })

    describe("the anchor partition actually consumed", () => {
        it("lands the closure on the intent's OWN side, in both currencies", async () => {
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            assert.deepEqual(
                await siblingsOf(f, f.state.stagedOps.at(-1)),
                ["bodyBB"],
                "fixture premise: exactly one certified sibling, and it is the large one",
            )
            await f.execute(true)

            // The arm overflow preflight APPLIES, read off the production log line rather than a
            // reconstructed value — these are the fields `hooks.ts` consumes directly.
            const executed = f.events.find((e: any) => e.message === "Queue executed")
            assert.ok(executed, "fixture: the queue executed")
            const { preAnchorDelta, postAnchorDelta, legacyPreAnchorDelta, legacyPostAnchorDelta } =
                executed.fields as any

            // THE SPLIT AND THE TOTAL CANNOT DISAGREE — bind derives the total as the sum of the
            // two partitioned accumulators precisely so this holds by construction.
            assert.equal(
                preAnchorDelta + postAnchorDelta,
                (executed.fields as any).plannedTokens,
                "the anchor split must sum to the applied total",
            )
            // P precedes the management anchor, so the large closure belongs to the PRE side. A
            // term placed on the wrong side leaves this side small and the other side large.
            assert.ok(
                preAnchorDelta > 5_000,
                `the closure belongs on the pre-anchor side, got pre=${preAnchorDelta} post=${postAnchorDelta}`,
            )
            assert.ok(
                legacyPreAnchorDelta > 5_000,
                `and the legacy currency carries its own term, got ${legacyPreAnchorDelta} / ${legacyPostAnchorDelta}`,
            )
        })
    })

    describe("the BOUND route fails closed (§5.4, R3)", () => {
        /** The production bind entry, with the closure valuer as the single variable. */
        function bindWith(f: any, valueCertifiedSiblings?: any) {
            const prepared = prepareStagedQueue(
                f.state,
                f.raw,
                f.logger,
                measureMessageTokenPairFor(f.state, new Set()),
            )
            const commitBoundary = resolveRequestTailBoundary(f.raw)
            assert.ok(commitBoundary, "PREMISE: the fixture resolves a raw request-tail boundary")
            return () =>
                bindPreparedQueue({
                    state: f.state,
                    messages: f.raw,
                    prepared,
                    currency: resolveQueueCurrencyIdentity(f.state, f.config, f.raw),
                    commitBoundary,
                    countSummaryTokens: (s: string) => countBody(activeOrdinaryCounter(f.state), s),
                    countLegacySummaryTokens: (s: string) =>
                        countBody(f.state.ordinaryCounters.legacy, s),
                    valueCertifiedSiblings,
                    path: "overflow-preflight",
                    logger: f.logger,
                })
        }

        async function stagedSiblingFixture() {
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()
            const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
            assert.ok(!staged?.isError, "fixture: compress staged")
            assert.deepEqual(
                await siblingsOf(f, f.state.stagedOps.at(-1)),
                ["bodyBB"],
                "fixture premise: this batch genuinely prunes a sibling in a RETAINED parent",
            )
            return f
        }

        it("a FAILING valuation does not install — the queue is retained, never credited zero", async () => {
            const f = await stagedSiblingFixture()
            assert.throws(
                bindWith(f, () => {
                    throw new CertifiedClosurePresentationError("injected presentation failure")
                }),
                /injected presentation failure/,
                "bind must propagate the failure so the caller retains the queue and lets " +
                    "withholding recovery proceed, rather than committing an unvalued closure",
            )
        })

        it("an ABSENT valuer on a batch that prunes siblings refuses to commit", async () => {
            const f = await stagedSiblingFixture()
            assert.throws(
                bindWith(f, undefined),
                /certified-closure valuer|valueCertifiedSiblings|RETAINED parent/,
                "the omission is fatal exactly where it would lose a number",
            )
        })

        it("CONTROL: the same bind with a real valuer commits", async () => {
            const f = await stagedSiblingFixture()
            const bound: any = bindWith(f, createCertifiedSiblingValuer(f.state, f.raw))()
            assert.ok(bound, "the confusable positive case must succeed through the same path")
            // And the closure reached the sealed arm rather than merely not throwing.
            const delta = [...bound.siblingDeltasBySeq.values()][0]
            assert.ok(
                delta && delta.ordinary > 5_000,
                `the committed arm carries the closure, got ${JSON.stringify(delta)}`,
            )
        })
    })

    describe("the term's reach", () => {
        it("does not leak to a compress with NO retained parent", async () => {
            // R1..R2 removes whole messages; P is untouched, so there is no surviving sibling and
            // the closure must contribute nothing. The negative control for every case above.
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            f.ready()
            const staged: any = await f.compress([], "R1", "R2")
            assert.ok(!staged?.isError, "fixture: compress staged")
            const op: any = f.state.stagedOps.at(-1)
            const derived = await certifyFor(f, op)
            assert.deepEqual(
                await siblingsOf(f, op),
                [],
                "fixture premise: a whole-message removal certifies no surviving sibling",
            )
            const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
            assert.deepEqual(value, { ordinary: 0, legacy: 0 })
        })
    })
})

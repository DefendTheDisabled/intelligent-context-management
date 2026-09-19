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
    CERTIFIED_CLOSURE_AGENT_TEXT,
} from "../lib/messages/certified-closure-valuation.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { prepareStagedQueue } from "../lib/state/staged-queue.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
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
            // CP-ctx-058 L6b — `CertifiedSiblingDelta` was a {ordinary, legacy} pair with one real
            // member and is now a scalar, so the paired restatement retires. A 48,000-character
            // body replaced by a short stub is a large SAVING.
            assert.ok(value > 5_000, `a large sibling must price as a large saving, got ${value}`)
        })

        it("returns a genuine zero — never a silent one — when there is no certified sibling", async () => {
            const f = await fixture()
            f.ready()
            const value = createCertifiedSiblingValuer(f.state, f.raw)([])
            assert.equal(value, 0)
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
            assert.ok(value < 0, `a one-character body replaced by a stub is GROWTH, got ${value}`)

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
                value < 1_000,
                `a withheld sibling must price at its NOTICE, not its hidden raw body ` +
                    `(got ${value}; the raw body is worth thousands)`,
            )
            // And it is genuinely valued rather than skipped: the notice still costs more than
            // the stub that replaces it, so the term is a real, non-zero saving.
            assert.ok(value > 0, `the notice is still larger than the induced stub, got ${value}`)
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
         * THE FIX IS A SCALING RULE, NOT A LARGER OFFSET. The relationship must survive
         * subtraction: `Δ_double = 2 · Δ_plusone` for any sibling, whatever its size. That is
         * asserted as a RELATIONSHIP rather than a pair of magic numbers, so the case keeps
         * discriminating if the fixture's bodies ever change — and any mutation that reads a
         * counter other than the selected one collapses the ratio to 1:1 and dies.
         *
         * ⚠ CP-ctx-058 L6b — THE SECOND CURRENCY IS NOW A SECOND MODERN COUNTER, and the duty is
         * unchanged. This describe was built on ordinary-vs-legacy within ONE run: ordinary pinned
         * to twice legacy, `ΔE = 2 · Δlegacy`. §5.5 row 3 retires the legacy arm of the valuation
         * (and `CertifiedSiblingDelta` collapses to a scalar), so the comparison moves from two
         * currencies in one run to ONE currency across TWO RUNS whose injected modern primitives
         * differ:
         *
         *   `DOUBLE_LEGACY`   prices a body at `2n`      → a single-body delta of `2Δ`
         *   `PLUS_ONE_LEGACY` prices a body at `n + 1`   → a single-body delta of `Δ`
         *                                                  (the +1 cancels in `before − after`)
         *
         * so `value_double === 2 · value_plusone` holds for any sibling, exactly as before. The
         * discrimination is preserved rather than deleted with the observation: a valuer that
         * priced with anything OTHER than the session's selected counter — the legacy object, a
         * hard-coded counter, a copied term — returns the SAME number under both registries and
         * collapses the ratio. That is the mutation class this describe exists to kill, and it is
         * still killed.
         */
        const DOUBLE_LEGACY = (text: string): number => 2 * LEGACY_BODY_COUNTER.count(text)
        const PLUS_ONE_LEGACY = (text: string): number => LEGACY_BODY_COUNTER.count(text) + 1

        async function scaledFixture(primitive: (text: string) => number) {
            const { registry } = await injectedModernRegistry({ primitive })
            const f = productionFixture({
                identity: INJECTED_OPUS_ALIAS_IDENTITY,
                ordinaryCounters: registry,
            })
            setContextCount(f.state, {
                count: 100_000,
                usagePct: 10,
                provenance: "measured",
                basis: { kind: "establish" },
            })
            return f
        }

        const doubledFixture = () => scaledFixture(DOUBLE_LEGACY)

        async function valueOneSibling(primitive: (text: string) => number) {
            const f = await scaledFixture(primitive)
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
            return createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
        }

        it("values a sibling with the SELECTED counter, so two modern counters scale apart", async () => {
            const doubled = await valueOneSibling(DOUBLE_LEGACY)
            const plusOne = await valueOneSibling(PLUS_ONE_LEGACY)

            // THE DISCRIMINATING PREMISE, asserted before anything downstream is believed.
            assert.notEqual(
                doubled,
                plusOne,
                "the two injected modern counters must make the valuations genuinely distinguishable",
            )
            assert.ok(plusOne > 0, `the plus-one valuation must be a real saving, got ${plusOne}`)
            assert.equal(
                doubled,
                2 * plusOne,
                "the doubling counter is pinned to exactly twice the plus-one counter, " +
                    "so a valuer reading any counter but the selected one cannot pass",
            )
        })

        it("carries the SELECTED counter through to the applied arm", async () => {
            // CP-ctx-058 L6b — the same move as above, one level further down the chain. This
            // compared `preAnchorDelta` against `legacyPreAnchorDelta` WITHIN one run (§5.4: "no
            // number from X is reported solely as Y"); that pair is retired by §5.5 row 3. The
            // applied arm is now driven under the two injected modern primitives and compared
            // ACROSS runs, so an applied figure that did not come from the session's selected
            // counter reports the same number twice and fails here.
            async function appliedPreAnchor(primitive: (text: string) => number) {
                const f = await scaledFixture(primitive)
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
                return (executed.fields as any).preAnchorDelta as number
            }

            const doubled = await appliedPreAnchor(DOUBLE_LEGACY)
            const plusOne = await appliedPreAnchor(PLUS_ONE_LEGACY)
            assert.notEqual(
                doubled,
                plusOne,
                "the applied arm must be denominated in the counter this session selected",
            )
            assert.ok(
                doubled > plusOne,
                `the doubling counter must price the applied arm above the plus-one counter, ` +
                    `got ${doubled} vs ${plusOne}`,
            )
        })

        it("parity holds across the two routes", async () => {
            // CP-ctx-058 L6b — the LEGACY half retires with `legacyPlannedTokens` (a retired
            // diagnostic field, §5.5 row 3). Its premise is kept in spirit and re-aimed onto the
            // surviving figure: `plannedTokens` is asserted finite and non-zero BEFORE the two
            // routes are compared, because the original defect this guarded against was
            // `undefined === undefined` passing as agreement. A parity assertion between two
            // absent fields agrees vacuously whatever the routes did.
            const credits: Record<string, number> = {}
            const planned: Record<string, number> = {}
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
                planned[key] = (executed?.fields as any)?.plannedTokens
            }
            assert.ok(
                Number.isFinite(planned.bound) && planned.bound !== 0,
                `premise: the planned delta is present and non-zero, got ${planned.bound}`,
            )
            assert.equal(credits.degraded, credits.bound, "ordinary credit agrees across routes")
            assert.equal(planned.degraded, planned.bound, "and so does the planned total")
        })
    })

    describe("the anchor partition actually consumed", () => {
        it("lands the closure on the intent's OWN side", async () => {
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
            const { preAnchorDelta, postAnchorDelta } = executed.fields as any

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
            // CP-ctx-058 L6b — the legacy restatement retires with `legacyPreAnchorDelta` /
            // `legacyPostAnchorDelta` (retired diagnostic fields, §5.5 row 3). A SILENT site: both
            // were destructured off `executed.fields as any`, so tsc reported nothing and the
            // assertion simply read `undefined > 5_000` as false at run time.
        })
    })

    describe("the BOUND route fails closed (§5.4, R3)", () => {
        /** The production bind entry, with the closure valuer as the single variable. */
        function bindWith(f: any, valueCertifiedSiblings?: any) {
            const prepared = prepareStagedQueue(
                f.state,
                f.raw,
                f.logger,
                measureMessageTokensFor(f.state, new Set()),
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
                // CP-ctx-058 L10d RE-AIMED, AND STRENGTHENED. This matched the injected text
                // against `message`, which is now the agent's plain instruction rather than the
                // diagnosis. The leaf's SUBJECT is unchanged - that a failing valuation
                // propagates instead of committing an unvalued closure - so rather than weaken
                // it to a bare class check, it now pins BOTH halves of the split this landing
                // introduced: the operator keeps the diagnosis, the agent is told only what it
                // can act on. A change that leaked internals back into `message` fails here.
                (error: unknown) => {
                    assert.ok(
                        error instanceof CertifiedClosurePresentationError,
                        `expected the presentation error, got: ${error}`,
                    )
                    assert.match(error.detail, /injected presentation failure/)
                    assert.equal(error.message, CERTIFIED_CLOSURE_AGENT_TEXT)
                    return true
                },
                "bind must propagate the failure so the caller retains the queue and lets " +
                    "withholding recovery proceed, rather than committing an unvalued closure",
            )
        })

        it("CP-ctx-058 L10d — THE REAL TOOL's agent-facing result carries no transform-layer internals", async () => {
            // Driven through `createExecuteTool`, not through bind, because the census's concern
            // is specifically what the AGENT reads as the `execute-management` result. This is a
            // genuine certified-closure batch — the fixture's own premise above asserts it prunes
            // `bodyBB` in a RETAINED parent — so the valuer really runs on this path.
            const f = await stagedSiblingFixture()
            const result: any = await f.execute()
            const rendered = JSON.stringify(result)

            // The vocabulary CP-038's prompt contract excludes from agent-facing text. Checked
            // over the WHOLE result rather than a chosen field, so a wrapper that serialised an
            // error's own properties — which is how `detail` could leak — fails here too.
            for (const internal of [
                "certified-closure valuer",
                "certified sibling",
                "real-summary correction",
                "management-anchor side",
                "recorded anchor side",
                "counted contribution",
                "presented representation",
                "bodyless current form",
                "CP-ctx-058",
            ]) {
                assert.equal(
                    rendered.includes(internal),
                    false,
                    `the agent-facing execute result leaks '${internal}'`,
                )
            }

            // POSITIVE CONTROL. Without this the loop above passes against an empty or errored
            // result, which is the degenerate-absence failure this portfolio has paid for: every
            // `includes(...) === false` is trivially true of a result that says nothing.
            assert.equal(result?.isError, undefined, `the batch must apply, got: ${rendered}`)
            assert.match(rendered, /Executed/, "the real tool must have rendered an execute result")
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
            delta !== undefined && delta > 5_000,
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
            assert.equal(value, 0)
        })
    })
})

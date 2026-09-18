/**
 * CP-ctx-058 × CP-ctx-061 — THE INTERACTION, pinned in-tree.
 *
 * CP-ctx-061's compound-ref `compress.preserve` of an ICM-MANAGED `journal-body` output, composed
 * with CP-ctx-058 §5.3 step 4's certified-closure valuation of that retained parent's UNPRESERVED
 * CI-1 sibling, on BOTH application routes.
 *
 * ============================================================================================
 * WHY THIS FILE EXISTS — NEITHER BRANCH COULD COVER IT ALONE
 * ============================================================================================
 *
 * Each half shipped with its own coverage, and the halves never met:
 *
 *   - `tests/cp058-l5b-certified-closure-valuation.test.ts` prices CI-1 siblings on both routes,
 *     in both sign directions, with route parity — and contains NO journal body anywhere. Its
 *     preserved output is always an ordinary one.
 *   - `tests/cp061-compress-preserve-identity.test.ts` T-1J builds the journal-body population and
 *     asserts `state.stagedOps[0]`. It stops at STAGING: it never executes, never prices a
 *     sibling, and never touches either application route.
 *
 * So the combined tree was the first context in which a preserved JOURNAL BODY could reach the
 * valuer at all, and nothing exercised it. This file is that test. (Independent audit of the
 * combined candidate `0e60f82`, SHOULD-FIX 1.)
 *
 * ============================================================================================
 * THE POPULATION IS THE FIELD-WITNESSED ONE (SAMS `context-management:1268`)
 * ============================================================================================
 *
 * An output that was extract-distilled and COMMITTED in an earlier management phase is a
 * `journal-body`. Without a grant, `bodyFormEligible` (`inject.ts:574`) declines to re-admit it, so
 * it leaves the eligibility map while remaining in range — and canonical `54a33bc` then rejected
 * its `preserve` as absent. That is the live failure recorded in the field:
 *
 *     `Compress failed: preserve ref msg0083-01RiBv not found in range.`
 *
 * `makeCommittedJournalBody` reproduces exactly that shape through the REAL producers: a real
 * extract-distill applied by a real execute (so the revision is the product's own, not a
 * hand-written journal entry), followed by the map removal that models the eligibility rebuild.
 *
 * ============================================================================================
 * THE TWO SUBSTANTIVE RESULTS THESE LEAVES PIN
 * ============================================================================================
 *
 *  1. THE PRESERVED JOURNAL BODY IS NOT ITSELF CERTIFIED AS A PRUNED SIBLING. The certified
 *     `surviving-revision` set is exactly `["bodyBB"]`. Were the preserved output to appear there,
 *     CP-058 would PRICE — and CI-1 would PRUNE — the very output CP-061 preserved.
 *  2. THE VALUER DOES NOT FAIL CLOSED ON THIS POPULATION. `createCertifiedSiblingValuer` fails
 *     closed when a certified member's presented form cannot be resolved, and a failing valuation
 *     refuses to install (retaining the queue rather than crediting zero). A compress preserving a
 *     journal body therefore COULD have become uncommittable on the combined tree. It does not:
 *     both routes commit, and they credit identically.
 *
 * ============================================================================================
 * CALIBRATION — `scripts/mutations/cp058-cp061-interaction.json`
 * ============================================================================================
 *
 * Row A restores the pre-b2-ii defect (CI-1 siblings unvalued) → kills 2, `got 0` in both
 * directions. Row B restores the pre-CP-061 `manageableIdMap` coupling → kills 2 with the exact
 * canonical body `preserve ref msg0002-keepAA: not found`. The FIXTURE GUARD and the negative
 * control survive both, correctly: neither depends on either mechanism. A row that killed all four
 * would mean the guard was reading the mechanism rather than the premise.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

/** Large enough that the closure cannot be mistaken for the summary's own cost. */
const LARGE_BODY = "RAW LARGE SIBLING BODY ".repeat(2000)

async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 100_000,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return f
}

/** Replace one output's body in place, before any management runs. */
function setBody(f: any, callID: string, output: string) {
    const part: any = f.raw.flatMap((m: any) => m.parts).find((p: any) => p.callID === callID)
    assert.ok(part, `fixture: ${callID} exists`)
    part.state.output = output
}

/**
 * Make `callID` a REAL, COMMITTED journal body, then model the eligibility rebuild that drops it.
 *
 * PRODUCER-DRIVEN in both halves: the distillation runs through the real extract-distill tool and
 * is applied by a real execute, so the revision is the one the product writes. The map removal is
 * the only modelled step, and it models `bodyFormEligible` declining an UNGRANTED journal body on
 * the next map build — the state the field session was in when canonical rejected its preserve.
 */
async function makeCommittedJournalBody(f: any, callID: string) {
    await f.body("extract-distill", callID)
    const applied = await f.execute(true)
    assert.ok(
        !String(applied ?? "").toLowerCase().includes("error"),
        `fixture premise: the distillation must COMMIT before it can be a journal body (${applied})`,
    )
    f.state.manageableIdMap.delete(`${f.ref("P")}-${callID.slice(0, 6)}`)
}

/** The certifier's own verdict, through the real producer. */
const certifiedSiblings = (f: any, op: any): string[] => {
    const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
    assert.ok(derived.valid, `the topology certifies (${derived.error?.message ?? ""})`)
    return derived.topology.outputEffects
        .filter((e: any) => e.disposition === "surviving-revision")
        .map((e: any) => e.callId)
}

describe("CP-ctx-058 × CP-ctx-061 — a preserved journal body's CI-1 sibling is certified and priced", () => {
    it("FIXTURE GUARD: keepAA is a real committed journal body, ABSENT from the body map; bodyBB is ordinary", async () => {
        const f = await fixture()
        setBody(f, "bodyBB", LARGE_BODY)
        await makeCommittedJournalBody(f, "keepAA")
        f.ready()

        // The PRODUCTION materializer decides the form. The fixture records no revision by hand,
        // so this guard tests the premise against real code rather than against itself.
        const active: any = buildManagementActiveView(f.state, f.raw as any, ["keepAA", "bodyBB"])
        assert.equal(active.get("keepAA").kind, "journal-body")
        assert.equal(
            active.get("bodyBB").kind,
            "raw-terminal",
            "CONTROL: an untouched body stays raw, or 'journal-body' above would be the " +
                "materializer's answer for everything and would discriminate nothing",
        )
        assert.equal(
            f.state.manageableIdMap.has(`${f.ref("P")}-keepAA`),
            false,
            "the ungranted journal body is OUT of the eligibility map — the CP-ctx-061 population",
        )
        assert.equal(f.state.promotedCallIds.has("keepAA"), false, "and no grant is in play")
    })

    it("BOTH ROUTES: the preserve commits, the sibling is CI-1 priced, and the two routes agree", async () => {
        const out: Record<string, { credit: number; siblings: string[]; consumed: boolean }> = {}
        // `exact=true` is the explicit execute (binds a commit); `exact=false` is the
        // degraded/automatic route. One staged plan, two routes.
        for (const exact of [true, false]) {
            const f = await fixture()
            setBody(f, "bodyBB", LARGE_BODY)
            await makeCommittedJournalBody(f, "keepAA")
            f.ready()

            const staged: any = await f.compress([`${f.ref("P")}-keepAA`], "P", "P")
            assert.ok(
                !staged?.isError,
                `CP-ctx-061: the journal-body preserve must STAGE (${JSON.stringify(staged)})`,
            )

            const op: any = f.state.stagedOps.at(-1)
            const siblings = certifiedSiblings(f, op)
            const before = f.state.stats.totalManageTokens as number
            const applied = await f.execute(exact)
            assert.ok(
                !String(applied ?? "").toLowerCase().includes("failed"),
                `the queue must COMMIT on the ${exact ? "bound" : "degraded"} route (${applied})`,
            )
            out[exact ? "bound" : "degraded"] = {
                credit: (f.state.stats.totalManageTokens as number) - before,
                siblings,
                consumed: f.state.stagedOps.length === 0,
            }
        }

        // RESULT 1 — the preserved output is not priced as a pruned sibling of itself.
        assert.deepEqual(
            out.bound.siblings,
            ["bodyBB"],
            "the PRESERVED journal body must NOT appear as a surviving-revision sibling",
        )
        assert.deepEqual(out.degraded.siblings, out.bound.siblings)

        // RESULT 2 — the valuer does not fail closed here; both routes commit and credit alike.
        assert.ok(out.bound.consumed && out.degraded.consumed, "both routes consumed the queue")
        assert.equal(out.degraded.credit, out.bound.credit, "one queue, two routes, one closure")
        // PINNED, not merely equal: parity alone is satisfied by BOTH routes omitting the closure,
        // which is exactly the state this valuation was written to leave.
        assert.ok(
            out.bound.credit > 5_000,
            `the large sibling's closure must reach the credit, got ${out.bound.credit}`,
        )
    })

    it("SIGN: a SHORT sibling of a preserved journal body carries GROWTH, not a clamped zero", async () => {
        // Asserted at the VALUER rather than through credit: credit is `max(0, before − after)` per
        // intent, so a growth term can legitimately clamp there — and a credit-only assertion would
        // pass for a valuer that never carried the sign at all.
        const f = await fixture()
        setBody(f, "bodyBB", "x")
        await makeCommittedJournalBody(f, "keepAA")
        f.ready()

        const staged: any = await f.compress([`${f.ref("P")}-keepAA`], "P", "P")
        assert.ok(!staged?.isError, "fixture premise: the compress staged")
        const op: any = f.state.stagedOps.at(-1)
        const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
        assert.deepEqual(
            derived.topology.outputEffects
                .filter((e: any) => e.disposition === "surviving-revision")
                .map((e: any) => e.callId),
            ["bodyBB"],
            "fixture premise: the short output is the certified sibling",
        )

        const value = createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
        assert.ok(value < 0, `a one-character body replaced by a stub is GROWTH, got ${value}`)
    })

    it("CONFUSABLE NEGATIVE CONTROL: without the preserve there is no retained parent and no closure", async () => {
        // Same fixture, same journal body, same range — only the preserve differs. This is what
        // licenses reading the cases above as the preserve's doing rather than the fixture's.
        const f = await fixture()
        setBody(f, "bodyBB", LARGE_BODY)
        await makeCommittedJournalBody(f, "keepAA")
        f.ready()

        const staged: any = await f.compress([], "P", "P")
        assert.ok(!staged?.isError, "fixture premise: the unpreserved compress stages")
        assert.deepEqual(
            certifiedSiblings(f, f.state.stagedOps.at(-1)),
            [],
            "no preserve ⇒ no retained parent ⇒ no certified sibling",
        )
    })
})

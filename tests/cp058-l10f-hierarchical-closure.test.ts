/**
 * CP-ctx-058 L10f — A LATER COMPRESS WHOSE RANGE COVERS A MESSAGE AN EARLIER COMPRESS REMOVED.
 *
 * Field-observed on the production build (`5479b99`; the certified-closure code is unchanged
 * through `47221be`), in the Principal's own session `ses_f6dcdbfc3ffejLFt6PuyjGc3b2`:
 *
 *     certified sibling toolu_01GyrvVjh5BTWeNRrNarxUrK resolves to a bodyless current form
 *     (external-bodyless) with withholding disabled; its presented form cannot be resolved
 *
 * `Queue execution failed — nothing applied, queue retained whole | stage=commit attempted=[1,2]
 * retained=[1,2] … error={"name":"CertifiedClosurePresentationError"}`. Two compresses, 107
 * messages and 132 tool calls, lost to one unvaluable output.
 *
 * ============================================================================================
 * THE MECHANISM — three independent facts that only compose into a defect together
 * ============================================================================================
 *
 * 1. `resolveRange` (`compress-utils.ts:303`) walks `context.rawMessages` by RAW INDEX. It
 *    applies no compression-view filter, so a message an EARLIER compress already removed is
 *    still in range — and so are its tool outputs. That is deliberate and unchanged: the raw
 *    transcript is the addressing domain.
 *
 * 2. `compress.ts`'s per-message walk keeps such a parent when it holds a currently protected
 *    output (`:599` `hasProtectedPart`), so the parent is absent from `manageableMessageIds`
 *    while its ORDINARY siblings are present in `manageableToolIds`. The evidence pass records
 *    `configured-protection` for it (`:393`), so `deriveExactCandidateTopology` (`:167`) finds a
 *    basis and classifies those siblings `surviving-revision` — CI-1 members.
 *
 * 3. `renderActiveOutputForTarget` (`active-representation.ts:449`) resolves any output whose
 *    parent is in `compressionView.omittedMessageIds` to `external-bodyless{compressed-parent}`.
 *
 * So the certified-closure valuer is handed a member that HAS no current form, and fails closed
 * (`certified-closure-valuation.ts:340`) — correctly, by its own contract. The defect is the
 * MEMBERSHIP: an output whose removal already happened, and was already credited to the earlier
 * block, is not a sibling this compress prunes.
 *
 * THE LAPSED GRANT IS WHAT MAKES FACT 2 REACHABLE, and it is ordinary operation. A promotion
 * grant is per-phase. Phase N promotes a `task` output so its parent folds; phase N+1 does not
 * re-promote it, so the same parent is protected again — now as a RETAINED parent, inside a
 * block. Production shows exactly that: `promote … successes=16` in the phase that built b36,
 * then a different `successes=2` set in the phase that failed.
 *
 * ============================================================================================
 * THIS IS A CP-ctx-058 REGRESSION, NOT A PRE-EXISTING LIMIT
 * ============================================================================================
 *
 * Before `99088f8` nothing valued CI-1 siblings, so no member was ever materialized and the
 * shape applied. The same session compressed four such straddle spans on `636ae06` (2026-09-17)
 * and ranges containing blocks on `54a33bc` (2026-09-12). The bisect is bounded to
 * `54a33bc..99088f8`; `scripts/cp058-l10f-pre-regression-control.md` records the measured
 * `636ae06` control.
 *
 * ============================================================================================
 * THE TWO SHAPES, AND WHY BOTH ARE HERE
 * ============================================================================================
 *
 *  - STRADDLE (the confirmed one): the later range STARTS at an anchor the earlier compress
 *    retained and runs past that block's raw end. The block's own summary is outside the range,
 *    so no `(bN)` placeholder is involved. This is what production hit.
 *  - HIERARCHICAL (predicted by the same mechanism, established here): the later range CONTAINS
 *    the earlier block outright and carries it as a `(bN)` placeholder. Production never reached
 *    it — the queue failed on seq 1 — so it is established by construction rather than observed.
 *
 * ============================================================================================
 * THE POSITIVE CONTROL IS IN THE SAME RANGE, DELIBERATELY
 * ============================================================================================
 *
 * `bodyBB` sits in `P`, a parent this compress retains by compound `preserve` and which NO
 * earlier compress removed. It is a genuine CI-1 sibling and must still be valued, nonzero,
 * folded into `before`. An exclusion that silenced it too would pass every red-to-green
 * assertion below while re-opening the transport-floor omission b2-ii closed.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, toolPart, text } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createCompressTool } from "./kernel-tool-context.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    certifiedClosureAgentText,
    createCertifiedSiblingValuer,
} from "../lib/messages/certified-closure-valuation.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }

/** Large enough that its omission or inclusion cannot hide inside a summary's own cost. */
const LARGE = "ORDINARY SIBLING BODY IN AN ALREADY-REMOVED PARENT ".repeat(400)
const LARGE_LIVE = "ORDINARY SIBLING BODY IN A LIVE RETAINED PARENT ".repeat(400)

/**
 * The transcript, spliced into the shared production fixture in raw order:
 *
 *   0  opening        user
 *   1  G1             text                      ← compress-1 START (becomes b1's anchor)
 *   2  KEEP           protAA (task)             ← RETAINED by compress 1 (unpromoted task)
 *   3  HOLD           taskAA (task), ordBB      ← REMOVED by compress 1 (taskAA promoted there)
 *   4  G2             text                      ← compress-1 END
 *   5  G3             text
 *   6  R1             text
 *   7  P              keepAA, bodyBB            ← live parent; the positive control's home
 *   8  R2             text                      ← compress-2 END
 *   9  instruction    user
 *  10  body-author …  11 prior-execute …  12 compress-author …
 *  13  l10f-author    four spare compress/execute call parts
 *  14  execute-author  (kept last; carries the fixture's reading)
 *
 * Spliced rather than rebuilt: the fixture has already recorded an accepted reading against the
 * `execute-author` OBJECT, and replacing the array would leave that evidence pointing at a
 * message no longer present.
 */
async function scenario() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 100_000,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    // `task` is the production default for the compress relation; the shared fixture clears it.
    f.config.tools.compress.protectedTools = ["task"]

    const identityFields = (m: any) => {
        m.info.sessionID = f.state.sessionId
        m.info.providerID = IDENTITY.providerId
        m.info.modelID = IDENTITY.modelId
        m.info.model = { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId }
        return m
    }
    const before = [
        message("G1", 1.1, [text("g1-text", "gap one ".repeat(20))]),
        message("KEEP", 1.2, [toolPart("protAA", "task", "RETAINED TASK OUTPUT ".repeat(40))]),
        message("HOLD", 1.3, [
            toolPart("taskAA", "task", "FOLDED TASK OUTPUT ".repeat(40)),
            toolPart("ordBB", "read", LARGE),
        ]),
        message("G2", 1.4, [text("g2-text", "gap two ".repeat(20))]),
        message("G3", 1.5, [text("g3-text", "gap three ".repeat(20))]),
    ].map(identityFields)
    const authoring = identityFields(
        message("l10f-author", 8.5, [
            toolPart("l10f-c1", "compress", ""),
            toolPart("l10f-c2", "compress", ""),
            toolPart("l10f-c3", "compress", ""),
            toolPart("l10f-x1", "execute-management", ""),
        ]),
    )
    f.raw.splice(f.raw.findIndex((m: any) => m.info.id === "R1"), 0, ...before)
    f.raw.splice(f.raw.findIndex((m: any) => m.info.id === "execute-author"), 0, authoring)
    f.raw.find((m: any) => m.info.id === "P")!.parts[1] = toolPart("bodyBB", "read", LARGE_LIVE) as any
    return f
}

/** Stage a compress through the REAL tool, on a named authoring call so several can coexist. */
async function stage(
    f: any,
    callID: string,
    start: string,
    end: string,
    options: { preserve?: string[]; summary?: string } = {},
) {
    f.ready()
    await f.own("l10f-author")
    return createCompressTool(f.context).execute(
        {
            topic: "L10f",
            content: {
                startId: start.startsWith("b") ? start : f.ref(start),
                endId: f.ref(end),
                summary: options.summary ?? "L10F SUMMARY PROOF",
            },
            preserve: options.preserve ?? [],
        },
        f.callContext("l10f-author", callID),
    )
}

/**
 * Build block b1: compress `G1..G2` with `taskAA` promoted, then execute. HOLD folds (its task
 * output is granted), KEEP is retained (its task output is not).
 *
 * The grant is then cleared, which is what a management-phase close does to `promotedCallIds`.
 * Modelled rather than driven because `icm-cmd promote` is an out-of-process command surface;
 * the STATE it leaves is exactly this, and the premises below assert the outcome rather than
 * trusting the model.
 */
async function buildFirstBlock(f: any) {
    f.state.promotedCallIds.add("taskAA")
    const staged: any = await stage(f, "l10f-c1", "G1", "G2")
    assert.ok(!staged?.isError, `premise: the block-building compress stages (${JSON.stringify(staged)})`)
    const applied = await f.execute(true, true)
    assert.ok(
        !String(applied ?? "").toLowerCase().includes("fail"),
        `premise: the block-building compress COMMITS (${applied})`,
    )
    f.state.promotedCallIds.clear()

    // PREMISES, asserted against the product's own view rather than assumed from the plan above.
    const view = deriveCurrentCompressionSnapshot(f.state, f.raw).view
    assert.equal(view.omittedMessageIds.has("HOLD"), true, "premise: HOLD is inside the block")
    assert.equal(view.omittedMessageIds.has("KEEP"), false, "premise: KEEP was RETAINED — the straddle anchor")
    assert.equal(view.omittedMessageIds.has("P"), false, "premise: the control's parent is untouched")
    assert.equal(f.state.outputAuthority.records.length, 1, "premise: exactly one block exists")
    assert.equal(f.state.outputAuthority.records[0].createdBlockId, 1, "premise: it is b1")
    return view
}

/** The certifier's own verdict for a staged op, through the real producer. */
const certified = (f: any, op: any): string[] => {
    const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
    assert.ok(derived.valid, `the topology certifies (${derived.error?.message ?? ""})`)
    return derived.topology.outputEffects
        .filter((e: any) => e.disposition === "surviving-revision")
        .map((e: any) => e.callId)
}

const queueExecuted = (f: any) =>
    f.events.filter((e: any) => String(e.message).startsWith("Queue executed")).at(-1)

const queueFailed = (f: any) =>
    f.events.filter((e: any) => String(e.message).startsWith("Queue execution failed")).at(-1)

describe("CP-ctx-058 L10f — a compress covering an earlier compress's removed messages", () => {
    it("PREMISE: the straddle range really does cover a removed parent that is still protected", async () => {
        const f = await scenario()
        await buildFirstBlock(f)

        const staged: any = await stage(f, "l10f-c2", "KEEP", "R2")
        assert.ok(!staged?.isError, `the straddle compress stages (${JSON.stringify(staged)})`)
        const op: any = f.state.stagedOps.at(-1)

        assert.equal(op.manageableMessageIds.includes("HOLD"), false, "HOLD is RETAINED by this compress")
        assert.equal(op.manageableToolIds.includes("ordBB"), true, "its ordinary sibling is a target")
        assert.deepEqual(
            certified(f, op).sort(),
            ["ordBB"],
            "ordBB is certified as a CI-1 sibling of a parent that is already inside b1",
        )
    })

    it("STRADDLE: the queue applies", async () => {
        const f = await scenario()
        await buildFirstBlock(f)
        await stage(f, "l10f-c2", "KEEP", "R2")
        const applied = String(await f.execute(true) ?? "")
        assert.ok(
            !applied.toLowerCase().includes("could not value"),
            `the straddle compress must APPLY, not refuse (${applied})`,
        )
        assert.equal(queueFailed(f), undefined, "nothing settled as a failed attempt")
        assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")
    })

    it("HIERARCHICAL CONTROL: an ordinary range containing the block outright applies", async () => {
        // The BOUND on the known limitation below. With no protected output left in the consumed
        // block's removed messages, every such parent is directly removable, its outputs are
        // `subsumed-by-parent-removal`, and the record is valid. Plain hierarchical compress is
        // NOT broken — without this control, the leaf below would read as though it were.
        const f = await scenario()
        f.state.promotedCallIds.add("taskAA")
        const built: any = await stage(f, "l10f-c1", "G1", "G2")
        assert.ok(!built?.isError, `premise: the block-building compress stages (${JSON.stringify(built)})`)
        await f.execute(true, true)
        // The grant STAYS in force, so HOLD is still foldable when the second compress covers it.
        const staged: any = await stage(f, "l10f-c2", "b1", "R2", { summary: "L10F SUMMARY (b1)" })
        assert.ok(!staged?.isError, `the hierarchical compress stages (${JSON.stringify(staged)})`)
        const applied = String(await f.execute(true) ?? "")
        assert.ok(
            !applied.toLowerCase().includes("could not value"),
            `the hierarchical compress must APPLY (${applied})`,
        )
        assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")
    })

    it("L10g CLOSED (was KNOWN LIMITATION): a consumed block whose removed parent is still protected now APPLIES", async () => {
        // ⚠ THIS LEAF WAS L10f's DELIBERATE RED PIN, and L10g closes what it pinned. It is
        // REWRITTEN, not loosened: L10f's premises are kept verbatim and still asserted first,
        // and the assertion that changes is the outcome — refusal became application.
        //
        // The shape: when the later range CONSUMES the block, the removed parent becomes an
        // INHERITED omission of the new record. Before L10g, bind emitted a `surviving-revision`
        // effect for that parent's ordinary sibling and
        // `output-authority-candidate-validators.ts:330` refused it at commit, retaining the whole
        // queue. The validator was RIGHT; the producer should not have emitted the effect. L10g
        // applies the validator's own predicate at the producer (`bind.ts`, after the inherited
        // union completes), so the effect is never minted.
        //
        // The validator is UNTOUCHED and stays in force as an internal-invariant guard.
        const f = await scenario()
        await buildFirstBlock(f)
        const staged: any = await stage(f, "l10f-c2", "b1", "R2", { summary: "L10F SUMMARY (b1)" })
        assert.ok(!staged?.isError, `the hierarchical compress still STAGES (${JSON.stringify(staged)})`)
        const op: any = f.state.stagedOps.at(-1)
        assert.deepEqual(op.consumedBlockIds, [1], "premise: this range CONSUMES b1 — the inherited-omission shape")
        assert.deepEqual(
            certified(f, op).sort(),
            ["ordBB"],
            "premise: the DERIVATION still certifies ordBB — L10g filters at bind and changes no topology",
        )

        let thrown: unknown
        const outcome = await f.execute(true).catch((error: unknown) => {
            thrown = error
            return undefined
        })
        assert.equal(
            thrown,
            undefined,
            `the commit must no longer throw (${String((thrown as Error | undefined)?.message ?? "")})`,
        )
        assert.doesNotMatch(String(outcome ?? ""), /surviving-revision but its parent/, String(outcome ?? ""))
        assert.equal(f.state.stagedOps.length, 0, "the queue was CONSUMED, not retained whole")

        // Both sides of the bijection are absent together: no effect, therefore no revision.
        assert.equal(
            f.state.outputAuthority.outputs.revisions["ordBB"],
            undefined,
            "no induced revision exists for the inherited-omitted parent's sibling",
        )
        const record: any = f.state.outputAuthority.records.at(-1)
        assert.equal(record.kind, "exact-compress")
        assert.equal(
            record.outputEffects.some((e: any) => e.callId === "ordBB"),
            false,
            "and the impossible effect is absent from the COMMITTED record",
        )
        // The body does not reappear. Inherited omissions are read by the filter, never narrowed
        // by it — an over-reaching fix that touched `omitted` would surface exactly here.
        assert.ok(record.omittedMessageIds.includes("HOLD"), "the record still carries the inherited omission")
        assert.equal(
            deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds.has("HOLD"),
            true,
            "HOLD remains out of view — the sibling's body cannot render",
        )
    })

    it("L10g MIXED QUEUE: a hierarchical compress no longer strands an unrelated operation", async () => {
        // The expensive failure class this landing exists to remove: the refusal fired at COMMIT,
        // after a whole queue was planned and staged, so every unrelated operation beside it was
        // retained too. `TWO-OP QUEUE` above covers that for the straddle; this covers it for the
        // shape that actually threw.
        const f = await scenario()
        await buildFirstBlock(f)
        const benign: any = await stage(f, "l10f-c2", "R1", "R2")
        assert.ok(!benign?.isError, `premise: the benign compress stages (${JSON.stringify(benign)})`)
        const hierarchical: any = await stage(f, "l10f-c3", "b1", "G3", { summary: "L10G SUMMARY (b1)" })
        assert.ok(!hierarchical?.isError, `premise: the hierarchical compress stages (${JSON.stringify(hierarchical)})`)
        assert.equal(f.state.stagedOps.length, 2, "premise: two compresses are staged")
        assert.deepEqual(
            (f.state.stagedOps.at(-1) as any).consumedBlockIds,
            [1],
            "premise: the second operation CONSUMES b1",
        )
        await f.execute(true)
        assert.equal(f.state.stagedOps.length, 0, "BOTH operations applied; neither was retained")
        assert.equal(queueFailed(f), undefined, "nothing settled as a failed attempt")
    })

    it("L10g ARITHMETIC: the credit is route-invariant and rests on an independently derived TRUE-after", async () => {
        // The TRUE-after is NOT read back from the code under test. Two things are measured:
        //
        //   (i)  the valuer over the UNFILTERED derivation — which L10g does not touch — and over
        //        the same set with the inherited-omitted parent's member removed by hand. Equal
        //        iff that member contributes exactly 0.
        //   (ii) route parity. The DEGRADED arm never enters bind's exact loop, so its figure is
        //        the pre-fix figure by construction; the bound arm's equality with it is what
        //        establishes that L10g changed no quantity.
        //
        // (i) alone would also pass for a valuer that silenced BOTH members, so the shared figure
        // is additionally pinned above the live sibling's real mass — the `l10f-b` lesson: an
        // exclusion is only half a requirement.
        const credit: Record<string, number> = {}
        const planned: Record<string, number> = {}
        const trueAfter: Record<string, number> = {}
        for (const exact of [false, true]) {
            const arm = exact ? "bound" : "degraded"
            const f = await scenario()
            await buildFirstBlock(f)
            await stage(f, "l10f-c2", "b1", "R2", {
                summary: "L10F SUMMARY (b1)",
                preserve: [`${f.ref("P")}-keepAA`],
            })
            const op: any = f.state.stagedOps.at(-1)
            const effects: any[] = (
                deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op) as any
            ).topology.outputEffects
            assert.deepEqual(
                effects.filter((e) => e.disposition === "surviving-revision").map((e) => e.callId).sort(),
                ["bodyBB", "ordBB"],
                "premise: the derivation certifies BOTH the live sibling and the inherited-omitted one",
            )
            const valuer = createCertifiedSiblingValuer(f.state, f.raw)
            const whole = valuer(effects as any)
            assert.equal(
                whole,
                valuer(effects.filter((e) => e.callId !== "ordBB") as any),
                "the inherited-omitted parent's sibling contributes EXACTLY zero",
            )
            assert.ok(whole > 1_000, `and the LIVE sibling is valued at its real mass (${whole})`)
            trueAfter[arm] = whole

            const before = f.state.stats.totalManageTokens as number
            const out = String((await f.execute(exact)) ?? "")
            assert.equal(f.state.stagedOps.length, 0, `the ${arm} route applied (${out})`)
            credit[arm] = (f.state.stats.totalManageTokens as number) - before
            planned[arm] = Number(queueExecuted(f)?.fields?.plannedTokens ?? -1)
        }
        assert.equal(credit.bound, credit.degraded, "one queue, two routes, one closure — the fix moved no credit")
        assert.ok(credit.bound > 1_000, `the live sibling's closure reaches the credit (${credit.bound})`)
        assert.equal(planned.bound, planned.degraded, `the planned figure is route-invariant (${JSON.stringify(planned)})`)
        assert.ok(planned.bound > 0, `and it is a real figure, not an absent field (${planned.bound})`)
        assert.equal(trueAfter.bound, trueAfter.degraded, "the independently derived TRUE-after agrees across arms")
    })

    it("L10g UNDO: undoing the outer block leaves the inner block's omissions standing, with no orphan revision", async () => {
        const f = await scenario()
        await buildFirstBlock(f)
        await stage(f, "l10f-c2", "b1", "R2", {
            summary: "L10F SUMMARY (b1)",
            preserve: [`${f.ref("P")}-keepAA`],
        })
        await f.execute(true)
        assert.equal(f.state.stagedOps.length, 0, "premise: the hierarchical compress applied")
        const committed = deriveCurrentCompressionSnapshot(f.state, f.raw).view
        assert.deepEqual([...committed.activeBlocks.keys()].sort(), [2], "premise: b2 is active, b1 consumed")
        assert.equal(committed.omittedMessageIds.has("HOLD"), true, "premise: HOLD is omitted under b2's inherited set")

        // UNDO b2 through the REAL mechanism: its commit boundary is the `execute-author` tool
        // call, and `commitSurvives` fails once that message leaves the raw transcript. b1 was
        // committed on a DIFFERENT boundary (`prior-execute`), so it is untouched by this.
        const undone = f.raw.filter((m: any) => m.info.id !== "execute-author")
        const after = deriveCurrentCompressionSnapshot(f.state, undone).view
        assert.deepEqual([...after.activeBlocks.keys()].sort(), [1], "b1 REACTIVATES; b2 retracts whole")
        assert.equal(
            after.omittedMessageIds.has("HOLD"),
            true,
            "HOLD stays omitted — through b1, exactly as before b2 existed; inheritance is not resurrection",
        )
        assert.equal(after.omittedMessageIds.has("P"), false, "and the live retained parent returns to view")
        assert.equal(
            f.state.outputAuthority.outputs.revisions["ordBB"],
            undefined,
            "no orphan revision survives for the inherited-omitted sibling — none was ever written",
        )
    })

    it("TWO-OP QUEUE: one unvaluable member must not retain an unrelated sibling operation", async () => {
        // Production's own shape: two staged compresses, `attempted=[1,2] retained=[1,2]`. The
        // ranges are DISJOINT (`validateNoStagedCompressOverlap` refuses anything else), so the
        // benign operation's loss is attributable to the other one's refusal and nothing else.
        const f = await scenario()
        await buildFirstBlock(f)
        const benign: any = await stage(f, "l10f-c2", "R1", "R2")
        assert.ok(!benign?.isError, `premise: the benign compress stages (${JSON.stringify(benign)})`)
        const straddle: any = await stage(f, "l10f-c3", "KEEP", "G3")
        assert.ok(!straddle?.isError, `premise: the straddle compress stages (${JSON.stringify(straddle)})`)
        assert.equal(f.state.stagedOps.length, 2, "premise: two compresses are staged")
        await f.execute(true)
        assert.equal(f.state.stagedOps.length, 0, "BOTH operations applied; neither was retained")
    })

    it("POSITIVE CONTROL: a genuine CI-1 sibling in the same range is still valued, nonzero", async () => {
        const f = await scenario()
        await buildFirstBlock(f)
        const staged: any = await stage(f, "l10f-c2", "KEEP", "R2", {
            preserve: [`${f.ref("P")}-keepAA`],
        })
        assert.ok(!staged?.isError, `the compress stages with a compound preserve (${JSON.stringify(staged)})`)
        const op: any = f.state.stagedOps.at(-1)
        assert.deepEqual(
            certified(f, op).sort(),
            ["bodyBB", "ordBB"],
            "premise: BOTH the live sibling and the already-removed one are certified today",
        )
        const value = createCertifiedSiblingValuer(f.state, f.raw)(
            (deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op) as any).topology.outputEffects,
        )
        assert.ok(
            value > 1_000,
            `the LIVE sibling's body must still be valued — an exclusion must not silence it (${value})`,
        )
    })

    it("ZERO IS EXACT: the excluded member's contribution is nil, derived independently of the fix", async () => {
        // The TRUE-after figure is NOT re-derived from the code under test. Two things are
        // measured instead, and they agree only if the contribution is exactly zero:
        //
        //   (i)  the valuer over the FULL certified set, and over the set with the
        //        already-removed parent's member removed by hand — equal iff it contributed 0;
        //   (ii) that member's before- and after-forms, which must be the SAME form, which is
        //        what makes 0 a proof rather than a chosen value.
        //
        // (i) alone would also pass for a valuer that dropped BOTH members, so the shared figure
        // is pinned above the live sibling's real mass as well.
        const f = await scenario()
        await buildFirstBlock(f)
        await stage(f, "l10f-c2", "KEEP", "R2", { preserve: [`${f.ref("P")}-keepAA`] })
        const op: any = f.state.stagedOps.at(-1)
        const effects: any[] = (
            deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op) as any
        ).topology.outputEffects
        assert.deepEqual(
            effects.filter((e) => e.disposition === "surviving-revision").map((e) => e.callId).sort(),
            ["bodyBB", "ordBB"],
            "premise: the certified set holds BOTH the live sibling and the already-removed one",
        )

        const valuer = createCertifiedSiblingValuer(f.state, f.raw)
        const whole = valuer(effects as any)
        const genuineOnly = valuer(effects.filter((e) => e.callId !== "ordBB") as any)
        assert.equal(whole, genuineOnly, "the already-removed parent's sibling contributes EXACTLY zero")
        assert.ok(whole > 1_000, `and the LIVE sibling is still valued at its real mass (${whole})`)

        // (ii) the invariant the zero rests on, read off the production materializer.
        const snapshot = deriveCurrentCompressionSnapshot(f.state, f.raw)
        assert.equal(snapshot.view.omittedMessageIds.has("HOLD"), true)
        assert.equal(
            snapshot.view.omittedMessageIds.has("P"),
            false,
            "CONTROL: the live sibling's parent is NOT omitted, or the test above would " +
                "discriminate nothing",
        )
    })

    it("ROUTE PARITY: bound and degraded credit the same figure, and it is pinned", async () => {
        const out: Record<string, number> = {}
        for (const exact of [true, false]) {
            const f = await scenario()
            await buildFirstBlock(f)
            await stage(f, "l10f-c2", "KEEP", "R2", { preserve: [`${f.ref("P")}-keepAA`] })
            const before = f.state.stats.totalManageTokens as number
            const applied = String((await f.execute(exact)) ?? "")
            assert.ok(
                !applied.toLowerCase().includes("could not value"),
                `the ${exact ? "bound" : "degraded"} route must apply (${applied})`,
            )
            out[exact ? "bound" : "degraded"] = (f.state.stats.totalManageTokens as number) - before
        }
        assert.equal(out.degraded, out.bound, "one queue, two routes, one closure")
        // PINNED, not merely equal: parity alone is satisfied by both routes omitting the
        // closure — which is the state this landing must NOT leave.
        assert.ok(out.bound > 1_000, `the live sibling's closure reaches the credit (${out.bound})`)
    })

    it("ITEM 3 — the refusal's two sentences, pinned, and they differ only in the MOVE", async () => {
        // Asserted at the text function as well as through a live refusal, because the live case
        // alone cannot show that the ADDRESSABLE wording is preserved — and silently regressing
        // the ordinary sentence would be the same class of defect in the other direction.
        const addressable = certifiedClosureAgentText("msg0007-bodyBB")
        assert.match(addressable, /Re-stage with that output in `preserve`, or with its message outside the range\./)
        const gone = certifiedClosureAgentText("msg0003-ordBB", "out-of-view")
        assert.match(gone, /That output's message is no longer in the conversation, so `preserve` cannot name it — re-stage with a range that excludes it\./)
        assert.doesNotMatch(
            gone,
            /Re-stage with that output in `preserve`/,
            "the move compress would REJECT must not be the one offered",
        )
        assert.equal(
            certifiedClosureAgentText(null, "out-of-view"),
            certifiedClosureAgentText(null),
            "the no-target sentence is unaffected by reach — it names no output to be out of view",
        )
    })

    it("ITEM 3 — a live refusal over an out-of-view parent offers the range move, not `preserve`", async () => {
        // `native-compacted` is the one out-of-view cause that still REACHES the bodyless refusal
        // after this landing: compressed-parent now skips, and withholding is disabled in the
        // algebra. Reached by the identical mechanism, so it is the right shape to pin.
        const f = await scenario()
        // G1 (1.1), KEEP (1.2) and HOLD (1.3) fall before this; G2 (1.4) onward do not.
        const staged: any = await stage(f, "l10f-c2", "KEEP", "R2")
        assert.ok(!staged?.isError, `premise: the compress stages (${JSON.stringify(staged)})`)
        // CP-ctx-067 B4 catches an already-bodyless sibling at staging. Preserve this
        // APPLICATION guard by publishing native compaction only after the live stage.
        f.state.lastCompaction = 1.35
        const op: any = f.state.stagedOps.at(-1)
        assert.deepEqual(
            certified(f, op).sort(),
            ["ordBB"],
            "premise: the compacted parent's ordinary sibling is certified, exactly as the " +
                "compressed-parent case was",
        )

        // This one still REFUSES (native compaction keeps failing closed); only the move it
        // offers is at issue. The refusal reaches the caller as a throw, so it is caught here.
        let thrown: unknown
        const outcome = await f.execute(true).catch((error: unknown) => {
            thrown = error
            return undefined
        })
        const applied = String((thrown as Error | undefined)?.message ?? outcome ?? "")
        assert.equal((thrown as Error | undefined)?.name, "CertifiedClosurePresentationError")
        assert.match(
            applied,
            /re-stage with a range that excludes it/,
            `the refusal must offer the move that works (${applied})`,
        )
        assert.doesNotMatch(applied, /Re-stage with that output in `preserve`/, applied)
    })

    it("DEGRADED ROUTE: the automatic path applies and reports committed bytes, not a fallback", async () => {
        const f = await scenario()
        await buildFirstBlock(f)
        await stage(f, "l10f-c2", "KEEP", "R2")
        await f.execute(false)
        assert.equal(f.state.stagedOps.length, 0, "the degraded route consumed the queue")
        assert.equal(
            f.events.find((e: any) =>
                String(e.message).includes("could not be denominated in committed bytes"),
            ),
            undefined,
            "and it did so WITHOUT falling back to the staged plan",
        )
        const executed: any = queueExecuted(f)
        assert.ok(executed, "the degraded route reported a Queue executed record")
    })

    // ========================================================================================
    // L10g — THE PROBE THAT DECIDED THE FIX'S SHAPE
    //
    // L10g closes the hierarchical arm L10f pinned red, at the producer: `bind.ts` drops every
    // `surviving-revision` effect whose parent is in the record's COMPLETED `omitted` set — the
    // validator's own predicate. Its leaves are grouped above, where L10f's pin stood
    // ("L10g CLOSED", "L10g MIXED QUEUE", "L10g ARITHMETIC", "L10g UNDO").
    //
    // This probe is recorded apart from them because it ran FIRST, red-first, and decided the
    // shape of everything above. The repair-home assessment
    // (`2026-09-20T15-32_report_hierarchical-compress-repair-home-assessment.md` §1.2) held, from
    // source alone, that the DEGRADED writer already enforces the rule at `staged-queue.ts:1789`
    // and therefore needs no mirror. That claim was source-established and NOT executed, and the
    // whole single-site verdict rests on it. It is measured here, at the unmodified base, before
    // any `lib/` line was touched.
    // ========================================================================================

    it("L10g PROBE: the DEGRADED route already applies the hierarchical shape — measured, not inferred", async () => {
        const f = await scenario()
        await buildFirstBlock(f)
        const staged: any = await stage(f, "l10f-c2", "b1", "R2", { summary: "L10G SUMMARY (b1)" })
        assert.ok(!staged?.isError, `premise: the hierarchical compress stages (${JSON.stringify(staged)})`)
        const op: any = f.state.stagedOps.at(-1)

        // PREMISES — the fixture must express the defect's shape, or a green result proves
        // nothing. Asserted against the staged op and the real producer, not assumed.
        assert.deepEqual(op.consumedBlockIds, [1], "premise: the range CONSUMES b1 (hierarchical, not straddle)")
        assert.equal(op.manageableMessageIds.includes("HOLD"), false, "premise: HOLD is RETAINED by this compress")
        assert.equal(op.manageableToolIds.includes("ordBB"), true, "premise: its ordinary sibling is a target")
        assert.deepEqual(
            certified(f, op).sort(),
            ["ordBB"],
            "premise: the producer still certifies ordBB — this route is not spared by a different derivation",
        )

        await f.execute(false)
        assert.equal(f.state.stagedOps.length, 0, "the degraded route consumed the queue — it does NOT refuse this shape")
        assert.equal(queueFailed(f), undefined, "nothing settled as a failed attempt")
        assert.equal(
            f.state.outputAuthority.outputs.revisions["ordBB"],
            undefined,
            "and it wrote NO induced revision for the inherited-omitted parent's sibling " +
                "(`staged-queue.ts:1789` filters it against the consumed-block ancestry)",
        )
    })
})

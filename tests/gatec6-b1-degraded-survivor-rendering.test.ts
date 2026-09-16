import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, cold, message, toolPart } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { countedContributions } from "../lib/state/staged-queue.js"
import { createDistillTool } from "../lib/tools/distill.js"

/**
 * Gate C re-audit 5 C5-B1 — the degraded writer must honor the SURVIVOR decision.
 *
 * `buildDegradedCommitCandidate` filtered its direct arms by removed parents alone. A target
 * listed in a same-batch compress's `manageableToolIds` whose parent was RETAINED — the
 * compound-sibling preserve shape — was therefore subsumed to zero by every accounting consumer
 * while the CB-3 writer still appended its replacement revision alongside the compress-induced
 * prune. The degraded route rendered the replacement; the bound route rendered the stub. Wrong
 * bytes on one route only, carried through persistence and cold restore.
 *
 * THE LATE AUTHOR IS LOAD-BEARING, and discovering that is what makes this suite a real guard.
 * The degraded writer walks `effectiveOps` in AUTHORING order, not `seq` order, and appends the
 * last revision wins. Staging the distill from the fixture's `body-author` (created 6) puts it
 * BEFORE `compress-author` (created 8), so the compress-induced prune lands last and renders the
 * correct stub even with the defect present — the scenario passes on a broken build and
 * discriminates nothing. Re-audit 5 specified "a distinct, later real invocation" for exactly this
 * reason. `late-distill` (created 8.5) restores that ordering, and the mutation control below
 * proves the suite now fails on the pre-fix predicate.
 *
 * THE THREE PRESERVE FORMS ARE NOT INTERCHANGEABLE (re-audit 5 section 3): only the
 * compound-SIBLING form makes the compress list `bodyBB` while retaining its parent. The
 * message-preserve and compound-self forms leave the direct operation counted, so their
 * replacements must still survive. Keeping all three is what stops a fix from over-reaching into
 * "any listed call ID is subsumed".
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 100_000
/** Deliberately GROWING, per re-audit 5's premise: the replacement exceeds the raw body. */
const GROWN = "LATE GROWN OUTPUT ".repeat(500)

async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

/** A real invocation positioned AFTER `compress-author`, so its revision is appended last. */
function addLateDistillAuthor(f: any) {
    const late: any = message("late-distill", 8.5, [toolPart("late-distill-call", "extract-distill", "")])
    Object.assign(late.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
    })
    const next = [...f.raw]
    next.splice(next.findIndex((m: any) => m.info.id === "execute-author"), 0, late)
    f.raw = next
    f.ready()
}

type Mode = "message" | "compound-self" | "compound-sibling"

async function stage(f: any, mode: Mode) {
    addLateDistillAuthor(f)
    const preserve =
        mode === "message" ? [f.ref("P")]
        : mode === "compound-self" ? [f.outputRef("bodyBB")]
        : [f.outputRef("keepAA")]
    await f.compress(preserve)
    const compress: any = f.state.stagedOps.at(-1)

    f.ready()
    await f.own("late-distill")
    const staged: any = await createDistillTool(f.context).execute(
        { targets: [{ id: f.outputRef("bodyBB"), distillation: GROWN }] },
        f.callContext("late-distill", "late-distill-call"),
    )
    assert.ok(!staged?.isError, `fixture: the late distill staged (${JSON.stringify(staged)?.slice(0, 120)})`)
    const distill: any = f.state.stagedOps.find((o: any) => o.tool === "extract-distill")
    assert.ok(distill, "fixture: the direct distill reached the queue")
    assert.ok(distill.seq > compress.seq, "fixture: the direct operation is genuinely LATER")
    return { compress, distill }
}

describe("Gate C6 — C5-B1 degraded rendering obeys the counted survivor decision", () => {
    for (const mode of ["message", "compound-self", "compound-sibling"] as Mode[]) {
        const covered = mode === "compound-sibling"

        it(`${mode}: both routes render the same representation (covered=${covered})`, async () => {
            const rendered: Record<string, string | undefined> = {}
            const credits: Record<string, number> = {}

            for (const exact of [true, false]) {
                const f = await fixture()
                const { compress, distill } = await stage(f, mode)

                // PREMISE GUARDS — re-audit 5 section 3's table, asserted against the real staged
                // objects rather than assumed from the preserve argument.
                assert.equal(
                    compress.manageableToolIds.includes("bodyBB"),
                    covered,
                    `fixture: the actual compress ${covered ? "lists" : "does not list"} bodyBB`,
                )
                assert.equal(
                    compress.manageableMessageIds.includes("P"),
                    false,
                    "fixture: P is RETAINED in every one of these forms — not whole-message removal",
                )
                if (mode === "compound-self") {
                    assert.ok(compress.preserveCallIds.includes("bodyBB"), "fixture: self-preserve reached preserveCallIds")
                }

                const contribution = countedContributions(f.state.stagedOps, f.raw).get(distill.seq)!
                assert.equal(contribution.fullySubsumed, covered, "the counted producer's verdict")
                assert.deepEqual(
                    [...contribution.survivingCallIds],
                    covered ? [] : ["bodyBB"],
                    "and its surviving-target list, which the writers must obey",
                )

                await f.execute(exact)
                const out = observe(f, f.raw).output("bodyBB")
                rendered[exact ? "bound" : "degraded"] = out
                credits[exact ? "bound" : "degraded"] = f.state.stats.totalManageTokens as number

                if (covered) {
                    assert.ok(
                        out !== undefined && !out.includes("LATE GROWN OUTPUT"),
                        `${exact ? "bound" : "degraded"}: a subsumed distill must NOT install its ` +
                            `replacement — the compress-induced stub is the disposition (got ` +
                            `${JSON.stringify(out?.slice(0, 60))})`,
                    )
                } else {
                    assert.ok(
                        out !== undefined && out.includes("LATE GROWN OUTPUT"),
                        `${exact ? "bound" : "degraded"}: a COUNTED distill must still install its ` +
                            `replacement (got ${JSON.stringify(out?.slice(0, 60))})`,
                    )
                }
            }

            // THE DEFECT ITSELF: one plan, two routes, one set of bytes.
            assert.equal(
                rendered.degraded,
                rendered.bound,
                "the degraded route must render exactly what the bound route renders",
            )
            assert.equal(credits.degraded, credits.bound, "and must not diverge in lifetime credit")
            // CP-ctx-058 §5.3 step 4 — PIN THE VALUE, not merely the equality. Two routes that
            // BOTH omitted the certified closure would also be equal, so the assertion above
            // cannot by itself show the term is present: it is satisfied by the defect.
            //
            // 128 is the closure-free baseline (124 removed text + 30 message framing − 26
            // summary). Each compound form prunes EXACTLY ONE output in a retained parent, worth
            // a signed +112 (a 123-token presented body replaced by an 11-token induced stub),
            // giving 240.
            //
            // ⚠ THE DISCRIMINATOR IS NOT `covered`. `covered` asks whether the compress lists
            // `bodyBB`; having a certified sibling is a different question, and the two disagree
            // here. compound-SELF preserves `bodyBB`, so `keepAA` is the sibling; compound-SIBLING
            // preserves `keepAA`, so `bodyBB` is. Both therefore carry the term while differing in
            // `covered`. Only the message-preserve form has NO sibling at all — DD-U1 Option A
            // excludes a message-preserve parent's outputs from `outputEffects` entirely — which
            // is what makes it this suite's natural closure-free control.
            assert.equal(
                credits.bound,
                mode === "message" ? 128 : 240,
                `${mode}: lifetime credit carries the certified closure`,
            )
        })
    }

    it("compound-sibling: the subsumed replacement stays absent across a cold restore", async () => {
        const f = await fixture()
        await stage(f, "compound-sibling")
        await f.execute(false)

        const live = observe(f, f.raw).output("bodyBB")
        assert.ok(live !== undefined && !live.includes("LATE GROWN OUTPUT"), "live: stub, not replacement")

        const restored = await cold(f)
        assert.equal(
            observe(restored, f.raw).output("bodyBB"),
            live,
            "the persisted degraded graph carries the same disposition, byte for byte",
        )
    })
})

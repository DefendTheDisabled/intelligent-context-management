/**
 * CP-ctx-058 L10e — THE REAL certified-closure refusal, staged from production parts.
 *
 * WHY A SHARED FIXTURE AND NOT AN INJECTED ERROR. Both L10e items that touch the refusal path
 * need the SAME event: item 1 asks what the OPERATOR log carries when a batch refuses, item 4
 * asks what the AGENT reads. An injected `new CertifiedClosurePresentationError(...)` answers
 * neither faithfully — it proves the plumbing moves a string, not that a real refusal produces
 * one. `cp058-l5b-certified-closure-valuation.test.ts` already carries the injected form and
 * says so; this is its end-to-end counterpart.
 *
 * THE RECIPE, and why it is the only one. `certified-closure-valuation.ts`'s bodyless-form
 * guard fires when a certified sibling materializes with no `canonicalPart`. The reachability
 * relay (`2026-09-18T17-41`) established at source that an ordinary `prune` will NOT do: a
 * pruned normal output is `journal-prune`, which RETAINS `canonicalPart` because prune leaves a
 * stub. Only `edit`/`write` prune removes the whole part, yielding `journal-part-removed`. So:
 *
 *   1. a message `P` holding TWO outputs — `keepAA` (ordinary) and `editCC` (an `edit`)
 *   2. stage a compress containing `P`, preserving `keepAA` by COMPOUND ref, while `editCC` is LIVE
 *   3. a separate sweep prunes only `editCC` → its form becomes `journal-part-removed`, with
 *      the already-staged compress still pending
 *
 * Step 2's two traps, both from the relay and both load-bearing. The preserve must be the
 * compound ref: a MESSAGE ref retains the whole message and `exact-candidate-topology.ts:154`
 * excludes every output in it (DD-U1 total exclusion), so there is no sibling and no throw. And
 * `P` must be RETAINED rather than removable — a removable parent gives its outputs
 * `subsumed-by-parent-removal`, which mints no revision (`:156-158`).
 *
 * WHAT THIS SETTLES BEYOND ITS TWO CONSUMERS. §7.74 recorded the naturally-arising case as NOT
 * driven end-to-end, and the relay bounded its own verdict at "moderate-high (0.85) … I did not
 * execute the recipe", naming an unread stage-time guard as the residual risk. Driving it here
 * closes that: the compress stages, sweep changes the snapshot, the certifier mints the revision,
 * and the application valuer refuses. CP-ctx-067 B4 now refuses the old already-bodyless STAGING
 * recipe; T22 pins that earlier refusal, while this real command sequence retains the apply guard.
 */
import assert from "node:assert/strict"
import { productionFixture, toolPart } from "./cp054-production-fixture.js"
import { setContextCount } from "../lib/state/context-count.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { nativeSweep } from "./native-sweep-fixture.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"

/** The `edit` output whose body sweep removes AFTER the compress stages. */
export const BODYLESS_CALL_ID = "editCC"

/** The output preserved by compound ref — the reason `P` is retained rather than removed. */
export const RETAINING_CALL_ID = "keepAA"

/**
 * The substring that appears in the OPERATOR's `detail` and in no agent-facing text.
 *
 * Chosen as the discriminator deliberately. The call ID is NOT usable for this: L10e item 4 puts
 * the output's compound ref (`msgNNNN-editCC`) into the agent's own text, so `editCC` stops
 * separating the two readers the moment that lands. This phrase is transform-layer vocabulary
 * that `cp058-l5b-certified-closure-valuation.test.ts` independently asserts the agent never
 * sees, so the two files hold opposite ends of one split.
 */
export const OPERATOR_ONLY_DIAGNOSIS = "bodyless current form"

/**
 * Stage — but do NOT apply — a batch whose compress prunes a bodyless certified sibling.
 *
 * Returns the production fixture with the compress staged and every premise asserted, so a
 * consumer that never reaches the refusal fails AS A FIXTURE rather than as its own subject.
 *
 * `ids` replaces the two CallIDs. `retaining` lists every output preserved by compound ref, so a
 * caller can shape the parent's sibling set, e.g. an exact-raw capture around the bodyless output.
 */
export async function stageBodylessSiblingRefusal(
    ids: { bodyless?: string; retaining?: readonly string[] } = {},
) {
    const bodyless = ids.bodyless ?? BODYLESS_CALL_ID
    const retaining = ids.retaining ?? [RETAINING_CALL_ID]
    const f = productionFixture()
    setContextCount(f.state, {
        count: 100_000,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
    })

    // `P` ships as two ordinary `read` outputs; the second becomes the `edit` this turns on.
    const p: any = f.raw.find((m: any) => m.info.id === "P")
    assert.ok(p, "fixture: the production transcript holds the retained parent P")
    p.parts = [
        ...retaining.map((callID) => toolPart(callID)),
        toolPart(bodyless, "edit", "RAW EDIT OUTPUT ".repeat(20), { filePath: "x.ts" }),
    ]

    f.ready()
    // Supplied ids are preserved under the refs the production mint publishes for them; the
    // fixture's own `outputRef` takes six raw characters, which a shaped sibling set can make ambiguous.
    const siblings = p.parts.map((part: any) => part.callID)
    const preserve = ids.retaining
        ? retaining.map((callID) => `${f.ref("P")}-${mintCallIdFragment(callID, siblings)}`)
        : retaining.map((callID) => f.outputRef(callID))
    const staged: any = await f.compress(preserve, "P", "P")
    assert.ok(!staged?.isError, `fixture: the compress stages (${JSON.stringify(staged)})`)
    const pendingSeq = f.state.stagedOps[0].seq
    // Sweep has its own durable application path, not the management queue. Protect every
    // tool-name except edit so this command changes ONLY the certified sibling, not its parent.
    const protectedTools = [...new Set(f.raw.flatMap((m: any) => m.parts)
        .filter((part: any) => part.type === "tool" && part.tool !== "edit")
        .map((part: any) => part.tool))] as string[]
    // The native /icm sweep (necessity N3 retired v1's handler from the 3.x line).
    await nativeSweep({
        state: f.state,
        logger: f.logger,
        messages: f.raw,
        config: { ...f.config, commands: { ...f.config.commands, protectedTools } },
        args: ["999"],
    })
    assert.equal(f.state.stagedOps.length, 1, "fixture: sweep must not consume the pending compress")
    assert.equal(f.state.stagedOps[0].seq, pendingSeq, "fixture: the operation was staged BEFORE sweep")

    // THE PREMISE, THROUGH THE REAL CERTIFIER. Without this a consumer could pass because the
    // batch refused for some unrelated reason, or because it never certified a sibling at all.
    const op: any = f.state.stagedOps.at(-1)
    const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
    assert.ok(derived.valid, `fixture: the topology certifies (${derived.reason ?? ""})`)
    assert.deepEqual(
        derived.topology.outputEffects
            .filter((e: any) => e.disposition === "surviving-revision")
            .map((e: any) => e.callId),
        [bodyless],
        "fixture: the pruned edit output is the ONE certified sibling of a retained parent",
    )

    return f
}

/**
 * CP-ctx-047 Landing 2 - the three derived union flags (§11.0) and the machinery that gates on
 * them. This is §9 row 13 ("Prompt surface gated per class") discharged.
 *
 * Block 1's approved text lands LATER, in the atomic removal. What is proven here is the SLOT it
 * lands into: that each union gates independently, that the per-tool tags nest inside a union the
 * way Block 1 nests them, and that all eight capability combinations resolve through
 * `resolveManagementCapabilities` rather than raw config.
 *
 * THE BODY IS A PLACEHOLDER ON PURPOSE. Asserting against Block 1's real bytes would couple this
 * proof to text that has not landed, and would make the failure mode read "the prompt changed"
 * when what broke was the gate.
 *
 * WHAT IS ASSERTED, AND WHY IT IS THE POSITIVE FORM. A false conditional REMOVES its content, so
 * every `doesNotMatch`-shaped check here would pass just as happily against machinery that is
 * simply absent - the tags unregistered and their markup dropped as unknown text. Each case
 * therefore asserts the rendering as an EXACT STRING. That also covers registration for free: an
 * unregistered `<body-tools>` would survive literally and fail the equality.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { processConditionals, type ToolFlags } from "../lib/prompts/index.js"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

// --- fixtures ---------------------------------------------------------------------------------

/**
 * §10.2 requires the eight combinations run through the real resolver, "including equivalent
 * host-denied cases through `resolveManagementCapabilities`, not raw config alone" - so the
 * capability view is always derived, never hand-built.
 */
const capsFor = (distill: boolean, prune: boolean, compress: boolean, hostDeny: string[] = []) => {
    const config: any = deepCloneConfig(defaultConfig)
    config.tools.distill.permission = distill ? "allow" : "deny"
    config.tools.prune.permission = prune ? "allow" : "deny"
    config.tools.compress.permission = compress ? "allow" : "deny"
    config.hostPermissions = { agentToolPermissions: new Map([["a", { deny: hostDeny }]]) }
    return resolveManagementCapabilities({ agentName: "a" } as any, config)
}

const flagsFrom = (caps: { distill: boolean; prune: boolean; compress: boolean }): ToolFlags => ({
    distill: caps.distill,
    prune: caps.prune,
    compress: caps.compress,
})

/** Each union standalone, carrying a marker no other tag in the template can produce. */
const STANDALONE =
    "[BT<body-tools>T</body-tools>][CR<compound-refs>C</compound-refs>][BR<block-refs>B</block-refs>]"

/**
 * Block 1's nesting SHAPE with markers in place of its words: per-tool tags inside a union, and an
 * `<extract-distill>` inside a `<prune>` (Block 1's " or " connective). The four (distill, prune)
 * states must yield four DIFFERENT strings - a fixture that cannot express the difference cannot
 * test it.
 */
const NESTED =
    "[N<body-tools>U<extract-distill>D</extract-distill><prune><extract-distill>+</extract-distill>P</prune></body-tools>]"

const expectStandalone = (bt: boolean, cr: boolean, br: boolean) =>
    `[BT${bt ? "T" : ""}][CR${cr ? "C" : ""}][BR${br ? "B" : ""}]`

const expectNested = (d: boolean, p: boolean) =>
    !d && !p ? "[N]" : `[NU${d ? "D" : ""}${p ? `${d ? "+" : ""}P` : ""}]`

const EIGHT: Array<[boolean, boolean, boolean]> = []
for (const d of [true, false]) {
    for (const p of [true, false]) {
        for (const c of [true, false]) EIGHT.push([d, p, c])
    }
}

// --- the eight combinations ---------------------------------------------------------------------

describe("§11.0 - the three union flags across all eight distill x prune x compress combinations", () => {
    for (const [d, p, c] of EIGHT) {
        it(`distill=${d} prune=${p} compress=${c}`, () => {
            const caps = capsFor(d, p, c)
            assert.equal(caps.distill, d)
            assert.equal(caps.prune, p)
            assert.equal(caps.compress, c)

            const flags = flagsFrom(caps)
            assert.equal(
                processConditionals(STANDALONE, flags),
                expectStandalone(d || p, d || p || c, p || c),
            )
            assert.equal(processConditionals(NESTED, flags), expectNested(d, p))
        })
    }
})

// --- independence -------------------------------------------------------------------------------

describe("§9 row 13 - three independent gates, not one gate written three times", () => {
    it("body-tools diverges from the other two in a compress-only agent", () => {
        // The case §9 row 13 exists for: a single body-tools gate would drop compound and block
        // teaching here, and compress-only is exactly where `preserve` and `replace` still apply.
        assert.equal(processConditionals(STANDALONE, flagsFrom(capsFor(false, false, true))), "[BT][CRC][BRB]")
    })

    it("block-refs diverges from the other two in a distill-only agent", () => {
        // Mirror image: extract-distill takes compound refs but reaches no block.
        assert.equal(processConditionals(STANDALONE, flagsFrom(capsFor(true, false, false))), "[BTT][CRC][BR]")
    })

    it("no union is constant across the eight combinations", () => {
        const bt = new Set<boolean>()
        const cr = new Set<boolean>()
        const br = new Set<boolean>()
        for (const [d, p, c] of EIGHT) {
            const r = processConditionals(STANDALONE, flagsFrom(capsFor(d, p, c)))
            bt.add(r.includes("[BTT]"))
            cr.add(r.includes("[CRC]"))
            br.add(r.includes("[BRB]"))
        }
        assert.equal(bt.size, 2, "body-tools took only one value - its gating is unfalsifiable")
        assert.equal(cr.size, 2, "compound-refs took only one value - its gating is unfalsifiable")
        assert.equal(br.size, 2, "block-refs took only one value - its gating is unfalsifiable")
    })
})

// --- the compound-refs inertness finding ---------------------------------------------------------

describe("§11.0 - `compound-refs` is INERT in production, pinned rather than assumed", () => {
    it("it carries exactly `anyStageTool` in every combination", () => {
        for (const [d, p, c] of EIGHT) {
            const caps = capsFor(d, p, c)
            const rendered = processConditionals(STANDALONE, flagsFrom(caps)).includes("[CRC]")
            assert.equal(rendered, caps.anyStageTool, `distill=${d} prune=${p} compress=${c}`)
        }
    })

    it("its only false case is the one the system prompt never reaches", () => {
        // `hooks.ts:1680-1684` sets `executeManagement = promptCapabilities.anyStageTool` and
        // RETURNS without calling `renderSystemPrompt` when it is false. So seven combinations
        // render, and `compound-refs` is true in all seven: the gate cannot suppress anything in
        // a prompt an agent actually received. Retained because §11.0 specifies it and Block 1
        // uses it; recorded here so the fact is discoverable rather than rediscovered.
        assert.equal(capsFor(false, false, false).anyStageTool, false)

        const rendering = EIGHT.map(([d, p, c]) => capsFor(d, p, c)).filter((k) => k.anyStageTool)
        assert.equal(rendering.length, 7)
        for (const caps of rendering) {
            assert.equal(processConditionals(STANDALONE, flagsFrom(caps)).includes("[CRC]"), true)
        }
    })
})

// --- host deny equivalence ------------------------------------------------------------------------

describe("§10.2 - host deny is equivalent to config deny, and raw config alone would miss it", () => {
    it("compress-only by host deny gates exactly as compress-only by config", () => {
        const byHost = capsFor(true, true, true, ["extract-distill", "prune"])
        // Raw config says all three are allowed; only the resolver sees the host deny.
        assert.equal(byHost.distill, false)
        assert.equal(byHost.prune, false)
        assert.equal(byHost.compress, true)

        const rendered = processConditionals(STANDALONE, flagsFrom(byHost))
        assert.equal(rendered, processConditionals(STANDALONE, flagsFrom(capsFor(false, false, true))))
        assert.equal(rendered, "[BT][CRC][BRB]")
        assert.equal(processConditionals(NESTED, flagsFrom(byHost)), "[N]")
    })

    it("a host deny of execute-management alone moves no union", () => {
        // The resolver keeps `execute` distinct from the three staging terms; the unions read the
        // staging terms only, so this deny must be invisible to them.
        const denied = capsFor(true, true, true, ["execute-management"])
        assert.equal(denied.execute, false)
        assert.equal(processConditionals(STANDALONE, flagsFrom(denied)), "[BTT][CRC][BRB]")
    })
})

// --- the nesting mechanism -------------------------------------------------------------------------

describe("nesting - the shape Block 1 uses, proven before its text lands", () => {
    it("the four (distill, prune) states yield four DIFFERENT renderings", () => {
        const out = [
            processConditionals(NESTED, { distill: true, prune: true, compress: false }),
            processConditionals(NESTED, { distill: true, prune: false, compress: false }),
            processConditionals(NESTED, { distill: false, prune: true, compress: false }),
            processConditionals(NESTED, { distill: false, prune: false, compress: false }),
        ]
        assert.deepEqual(out, ["[NUD+P]", "[NUD]", "[NUP]", "[N]"])
        assert.equal(new Set(out).size, 4, "a fixture that cannot express the difference cannot test it")
    })

    it("a false union drops its nested tags whole, leaving no markup behind", () => {
        const r = processConditionals(NESTED, { distill: false, prune: false, compress: true })
        assert.equal(r, "[N]")
        assert.doesNotMatch(r, /<\/?(body-tools|extract-distill|prune)>/)
    })

    it("SAME-named nesting is NOT supported, which is why no prompt uses it", () => {
        // Non-greedy: the INNER close ends the outer pair, so literal markup survives. Pinned so
        // that a future "fix" to a greedy match - which would break the differently-named nesting
        // above by swallowing to the LAST close - fails here first.
        const r = processConditionals("<prune>A<prune>B</prune>C</prune>", {
            distill: false,
            prune: true,
            compress: false,
        })
        assert.match(r, /<\/?prune>/)
    })
})

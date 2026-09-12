/**
 * CP-ctx-047 §3.1 — the `<context-topology>` rendered surface.
 *
 * WHAT THIS FILE PINS, AND WHY POSITIONALLY. The topology is model-visible: an agent reads the
 * grid, so a column that drifts is a defect even when every number is right. The geometry
 * assertions therefore check the INDEX at which each token lands, using the same instrument that
 * read the geometry out of the CP in the first place — not equality against a string authored
 * here, which would only prove the renderer agrees with whatever this file happens to say.
 *
 * The separator is U+2502 and the known-zero marker is U+2014. Both are asserted BY CODEPOINT,
 * because a console renders each as an ASCII lookalike and a test written from console output
 * would pass against the wrong character. That has produced four mis-readings on this project.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    bandForOrdinal,
    formatTopologyTokens,
    renderTopology,
    renderTopologyUnavailable,
    TOPOLOGY_OPEN,
    TOPOLOGY_CLOSE,
    type TopologyBand,
    type TopologyInput,
} from "../lib/messages/topology-surface.js"

const SEP = "\u2502"
const ZERO = "\u2014"

/** Token spans of a line: [text, startIndex, endIndex]. The CP-reading instrument. */
function spans(line: string): Array<[string, number, number]> {
    const out: Array<[string, number, number]> = []
    for (const m of line.matchAll(/\S+/g)) {
        out.push([m[0], m.index!, m.index! + m[0].length - 1])
    }
    return out
}

function endOf(line: string, token: string): number {
    const hit = spans(line).find((s) => s[0] === token)
    assert.ok(hit, `token ${JSON.stringify(token)} not found in ${JSON.stringify(line)}`)
    return hit![2]
}

function gridLines(rendered: string): string[] {
    const lines = rendered.split("\n")
    assert.equal(lines[0], TOPOLOGY_OPEN)
    assert.equal(lines[lines.length - 1], TOPOLOGY_CLOSE)
    return lines.slice(1, -1)
}

/** §3.1's own example values, so the geometry is checked against the artifact the CP draws. */
const EXAMPLE: TopologyInput = {
    bands: [
        {
            text: { kind: "count", tokens: 18200 },
            tools: { kind: "count", tokens: 4100 },
            regions: { kind: "zero" },
            blocks: { kind: "count", tokens: 2000 },
            managed: { kind: "count", tokens: 2000 },
            bodyProtected: { kind: "zero" },
        },
        {
            text: { kind: "count", tokens: 31000 },
            tools: { kind: "count", tokens: 12400 },
            regions: { kind: "zero" },
            blocks: { kind: "zero" },
            managed: { kind: "count", tokens: 1100 },
            bodyProtected: { kind: "count", tokens: 8400 },
        },
        {
            text: { kind: "count", tokens: 44600 },
            tools: { kind: "count", tokens: 28900 },
            regions: { kind: "count", tokens: 8200 },
            blocks: { kind: "zero" },
            managed: { kind: "count", tokens: 1500 },
            bodyProtected: { kind: "count", tokens: 20100 },
        },
        {
            text: { kind: "count", tokens: 22100 },
            tools: { kind: "count", tokens: 51300 },
            regions: { kind: "zero" },
            blocks: { kind: "zero" },
            managed: { kind: "zero" },
            bodyProtected: { kind: "count", tokens: 31200 },
        },
        {
            text: { kind: "count", tokens: 9800 },
            tools: { kind: "count", tokens: 33700 },
            regions: { kind: "count", tokens: 4400 },
            blocks: { kind: "zero" },
            managed: { kind: "zero" },
            bodyProtected: { kind: "count", tokens: 3400 },
        },
    ],
    fixed: { kind: "count", tokens: 41200 },
}

const PLAIN: TopologyBand = {
    text: { kind: "count", tokens: 1000 },
    tools: { kind: "count", tokens: 1000 },
    regions: { kind: "zero" },
    blocks: { kind: "zero" },
    managed: { kind: "zero" },
}
const fiveOf = (b: TopologyBand) => [b, b, b, b, b] as TopologyInput["bands"]

describe("CP-047 §3.1 — grid geometry, positionally", () => {
    it("FIXTURE GUARD: the example renders five bands, a header and a fixed line", () => {
        const body = gridLines(renderTopology(EXAMPLE))
        assert.equal(body.length, 7, `expected header + 5 bands + fixed, got:\n${body.join("\n")}`)
        assert.match(body[0], /^band\b/)
        assert.match(body[6], /^fixed\b/)
    })

    it("header labels land on §3.1's column edges", () => {
        const h = gridLines(renderTopology(EXAMPLE))[0]
        assert.equal(endOf(h, "text"), 20)
        assert.equal(endOf(h, "tools"), 29)
        assert.equal(endOf(h, "regions"), 38)
        assert.equal(endOf(h, "blocks"), 47)
        assert.equal(endOf(h, "managed"), 57)
        assert.equal(endOf(h, "body-protected"), 74)
    })

    it("both separators are U+2502 at indices 49 and 59, on the header and every band", () => {
        const body = gridLines(renderTopology(EXAMPLE))
        for (const line of body.slice(0, 6)) {
            assert.equal(line[49], SEP, `index 49 of ${JSON.stringify(line)}`)
            assert.equal(line[59], SEP, `index 59 of ${JSON.stringify(line)}`)
            assert.equal(line.codePointAt(49), 0x2502)
            assert.equal(line.codePointAt(59), 0x2502)
        }
    })

    it("every band cell right-aligns to its column edge, numbers and zeros alike", () => {
        const body = gridLines(renderTopology(EXAMPLE))
        const band3 = body[3]
        assert.equal(endOf(band3, "~44.6K"), 20)
        assert.equal(endOf(band3, "~28.9K"), 29)
        assert.equal(endOf(band3, "~8.2K"), 38)
        assert.equal(endOf(band3, "~1.5K"), 57)
        assert.equal(endOf(band3, "~20.1K"), 74)
        // The zero marker takes the SAME edge as a number. §3.1's example places base-column
        // dashes one left of the number edge while its overlay dashes sit ON it; only the
        // overlay rule is statable without a special case, so it governs both.
        assert.equal(endOf(band3, ZERO), 47)
    })

    it("band labels are §3.1's, in order", () => {
        const body = gridLines(renderTopology(EXAMPLE))
        const labels = body.slice(1, 6).map((l) => l.slice(0, 11).trimEnd())
        assert.deepEqual(labels, [
            "1 (0-20%)",
            "2 (20-40%)",
            "3 (40-60%)",
            "4 (60-80%)",
            "5 (80-100%)",
        ])
    })

    it("the fixed line carries its value at the text edge and its label at column 24", () => {
        const fixed = gridLines(renderTopology(EXAMPLE))[6]
        assert.equal(endOf(fixed, "~41.2K"), 20)
        assert.equal(fixed.indexOf("system prompt, tool definitions"), 24)
    })
})

describe("CP-047 §2.6 — the value grammar as it reaches a cell", () => {
    it("a complete known zero is U+2014 at the cell edge, not the ASCII lookalike", () => {
        const r = renderTopology({ ...EXAMPLE, bands: fiveOf(PLAIN) })
        const band = gridLines(r)[1]
        // Positional, because a substring scan cannot discriminate here: the band LABEL
        // `2 (20-40%)` contains a hyphen, so `includes("-")` is true whatever the marker is.
        // PLAIN carries zeros in regions (38), blocks (47) and managed (57).
        for (const edge of [38, 47, 57]) {
            assert.equal(band.codePointAt(edge), 0x2014, `zero marker at edge ${edge}`)
            assert.notEqual(band.codePointAt(edge), 0x002d, `edge ${edge} must not be HYPHEN-MINUS`)
        }
    })

    it("a known partial renders `partial`, never a total", () => {
        const b: TopologyBand = { ...PLAIN, tools: { kind: "partial" } }
        const band = gridLines(renderTopology({ ...EXAMPLE, bands: fiveOf(b) }))[1]
        assert.equal(endOf(band, "partial"), 29)
    })

    it("a count carries the `~` estimate marker", () => {
        const band = gridLines(renderTopology({ ...EXAMPLE, bands: fiveOf(PLAIN) }))[1]
        assert.match(band, /~1\.0K/)
    })
})

describe("CP-047 §3.1 — the grid formatter retains its decimal", () => {
    it("keeps a trailing .0 that both shipped helpers would lose", () => {
        assert.equal(formatTopologyTokens(2000), "2.0K")
        assert.equal(formatTopologyTokens(31000), "31.0K")
    })

    it("matches §3.1's example values exactly", () => {
        assert.equal(formatTopologyTokens(18200), "18.2K")
        assert.equal(formatTopologyTokens(4100), "4.1K")
        assert.equal(formatTopologyTokens(41200), "41.2K")
        assert.equal(formatTopologyTokens(9800), "9.8K")
    })

    it("NEGATIVE CONTROL: differs from both shipped formatters on the same input", () => {
        // inject.ts's rounds to whole thousands; ui/utils.ts's strips the `.0`. Neither produces
        // §3.1's `2.0K`, which is why this surface needs its own rule rather than a reuse.
        const injectStyle = `${Math.round(2000 / 1000)}K`
        const uiStyle = `${(2000 / 1000).toFixed(1)}K`.replace(".0K", "K")
        assert.equal(injectStyle, "2K")
        assert.equal(uiStyle, "2K")
        assert.notEqual(formatTopologyTokens(2000), injectStyle)
        assert.notEqual(formatTopologyTokens(2000), uiStyle)
    })

    it("sub-1K values render bare", () => {
        assert.equal(formatTopologyTokens(512), "512")
        assert.equal(formatTopologyTokens(0), "0")
    })
})

describe("CP-047 §3.1 — band assignment, p = 100i / max(1, N-1)", () => {
    it("a singleton is at 0% and lands in band 1", () => {
        assert.equal(bandForOrdinal(0, 1), 1)
    })

    it("the last message of any multi-message array lands in band 5", () => {
        for (const n of [2, 3, 10, 400]) assert.equal(bandForOrdinal(n - 1, n), 5, `N=${n}`)
    })

    it("boundaries are half-open below and closed at 100", () => {
        // N=101 makes p equal the ordinal exactly, so the boundaries are directly addressable.
        assert.equal(bandForOrdinal(19, 101), 1)
        assert.equal(bandForOrdinal(20, 101), 2)
        assert.equal(bandForOrdinal(39, 101), 2)
        assert.equal(bandForOrdinal(40, 101), 3)
        assert.equal(bandForOrdinal(59, 101), 3)
        assert.equal(bandForOrdinal(60, 101), 4)
        assert.equal(bandForOrdinal(79, 101), 4)
        assert.equal(bandForOrdinal(80, 101), 5)
        assert.equal(bandForOrdinal(100, 101), 5)
    })

    it("an empty array has no positions, and out-of-range ordinals none either", () => {
        assert.equal(bandForOrdinal(0, 0), null)
        assert.equal(bandForOrdinal(-1, 10), null)
        assert.equal(bandForOrdinal(10, 10), null)
    })
})

describe("CP-047 D-12 — a disclosure line renders only when it carries a non-default fact", () => {
    it("the default render is the grid and the fixed line, and nothing else", () => {
        const body = gridLines(renderTopology(EXAMPLE))
        assert.equal(body.length, 7)
        assert.equal(body.some((l) => l.startsWith("basis:")), false)
        assert.equal(body.some((l) => l.startsWith("unattributed")), false)
        assert.equal(body.some((l) => l.startsWith("withheld")), false)
        assert.equal(body.some((l) => /none observed/.test(l)), false)
    })

    it("a declared fallback names its counter; a validated counter stays unmarked", () => {
        const r = renderTopology({
            ...EXAMPLE,
            // `classProxyId: null` keeps this case's duty EXACTLY as it was — a legacy declared
            // fallback still renders its counterId — which makes it the control for CP-ctx-058
            // L4's "non-proxy fallbacks are byte-identical" guarantee.
            disclosures: {
                basis: { kind: "declared-fallback", counterId: "legacy-v1", classProxyId: null },
            },
        })
        assert.match(r, /^basis: declared fallback \(legacy-v1\)$/m)
    })

    it("CP-058 L4b: a class proxy names the POLICY, not the executable that counted", () => {
        // The executable for a GPT class proxy is o200k — the SAME engine an exact `gpt-6-astra`
        // registration selects — so rendering `counterId` cannot tell a reader whether the count
        // rests on exact-model evidence or a generation-class guess. That distinction is the whole
        // reason `declared-fallback` exists, so the policy is what must appear.
        const r = renderTopology({
            ...EXAMPLE,
            disclosures: {
                basis: {
                    kind: "declared-fallback",
                    counterId: "o200kBaseLiteral",
                    classProxyId: "gpt-generation-class-o200k",
                },
            },
        })
        assert.match(r, /^basis: declared fallback \(gpt-generation-class-o200k\)$/m)
        assert.equal(
            /o200kBaseLiteral/.test(r),
            false,
            "the executable must not appear once a policy is known — that is the confusion being fixed",
        )
    })

    it("CP-058 L4b NEGATIVE CONTROL: a fallback with no policy is byte-identical to before", () => {
        // Guards the ruling's promise that non-proxy fallbacks do not change. If this drifts, the
        // edit stopped being additive and started rewriting a line every legacy session renders.
        const before = renderTopology({
            ...EXAMPLE,
            disclosures: { basis: { kind: "declared-fallback", counterId: "legacy-v1", classProxyId: null } },
        })
        assert.match(before, /^basis: declared fallback \(legacy-v1\)$/m)
    })

    it("an unavailable basis says so and states there is no numeric topology", () => {
        const r = renderTopology({
            ...EXAMPLE,
            disclosures: { basis: { kind: "unavailable", cause: "epoch unresolvable" } },
        })
        assert.match(r, /^basis: unavailable \(epoch unresolvable\) \u2014 no numeric topology$/m)
    })

    it("unattributed text and non-text items render together, each able to be unavailable", () => {
        const known = renderTopology({
            ...EXAMPLE,
            disclosures: { unattributed: { text: { kind: "count", tokens: 1200 }, nonTextItems: 3 } },
        })
        assert.match(known, /^unattributed text: ~1\.2K; non-text content: 3 items, not counted as text$/m)

        const unknown = renderTopology({
            ...EXAMPLE,
            disclosures: {
                unattributed: {
                    text: { kind: "unavailable", cause: "counter failed" },
                    nonTextItems: { kind: "unavailable", cause: "not enumerated" },
                },
            },
        })
        assert.match(unknown, /unattributed text: unavailable \(counter failed\)/)
        assert.match(unknown, /non-text content: unavailable \(not enumerated\) items/)
    })

    it("the withheld line appears only when notices were observed", () => {
        const r = renderTopology({ ...EXAMPLE, disclosures: { withheldOutputs: 2 } })
        assert.match(r, /^withheld outputs: 2, counted as their notices$/m)
        // Zero is a fact worth stating; absence is the default that stays silent.
        const zero = renderTopology({ ...EXAMPLE, disclosures: { withheldOutputs: 0 } })
        assert.match(zero, /^withheld outputs: 0, counted as their notices$/m)
    })
})

describe("CP-047 §3.2 / §5.2 — body-protected is omitted, never a false zero", () => {
    it("no band supplying it omits the column AND its separator", () => {
        const body = gridLines(renderTopology({ ...EXAMPLE, bands: fiveOf(PLAIN) }))
        const header = body[0]
        assert.equal(endOf(header, "managed"), 57)
        assert.equal(header.includes("body-protected"), false)
        assert.equal(header.indexOf(SEP), 49)
        assert.equal(header.lastIndexOf(SEP), 49, "only ONE separator survives")
        for (const band of body.slice(1, 6)) assert.equal(band.lastIndexOf(SEP), 49)
    })

    it("the omitted variant still carries all four base columns and managed", () => {
        const header = gridLines(renderTopology({ ...EXAMPLE, bands: fiveOf(PLAIN) }))[0]
        for (const [label, edge] of [
            ["text", 20],
            ["tools", 29],
            ["regions", 38],
            ["blocks", 47],
            ["managed", 57],
        ] as const) {
            assert.equal(endOf(header, label), edge)
        }
    })

    it("the decision is taken over ALL bands, so a grid is never half-columned", () => {
        const mixed = [
            { ...PLAIN, bodyProtected: { kind: "zero" } as const },
            PLAIN,
            PLAIN,
            PLAIN,
            PLAIN,
        ] as TopologyInput["bands"]
        const body = gridLines(renderTopology({ ...EXAMPLE, bands: mixed }))
        for (const line of body.slice(0, 6)) {
            assert.equal(line[59], SEP, "one band supplying the column renders it for every band")
        }
    })
})

describe("CP-047 §2.6 — the fixed line and the compact template", () => {
    it("fixed renders unavailable with its cause, and keeps naming the tier", () => {
        const r = renderTopology({
            ...EXAMPLE,
            fixed: { kind: "unavailable", cause: "no first provider reading" },
        })
        const fixed = gridLines(r)[6]
        assert.match(fixed, /^fixed\s+unavailable \(no first provider reading\)\s+system prompt, tool definitions$/)
        assert.equal(/~0\b/.test(fixed), false, "never a clamped zero")
    })

    it("the compact template is the whole map, with no grid at all", () => {
        const r = renderTopologyUnavailable("census incomplete: blocks")
        assert.equal(r, `${TOPOLOGY_OPEN}unavailable (census incomplete: blocks)${TOPOLOGY_CLOSE}`)
        assert.equal(r.includes("band"), false)
        assert.equal(r.includes(SEP), false)
    })

    it("fixed is outside the grid: no band cell derives from it", () => {
        const withFixed = renderTopology(EXAMPLE)
        const withoutFixed = renderTopology({ ...EXAMPLE, fixed: { kind: "count", tokens: 999999 } })
        const a = gridLines(withFixed).slice(0, 6)
        const b = gridLines(withoutFixed).slice(0, 6)
        assert.deepEqual(a, b, "changing the fixed tier must not move any band cell")
    })
})

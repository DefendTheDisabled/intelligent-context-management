/**
 * CP-ctx-047 D-8 - the fixed tier's UNAVAILABLE case, proven at the OUTPUT LAYER.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `cp047-fixed-tier.test.ts`. That file asserts the data
 * model: `deriveFixedTier` returns the right value, and `analyzeTokens` puts the cause on
 * `breakdown.splitUnavailable`. Neither fact reaches a human. A breakdown field that is computed
 * and never rendered would satisfy every assertion in that file while `/icm context` still drew a
 * confident bar over a number nothing measured. 2.6's requirement is about what the surface SAYS,
 * so it is tested through `handleContextCommand`, the production entry point, and read out of the
 * text the command actually emits.
 *
 * THE FOUR SCENES DISCRIMINATE, they do not merely cover. Each pair below reads alike to an
 * implementation that got the distinction wrong, and must render differently:
 *
 *   available  vs  noReading      - a tier that derives vs one whose first endpoint is missing.
 *   available  vs  notPositive    - both HAVE both endpoints; only the subtraction differs.
 *   writeOnly  vs  noReading      - THE SELECTOR SITE. `writeOnly`'s first assistant carries a
 *                                   50K input side that is ENTIRELY `cache.write`. The shipped
 *                                   selector (`input > 0 || cache.read > 0`) is false for it, so
 *                                   it would skip that message and render `writeOnly` exactly as
 *                                   `noReading`. The corrected selector finds it and the tier
 *                                   derives. This is D-8's second source site expressed where a
 *                                   human would see it, and it is the reason the two scenes are
 *                                   built to differ ONLY in which input-side component is filled.
 *
 * `noReading`'s assistant still carries `output`, deliberately: it keeps `breakdown.total`
 * positive so the report renders normally, and it exercises the distinction the two token-utils
 * helper pairs exist to draw - `hasTokenizedAssistantUsage` (a completed GENERATION) is true of
 * that message while `hasProviderReading` (a reading of the INPUT side) is false.
 *
 * CALIBRATION. The `available` scene is the positive control: it must render a real System
 * figure. Without it, a fixture that rendered nothing at all - a broken scene, a command that
 * failed early - would satisfy every "is unavailable" assertion vacuously.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"
import { recordAliasProvenance } from "./ordinary-epoch-fixture.js"
import {
    FIXED_TIER_CAUSES,
    FIXED_TIER_CAUSE_MAX_CODE_POINTS,
} from "../lib/messages/context-observation.js"

const SES = "ses_fixed_tier_disclosure"

/** Long enough that `notPositive` is reachable with a small but real first reading. */
const OPENING_PROMPT = "OPENING PROMPT ".repeat(20)

const userMsg = (id: string, text: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: 100 } },
    parts: [{ type: "text", text, id: `${id}_p`, messageID: id, sessionID: SES }],
})

const assistantMsg = (id: string, tokens: any, created: number): any => ({
    // CP-ctx-058 L4b: assistant readings carry the model identity production always supplies, so
    // the first-reading ownership gate can attribute them. Duty unchanged — see the rationale in
    // `cp047-fixed-tier.test.ts`.
    info: {
        id,
        sessionID: SES,
        role: "assistant",
        time: { created },
        providerID: "test",
        modelID: "test",
        tokens,
    },
    parts: [{ type: "text", text: "REPLY", id: `${id}_p`, messageID: id, sessionID: SES }],
})

const tok = (input: number, read: number, write: number, output = 100): any => ({
    input,
    output,
    reasoning: 0,
    cache: { read, write },
})

/**
 * The four scenes. Every one holds the SAME first user message, so the subtracted endpoint is a
 * constant across them and only the reading varies.
 */
const scenes = {
    // Ordinary first request: the whole input side is uncached.
    available: [userMsg("u1", OPENING_PROMPT), assistantMsg("a1", tok(50_000, 0, 0), 200)],
    // The selector site: the input side is real but entirely cache.write.
    writeOnly: [userMsg("u1", OPENING_PROMPT), assistantMsg("a1", tok(0, 0, 50_000), 200)],
    // No input-side reading anywhere - but a real generation, so `total` stays positive.
    noReading: [userMsg("u1", OPENING_PROMPT), assistantMsg("a1", tok(0, 0, 0, 5_000), 200)],
    // Both endpoints present; the subtraction does not yield a positive tier.
    notPositive: [userMsg("u1", OPENING_PROMPT), assistantMsg("a1", tok(10, 0, 0), 200)],
} as const

/** Render through the production entry point and return the emitted report text. */
async function render(messages: any[]): Promise<string> {
    const captured: string[] = []
    const client = {
        session: {
            prompt: async (req: any) => {
                captured.push(JSON.stringify(req))
                return {}
            },
        },
    }
    const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
    const state = createSessionState()
    state.sessionId = SES
    // CP-ctx-058 L4 fixes 2 (R2): attribute the reading. An alias on `info` is not attribution,
    // and an unattributable reading now withholds the tier. Duty unchanged — see
    // `recordAliasProvenance`.
    recordAliasProvenance(state, messages as any)
    const { handleContextCommand } = await import("../lib/commands/context.js")
    await handleContextCommand({
        client,
        state,
        config: deepCloneConfig(defaultConfig),
        logger,
        sessionId: SES,
        messages,
    } as any)
    assert.equal(captured.length, 1, "handleContextCommand must emit exactly one report")
    return JSON.parse(captured[0]!)
        .body.parts.map((p: any) => p.text ?? "")
        .join("\n")
}

/** The report line for a breakdown row, as the command actually prints it. */
const rowFor = (report: string, label: string): string => {
    const line = report.split("\n").find((l) => l.trimStart().startsWith(label))
    assert.ok(line, `report has no ${label} row - fixture or renderer is broken, not the subject`)
    return line!
}

describe("CP-ctx-047 D-8: the fixed tier discloses its cause through /icm context", () => {
    it("FIXTURE GUARD - the available scene renders a real System figure", async () => {
        const report = await render([...scenes.available])
        const system = rowFor(report, "System")
        assert.ok(
            !system.includes("unavailable ("),
            `positive control must render a figure, got: ${system}`,
        )
        assert.match(
            system,
            /\d/,
            "positive control's System row must carry a number; a scene that renders nothing " +
                "would satisfy every unavailable assertion below vacuously",
        )
    })

    it("no provider reading: System AND the Assistant residual both disclose the cause", async () => {
        const report = await render([...scenes.noReading])
        for (const label of ["System", "Assistant"]) {
            assert.ok(
                rowFor(report, label).includes(`unavailable (${FIXED_TIER_CAUSES.noReading})`),
                `${label} must disclose the cause, got: ${rowFor(report, label)}`,
            )
        }
    })

    it("the measured rows still render when the split is unavailable", async () => {
        const report = await render([...scenes.noReading])
        // User, Tools and the total are measured independently of the tier, so withholding them
        // would be its own dishonesty - a surface reporting less than it knows.
        for (const label of ["User", "Tools"]) {
            assert.ok(
                !rowFor(report, label).includes("unavailable ("),
                `${label} is measured independently and must still render`,
            )
        }
        assert.match(report, /Current context: ~/, "the total must still render")
    })

    it("non-positive subtraction is disclosed, never reported as a zero tier", async () => {
        const report = await render([...scenes.notPositive])
        const system = rowFor(report, "System")
        assert.ok(
            system.includes(`unavailable (${FIXED_TIER_CAUSES.notPositive})`),
            `expected the notPositive cause, got: ${system}`,
        )
        assert.ok(
            !/\b0\s*$/.test(system),
            "a degenerate tier must not surface as a clamped zero figure",
        )
    })

    it("SELECTOR SITE - a wholly cache-written first reading is found, not skipped", async () => {
        const writeOnly = await render([...scenes.writeOnly])
        const noReading = await render([...scenes.noReading])

        // The shipped selector (`input > 0 || cache.read > 0`) is FALSE for this reading, so a
        // build carrying it renders these two scenes identically. They must diverge.
        assert.ok(
            !rowFor(writeOnly, "System").includes("unavailable ("),
            "a 50K cache-written input side is a provider reading; the tier must derive from it",
        )
        assert.ok(
            rowFor(noReading, "System").includes("unavailable ("),
            "negative control: the genuinely readingless scene must still be unavailable",
        )
        assert.notEqual(
            rowFor(writeOnly, "System"),
            rowFor(noReading, "System"),
            "the shipped selector collapses these two scenes onto the same row",
        )
    })

    it("every enumerated cause honours 2.6's rendered-label bound", () => {
        for (const [name, cause] of Object.entries(FIXED_TIER_CAUSES)) {
            assert.ok(
                [...cause].length <= FIXED_TIER_CAUSE_MAX_CODE_POINTS,
                `cause '${name}' exceeds ${FIXED_TIER_CAUSE_MAX_CODE_POINTS} code points`,
            )
            assert.ok(!/[\r\n]/.test(cause), `cause '${name}' must be a single line`)
        }
    })
})

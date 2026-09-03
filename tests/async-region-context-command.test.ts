/**
 * CP-040 lane B6, Piece 2 — `/icm context` region routing (§4.8 bullets 6-7, §10.6 item 8).
 *
 * TWO DISTINCT CLAIMS, and they fail for different reasons, so they get different instruments.
 *
 *   1. QUANTITY. "`/icm context` consume[s] the sibling materializer's complete active callback
 *      text" (§3.5.3), and §10.6's accounting mutation control must fail a build that "reads
 *      stored raw callback text after a revision". `/icm context` reads messages from SESSION
 *      STORAGE, where the callback part still holds its original body — ICM never rewrites host
 *      storage — so before this lane a pruned region was still counted at its pre-management size.
 *
 *   2. CATEGORY COUNT. "active managed-output-target count includes the async occurrence
 *      separately from unique tool-call count" (§4.8 bullet 6), while bullet 7 forbids a region
 *      key from entering `manage.toolIds`. Those two together leave a region needing its own
 *      count, and without one a region-only session renders a `Managed:` line attributing tokens
 *      to nothing at all.
 *
 * DRIVEN THROUGH `handleContextCommand`, THE PRODUCTION ENTRY POINT — not through the exported
 * `analyzeTokens`. "Core used by production" is not "caller exercised": the count only reaches a
 * human through `formatContextMessage`, and a breakdown field that is computed but never rendered
 * would satisfy an `analyzeTokens` assertion while shipping nothing. Group 2's defect lives
 * entirely in the renderer, so an internal-only test could not have seen it.
 *
 * THE QUANTITY INSTRUMENT IS A DELTA BETWEEN TWO RENDERS, not an absolute against a re-derived
 * expectation. Asserting `tools === countTokens(activeText)` would compute the expected value with
 * the same tokenizer the subject uses, so a routing bug and its expectation would move together.
 * Comparing an unmanaged scene against an identical-but-pruned one cannot do that: the body's
 * bytes are either counted or they are not.
 *
 * CALIBRATION. Group 1 carries its own positive control — the unmanaged scene must report the
 * body — so a run where BOTH scenes report zero (a broken fixture, a classifier that stopped
 * classifying) fails rather than passing vacuously. The scene builder additionally asserts that
 * the fixture classifies before any expectation is formed.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)

const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

/** Real bytes captured by executing OpenCode's own render path — never a transcribed template. */
const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

let seq = 0
const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(20, "0")}`

/**
 * The captured `completed.plain` envelope with a LARGE body spliced into its `<task_result>`
 * interior.
 *
 * The envelope bytes stay exactly as OpenCode rendered them — only the interior varies, which is
 * precisely the region under test, so the classifier still validates against real captured bytes.
 * The captured body is 18 characters ("Child answer body."), which is too small for a prune delta
 * to be legible beside the task-start stub that also sits in Tools; a large interior makes the
 * difference unmistakable without fabricating an envelope.
 */
const BIG_BODY = "region payload line.\n".repeat(1200)
const bigCallbackText = (): string => {
    const raw = bytes("completed.plain")
    const spliced = raw.replace("Child answer body.", BIG_BODY)
    assert.notEqual(spliced, raw, "splice anchor missing — regenerate against the fixture")
    return spliced
}

const taskStartMessage = (callId: string): any => ({
    info: {
        id: nextId("msg_start"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        {
            id: nextId("prt_"),
            type: "tool",
            tool: "task",
            callID: callId,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

/** The assistant step carrying the authoring prune call the commit boundary resolves to. */
const authoringMessage = (partId: string, callId: string): any => ({
    info: {
        id: nextId("msg_authoring"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_200_000 },
    },
    parts: [
        { id: nextId("prt_"), type: "step-start" },
        { id: partId, type: "tool", tool: "prune", callID: callId, state: { status: "completed" } },
    ],
})

/** Provider usage, so `breakdown.total` is realistic. No parts, so it does not move the split. */
const tokenizedAssistant = (): any => ({
    info: {
        id: nextId("msg_usage"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_300_000 },
        tokens: { input: 60_000, output: 250, reasoning: 0, cache: { read: 1000, write: 0 } },
    },
    parts: [],
})

type Scene = { messages: any[]; state: any; key: string }

/**
 * A callback carrying a large distinctive body, optionally with a committed region revision.
 *
 * The evidence is taken FROM `classifyAsyncCallbacks` rather than retyped, so the fixture cannot
 * silently stop classifying while the test still passes.
 */
function scene(revision?: { kind: "extract-distill"; text: string } | { kind: "prune" }): Scene {
    const raw = bigCallbackText()
    const callbackId = nextId("msg_callback")
    const callbackPartId = nextId("prt_cb")
    const authoringPartId = nextId("prt_auth")
    const authoringCallId = `toolu_auth${++seq}`

    const callback = {
        info: {
            id: callbackId,
            role: "user",
            sessionID: PARENT,
            time: { created: 1_756_000_100_000 },
        },
        parts: [{ id: callbackPartId, type: "text", synthetic: true, text: raw }],
    }
    const authoring = authoringMessage(authoringPartId, authoringCallId)
    const messages: any[] = [
        taskStartMessage(`toolu_start${++seq}`),
        callback,
        authoring,
        tokenizedAssistant(),
    ]

    const outcome: any = classifyAsyncCallbacks(messages as any).get(callbackId)
    assert.equal(
        outcome?.kind,
        "classified",
        "the fixture did not classify — every expectation below would prove nothing",
    )

    const target = {
        kind: "async-task-return-region" as const,
        parentMessageId: callbackId,
        partId: callbackPartId,
        region: outcome.value.regionTag,
    }
    const key = asyncRegionKey(target)

    const state: any = createSessionState()
    state.sessionId = PARENT
    state.manage.regionEvidence[key] = {
        target,
        witness: outcome.witness,
        sourceDescription: "run the analysis",
    }
    if (revision) {
        state.manage.regionRevisions[key] = [
            {
                representation: revision,
                commit: {
                    kind: "tool-call",
                    messageId: authoring.info.id,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                authoredKey: {
                    messageOrdinal: 2,
                    messageCreatedAt: 1_756_000_200_000,
                    messageId: authoring.info.id,
                    partIndex: 1,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                source: revision.kind === "prune" ? "prune" : "extract-distill",
            },
        ]
    }

    return { messages, state, key }
}

/** Render through the production entry point and return the report text. */
const render = async (s: Scene): Promise<string> => {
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
    const { handleContextCommand } = await import("../lib/commands/context.js")
    await handleContextCommand({
        client,
        state: s.state,
        config: deepCloneConfig(defaultConfig),
        logger,
        sessionId: PARENT,
        messages: s.messages,
    })
    assert.equal(captured.length, 1, "handleContextCommand must emit exactly one report")
    return JSON.parse(captured[0]!)
        .body.parts.map((p: any) => p.text ?? "")
        .join("\n")
}

/** The Tools figure as the report actually prints it, in raw tokens. */
const toolsTokens = (report: string): number => {
    const line = report.split("\n").find((l) => l.startsWith("Tools ("))
    assert.ok(line, `no Tools line in report:\n${report}`)
    const value = line!.split("│").pop()!.trim()
    // `formatTokenCount` renders an exact integer below 1000, else `N.NK`, and always appends
    // " tokens". Parsing the rendered figure rather than a breakdown field is deliberate: it is
    // the only number a human actually receives.
    const m = value.match(/^([\d.]+)(K|M)?\s+tokens$/)
    assert.ok(m, `unparseable Tools value ${JSON.stringify(value)}`)
    const scale = m![2] === "M" ? 1_000_000 : m![2] === "K" ? 1000 : 1
    return Number.parseFloat(m![1]!) * scale
}

// ================================================================================
// 1. QUANTITY — the active canonical part, not the stored raw text.
// ================================================================================
describe("CP-040 B6 — /icm context counts a region's ACTIVE body, not stored raw text", () => {
    it("a pruned region reports materially fewer Tools tokens than the same unmanaged callback", async () => {
        const unmanaged = toolsTokens(await render(scene()))
        const pruned = toolsTokens(await render(scene({ kind: "prune" })))

        // POSITIVE CONTROL first: the unmanaged scene must actually carry the body, or the
        // comparison below would be two zeros agreeing.
        assert.ok(
            unmanaged > 100,
            `the unmanaged callback must contribute its body to Tools; got ${unmanaged}`,
        )

        // THE CLAIM. A prune replaces the body with a short stub while preserving the envelope,
        // so the active part is strictly smaller. Reading stored raw text makes these equal —
        // which is exactly the §10.6 mutation control.
        assert.ok(
            pruned < unmanaged,
            `a pruned region must shrink Tools (unmanaged ${unmanaged}, pruned ${pruned}) — ` +
                `equal values mean /icm context is still reading stored raw callback text`,
        )
    })

    it("an extract-distill LARGER than the raw body raises Tools — the direction proves the active text is read", async () => {
        // The complement of the prune case, and it is what rules out "any revision shrinks it".
        // A distillation is model-authored text of arbitrary length; here it is deliberately far
        // larger than the captured body, so a subject reading stored raw text reports LESS than
        // one reading the active body. Only the active-text reading can produce an increase.
        const unmanaged = toolsTokens(await render(scene()))
        // Sized against `BIG_BODY` explicitly rather than by a hand-picked constant: an earlier
        // draft used a literal that happened to be SMALLER than the body, which would have
        // asserted growth while actually testing shrinkage.
        const distilled = "GROWN ".repeat(BIG_BODY.length)
        assert.ok(distilled.length > BIG_BODY.length, "the distillation must exceed the raw body")
        const grown = toolsTokens(await render(scene({ kind: "extract-distill", text: distilled })))
        assert.ok(
            grown > unmanaged,
            `an oversized extract-distill must raise Tools (unmanaged ${unmanaged}, grown ${grown})`,
        )
    })
})

// ================================================================================
// 2. CATEGORY COUNT — regions are counted, and counted separately.
// ================================================================================
describe("CP-040 B6 — /icm context reports the active region count separately", () => {
    it("a region-only managed session names its regions instead of attributing tokens to nothing", async () => {
        const s = scene({ kind: "prune" })
        // What an applied region prune actually leaves behind: `manageTokenCounter` is credited
        // per applied candidate regardless of occurrence class, while `manage.toolIds` and
        // `manage.messageIds` gain nothing — a region key must never enter either (bullet 7).
        s.state.stats.totalManageTokens = 5200

        const report = await render(s)
        const managedLine = report.split("\n").find((l) => l.trim().startsWith("Managed:"))
        assert.ok(managedLine, `no Managed line in report:\n${report}`)

        assert.match(
            managedLine!,
            /1 regions/,
            "the region must be named on the Managed line (§4.8 bullet 6)",
        )
        // THE DEFECT THIS CLOSES, asserted directly rather than implied by the match above: with
        // no region entry the join produced an empty list and the line read `Managed:  (~5.2K)`,
        // attributing a real figure to nothing at all.
        assert.doesNotMatch(
            managedLine!,
            /Managed:\s+\(/,
            "the Managed line must never report a token figure with no class named",
        )
        assert.doesNotMatch(managedLine!, /tools/, "no tool was managed in this session")
    })

    it("a region key never reaches manage.toolIds, so the unique-tool count cannot go negative", async () => {
        const s = scene({ kind: "prune" })
        s.state.stats.totalManageTokens = 5200
        const report = await render(s)

        // Bullet 7's hazard: `Tools (toolCount - managedToolCount)`. The scene holds exactly two
        // tool calls — the source Task start, and the authoring `prune` call whose commit boundary
        // the revision resolves to — and manages one region. Had the region key been added to
        // `manage.toolIds`, the subtrahend would grow against a minuend that cannot, and the label
        // would read `Tools (1)`; a second managed region would drive it negative.
        assert.match(report, /Tools \(2\)/, "both unique tool calls remain counted")

        // NO `assert.equal(state.manage.toolIds.size, 0)` HERE, deliberately. It reads as the
        // natural statement of bullet 7, but `analyzeTokens` only ever READS that set — nothing on
        // this path writes it — so the assertion restates the scene builder's own setup and no
        // mutation of production code can falsify it. Mutation calibration found it: folding the
        // region count into `managedToolCount` (bullet 7's actual hazard) turned the two rendered
        // assertions above red while that one stayed green, because the set itself never changed.
        // The rendered figures are where the hazard is observable, so they are what is asserted.
    })

    it("an unmanaged session reports no Managed line at all", async () => {
        // The negative control for group 2: the region count must not manufacture a Managed line
        // where nothing has been managed.
        const report = await render(scene())
        assert.ok(
            !report.split("\n").some((l) => l.trim().startsWith("Managed:")),
            `an unmanaged session must report no Managed line:\n${report}`,
        )
    })
})

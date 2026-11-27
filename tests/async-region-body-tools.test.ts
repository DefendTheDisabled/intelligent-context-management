import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { executePruneOperation, createDistillTool, createCompressTool } from "./kernel-tool-context.js"
import {
    compoundRefFragmentKind,
    isMessageRef,
    parseCompoundRef,
    regionGrantKey,
} from "../lib/messages/utils.js"
import {
    isRegionPrune,
    isRegionExtractDistill,
    regionTargetsOf,
    stageOperation,
} from "../lib/state/staged-queue.js"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    classifyAsyncCallbacks,
    isClassifiedAsyncCallback,
} from "../lib/messages/async-task-return.js"
import {
    buildAsyncRegionContext,
    materializeRegionRef,
} from "../lib/messages/target-classification.js"
import { countTokens } from "../lib/token-utils.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { assignMessageRefs } from "./message-refs-fixture.js"

/**
 * CP-040 lane B2b — region refs routed through the body tools, end to end.
 *
 * WHY THESE ARE INTEGRATION TESTS AND NOT UNIT TESTS. `async-region-domain.test.ts` already
 * proves the resolver, materializer and matrix in isolation against real captured envelopes.
 * What was unproven after B2b is the WIRING: that a region ref reaches that domain at all
 * rather than dying against `manageableIdMap`, that the grant is consulted, that a staged record
 * comes out with the right shape, and that extract-distill's boundary matching is scoped to the
 * region's interior. None of those are observable from a unit test of the class home.
 *
 * The fixture is the SAME real capture the domain tests use, driven through the real tools.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

let seq = 0
const nextPartId = () => `prt_bodytool${String(++seq).padStart(18, "0")}`

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(overrides: any = {}): any {
    const { tools: toolOverrides, contextAwareness: ctxOverrides, ...rest } = overrides
    return {
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        // CP-ctx-067 Part A: the pre-Part-A hard-wired relations, through the shared fixture.
        ...LEGACY_MANAGED_PROTECTION,
        ...rest,
        contextAwareness: {
            enabled: true,
            stepProtection: 0,
            promotion: { enabled: true },
            ...ctxOverrides,
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
            ...toolOverrides,
        },
    }
}

const protectedTaskConfig = (): any =>
    makeConfig({
        tools: {
            settings: { protectedTools: ["task"] },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
        },
    })

const humanMessage = (): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1 },
    },
    parts: [{ id: nextPartId(), type: "text", text: "THE ACTUAL INSTRUCTION" }],
})

const taskStartMessage = (): any => ({
    info: {
        id: `msg_assistant${String(++seq).padStart(17, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: nextPartId(), type: "step-start" },
        {
            id: nextPartId(),
            type: "tool",
            tool: "task",
            callID: `toolu_start${++seq}`,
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

const callbackMessage = (text: string): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: nextPartId(), type: "text", synthetic: true, text }],
})

/** An ordinary tool output, so a mixed call has something in the other domain. */
const readToolMessage = (callID: string): any => ({
    info: {
        id: `msg_read${String(++seq).padStart(22, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_120_000 },
    },
    parts: [
        {
            id: nextPartId(),
            type: "tool",
            callID,
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: "target.txt" },
                output: "RAW OUTPUT ".repeat(60),
            },
        },
    ],
})

const REGION_REF = "msg0002-task_result"
const TOOL_REF = "msg0003-aaaaaa"
const TOOL_CALL = "call_aaaaaabbb"

/**
 * instruction → task start → callback, optionally plus an ordinary tool output. Message refs are
 * seeded by the standalone fixture: `msg0002` is the callback, `msg0003` the read when present.
 * Both boundary and region lookup use this complete map; production labels come from Core.
 */
function scenario(
    opts: { callbackText?: string; promote?: boolean; withToolOutput?: boolean } = {},
) {
    const human = humanMessage()
    const start = taskStartMessage()
    // `completed.evidence_line` rather than `completed.plain`, and the choice is load-bearing
    // rather than arbitrary: `completed.plain` is 121 bytes TOTAL, so its region interior is
    // shorter than the 48-character removal stub. Boundary strings do not fit inside it, and
    // pruning it GROWS the part. Both are real properties — the second gets its own test below
    // — but neither is the ordinary case, and a fixture that made them the default would hide
    // the ordinary one. This case carries a `task_evidence=` line too, which §3.2 puts INSIDE
    // the region, so the realistic interior is exercised rather than a minimal one.
    const callback = callbackMessage(opts.callbackText ?? bytes("completed.evidence_line"))
    const messages: any[] = [human, start, callback]
    if (opts.withToolOutput) messages.push(readToolMessage(TOOL_CALL))

    const state: any = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    assignMessageRefs(state, messages)
    if (opts.withToolOutput) state.manageableIdMap.set(TOOL_REF, TOOL_CALL)
    state.manageableIdMapFrozen = true

    const grantKey = regionGrantKey(callback.info.id, callback.parts[0].id, "task_result")
    if (opts.promote !== false) state.promotedCallIds.add(grantKey)

    return {
        messages,
        state,
        grantKey,
        callbackId: callback.info.id,
        callbackPartId: callback.parts[0].id,
        callbackText: callback.parts[0].text as string,
    }
}

function toolCtx(state: any, messages: any[], config = makeConfig()): any {
    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    return { client, config, workingDirectory: "", logger: noopLogger, getState: () => state }
}

async function prune(state: any, messages: any[], refs: string[], config = makeConfig()) {
    try {
        return await executePruneOperation(
            toolCtx(state, messages, config),
            { sessionID: null as any, messageID: "" },
            refs,
            "noise",
            "Prune",
        )
    } catch (e) {
        return (e as Error).message
    }
}

async function distill(state: any, messages: any[], targets: any[], config = makeConfig()) {
    const tool = createDistillTool(toolCtx(state, messages, config)) as any
    try {
        return (await tool.execute(
            { targets },
            { sessionID: null as any, messageID: "" },
        )) as string
    } catch (e) {
        return (e as Error).message
    }
}

async function compressPreserving(
    state: any,
    messages: any[],
    preserve: string[],
    startId = "msg0000",
    endId = "msg0002",
    config = makeConfig(),
): Promise<{ ok: boolean; message: string }> {
    // Some stories append raw messages after scenario(); seed only those new identities.
    assignMessageRefs(state, messages)
    const compress = createCompressTool(toolCtx(state, messages, config)) as any
    try {
        const message = await compress.execute(
            {
                topic: "Callback Summary",
                content: {
                    startId,
                    endId,
                    summary: "A faithful summary of the selected callback range.",
                },
                preserve,
            },
            // Keep the fixture process-local: null matches the fresh state's null sessionId,
            // so initialization does not reset its grant and address maps; save remains a no-op.
            { sessionID: null as any, messageID: "", ask: async () => {} },
        )
        return { ok: true, message }
    } catch (error) {
        return { ok: false, message: (error as Error).message }
    }
}

describe("CP-ctx-054 L7a E=false config reaches both async body-tool reject sites", () => {
    for (const bodyProtected of [false, true]) {
        for (const compressAnchored of [false, true]) {
            it(`S=${Number(bodyProtected)}/C=${Number(compressAnchored)} stays relation-correct`, async () => {
                const config = makeConfig({
                    contextAwareness: { promotion: { enabled: false } },
                    tools: {
                        settings: { protectedTools: bodyProtected ? ["task"] : [] },
                        compress: {
                            permission: "ask",
                            showCompression: false,
                            protectedTools: compressAnchored ? ["task"] : [],
                        },
                    },
                })
                const expected = compressAnchored
                    ? `${REGION_REF}: protected — promotion is disabled in this configuration.`
                    : `${REGION_REF}: protected — promotion is disabled in this configuration; this return does not anchor its message against compress.`

                const pruneCase = scenario({ promote: false })
                const pruneResult = await prune(
                    pruneCase.state,
                    pruneCase.messages,
                    [REGION_REF],
                    config,
                )
                const distillCase = scenario({ promote: false })
                const distillResult = await distill(
                    distillCase.state,
                    distillCase.messages,
                    [{ id: REGION_REF, distillation: "short core" }],
                    config,
                )

                if (bodyProtected) {
                    assert.ok(pruneResult.includes(expected), pruneResult)
                    assert.ok(distillResult.includes(expected), distillResult)
                } else {
                    assert.match(pruneResult, /Queued prune for 1 target/)
                    assert.match(distillResult, /Queued extract-distill for 1 target/)
                    assert.equal(pruneResult.includes("Promotion is disabled"), false)
                    assert.equal(distillResult.includes("Promotion is disabled"), false)
                }
            })
        }
    }
})

/* ------------------------------------------------------------------------------------------ *
 * 1. Prune reaches the sibling domain
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2b — prune routes a region ref to the sibling domain", () => {
    it("a promoted region stages a region prune record", async () => {
        const s = scenario()
        const message = await prune(s.state, s.messages, [REGION_REF], protectedTaskConfig())

        assert.match(message, /Queued prune for 1 target/, message)
        assert.match(message, /msg0002-task_result/, message)

        const staged = s.state.stagedOps.filter((op: any) => isRegionPrune(op))
        assert.equal(staged.length, 1, "exactly one region record")
        const targets = regionTargetsOf(staged[0])
        assert.equal(targets.length, 1)
        assert.equal(targets[0].parentMessageId, s.callbackId)
        assert.equal(targets[0].partId, s.callbackPartId)
        assert.equal(targets[0].region, "task_result")
        assert.equal(targets[0].ref, REGION_REF)

        // NO callID was invented anywhere on the path — the constraint the whole sibling domain
        // exists to hold (§11 B2: "`manageableIdMap` remains callID-valued").
        assert.equal(s.state.manageableIdMap.has(REGION_REF), false)
    })

    it("DISCRIMINATING CONTROL: the same call without the grant is refused on authority", async () => {
        // Same fixture, same ref, one bit different. Without this the test above would pass
        // equally if the grant were never consulted.
        const s = scenario({ promote: false })
        const message = await prune(s.state, s.messages, [REGION_REF], protectedTaskConfig())

        assert.match(message, /protected/, message)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionPrune(op)).length, 0)
    })

    it("the authority refusal names the MESSAGE ref, because that is what promote takes", async () => {
        // §6.1 S40-2's scale asymmetry. Telling the agent to `promote msg0002-task_result`
        // would be a command that fails at the moment it is trying to recover: `promote` has
        // exactly two branches, `isMessageRef` and `isCompoundRef`, and grants a region only
        // through the former.
        const s = scenario({ promote: false })
        const message = await prune(s.state, s.messages, [REGION_REF], protectedTaskConfig())

        assert.match(message, /icm-cmd promote msg0002\b/, message)
        assert.doesNotMatch(
            message,
            /promote msg0002-task_result/,
            "must not tell the agent to promote an address promote does not accept",
        )
    })

    it("allPromoted covers a region with no region-specific carve-out", async () => {
        // SR-3's property, inherited rather than implemented: `allPromoted` means every
        // promotable occurrence is promoted, so a class enters its reach by becoming promotable.
        const s = scenario({ promote: false })
        s.state.allPromoted = true
        const message = await prune(s.state, s.messages, [REGION_REF])

        assert.match(message, /Queued prune for 1 target/, message)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionPrune(op)).length, 1)
    })

    it("CP-ctx-054 S=0/C=0 permits a raw region without minting a grant", async () => {
        const s = scenario({ promote: false })
        const message = await prune(s.state, s.messages, [REGION_REF], makeConfig())

        assert.match(message, /Queued prune for 1 target/, message)
        assert.equal(s.state.promotedCallIds.has(s.grantKey), false)
    })

    it("S=1 refuses before disclosing a bodyless representation", async () => {
        const s = scenario({ promote: false })
        s.state.lastCompaction = 1_756_000_200_000
        const message = await prune(s.state, s.messages, [REGION_REF], protectedTaskConfig())

        assert.match(message, /protected/, message)
        assert.doesNotMatch(message, /native compaction|no live body/, message)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 2. Complete-part valuation — the claim B2a could not reach
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2b — a region prune is valued on the COMPLETE part, not the interior", () => {
    it("afterTokens is non-zero, because the envelope survives", async () => {
        // THE CLAIM THIS FILE EXISTS TO PROVE. A tool-output prune removes the body and
        // `afterTokensOf` returns 0; a region prune is envelope-preserving (DR-5), so the
        // `<task …>` line, both body tags, `</task>` and the stub all remain and still cost
        // tokens. Valuing a region with the tool-output rule would over-report its saving.
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])

        const target = regionTargetsOf(s.state.stagedOps.find((op: any) => isRegionPrune(op)))[0]
        assert.ok(target.afterTokens > 0, `envelope must survive: after=${target.afterTokens}`)
        assert.ok(
            target.beforeTokens > target.afterTokens,
            `an ordinary return must reduce: ${target.beforeTokens} → ${target.afterTokens}`,
        )
    })

    it("a return SMALLER than the stub prunes to a negative delta, and that is representable", async () => {
        // FOUND BY THIS SUITE, KEPT BECAUSE IT IS REAL. `completed.plain` is 121 bytes and its
        // interior is shorter than the 48-character removal stub, so replacing the interior
        // makes the part BIGGER. That cannot happen to a tool output — its body goes to zero —
        // and it falls directly out of envelope preservation (DR-5).
        //
        // The design already accommodates it: `plannedDelta` is a SIGNED delta the queue
        // compiler carries as such, so a negative value is representable rather than clamped.
        // Pinned here so that a later lane adding a token-sign guard has to confront this case
        // deliberately — CP-033 reached the same conclusion for blocks and required a semantic
        // effect guard rather than a token-sign one.
        const s = scenario({ callbackText: bytes("completed.plain") })
        await prune(s.state, s.messages, [REGION_REF])

        const op = s.state.stagedOps.find((x: any) => isRegionPrune(x))
        const target = regionTargetsOf(op)[0]
        assert.ok(
            target.afterTokens > target.beforeTokens,
            `this fixture is the growth case: ${target.beforeTokens} → ${target.afterTokens}`,
        )
        assert.ok(op.plannedDelta < 0, `signed and negative, not clamped: ${op.plannedDelta}`)
        assert.equal(op.plannedDelta, target.beforeTokens - target.afterTokens)
    })

    it("beforeTokens counts the whole canonical part, not just the region body", async () => {
        // Measured against the real bytes rather than against the implementation: the complete
        // part IS the callback's text, so its count is the honest `before`. A body-only
        // valuation would come in strictly lower.
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])

        const target = regionTargetsOf(s.state.stagedOps.find((op: any) => isRegionPrune(op)))[0]
        assert.equal(target.beforeTokens, countTokens(s.callbackText))

        const interiorOnly = countTokens(
            s.callbackText.slice(
                s.callbackText.indexOf("<task_result>") + "<task_result>".length,
                s.callbackText.lastIndexOf("</task_result>"),
            ),
        )
        assert.ok(
            target.beforeTokens > interiorOnly,
            `complete part (${target.beforeTokens}) must exceed interior (${interiorOnly})`,
        )
    })

    it("plannedDelta equals the summed per-target pair", async () => {
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])

        const op = s.state.stagedOps.find((x: any) => isRegionPrune(x))
        const target = regionTargetsOf(op)[0]
        assert.equal(op.plannedDelta, target.beforeTokens - target.afterTokens)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 3. Mixed calls
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2b — one call may carry both domains", () => {
    it("a mixed prune stages one record per domain", async () => {
        // Unlike blocks, which stay domain-homogeneous, a region ref and a tool-output ref may
        // arrive together (§3.5.2). They cannot share a record: the payloads are
        // presence-discriminated so neither is assignable to the other.
        const s = scenario({ withToolOutput: true })
        const message = await prune(s.state, s.messages, [TOOL_REF, REGION_REF])

        assert.match(message, /Queued prune for 2 target/, message)

        const regionOps = s.state.stagedOps.filter((op: any) => isRegionPrune(op))
        const toolOps = s.state.stagedOps.filter(
            (op: any) => op.tool === "prune" && !isRegionPrune(op) && "callIDs" in op,
        )
        assert.equal(regionOps.length, 1, "one region record")
        assert.equal(toolOps.length, 1, "one tool-output record")
        assert.deepEqual(toolOps[0].callIDs, [TOOL_CALL])
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 4. Extract-distill — boundary matching is scoped to the region's interior
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2b — extract-distill matches the region interior, never the envelope", () => {
    const interiorOf = (text: string): string =>
        text.slice(
            text.indexOf("<task_result>") + "<task_result>".length,
            text.lastIndexOf("</task_result>"),
        )

    it("a boundary drawn from the region's interior matches", async () => {
        const s = scenario()
        const interior = interiorOf(s.callbackText).trim()
        const head = interior.slice(0, 12)
        const tail = interior.slice(-12)

        const message = await distill(s.state, s.messages, [
            { id: REGION_REF, extractions: [{ startString: head, endString: tail }] },
        ])

        assert.match(message, /Queued extract-distill for 1 target/, message)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op)).length, 1)
    })

    it("DR-5: a boundary that exists in the ENVELOPE but outside the region FAILS", async () => {
        // The requirement stated positively by DR-5 — "a boundary string that exists in the
        // callback's envelope or summary, but outside the targeted region, fails". This is the
        // discriminating half of the test above: both strings are genuinely present in the
        // callback's bytes, and only their POSITION relative to the region differs. Matching the
        // envelope would let an extraction capture bytes the operation may not replace.
        const s = scenario()
        assert.ok(s.callbackText.includes("<task_result>"), "fixture sanity: tag is in the bytes")

        const message = await distill(s.state, s.messages, [
            {
                id: REGION_REF,
                extractions: [{ startString: "<task_result>", endString: "</task_result>" }],
            },
        ])

        assert.match(message, /Extraction failed/, message)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op)).length, 0)
    })

    it("its failure guidance names this class's own hazard, not the tool-output one", async () => {
        const s = scenario()
        const message = await distill(s.state, s.messages, [
            {
                id: REGION_REF,
                extractions: [{ startString: "<task_result>", endString: "</task>" }],
            },
        ])
        assert.match(message, /not the surrounding <task> envelope/, message)
    })

    it("a distillation-only region target stages, and is valued on the complete part", async () => {
        const s = scenario()
        const message = await distill(
            s.state,
            s.messages,
            [{ id: REGION_REF, distillation: "the short core" }],
            protectedTaskConfig(),
        )

        assert.match(message, /Queued extract-distill for 1 target/, message)
        const op = s.state.stagedOps.find((x: any) => isRegionExtractDistill(x))
        assert.ok(op, "a region extract-distill record")
        assert.equal(op.region.beforeTokens, countTokens(s.callbackText))
        assert.ok(op.region.afterTokens > 0, "the envelope survives a distillation too")
        assert.equal(op.replacementText.includes("the short core"), true)
    })

    it("DISCRIMINATING CONTROL: extract-distill on an unpromoted region is refused", async () => {
        const s = scenario({ promote: false })
        const message = await distill(
            s.state,
            s.messages,
            [{ id: REGION_REF, distillation: "the short core" }],
            protectedTaskConfig(),
        )

        assert.match(message, /protected/, message)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op)).length, 0)
    })

    it("an ungranted journal body remains protected even when S=0/C=0", async () => {
        const s = scenario({ promote: false })
        const target = asyncRegionTargetFor({
            parentMessageId: s.callbackId,
            partId: s.callbackPartId,
            region: "task_result",
        })
        assert.ok(target)
        const regionKey = asyncRegionKey(target)
        s.state.manage.regionRevisions[regionKey] = [
            {
                representation: { kind: "extract-distill", text: "REFINED" },
                commit: { kind: "legacy-message", messageId: s.callbackId },
                source: "extract-distill",
            } as any,
        ]

        const distillMessage = await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: "again" },
        ])
        const pruneMessage = await prune(s.state, s.messages, [REGION_REF], makeConfig())
        assert.match(distillMessage, /protected/, distillMessage)
        assert.match(pruneMessage, /protected/, pruneMessage)
        assert.equal(s.state.stagedOps.length, 0)
    })

    // CP-ctx-067 Part A T4 (regions) — the case above is T5: it holds because this file's
    // `makeConfig` sets `protectedDistilledOutputs` on through the shared legacy fixture. Under
    // the shipped default the same journal-body region is managed directly.
    function distilledRegion() {
        const s = scenario({ promote: false })
        const target = asyncRegionTargetFor({
            parentMessageId: s.callbackId,
            partId: s.callbackPartId,
            region: "task_result",
        })
        assert.ok(target)
        s.state.manage.regionRevisions[asyncRegionKey(target)] = [
            {
                representation: { kind: "extract-distill", text: "REFINED EARLIER DISTILLATION" },
                commit: { kind: "legacy-message", messageId: s.callbackId },
                source: "extract-distill",
            } as any,
        ]
        return s
    }
    const unprotected = () => makeConfig({ protectedDistilledOutputs: false })

    it("CP-ctx-067 T4: with protectedDistilledOutputs off, extract-distill reaches it without a promote", async () => {
        const s = distilledRegion()
        const message = await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "again" }], unprotected())
        assert.doesNotMatch(message, /protected/, message)
        assert.equal(s.state.stagedOps.filter(isRegionExtractDistill).length, 1, message)
        assert.equal(s.state.promotedCallIds.size, 0)
    })

    it("CP-ctx-067 T4: with protectedDistilledOutputs off, prune reaches it without a promote", async () => {
        const s = distilledRegion()
        const message = await prune(s.state, s.messages, [REGION_REF], unprotected())
        assert.doesNotMatch(message, /protected/, message)
        assert.equal(s.state.stagedOps.filter(isRegionPrune).length, 1, message)
    })

    it("CP-ctx-067 T4: the Task NAME relation still protects it when S holds task", async () => {
        // The key only removes the re-refinement relation; it does not unprotect a region the
        // configured body list protects.
        const s = distilledRegion()
        const config = makeConfig({
            protectedDistilledOutputs: false,
            tools: { settings: { protectedTools: ["task"] } },
        })
        const message = await prune(s.state, s.messages, [REGION_REF], config)
        assert.match(message, /protected/, message)
        assert.equal(s.state.stagedOps.length, 0)
    })

    it("CP-ctx-067 T4/T5: promote declines the unprotected region and grants the protected one", async () => {
        const promote = (s: any, config: any) =>
            handlePromote({
                client: {},
                state: s.state,
                config,
                logger: noopLogger,
                sessionId: PARENT,
                messages: s.messages,
                args: ["msg0002"],
            } as any)
        const off = distilledRegion()
        const declined = await promote(off, unprotected())
        assert.equal(declined.success, false)
        assert.equal(declined.message, "Not promoted:\nmsg0002: already eligible")
        assert.equal(off.state.promotedCallIds.size, 0, "no grant minted")

        const on = distilledRegion()
        const granted = await promote(on, makeConfig())
        assert.equal(granted.success, true, granted.message)
        assert.equal(on.state.promotedCallIds.has(on.grantKey), true)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 4b. §3.2's rejection pair — the two causes must teach OPPOSITE corrections
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 §3.2 — body-tool rejections teach two different things", () => {
    it("a bare message ref naming a callback is told the region ref that reaches it", async () => {
        // Cause 1: right message, WRONG SCALE. Before this, `prune msg0002` fell through to the
        // tool-output path and returned the ordinary identity cause, which is wrong advice twice
        // over: the agent's ref was not a mistyped compound ref, and a bare message ref could
        // never be the thing that cause points at.
        //
        // CP-ctx-047 step 6 (E-13): the cause was reworded — it no longer says "Body tools take a
        // region ref — <ref> reaches this callback's returned content" but "<ref>: names a
        // message; <tool> takes <ref>-<region> for this callback's returned content". The
        // teaching is identical and so is what this test discriminates: the ADDRESS the agent
        // should have used, and that it is not confusable with the identity cause.
        const s = scenario()
        const message = await prune(s.state, s.messages, ["msg0002"])

        assert.match(message, /msg0002: names a message/, message)
        assert.match(
            message,
            /msg0002-task_result for this callback's returned content/,
            message,
        )
        assert.ok(
            !message.includes("no matching tool output"),
            `a message ref is not a missing tool output: ${message}`,
        )
    })

    it("a bare message ref naming an ordinary message gets the general form, not an invented address", async () => {
        // DISCRIMINATING CONTROL. The branch above names a specific region because the resolver
        // knows one; here there is none to name, and guessing an address would be worse than the
        // general teaching. Both halves must exist or the first is just a hardcoded string.
        const s = scenario({ withToolOutput: true })
        const message = await prune(s.state, s.messages, ["msg0003"])

        assert.match(message, /msg0003: names a message/, message)
        assert.match(message, /compound ref naming an output inside it/, message)
        assert.doesNotMatch(message, /task_result/, "must not invent a region this message lacks")
    })

    it("a WRONG-TAG ref is told the scale was right and names the region that would have worked", async () => {
        // Cause 2, the opposite correction: the scale was right and the TAG was wrong. It must
        // read differently from cause 1 — an agent that confuses "wrong scale" with "wrong tag"
        // makes the opposite fix and fails again.
        const s = scenario()
        const message = await prune(s.state, s.messages, ["msg0002-task_error"])

        assert.match(message, /exposes no region named "task_error"/, message)
        assert.match(message, /its one region is msg0002-task_result/, message)
        assert.ok(
            !message.includes("names a message"),
            `must not be confusable with the scale-mismatch cause: ${message}`,
        )
    })

    it("the two causes are textually distinct", async () => {
        // The load-bearing assertion, in the shape `manage-reject-templates.test.ts` established:
        // before that file's change `distill.ts` already HAD a string at every site — the defect
        // was that they were the SAME string. Presence proves nothing; distinctness does.
        const s = scenario()
        const scaleMismatch = await prune(s.state, s.messages, ["msg0002"])
        const wrongTag = await prune(scenario().state, s.messages, ["msg0002-task_error"])

        assert.notEqual(scaleMismatch, wrongTag)
    })

    it("extract-distill gives the same pair, so one tool cannot drift from the other", async () => {
        // CP-ctx-047 step 6 (E-13): the scale-mismatch cause dropped "Body tools" — implementation
        // vocabulary the standing prompt never defines — for the name of the tool that rejected
        // the call. The two tools' messages therefore differ now, by design, in exactly one token.
        // "The same pair" consequently means the same TEACHING, not the same bytes, so this guard
        // is rebuilt to assert precisely that: each names its own tool, and once each message's own
        // tool token is normalised away the remainder is byte-identical. A tool that drifted on the
        // address, the scale verdict, or the sentence shape still fails here — which the two
        // `match`es alone would not catch, since they pass on messages that differ elsewhere.
        // Each arm uses its OWN scenario's state AND messages: `scenario()` mints a fresh callback
        // id and binds `msg0002` to it, so crossing one scenario's state with another's messages
        // silently resolves no region and drops both tools onto the generic branch — which would
        // make the comparison below pass while proving nothing about the region address.
        const sd = scenario()
        const distillMessage = await distill(sd.state, sd.messages, [
            { id: "msg0002", distillation: "core" },
        ])
        const sp = scenario()
        const pruneMessage = await prune(sp.state, sp.messages, ["msg0002"])

        for (const message of [distillMessage, pruneMessage]) {
            assert.match(message, /msg0002: names a message/, message)
            assert.match(
                message,
                /msg0002-task_result for this callback's returned content/,
                message,
            )
        }

        // Each names ITSELF — the whole point of E-13's rewording. Case is deliberately NOT
        // pinned on the prune arm: `prune.ts` passes the capitalised display name `"Prune"`, so
        // this cause currently renders it mid-sentence while its sibling renders the lowercase
        // `extract-distill`. That inconsistency is a source question, reported rather than frozen
        // here; this assertion holds whichever way it is settled.
        assert.match(distillMessage, /names a message; extract-distill takes/, distillMessage)
        assert.match(pruneMessage, /names a message; prune takes/i, pruneMessage)

        // The ONE licensed difference, and nothing else.
        const normalised = (m: string): string =>
            m.slice(m.indexOf("Failed: ")).replace(/(names a message; )\S+( takes )/, "$1<TOOL>$2")
        assert.equal(
            normalised(distillMessage),
            normalised(pruneMessage),
            `the two causes differ beyond the tool name:\n${distillMessage}\n---\n${pruneMessage}`,
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 5. Supersession across the two body tools
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2b — the two tools supersede each other over one region", () => {
    it("extract-distill replaces a queued prune of the same region", async () => {
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionPrune(op)).length, 1)

        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "core" }])

        assert.equal(s.state.stagedOps.filter((op: any) => isRegionPrune(op)).length, 0)
        assert.equal(s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op)).length, 1)
    })

    it("two operations on ONE region in ONE call are LAST-write-wins, not first", async () => {
        // §10.6's contract: two body operations against one callback yield LWW on one
        // `AsyncRegionKey`, "exactly as for a tool output". The tool previously `continue`d on a
        // key it had already seen this call, which collapsed TARGET identity into OPERATION
        // identity — the second target may carry a different replacement, and a matching key is
        // no evidence that no new decision exists. The earlier text shipped and the later one was
        // dropped silently.
        const s = scenario()
        await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: "FIRST" },
            { id: REGION_REF, distillation: "SECOND" },
        ])

        const staged = s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op))
        assert.equal(staged.length, 1, "one region, one staged operation")
        assert.match(staged[0].replacementText, /SECOND/, "the LATER decision survives")
        assert.doesNotMatch(staged[0].replacementText, /FIRST/, "the earlier one does not")
    })

    it("the reported ACCOUNTING follows the surviving operation, not the superseded one", async () => {
        // CALIBRATED BY MUTATION, and rewritten because the first version was not. It asserted
        // only `for 1 target(s)`, which stays green under BOTH first-write-wins and
        // last-write-wins — the old code deduplicated too, it just kept the wrong one. That
        // assertion guarded the risk my change introduces (dropping the guard entirely, so both
        // successes reach the sum and one region's saving is credited twice) but was no evidence
        // for the repair itself. Reverting the fix left it passing.
        //
        // THIS VERSION DISCRIMINATES BOTH FAILURE MODES, by comparing against the two
        // single-operation baselines measured through the same instrument. `totalTokensSaved` is
        // summed in the tool's own loop from `beforeTokens - afterTokens`, so a long replacement
        // and a short one yield different reductions:
        //   - first-write-wins  → the combined call reports the SHORT baseline (fails below)
        //   - no dedup at all   → it reports roughly their SUM (fails below)
        //   - last-write-wins   → it reports the LONG baseline (passes)
        const SHORT = "F"
        const LONG = "SECOND ".repeat(200)
        const reductionOf = (result: unknown): string => {
            // Figures carry one decimal since CP-ctx-062 §12.8 (`~1.2K`), so the capture runs to the
            // line's final period rather than stopping at the first one.
            const m = /^Planned reduction: ~(\S+)\.$/m.exec(String(result))
            assert.ok(m, "the result must report a planned reduction")
            return m![1]
        }

        // ONE fixture per baseline, bound to a variable. Writing `scenario().state,
        // scenario().messages` builds TWO independent fixtures per call, so the state never
        // corresponds to the messages and resolution fails before any accounting is reported.
        const a = scenario()
        const shortOnly = reductionOf(
            await distill(a.state, a.messages, [{ id: REGION_REF, distillation: SHORT }]),
        )
        const b = scenario()
        const longOnly = reductionOf(
            await distill(b.state, b.messages, [{ id: REGION_REF, distillation: LONG }]),
        )
        // PRECONDITION: the two baselines must actually differ, or the comparison below cannot
        // fail and this test would be the very defect it was rewritten to remove.
        assert.notEqual(shortOnly, longOnly, "the fixture must separate the two replacements")

        const s = scenario()
        const combined: any = await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: SHORT },
            { id: REGION_REF, distillation: LONG },
        ])
        assert.equal(reductionOf(combined), longOnly, "accounting follows the SURVIVING operation")
        assert.notEqual(reductionOf(combined), shortOnly, "not the superseded one")
        assert.match(
            String(combined),
            /for 1 target\(s\)/,
            "and it is still counted once, not twice",
        )
    })

    it("CONTROL: across SEPARATE calls the same supersession holds", async () => {
        // The instrument must be able to return the other answer, and this pins that the repair
        // did not simply disable within-call handling: the queue's keyed LWW was already live
        // across calls, and it still is.
        const s = scenario()
        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "FIRST" }])
        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "SECOND" }])

        const staged = s.state.stagedOps.filter((op: any) => isRegionExtractDistill(op))
        assert.equal(staged.length, 1, "still one operation after the second call")
        assert.match(staged[0].replacementText, /SECOND/, "and still the later decision")
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 6. Region successes reach the RESULT and NOTIFICATION helpers (CP-040 §3.5.2)
 *
 * The defect these pin had one root cause in two places: `regionSuccesses` was staged, valued and
 * reported in the tool's own return, but never routed into the two helpers that build the
 * user-visible channel and the queue-composition notes. A region-only call therefore staged real
 * work and told the toolbox nothing, and a region inside a compress range that would fold it was
 * warned about nothing.
 * ------------------------------------------------------------------------------------------ */

/**
 * `manageNotification: "detailed"` STATED, not inherited. `makeConfig` above defaults it to
 * `"none"`, which is not one of the schema's three values (`off | minimal | detailed`) and
 * survives only because `sendDistillNotification` gates on `=== "off"`. These tests must not rest
 * on an invalid enum happening to fall through to the detailed path.
 */
const notifyConfig = () =>
    makeConfig({ manageNotification: "detailed", manageNotificationType: "toast" })

/** As `toolCtx`, but the toast channel records instead of discarding. */
function capturingCtx(state: any, messages: any[], config: any) {
    const toasts: string[] = []
    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: {
            showToast: async (arg: any) => {
                toasts.push(String(arg?.body?.message ?? ""))
            },
        },
    }
    return {
        toasts,
        ctx: { client, config, workingDirectory: "", logger: noopLogger, getState: () => state },
    }
}

async function distillCapturing(
    state: any,
    messages: any[],
    targets: any[],
    config = notifyConfig(),
) {
    const { ctx, toasts } = capturingCtx(state, messages, config)
    const tool = createDistillTool(ctx) as any
    let result: string
    try {
        result = (await tool.execute(
            { targets },
            { sessionID: null as any, messageID: "" },
        )) as string
    } catch (e) {
        result = (e as Error).message
    }
    return { result, toasts }
}

/**
 * Stage a compress record that folds exactly `foldedMessageIds`.
 *
 * Hand-built through the REAL `stageOperation` rather than pushed onto `stagedOps`, so the record
 * is the shape the queue actually holds. That a promoted callback genuinely reaches
 * `manageableMessageIds` — the field the region note keys on — is pinned separately and
 * end-to-end through the compress tool in `async-callback-promotion.test.ts` (promoted folds,
 * unpromoted anchors). This helper models the range; that file proves the range would contain it.
 */
function stageCompressFolding(state: any, foldedMessageIds: string[]) {
    stageOperation(state, {
        tool: "compress",
        plannedDelta: 500,
        origins: new Map(),
        anchorMessageId: foldedMessageIds[0],
        expandedSummary: "SUMMARY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: foldedMessageIds,
        preserveCallIds: [],
        newSummaryTokens: 20,
        liveRemoved: 520,
    } as any)
}

describe("CP-040 §3.5.2 — a region-only extract-distill is not silent in the toolbox", () => {
    it("sends the rich notification, naming the region by its compound ref", async () => {
        const s = scenario()
        const config = notifyConfig()
        config.tools.settings.protectedTools = ["task"]
        config.tools.compress.protectedTools = ["task"]
        const { result, toasts } = await distillCapturing(
            s.state,
            s.messages,
            [{ id: REGION_REF, distillation: "core" }],
            config,
        )

        // DNH-28 — anchor the subject before asserting about it. A notification assertion is
        // meaningless if nothing staged; this proves the call succeeded first.
        assert.match(result, /Queued extract-distill for 1 target/, result)

        assert.equal(toasts.length, 1, "exactly one notification for one agent decision")
        assert.match(toasts[0], /Queued extract-distill/, toasts[0])
        assert.match(toasts[0], /msg0002-task_result/, toasts[0])
    })

    it("DISCRIMINATING CONTROL: a REFUSED region sends no notification at all", async () => {
        // Without this, the test above cannot distinguish "the notification follows staged work"
        // from "the notification fires whenever the tool is called".
        const s = scenario({ promote: false })
        const config = notifyConfig()
        config.tools.settings.protectedTools = ["task"]
        config.tools.compress.protectedTools = ["task"]
        const { result, toasts } = await distillCapturing(
            s.state,
            s.messages,
            [{ id: REGION_REF, distillation: "core" }],
            config,
        )

        assert.match(result, /failed/i, result)
        assert.equal(toasts.length, 0, "no work staged, so no notification")
    })

    it("a MIXED call reports BOTH domains in ONE notification", async () => {
        const s = scenario({ withToolOutput: true })
        const { result, toasts } = await distillCapturing(s.state, s.messages, [
            { id: TOOL_REF, distillation: "tool core" },
            { id: REGION_REF, distillation: "region core" },
        ])

        assert.match(result, /Queued extract-distill for 2 target/, result)
        assert.equal(toasts.length, 1, "one call, one notification")
        // The count is the discriminator: the omission reported the callID targets only, so this
        // read "1 target" while two had staged.
        assert.match(toasts[0], /2 targets/, toasts[0])
        assert.match(toasts[0], /msg0002-task_result/, toasts[0])
    })
})

describe("CP-040 §3.5.2 — a region inside a folding compress gets its subsumption note", () => {
    it("the note fires when the queued compress folds the callback's own message", async () => {
        const s = scenario()
        stageCompressFolding(s.state, [s.callbackId])

        const result = await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: "core" },
        ])

        assert.match(result, /Queued extract-distill for 1 target/, result)
        // CP-ctx-057 C2.4 re-pins this to FULL EQUALITY. The previous assertion matched
        // `/^Note: msg0002-task_result sits in a callback message/` — a prefix of prose shared
        // with the prune note, so it would have survived the rewrite it exists to detect.
        const note = result.split("\n").find((line) => line.startsWith("Note:"))
        assert.equal(
            note,
            "Note: a queued compression removes the message containing msg0002-task_result, including its queued extract-distill result.",
        )
    })

    it("the note states the fact and names NO remedy (CP-ctx-057 C2.4 standard)", async () => {
        const s = scenario()
        stageCompressFolding(s.state, [s.callbackId])

        const result = await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: "core" },
        ])
        const note = result.split("\n").find((line) => line.startsWith("Note:"))
        assert.ok(note, `expected a subsumption note in:\n${result}`)

        // This note used to end "add msg0002 to the compress's preserve". C2.4 deletes every
        // remedy from every composition note: `system.md:61` and `:69` single-home `preserve`
        // and the staging protocol, and a note that restates them competes with the standing
        // text and misfires where it does not apply.
        assert.doesNotMatch(note!, /\badd\b/, note!)
        assert.doesNotMatch(note!, /preserve/, note!)
        // The original protective intent is retained, and now holds a fortiori: the note could
        // never advise preserving the REGION ref, which compress rejects outright.
        assert.doesNotMatch(note!, /add msg0002-task_result to/, note!)
        // Still names the target it is about, so the silence above is not silence about everything.
        assert.match(note!, /msg0002-task_result/, note!)
    })

    it("rejects an in-range region preserve at its real whole-message scale (BIR-4)", async () => {
        const s = scenario()
        const parsed = parseCompoundRef(REGION_REF)
        assert.equal(isMessageRef(REGION_REF), false, "a region ref is not a message ref")
        assert.deepEqual(parsed, { messageRef: "msg0002", fragment: "task_result" })
        assert.equal(
            compoundRefFragmentKind(REGION_REF),
            "region",
            "the canonical grammar, not map absence, establishes the ref form",
        )
        assert.equal(
            s.state.manageableIdMap.get(REGION_REF),
            undefined,
            "the sibling region domain still does not enter the callID-valued map",
        )

        const before = {
            stagedOps: [...s.state.stagedOps],
            stagedPrimaryTargets: [...s.state.stagedPrimaryTargets],
            managementActivityGeneration: s.state.managementActivityGeneration,
            planGeneration: s.state.planGeneration,
            composedPlan: s.state.composedPlan,
        }
        const result = await compressPreserving(s.state, s.messages, [REGION_REF])

        assert.equal(result.ok, false)
        // CP-ctx-061 §4.3 — the parent is selected and current and holds NO synchronous sibling
        // matching `task_result`, so the zero-match fallback reaches the region verdict. The body
        // states only the fact the standing prompt does not give the agent: region refs are not
        // accepted. The retired text restated the failure channel, the ref's own form, the
        // message-ref method the prompt already teaches, and a false whole-message claim.
        assert.equal(
            result.message,
            "preserve ref msg0002-task_result: region refs not accepted",
        )
        assert.deepEqual(s.state.stagedOps, before.stagedOps, "no region alias is staged")
        assert.deepEqual([...s.state.stagedPrimaryTargets], before.stagedPrimaryTargets)
        assert.equal(s.state.managementActivityGeneration, before.managementActivityGeneration)
        assert.equal(s.state.planGeneration, before.planGeneration)
        assert.equal(s.state.composedPlan, before.composedPlan)
    })

    it("keeps direct message preserve and callID-map preserve behavior intact", async () => {
        const messageCase = scenario()
        messageCase.messages.push(humanMessage())
        const keptMessage = await compressPreserving(messageCase.state, messageCase.messages, [
            "msg0002",
        ])
        assert.equal(keptMessage.ok, true, keptMessage.message)
        const messageOp = messageCase.state.stagedOps.find((op: any) => op.tool === "compress")
        assert.ok(messageOp, "message-preserve control must stage a real compress")
        assert.equal(
            messageOp.manageableMessageIds.includes(messageCase.callbackId),
            false,
            "the containing callback message is retained",
        )

        const t = scenario({ withToolOutput: true })
        assert.equal(t.state.manageableIdMap.get(TOOL_REF), TOOL_CALL)
        t.messages.push(humanMessage())
        const keptTool = await compressPreserving(
            t.state,
            t.messages,
            [TOOL_REF],
            "msg0000",
            "msg0003",
        )
        assert.equal(keptTool.ok, true, keptTool.message)
        const toolOp = t.state.stagedOps.find((op: any) => op.tool === "compress")
        assert.ok(toolOp, "tool-output preserve control must stage a real compress")
        assert.deepEqual(toolOp.preserveCallIds, [TOOL_CALL])
        assert.equal(toolOp.manageableToolIds.includes(TOOL_CALL), false)
    })

    it("separates outside-range, malformed, and unresolved-CallID refs into three typed causes", async () => {
        // CP-ctx-061 §4.3 — the retired body gave all three the SAME sentence, "not found in
        // range … Verify the compound ref exists within the specified range boundaries." That was
        // false for the malformed ref (which is not a compound ref at all) and unactionable for
        // the unresolved one (which IS in range — only its fragment matches nothing). The three
        // bodies below are three DIFFERENT strings, and that difference is the assertion.
        const outside = scenario()
        const outsideResult = await compressPreserving(
            outside.state,
            outside.messages,
            [REGION_REF],
            "msg0000",
            "msg0001",
        )
        assert.equal(outsideResult.ok, false)
        // Its parent lies outside the SELECTED RANGE, so it fails on the parent cause and never
        // reaches sibling enumeration or the region verdict — §3.2's precedence, observable.
        // CP-ctx-087 C1: that parent cause now has its own body, naming the selected range.
        assert.equal(
            outsideResult.message,
            `preserve ref ${REGION_REF}: its message is outside the range msg0000..msg0001`,
        )

        const cases: ReadonlyArray<readonly [string, string]> = [
            [
                "not-a-canonical-ref",
                "preserve ref not-a-canonical-ref: not a valid message ref or synchronous tool-output compound ref",
            ],
            // In range and current; `abcdef` is CallID-SHAPED and matches no sibling, so it takes
            // the ordinary zero-match body rather than the region one.
            ["msg0002-abcdef", "preserve ref msg0002-abcdef: no match"],
        ]
        for (const [ref, expected] of cases) {
            const s = scenario()
            const result = await compressPreserving(s.state, s.messages, [ref])
            assert.equal(result.ok, false)
            assert.equal(result.message, expected)
            assert.equal(s.state.stagedOps.length, 0)
        }
        // The three causes must not collapse back into one shared string.
        assert.equal(new Set([outsideResult.message, cases[0][1], cases[1][1]]).size, 3)
    })

    it("DISCRIMINATING CONTROL: a compress that does NOT fold the callback emits no note", async () => {
        const s = scenario()
        // Precondition asserted, not assumed: a compress IS staged — it just folds an earlier
        // message rather than the callback. Without this the absence below could equally mean
        // "no compress was staged at all" (DNH-26).
        stageCompressFolding(s.state, [s.messages[1].info.id])
        assert.equal(
            s.state.stagedOps.filter((op: any) => op.tool === "compress").length,
            1,
            "precondition: a compress record is staged",
        )

        const result = await distill(s.state, s.messages, [
            { id: REGION_REF, distillation: "core" },
        ])

        assert.match(result, /Queued extract-distill for 1 target/, result)
        assert.doesNotMatch(result, /^Note:/m, result)
    })

    it("prune inside a folding range is SILENT — the note carried no consequence (C2.4)", async () => {
        const s = scenario()
        stageCompressFolding(s.state, [s.callbackId])

        // PRECONDITION, asserted rather than assumed. A bare `doesNotMatch` degrades with its
        // own subject: if nothing staged, or the compress did not fold this callback, the
        // silence below would be true for the wrong reason. The sibling extract-distill test
        // above runs this exact setup and DOES emit its note, which is what proves the fold is
        // real and makes this silence attributable to the tool rather than the fixture.
        assert.equal(
            s.state.stagedOps.filter((op: any) => op.tool === "compress").length,
            1,
            "precondition: a compress record is staged",
        )

        const result = await prune(s.state, s.messages, [REGION_REF])

        assert.match(result, /Queued prune for 1 target/, result)
        // C2.4 deleted this note. The range removes the whole callback message anyway, so a
        // queued prune on the region reports an outcome the agent cannot act on.
        assert.doesNotMatch(result, /^Note:/m, result)
    })
})

/**
 * CP-ctx-057 C2.2/C2.3 — the compress-SECOND direction, which had no region branch at all.
 *
 * PRODUCER-DRIVEN, per §7.2: every case stages its region operation through the REAL body tool
 * and then runs the REAL compress tool, so the removal and preserve sets these notes are decided
 * against are the ones compress actually computes. Hand-authoring a removal set and asserting the
 * formatter against it would prove only that the formatter agrees with the fixture.
 */
describe("CP-ctx-057 C2.2/C2.3 — compress-second region composition", () => {
    /** Composition notes only — scoped to notes naming a ref, never the floor advisory. */
    const regionNotes = (message: string): string[] =>
        message.split("\n").filter((line: string) => /^Note: .*msg\d{4}/.test(line))

    function assertRegionOpStaged(state: any, tool: "prune" | "extract-distill") {
        // PRECONDITION, asserted rather than assumed. Every silence case below is otherwise
        // indistinguishable from "the body tool refused and nothing staged".
        const staged = state.stagedOps.filter(
            (op: any) => op.tool === tool && ("regions" in op || "region" in op),
        )
        assert.equal(staged.length, 1, `precondition: one region ${tool} is staged`)
    }

    it("removed parent + queued extract-distill → names the loss", async () => {
        const s = scenario()
        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "core" }])
        assertRegionOpStaged(s.state, "extract-distill")

        const { ok, message } = await compressPreserving(s.state, s.messages, [])
        assert.ok(ok, message)
        assert.deepEqual(regionNotes(message), [
            "Note: the range removes the message containing msg0002-task_result, including its queued extract-distill result.",
        ])
    })

    it("removed parent + queued prune → SILENT (both remove it)", async () => {
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])
        assertRegionOpStaged(s.state, "prune")

        const { ok, message } = await compressPreserving(s.state, s.messages, [])
        assert.ok(ok, message)
        assert.deepEqual(regionNotes(message), [])
    })

    it("preserved parent + queued prune → reports that preserve does not cancel the prune", async () => {
        const s = scenario()
        await prune(s.state, s.messages, [REGION_REF])
        assertRegionOpStaged(s.state, "prune")

        const { ok, message } = await compressPreserving(s.state, s.messages, ["msg0002"])
        assert.ok(ok, message)
        assert.deepEqual(regionNotes(message), [
            "Note: msg0002 is in `preserve`, and msg0002-task_result is queued for prune; the region remains as a removal stub.",
        ])
    })

    it("preserved parent + queued extract-distill → SILENT (the outcome the agent asked for)", async () => {
        const s = scenario()
        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "core" }])
        assertRegionOpStaged(s.state, "extract-distill")

        const { ok, message } = await compressPreserving(s.state, s.messages, ["msg0002"])
        assert.ok(ok, message)
        assert.deepEqual(regionNotes(message), [])
    })

    it("ANCHORED SPAN: range spans a callback that survives without preserve → SILENT", async () => {
        // THE DISCRIMINATING CONTROL for C2.2's third branch. A mutation that swapped
        // `manageableMessageIds` membership for range-span membership would keep both emitting
        // cases green and break only this one — which is why the two emitters above cannot
        // establish the branch on their own.
        //
        // The callback is anchored by a PROTECTED CO-PART (compress.ts:551-557): it sits inside
        // the range, is not in the removal set, and is not explicitly preserved. Note the grant
        // is untouched — an ungranted callback would make the body tool refuse to stage, leaving
        // nothing to be silent about, so defeating the grant could not produce this state.
        const s = scenario()
        const config = makeConfig({
            tools: { compress: { permission: "ask", showCompression: false, protectedTools: ["read"] } },
        })
        s.messages[2].parts.push({
            id: "prt_copart",
            type: "tool",
            tool: "read",
            callID: "call-copart",
            state: { status: "completed", input: {}, output: "CO-PART OUTPUT ".repeat(40) },
        })

        await distill(s.state, s.messages, [{ id: REGION_REF, distillation: "core" }])
        assertRegionOpStaged(s.state, "extract-distill")

        const { ok, message } = await compressPreserving(
            s.state,
            s.messages,
            [],
            "msg0000",
            "msg0002",
            config,
        )
        assert.ok(ok, message)
        assert.deepEqual(regionNotes(message), [])
    })
})

/* ============================================================================================= *
 * CP-ctx-057 C3 — the body-ref integrity gate (T-5)
 *
 * THE GAP THESE COVER. The canonical writer has always gated on `corroborateRegionRecord`; the
 * body-ref path never did. So a stored revision could be read as a manageable body — or reported
 * as "already a stub" — against a callback whose raw bytes had changed underneath it. These drive
 * the REAL body tools from their REAL storage response: `toolCtx` supplies
 * `client.session.messages`, so handing it a different array IS a changed storage read rather
 * than a simulated one.
 *
 * WHY THE FIXTURE MUST INSTALL A *SURVIVING* REVISION. `materializeActiveAsyncRegion` selects on
 * `commitSurvives` ALONE. A revision whose commit names no resolvable message is never selected,
 * so there would be no stale body to read and every assertion here would pass identically before
 * and after the repair — an assertion no mutation could break. The commit below names the
 * task-start message, which is in the array, and the first case asserts the SELECTION rather than
 * assuming it from the fixture's shape.
 * ============================================================================================= */
describe("CP-ctx-057 C3 — a contradicted stored record refuses body operations", () => {
    /** The exact existing template, pinned by equality so a reworded cause fails here. */
    const INTEGRITY_REFUSAL = `${REGION_REF}: this task return's stored record no longer matches its content — it has been quarantined.`
    /**
     * Distill reports per-target causes inside its aggregate envelope, so the whole output is
     * pinned rather than the cause alone: this catches a reworded cause AND a change in how a
     * total failure is reported — including one that quietly stopped being total.
     */
    const DISTILL_INTEGRITY_FAILURE = `Extract-distill failed for all targets:\nFailed: ${INTEGRITY_REFUSAL}`

    /**
     * Install a region record the way bind does: the REAL classifier's witness (so the stored
     * hash is genuinely taken over the original bytes) and a commit naming a real tool call that
     * is present in the array (so the revision survives selection).
     */
    function installRegionRecord(
        s: ReturnType<typeof scenario>,
        representation: { kind: "extract-distill"; text: string } | { kind: "prune" },
        opts: { storedPartId?: string } = {},
    ) {
        const outcome: any = classifyAsyncCallbacks(s.messages as any).get(s.callbackId)
        assert.ok(isClassifiedAsyncCallback(outcome), "fixture: the callback must classify")
        const start: any = s.messages[1]
        const boundary = {
            kind: "tool-call" as const,
            messageId: start.info.id,
            partId: start.parts[1].id,
            callId: start.parts[1].callID,
        }
        const target = {
            kind: "async-task-return-region" as const,
            parentMessageId: s.callbackId,
            partId: opts.storedPartId ?? s.callbackPartId,
            region: outcome.value.regionTag,
        }
        const key = asyncRegionKey(target)
        s.state.manage.regionEvidence[key] = {
            target,
            witness: opts.storedPartId
                ? { ...outcome.witness, partId: opts.storedPartId }
                : outcome.witness,
            sourceDescription: "run the analysis",
        }
        s.state.manage.regionRevisions[key] = [
            {
                representation,
                commit: boundary,
                authoredKey: {
                    messageOrdinal: 1,
                    messageCreatedAt: 1_756_000_050_000,
                    messageId: start.info.id,
                    partIndex: 1,
                    partId: start.parts[1].id,
                    callId: start.parts[1].callID,
                },
                source: representation.kind === "prune" ? "prune" : "extract-distill",
            },
        ]
        return { key, target }
    }

    /** Same message id, same PART id, different bytes — a storage-read change, not a new target. */
    const withCallbackText = (messages: any[], text: string): any[] =>
        messages.map((m: any, i: number) =>
            i === 2 ? { ...m, parts: [{ ...m.parts[0], text }] } : m,
        )

    const CHANGED = () => bytes("completed.plain")

    const activeKindOf = (state: any, messages: any[]): string => {
        const context = buildAsyncRegionContext(state, messages as any)
        const got = materializeRegionRef(context, REGION_REF, state.messageRefs.byRef.get("msg0002"), {})
        assert.ok(got, "the region ref resolves")
        return got!.active.kind
    }

    const assertNoRegionOpStaged = (state: any) => {
        const staged = state.stagedOps.filter(
            (op: any) => "regions" in op || "region" in op,
        )
        assert.equal(staged.length, 0, "the refusal must stage nothing")
    }

    it("PRECONDITION: the installed revision is SELECTED as active, not merely present", () => {
        const s = scenario()
        installRegionRecord(s, { kind: "extract-distill", text: "STORED REPLACEMENT" })
        // Survival, not presence. If this ever reports `raw`, every case below is vacuous.
        assert.equal(activeKindOf(s.state, s.messages), "journal-body")

        const pruned = scenario()
        installRegionRecord(pruned, { kind: "prune" })
        assert.equal(activeKindOf(pruned.state, pruned.messages), "journal-prune")
    })

    it("stored extract-distill + changed raw: distill refuses and stages nothing", async () => {
        const s = scenario()
        installRegionRecord(s, { kind: "extract-distill", text: "STORED REPLACEMENT" })

        const message = await distill(s.state, withCallbackText(s.messages, CHANGED()), [
            { id: REGION_REF, distillation: "short core" },
        ])
        assert.equal(message, DISTILL_INTEGRITY_FAILURE)
        assertNoRegionOpStaged(s.state)
    })

    it("stored prune + changed raw: prune refuses, and never reports 'already a stub'", async () => {
        const s = scenario()
        installRegionRecord(s, { kind: "prune" })

        const message = await prune(s.state, withCallbackText(s.messages, CHANGED()), [REGION_REF])
        assert.match(message, /no longer matches its content/, message)
        // The pre-repair answer for a stored prune was the matrix's already-pruned cause. The
        // integrity refusal must PRECEDE it, or the agent is told the wrong thing about a
        // callback whose visible bytes are not the ones that were pruned.
        assert.doesNotMatch(message, /already/i, message)
        assertNoRegionOpStaged(s.state)
    })

    it("refusal leaves evidence and the prior journal exactly as they were", async () => {
        const s = scenario()
        const { key } = installRegionRecord(s, { kind: "extract-distill", text: "STORED" })
        const evidenceBefore = JSON.stringify(s.state.manage.regionEvidence[key])
        const journalBefore = JSON.stringify(s.state.manage.regionRevisions[key])

        await distill(s.state, withCallbackText(s.messages, CHANGED()), [
            { id: REGION_REF, distillation: "short core" },
        ])

        // A refused operation must not remint the slot's shared evidence: that upsert is what
        // could make an older revision eligible under a fresh witness.
        assert.equal(JSON.stringify(s.state.manage.regionEvidence[key]), evidenceBefore)
        assert.equal(JSON.stringify(s.state.manage.regionRevisions[key]), journalBefore)
    })

    it("AUTHORITY: S=1 ungranted keeps the protection response, never the integrity fact", async () => {
        const s = scenario({ promote: false })
        installRegionRecord(s, { kind: "extract-distill", text: "STORED" })

        const message = await prune(
            s.state,
            withCallbackText(s.messages, CHANGED()),
            [REGION_REF],
            protectedTaskConfig(),
        )
        assert.match(message, /protected/, message)
        // The disclosure order is the point: an ungranted S-protected target learns nothing
        // about its stored representation, contradicted or not.
        assert.doesNotMatch(message, /no longer matches its content/, message)
        assertNoRegionOpStaged(s.state)
    })

    it("AUTHORITY: S=1 ungranted keeps its protection response at DISTILL too", async () => {
        // BOTH CALLERS, per §7.3 item 7. The prune case above cannot cover this: the ordering is
        // implemented separately in each body tool, so a mutation that moves distill's integrity
        // branch above its S gate is invisible to any prune-driven case. This exact gap was found
        // by the mutation campaign — the ordering mutation killed nothing until this case existed.
        const s = scenario({ promote: false })
        installRegionRecord(s, { kind: "extract-distill", text: "STORED" })

        const message = await distill(
            s.state,
            withCallbackText(s.messages, CHANGED()),
            [{ id: REGION_REF, distillation: "short core" }],
            protectedTaskConfig(),
        )
        assert.match(message, /protected/, message)
        assert.doesNotMatch(message, /no longer matches its content/, message)
        assertNoRegionOpStaged(s.state)
    })

    it("AUTHORITY: S=1 WITH the grant reaches the integrity refusal", async () => {
        const s = scenario()
        installRegionRecord(s, { kind: "extract-distill", text: "STORED" })

        const message = await prune(
            s.state,
            withCallbackText(s.messages, CHANGED()),
            [REGION_REF],
            protectedTaskConfig(),
        )
        assert.match(message, /no longer matches its content/, message)
        assertNoRegionOpStaged(s.state)
    })

    it("MATCHING evidence is not a mismatch — an unchanged read behaves normally", async () => {
        const s = scenario()
        installRegionRecord(s, { kind: "prune" })

        // Same array the record was installed against: the corroborator agrees, so the ordinary
        // matrix answer stands rather than an integrity refusal.
        const message = await prune(s.state, s.messages, [REGION_REF])
        assert.doesNotMatch(message, /no longer matches its content/, message)
    })

    it("NO RECORD: a never-managed raw callback is unaffected", async () => {
        const s = scenario()
        assert.deepEqual(s.state.manage.regionEvidence, {})

        const message = await prune(s.state, s.messages, [REGION_REF])
        assert.doesNotMatch(message, /no longer matches its content/, message)
        // POSITIVE CONTROL for every `assertNoRegionOpStaged` above: with no contradicting
        // record the same call genuinely stages, so those silences report a refusal rather than
        // a fixture that could never stage anything.
        const staged = s.state.stagedOps.filter((op: any) => "regions" in op || "region" in op)
        assert.equal(staged.length, 1, "an uncontradicted region prune stages normally")
    })

    it("PartID drift at the same slot is a mismatch, not a new raw target", async () => {
        const s = scenario()
        // The stored record addresses the same parent and tag but an older PartID. Selecting
        // stored evidence by the CURRENT key would find nothing here and report "no prior
        // record" — hiding the exact disagreement the check exists to detect.
        installRegionRecord(s, { kind: "prune" }, { storedPartId: "prt_old00000000000000000000" })

        const message = await prune(s.state, s.messages, [REGION_REF])
        assert.match(message, /no longer matches its content/, message)
        assertNoRegionOpStaged(s.state)
    })

    it("a matching record in the slot cannot hide a contradicted one", async () => {
        const s = scenario()
        // Two records for one parent+tag slot: one agrees with the current callback, one names an
        // older PartID and does not. Any quarantined verdict must win.
        installRegionRecord(s, { kind: "prune" })
        installRegionRecord(s, { kind: "prune" }, { storedPartId: "prt_old00000000000000000000" })
        assert.equal(Object.keys(s.state.manage.regionEvidence).length, 2, "fixture: two records")

        const message = await prune(s.state, s.messages, [REGION_REF])
        assert.match(message, /no longer matches its content/, message)
    })

    it("adds no storage read: the integrity check reuses the caller's one response", async () => {
        const s = scenario()
        installRegionRecord(s, { kind: "extract-distill", text: "STORED" })
        const changed = withCallbackText(s.messages, CHANGED())

        let reads = 0
        const client: any = {
            session: {
                messages: async () => {
                    reads++
                    return { data: changed }
                },
                prompt: async () => {},
            },
            tui: { showToast: async () => {} },
        }
        const ctx: any = {
            client,
            config: makeConfig(),
            workingDirectory: "",
            logger: noopLogger,
            getState: () => s.state,
        }
        const tool = createDistillTool(ctx) as any
        // CP-ctx-087 C7: the call's only target refused, it fails as an error.
        let message = ""
        await assert.rejects(tool.execute(
            { targets: [{ id: REGION_REF, distillation: "short core" }] },
            { sessionID: null as any, messageID: "" },
        ), (error: any) => {
            message = String(error?.message)
            return true
        })

        assert.equal(message, DISTILL_INTEGRITY_FAILURE)
        assert.equal(reads, 1, "one storage read, reused — the check adds none of its own")
    })
})

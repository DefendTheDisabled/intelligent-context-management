import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { establishTestOrdinaryEpoch, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { createSessionState as createUnestablishedSessionState } from "../lib/state/state.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import {
    applyOverflowProtection,
    buildOverflowDirectiveText,
    buildOverflowReplacementNotice,
    projectOverflow,
    resolveQueueCurrencyIdentity,
} from "../lib/messages/overflow-protection.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { getEffectiveInputBoundary } from "../lib/shared-utils.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { DEFAULT_ANTHROPIC_TOKEN_FACTOR, resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { composeLegacyCompressionJournal } from "../lib/state/compress-journal.js"
import { computeOriginMigrationFingerprint } from "../lib/state/fingerprints.js"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

const TASK_FOLD_LINE =
    "Task returns are not compress anchors in this configuration — a range containing one can fold its whole message into your summary; to keep it, name it in `preserve` (a callback by its message ref, `msgNNNN`)."

describe("CP-ctx-054 L7a overflow-entry Task-anchor disclosure", () => {
    function directive(taskAnchored: boolean, toolsLicensed: boolean): string {
        const state = makeState()
        state.contextAwareness.managementPhaseActive = toolsLicensed
        state.lastOverflowProjection = { headroomAfter: 1_000 }
        const config = makeConfig()
        config.tools.compress.protectedTools = taskAnchored ? ["task"] : []
        return buildOverflowDirectiveText(state, config)
    }

    it("renders the exact C=0 line once, after headroom and before action verbs, when tools are licensed", () => {
        const text = directive(false, true)
        assert.ok(
            text.includes(
                `under the model input limit. ${TASK_FOLD_LINE} What to do next is your call:`,
            ),
        )
        assert.equal(text.split(TASK_FOLD_LINE).length - 1, 1)
    })

    it("omits the line under C=1 or when the completion variant has no licensed tools", () => {
        assert.equal(directive(true, true).includes(TASK_FOLD_LINE), false)
        assert.equal(directive(false, false).includes(TASK_FOLD_LINE), false)
    })
})

function makeConfig(over: any = {}): any {
    const { compactionAuto, ...contextAwarenessOverrides } = over
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 96 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
                // CP-040 DR-1 — the token factor is held at its IDENTITY value, and this is a
                // fixture-neutrality decision rather than a tuning one.
                //
                // `userMessage()` used to carry no model at all, so `resolveOverflowCounter`
                // took the `modelId === ""` branch and this whole suite ran on UNFACTORED
                // claude2. DR-1 requires that fixture to be a turn boundary, which requires a
                // model, which necessarily selects a real counter — and every present-model
                // branch changes the arithmetic these budgets are calibrated against.
                //
                // This suite's subject is withholding ORDER, GROUPING and CAPS; the counter is
                // incidental machinery whose SCALE decides which items fit a tuned budget.
                // `claude2x1` is exactly the arithmetic the suite was written against, so the
                // fixture becomes faithful in the dimension DR-1 changed while the dimension
                // under test is untouched. No assertion moved.
                //
                // Counter IDENTITY is tested elsewhere and is unaffected: the resolution matrix
                // below calls `resolveOverflowTokenCounter` directly with no config (so it still
                // sees the 1.35 default via `DEFAULT_ANTHROPIC_TOKEN_FACTOR`), and factor
                // behaviour proper is owned by `reasoning-token-overflow.test.ts` T3/M1.
                anthropicTokenFactor: 1,
            },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: false,
            topologyAtCheckpoint: false,
            ...contextAwarenessOverrides,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
        ...(compactionAuto !== undefined ? { compactionAuto } : {}),
    }
}

function makeState(tokens = 40_000, limit = 50_000): any {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.modelContextLimit = limit
    state.modelInputLimit = limit
    state.contextAwareness.usableCapacity = limit
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / limit) * 100)
    state.resolvedMode = "optimize"
    return state
}

function makeInputLimitedState(tokens = 240_000): any {
    const state = makeState(tokens, 400_000)
    state.modelInputLimit = 258_400
    state.contextAwareness.usableCapacity = 238_400
    state.contextAwareness.lastUsagePct = Math.round((tokens / 258_400) * 100)
    return state
}

/**
 * `agent` and `model` are FIXTURE FAITHFULNESS, not decoration (CP-040 DR-1). ICM's turn
 * selector now asks `isIcmTurnBoundaryMessage`, and all TEN sites that persist a `SessionV1.User`
 * carry both fields (verified at `d8c23abcb`; corrected from five at CP-040 DD-7 Revision 14,
 * where "constructions" was the misleading word — two of the ten mint no literal `role`). A user fixture without
 * them is a message production never emits.
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function userMessage(id = "u1"): any {
    return {
        info: {
            id,
            sessionID: "ses_overflow",
            role: "user",
            time: { created: Date.now() },
            ...PROMPT_FIELDS,
        },
        parts: [
            { type: "text", text: "user", id: `${id}_p`, messageID: id, sessionID: "ses_overflow" },
        ],
    }
}

function userMessageWithParts(id: string, parts: any[]): any {
    const message = userMessage(id)
    message.info.model = { providerID: "openai", modelID: "gpt-5.6" }
    message.parts = parts
    return message
}

function userMessageForModel(providerID: string, modelID: string, id = "u-model"): any {
    const message = userMessage(id)
    message.info.model = { providerID, modelID }
    return message
}

function imageFilePart(base64: string, filename = "image.png"): any {
    return {
        type: "file",
        mime: "image/png",
        filename,
        url: `data:image/png;base64,${base64}`,
    }
}

/**
 * CP-ctx-058 L4 close — parts carry an `id`, because production selects the request tail by
 * `(time.created, id)` and returns `null` for an id-less part (`bind.ts:456-458`, `:466`), after
 * which `hooks.ts:383-396` retains the queue and withholds (fail-closed, documented `:367-382`).
 *
 * These fixtures stamp `Date.now()` per message, so a millisecond TIE let `"u1"` win the tail and
 * the suite went green, while crossing a millisecond let an assistant win, yield `null`, and fail.
 * That is the intermittent: a real product behaviour sampled by wall-clock luck. Minting an id
 * makes the tail selectable either way, so these cases test their subject rather than the clock.
 *
 * Use `idlessToolPart` where the ABSENCE of an id is the subject.
 */
function toolPart(callID: string, tool: string, output: string, extraState: any = {}): any {
    return {
        type: "tool",
        id: `prt_${callID}`,
        callID,
        tool,
        state: { status: "completed", input: { path: "/tmp/file" }, output, ...extraState },
    }
}

/** A part with NO `id`, for the cases whose subject is exactly that absence. */
function idlessToolPart(callID: string, tool: string, output: string, extraState: any = {}): any {
    const part = toolPart(callID, tool, output, extraState)
    delete part.id
    return part
}

function assistantWithTools(parts: any[]): any {
    return assistantMessage("a1", parts, {
        input: 39_000,
        output: 1_000,
        cache: { read: 0, write: 0 },
    })
}

function assistantMessage(id: string, parts: any[], tokens?: any): any {
    return {
        info: {
            id,
            sessionID: "ses_overflow",
            role: "assistant",
            time: { created: Date.now() },
            ...(tokens ? { tokens } : {}),
        },
        parts,
    }
}

/**
 * CP-ctx-058 L4 close — defaults to ONE IDENTIFIED PART, not `[]`.
 *
 * Production returns `null` for a zero-part tail (`bind.ts:469`), so a reading message with no
 * parts could only ever be selected as the tail by losing the clock race — the same intermittent
 * as the id-less part above. A single identified part makes it a legitimate tail candidate.
 */
function assistantWithTokenReading(
    id: string,
    total: number,
    parts: any[] = [{ type: "text", id: `prt_${id}_reading`, text: "reading" }],
): any {
    return assistantMessage(id, parts, {
        input: total - 1_000,
        output: 1_000,
        cache: { read: 0, write: 0 },
    })
}

function overflowConfig(overrides: any = {}): any {
    return {
        enabled: true,
        safetyMargin: 2_000,
        operationalRoom: 4_000,
        deprioritizeBelowTokens: 100,
        maxWithheldOutputs: 16,
        reRunSafeTools: ["read", "grep", "glob", "list"],
        excludedTools: [],
        ...overrides,
    }
}

function messages(parts: any[]): any[] {
    return [userMessage(), assistantWithTools(parts)]
}

// Application fixtures declare their measured basis; withholding-only fixtures stay untouched.
function acceptOverflowReading(state: any, msgs: any[]): any {
    const reading = msgs.findLast((m: any) => m.info.role === "assistant" && m.info.tokens)
    assert.ok(reading, "the application has an actual usage-bearing response")
    state.sessionId ??= reading.info.sessionID
    Object.assign(reading.info, { providerID: state.ordinaryReadingIdentity.providerId,
        modelID: state.ordinaryReadingIdentity.modelId })
    reading.info.tokens.input = state.contextAwareness.lastTokenCount - reading.info.tokens.output
    establishTestAcceptedReading(state, reading)
    return reading
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

const bigOutput = (words: number) => "overflow output ".repeat(words)
const IMAGE_MEDIA_TOKEN_ALLOWANCE = 16_000

describe("CP-045 C-4 overflow tokenizer currency", () => {
    const claudeKind = `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`

    it("classifies deployed aliases while preserving o200k precedence and bytelen fallthrough", () => {
        const cases = [
            ["anthropic", "opus-5-thinking", claudeKind],
            ["anthropic", "fable-5-thinking", claudeKind],
            ["anthropic", "sonnet-5-thinking", claudeKind],
            ["google-vertex-anthropic", "future-family-5-thinking", claudeKind],
            ["openai", "gpt-5.6-sol", "o200k"],
            ["openai", "gpt-5.6-terra", "o200k"],
            ["opencode-go", "kimi-k2.5", "bytelen"],
            ["opencode-go", "glm-4.7", "bytelen"],
            ["google", "gemini-2.0-flash", "bytelen"],
        ] as const

        for (const [providerId, modelId, expected] of cases) {
            assert.equal(
                resolveOverflowTokenCounter({ providerId, modelId }).kind,
                expected,
                `${providerId}/${modelId}`,
            )
        }

        assert.equal(
            resolveOverflowTokenCounter({
                providerId: "google-vertex-anthropic",
                modelId: "gpt-5.6-sol",
            }).kind,
            "o200k",
            "recognized modelId remains primary over the provider signal",
        )
    })

    it("makes bytelen's earlier growth trigger visible against the corrected Anthropic counter", () => {
        const config = makeConfig({
            compactionAuto: false,
            overflowProtection: overflowConfig({ reachBackstopPct: 1 }),
        })
        const output = bigOutput(1_000)
        const buildMessages = (providerID: string, modelID: string) => [
            userMessageForModel(providerID, modelID),
            assistantWithTokenReading("anchor", 900_000),
            assistantMessage("post", [toolPart("call-post-read", "read", output)]),
        ]
        const anthropic = makeState(900_000, 1_000_000)
        const bytelen = makeState(900_000, 1_000_000)
        const anthropicMessages = buildMessages("anthropic", "opus-5-thinking")
        const bytelenMessages = buildMessages("google", "gemini-2.0-flash")
        const initialAnthropic = projectOverflow(
            anthropic,
            config,
            anthropicMessages,
            new Set<string>(),
        )!
        const initialBytelen = projectOverflow(bytelen, config, bytelenMessages, new Set<string>())!

        assert.ok(
            initialBytelen.components.postReadingGrowth >
                initialAnthropic.components.postReadingGrowth,
            "byte length over-measures post-reading growth",
        )

        const adjustment = initialAnthropic.triggerThreshold - 1 - initialAnthropic.projected
        anthropic.contextAwareness.lastTokenCount += adjustment
        bytelen.contextAwareness.lastTokenCount += adjustment
        const correctedAnthropic = projectOverflow(
            anthropic,
            config,
            anthropicMessages,
            new Set<string>(),
        )!
        const oldBytelen = projectOverflow(bytelen, config, bytelenMessages, new Set<string>())!

        assert.equal(correctedAnthropic.projected, correctedAnthropic.triggerThreshold - 1)
        assert.ok(
            oldBytelen.projected >= oldBytelen.triggerThreshold,
            "the same request crosses the gate earlier under bytelen",
        )
    })

    it("uses corrected netSaved currency and selects until cumulative savings meet need", () => {
        const config = makeConfig({
            compactionAuto: false,
            overflowProtection: overflowConfig({ reachBackstopPct: 1 }),
        })
        const output = bigOutput(2_000)
        const anthropicCounter = resolveOverflowTokenCounter({ modelId: "opus-5-thinking" })
        const bytelenCounter = resolveOverflowTokenCounter({ modelId: "gemini-2.0-flash" })
        const netSaved = (counter: ReturnType<typeof resolveOverflowTokenCounter>): number => {
            const outputTokens = counter.count(output)
            const notice = buildOverflowReplacementNotice("call-read-a", {
                tool: "read",
                tier: "rerun-safe",
                estimatedTokens: outputTokens,
            })
            return Math.max(0, outputTokens - counter.count(notice))
        }
        const anthropicNetSaved = netSaved(anthropicCounter)
        const bytelenNetSaved = netSaved(bytelenCounter)
        assert.ok(
            bytelenNetSaved > anthropicNetSaved,
            "bytelen over-credits candidate savings relative to Anthropic currency",
        )
        const needed = anthropicNetSaved + Math.floor(anthropicNetSaved / 2)
        assert.ok(anthropicNetSaved < needed)
        assert.ok(anthropicNetSaved * 2 >= needed)
        assert.ok(
            bytelenNetSaved >= needed,
            "bytelen over-credits one candidate as sufficient in provider-token terms",
        )

        const buildMessages = (providerID: string, modelID: string) => [
            userMessageForModel(providerID, modelID),
            assistantMessage("a-old", [toolPart("call-read-a", "read", output)]),
            assistantMessage("a-new", [toolPart("call-read-b", "read", output)]),
            assistantWithTokenReading("anchor", 990_000),
        ]
        const anthropic = makeState(990_000, 1_000_000)
        const anthropicMessages = buildMessages("anthropic", "opus-5-thinking")
        const probe = projectOverflow(anthropic, config, anthropicMessages, new Set<string>())!
        anthropic.contextAwareness.lastTokenCount +=
            needed - (probe.projected - probe.recoveryTarget)
        const bytelen = makeState(anthropic.contextAwareness.lastTokenCount, 1_000_000)
        const bytelenMessages = buildMessages("google", "gemini-2.0-flash")

        const corrected = applyOverflowProtection(
            anthropic,
            noopLogger,
            config,
            anthropicMessages,
            new Set<string>(),
        )
        const oldCurrency = applyOverflowProtection(
            bytelen,
            noopLogger,
            config,
            bytelenMessages,
            new Set<string>(),
        )
        const correctedNeed = corrected.projectedBefore - corrected.recoveryTarget
        const correctedSaved = corrected.projectedBefore - corrected.projectedAfter

        assert.equal(correctedNeed, needed)
        assert.equal(corrected.withheldCount, 2, "one corrected candidate is insufficient")
        assert.equal(correctedSaved, anthropicNetSaved * 2)
        assert.ok(correctedSaved >= correctedNeed)
        assert.ok(correctedSaved - anthropicNetSaved < correctedNeed)
        assert.equal(oldCurrency.withheldCount, 1, "bytelen stops after its inflated first credit")
        assert.ok(
            anthropicNetSaved < correctedNeed,
            "the bytelen-selected single output under-recovers in Anthropic currency",
        )
    })

    it("moves the reach floor deeper for Anthropic while preserving rerun-safe tiering", () => {
        const config = makeConfig({
            overflowProtection: overflowConfig({ reachBackstopPct: 0.3 }),
        })
        const oldRead = bigOutput(400)
        const filler = bigOutput(1_200)
        const buildMessages = (providerID: string, modelID: string) => [
            userMessageForModel(providerID, modelID),
            assistantMessage("a-old-read", [toolPart("call-old-read", "read", oldRead)]),
            assistantMessage("a-filler", [{ type: "text", text: filler }]),
            assistantWithTokenReading("a-anchor", 48_000),
        ]

        const anthropic = makeState(48_000, 50_000)
        const corrected = applyOverflowProtection(
            anthropic,
            noopLogger,
            config,
            buildMessages("anthropic", "opus-5-thinking"),
            new Set<string>(),
        )
        assert.equal(corrected.triggered, true)
        assert.equal(
            anthropic.overflowWithheldCallIds.has("call-old-read"),
            true,
            "corrected counter reaches the older read",
        )
        assert.equal(anthropic.overflowWithheldOutputs.get("call-old-read")?.tier, "rerun-safe")

        const bytelen = makeState(48_000, 50_000)
        const oldCurrency = applyOverflowProtection(
            bytelen,
            noopLogger,
            config,
            buildMessages("google", "gemini-2.0-flash"),
            new Set<string>(),
        )
        assert.equal(oldCurrency.triggered, true)
        assert.equal(
            bytelen.overflowWithheldCallIds.has("call-old-read"),
            false,
            "bytelen consumes the reach budget before the older read",
        )
    })
})

function stagePrune(state: any, callID: string, plannedDelta: number): void {
    stageOperation(state, {
        tool: "prune",
        callIDs: [callID],
        plannedDelta,
        origins: new Map(),
    })
}

describe("getEffectiveInputBoundary", () => {
    it("targets the model input limit only when OpenCode auto-compaction is explicitly off", () => {
        const state = makeInputLimitedState()

        assert.equal(
            getEffectiveInputBoundary(state, makeConfig({ compactionAuto: false })),
            258_400,
        )
        assert.equal(
            getEffectiveInputBoundary(state, makeConfig({ compactionAuto: true })),
            238_400,
        )
        assert.equal(getEffectiveInputBoundary(state, makeConfig()), 238_400)
    })

    it("caps the compaction-on fallback at modelInputLimit when usableCapacity is unset", () => {
        const state = makeInputLimitedState()
        state.contextAwareness.usableCapacity = null

        assert.equal(getEffectiveInputBoundary(state, makeConfig()), 258_400)
        assert.equal(
            getEffectiveInputBoundary(state, makeConfig({ compactionAuto: true })),
            258_400,
        )
    })

    it("falls back to the display/context ceiling when compaction is off and modelInputLimit is unset", () => {
        const state = makeState(100_000, 1_000_000)
        state.modelInputLimit = undefined
        state.contextAwareness.usableCapacity = 900_000

        assert.equal(
            getEffectiveInputBoundary(state, makeConfig({ compactionAuto: false })),
            1_000_000,
        )
    })
})

describe("applyOverflowProtection", () => {
    it("projectOverflow shares projection and trigger math with applyOverflowProtection", () => {
        const stateForProject = makeState(40_000, 50_000)
        const stateForApply = makeState(40_000, 50_000)
        const msgsForProject = messages([toolPart("call-read", "read", bigOutput(8_000))])
        const msgsForApply = structuredClone(msgsForProject)
        const cfg = makeConfig()

        const projection = projectOverflow(stateForProject, cfg, msgsForProject, new Set<string>())
        const result = applyOverflowProtection(
            stateForApply,
            noopLogger,
            cfg,
            msgsForApply,
            new Set<string>(),
        )

        assert.ok(projection)
        assert.equal(result.projectedBefore, projection!.projected)
        assert.equal(result.triggerThreshold, projection!.triggerThreshold)
        assert.equal(result.recoveryTarget, projection!.recoveryTarget)
        assert.equal(result.effectiveBoundary, projection!.effectiveBoundary)
    })

    it("withholds a below-threshold burst and opens an overflow management phase", () => {
        const state = makeState(40_000, 50_000)
        const msgs = messages([toolPart("call-read", "read", bigOutput(8_000))])

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(result.withheldCount, 1)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "overflow")
        assert.equal(state.managementPhaseEntryThisStep, true)
        assert.equal(state.overflowWithheldCallIds.has("call-read"), true)
        assert.match(msgs[1].parts[0].state.output, /ICM withheld this tool output/)
        assert.match(msgs[1].parts[0].state.output, /model input limit/)
        assert.match(msgs[1].parts[0].state.output, /Call ID: call-read/)
        assert.equal(state.contextAwareness.postManagementBaseline?.active ?? false, false)
    })

    it("does not trigger early at usableCapacity when compaction is explicitly off", () => {
        const state = makeInputLimitedState(240_000)
        const msgs = [userMessage(), assistantMessage("a-after", [])]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig({ compactionAuto: false }),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.effectiveBoundary, 258_400)
        assert.equal(result.triggerThreshold, 256_400)
        assert.ok(result.projectedBefore > 238_400)
        assert.ok(result.projectedBefore < result.triggerThreshold)
        assert.equal(result.triggered, false)
    })

    it("triggers just below the model input limit when compaction is explicitly off", () => {
        const state = makeInputLimitedState(254_000)
        const msgs = [userMessage(), assistantMessage("a-after", [])]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig({ compactionAuto: false }),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.effectiveBoundary, 258_400)
        assert.equal(result.triggered, true)
        assert.ok(result.projectedBefore > result.triggerThreshold)
    })

    it("recovers below recoveryTarget so the next step does not immediately re-fire", () => {
        const state = makeState(40_000, 50_000)
        const msgs = messages([toolPart("call-read", "read", bigOutput(8_000))])

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.outcome, "full-success")
        assert.ok(result.projectedAfter <= result.recoveryTarget)
        assert.ok(result.projectedAfter < result.triggerThreshold)
        assert.equal(state.lastOverflowProjection?.recoveryTarget, result.recoveryTarget)
    })

    it("excludes attachment outputs and already-managed outputs", () => {
        const state = makeState(40_000, 50_000)
        seedCurrentOutputRepresentation(state, [
            { callId: "call-managed" },
            { callId: "call-distilled", replacement: "distilled replacement" },
        ])
        const msgs = messages([
            toolPart("call-read", "read", bigOutput(8_000)),
            toolPart("call-media", "read", bigOutput(8_000), {
                attachments: [{ type: "file", mime: "image/png", url: "file://image.png" }],
            }),
            toolPart("call-managed", "read", bigOutput(8_000)),
            toolPart("call-distilled", "read", bigOutput(8_000)),
        ])

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-media"), false)
        assert.equal(state.overflowWithheldCallIds.has("call-managed"), false)
        assert.equal(state.overflowWithheldCallIds.has("call-distilled"), false)
        assert.doesNotMatch(msgs[1].parts[1].state.output, /ICM withheld/)
    })

    it("prefers cache-free post-anchor reads over older reads in the same tier", () => {
        const state = makeState(44_000, 50_000)
        const oldOutput = bigOutput(30_000)
        const newOutput = bigOutput(25_000)
        const oldPart = toolPart("call-old", "read", oldOutput)
        const newPart = toolPart("call-new", "read", newOutput)
        const msgs = [
            userMessage(),
            assistantMessage("a-old", [oldPart]),
            assistantMessage("a-anchor", [], {
                input: 44_000,
                output: 1_000,
                cache: { read: 0, write: 0 },
            }),
            assistantMessage("a-new", [newPart]),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-new"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-old"), false)
        assert.equal(oldPart.state.output, oldOutput)
        assert.match(newPart.state.output, /ICM withheld this tool output/)
    })

    it("F5 regression: reaches pre-anchor reproducible reads for accumulated overflow", () => {
        const state = makeState(48_000, 50_000)
        const oldRead = toolPart("call-old-read", "read", bigOutput(8_000))
        const currentEdit = toolPart("call-current-edit", "edit", "tiny edit output")
        const msgs = [
            userMessage(),
            assistantMessage("a-read", [oldRead]),
            assistantWithTokenReading("a-anchor", 48_000),
            assistantMessage("a-current", [
                currentEdit,
                { type: "reasoning", text: "small thought" },
            ]),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.notEqual(result.outcome, "prevention-failed")
        assert.equal(state.overflowWithheldCallIds.has("call-old-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-current-edit"), false)
    })

    it("orders by reproducibility before recency, withholding a pre-anchor read before a post-anchor edit", () => {
        const state = makeState(48_000, 50_000)
        const oldRead = toolPart("call-old-read", "read", bigOutput(20_000))
        const currentEdit = toolPart("call-current-edit", "edit", bigOutput(12_000))
        const msgs = [
            userMessage(),
            assistantMessage("a-read", [oldRead]),
            assistantWithTokenReading("a-anchor", 48_000),
            assistantMessage("a-current", [currentEdit]),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-old-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-current-edit"), false)
    })

    it("treats parallel calls as one group when the group is needed", () => {
        const state = makeState(48_000, 50_000)
        const burst = Array.from({ length: 4 }, (_, i) =>
            toolPart(`call-burst-${i}`, "read", bigOutput(2_500)),
        )
        const lone = toolPart("call-lone", "read", bigOutput(3_000))
        const msgs = [
            userMessage(),
            assistantMessage("a-burst", burst),
            assistantMessage("a-lone", [lone]),
            assistantWithTokenReading("a-anchor", 48_000),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-lone"), false)
        for (let i = 0; i < burst.length; i++) {
            assert.equal(state.overflowWithheldCallIds.has(`call-burst-${i}`), true)
        }
    })

    it("withholds a cap-bounded subset of an oversized parallel read burst", () => {
        const state = makeState(30_000, 50_000)
        const burst = Array.from({ length: 20 }, (_, i) =>
            toolPart(`call-burst-${i}`, "read", bigOutput(1_600)),
        )
        const msgs = messages(burst)

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.notEqual(result.outcome, "prevention-failed")
        assert.ok(result.projectedAfter <= result.effectiveBoundary)
        assert.equal(burst.filter((p) => state.overflowWithheldCallIds.has(p.callID)).length, 16)
    })

    it("leaves an older parallel group untouched when a newer single read suffices", () => {
        const state = makeState(45_500, 50_000)
        const burst = Array.from({ length: 4 }, (_, i) =>
            toolPart(`call-burst-${i}`, "read", bigOutput(2_500)),
        )
        const lone = toolPart("call-lone", "read", bigOutput(3_000))
        const msgs = [
            userMessage(),
            assistantMessage("a-burst", burst),
            assistantMessage("a-lone", [lone]),
            assistantWithTokenReading("a-anchor", 45_500),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-lone"), true)
        for (let i = 0; i < burst.length; i++) {
            assert.equal(state.overflowWithheldCallIds.has(`call-burst-${i}`), false)
        }
    })

    it("prefers the newest sufficient group over a smaller older sufficient group", () => {
        const state = makeState(45_500, 50_000)
        const lone = toolPart("call-lone", "read", bigOutput(3_000))
        const burst = Array.from({ length: 4 }, (_, i) =>
            toolPart(`call-burst-new-${i}`, "read", bigOutput(2_500)),
        )
        const msgs = [
            userMessage(),
            assistantMessage("a-lone", [lone]),
            assistantMessage("a-burst-new", burst),
            assistantWithTokenReading("a-anchor", 45_500),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-lone"), false)
        for (let i = 0; i < burst.length; i++) {
            assert.equal(state.overflowWithheldCallIds.has(`call-burst-new-${i}`), true)
        }
    })

    it("deprioritizes trivial groups when accumulating insufficient groups", () => {
        const state = makeState(55_000, 50_000)
        const olderNontrivial = toolPart("call-nontrivial", "read", bigOutput(3_000))
        const newerTrivial = toolPart("call-trivial", "read", bigOutput(50))
        const cfg = makeConfig({
            overflowProtection: overflowConfig({
                deprioritizeBelowTokens: 1_000,
                maxWithheldOutputs: 1,
            }),
        })
        const msgs = [
            userMessage(),
            assistantMessage("a-nontrivial", [olderNontrivial]),
            assistantMessage("a-trivial", [newerTrivial]),
            assistantWithTokenReading("a-anchor", 55_000),
        ]

        applyOverflowProtection(state, noopLogger, cfg, msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-nontrivial"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-trivial"), false)
    })

    it("withholds newest pre-anchor reads first within the reproducible tier", () => {
        const state = makeState(48_000, 50_000)
        const older = toolPart("call-older", "read", bigOutput(8_000))
        const newer = toolPart("call-newer", "read", bigOutput(8_000))
        const msgs = [
            userMessage(),
            assistantMessage("a-older", [older]),
            assistantMessage("a-newer", [newer]),
            assistantWithTokenReading("a-anchor", 48_000),
        ]

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-newer"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-older"), false)
    })

    it("does not reach beyond reachBackstopPct and fails when the reachable pool is insufficient", () => {
        const state = makeState(48_000, 50_000)
        const oldRead = toolPart("call-too-old", "read", bigOutput(8_000))
        const msgs = [
            userMessage(),
            assistantMessage("a-too-old", [oldRead]),
            assistantMessage("a-filler", [{ type: "text", text: bigOutput(6_000) }]),
            assistantWithTokenReading("a-anchor", 48_000),
        ]
        const cfg = makeConfig({ overflowProtection: overflowConfig({ reachBackstopPct: 0.2 }) })

        const result = applyOverflowProtection(state, noopLogger, cfg, msgs, new Set<string>())

        assert.equal(result.triggered, true)
        assert.equal(result.outcome, "prevention-failed")
        assert.equal(state.overflowWithheldCallIds.has("call-too-old"), false)
        assert.deepEqual(
            result.warnings.map((w) => w.kind),
            ["prevention-failed"],
        )
    })

    it("routes read-family and caution notices", () => {
        const state = makeState(47_000, 50_000)
        const readPart = toolPart("call-read", "read", bigOutput(8_000))
        const bashPart = toolPart("call-bash", "bash", bigOutput(8_000))
        const msgs = messages([readPart, bashPart])

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-bash"), true)
        assert.match(readPart.state.output, /file read or search returns the same result/)
        assert.match(bashPart.state.output, /read the command \(shown above\)/)
        assert.match(bashPart.state.output, /may return a different result or change something/)
    })

    it("withholds a last-resort task return only when normal candidates are insufficient", () => {
        const state = makeState(47_000, 50_000)
        const readPart = toolPart("call-read", "read", bigOutput(500))
        const taskPart = toolPart("call-task", "task", bigOutput(8_000))
        const msgs = messages([readPart, taskPart])

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-task"), true)
        assert.equal(state.overflowWithheldOutputs.get("call-task")?.tier, "storage-only")
        assert.match(taskPart.state.output, /Do not re-run this to recover it/)
        assert.match(taskPart.state.output, /read the subagent's last message via session tools/)
        assert.match(taskPart.state.output, /saved in your harness's session storage/)
    })

    it("respects excludedTools as an absolute never-withhold override", () => {
        const state = makeState(48_000, 50_000)
        const taskPart = toolPart("call-task", "task", bigOutput(8_000))
        const msgs = messages([taskPart])
        const cfg = makeConfig({
            overflowProtection: overflowConfig({ excludedTools: ["task"] }),
        })

        const result = applyOverflowProtection(state, noopLogger, cfg, msgs, new Set<string>())

        assert.equal(result.triggered, true)
        assert.equal(result.outcome, "prevention-failed")
        assert.equal(state.overflowWithheldCallIds.has("call-task"), false)
        assert.doesNotMatch(taskPart.state.output, /ICM withheld/)
        assert.deepEqual(
            result.warnings.map((w) => w.kind),
            ["prevention-failed"],
        )
        assert.equal(
            result.warnings[0]?.message,
            "[ICM] Overflow protection still projects this request above the model input limit after available withholding; the next request may fail.",
        )
        assert.doesNotMatch(result.warnings[0]?.message ?? "", /non-withholdable content alone/)
    })

    it("uses a bounded image allowance instead of text-tokenizing a huge PNG data URL", () => {
        const state = makeState(20_000, 50_000)
        const hugeBase64 = "QUJD".repeat(125_000)
        const msgs = [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 20_000),
            userMessageWithParts("u-image", [
                { type: "text", text: "review this image" },
                imageFilePart(hugeBase64),
            ]),
        ]

        const projection = projectOverflow(state, makeConfig(), msgs, new Set<string>())
        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.ok(projection)
        assert.equal(projection!.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.ok(projection!.components.postReadingGrowth < 100)
        assert.ok(projection!.projected < projection!.triggerThreshold)
        assert.equal(result.triggered, false)
        assert.deepEqual(result.warnings, [])
    })

    it("silently ignores a no-action threshold crossing caused only by the image heuristic", () => {
        const state = makeState(32_000, 50_000)
        const debugEntries: { message: string; data?: any }[] = []
        const logger = {
            ...noopLogger,
            debug(message: string, data?: any) {
                debugEntries.push({ message, data })
            },
        }
        const msgs = [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 32_000),
            userMessageWithParts("u-image", [imageFilePart("QUJD".repeat(125_000))]),
        ]
        const projection = projectOverflow(state, makeConfig(), msgs, new Set<string>())!
        const beforeUsagePct = state.contextAwareness.lastUsagePct

        const result = applyOverflowProtection(state, logger, makeConfig(), msgs, new Set<string>())

        assert.ok(projection.projected > projection.triggerThreshold)
        assert.ok(
            projection.projected - projection.components.imageMediaTokens <=
                projection.triggerThreshold,
        )
        assert.equal(result.triggered, false)
        assert.equal(result.projectedBefore, projection.projected)
        assert.deepEqual(result.warnings, [])
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.lastTokenCount, 32_000)
        assert.equal(state.contextAwareness.lastUsagePct, beforeUsagePct)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0)
        assert.equal(state.lastOverflowProjection, undefined)
        assert.equal(state.overflowEventThisStep, false)
        assert.equal(
            debugEntries.some((entry) =>
                entry.message.includes("image heuristic was the sole threshold-crossing component"),
            ),
            true,
        )
    })

    it("preserves a queue-applied overflow event when image heuristic remains the residual crossing", () => {
        const state = makeState(32_000, 50_000)
        state.overflowQueueAppliedThisStep = { opCount: 1, totalDelta: 1_000 }
        const msgs = [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 32_000),
            userMessageWithParts("u-image", [imageFilePart("QUJD")]),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(state.overflowEventThisStep, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.ok(state.lastOverflowProjection)

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)
        assert.match(text, /Your queued management \(1 operation, ~1K\) was applied first/)
        assert.match(text, /OVERFLOW-THRESHOLD/)
    })

    it("agrees the queue-applied count with its noun on the plural arm (adjacent to CP-ctx-060 BLOCK 30)", () => {
        const state = makeState(32_000, 50_000)
        state.overflowQueueAppliedThisStep = { opCount: 2, totalDelta: 1_000 }
        const msgs = [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 32_000),
            userMessageWithParts("u-image", [imageFilePart("QUJD")]),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )
        assert.equal(
            result.triggered,
            true,
            "FIXTURE GUARD: the overflow event must fire for the directive to render",
        )

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)
        assert.match(text, /Your queued management \(2 operations, ~1K\) was applied first/)
        assert.ok(
            !text.includes("2 operation,"),
            "a hardcoded singular would render '2 operation,'",
        )
    })

    it("makes image projection invariant to base64 transport size", () => {
        const project = (base64: string) => {
            const state = makeState(10_000, 100_000)
            return projectOverflow(
                state,
                makeConfig(),
                [
                    userMessage("u-old"),
                    assistantWithTokenReading("a-anchor", 10_000),
                    userMessageWithParts("u-image", [imageFilePart(base64, "same.png")]),
                ],
                new Set<string>(),
            )!
        }

        const small = project("QUJD")
        const huge = project("QUJD".repeat(125_000))

        assert.equal(small.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.equal(huge.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.equal(huge.components.postReadingGrowth, small.components.postReadingGrowth)
        assert.equal(huge.projected, small.projected)

        const multipleState = makeState(10_000, 100_000)
        const multiple = projectOverflow(
            multipleState,
            makeConfig(),
            [
                userMessage("u-old"),
                assistantWithTokenReading("a-anchor", 10_000),
                userMessageWithParts("u-images", [
                    imageFilePart("QUJD", "one.png"),
                    imageFilePart("QUJD", "two.png"),
                    imageFilePart("QUJD", "three.png"),
                ]),
            ],
            new Set<string>(),
        )!
        assert.equal(multiple.components.imageMediaTokens, 3 * IMAGE_MEDIA_TOKEN_ALLOWANCE)
    })

    it("applies the same image allowance to user FileParts and tool-result attachments", () => {
        const userState = makeState(10_000, 100_000)
        const userProjection = projectOverflow(
            userState,
            makeConfig(),
            [
                userMessage("u-old"),
                assistantWithTokenReading("a-anchor", 10_000),
                userMessageWithParts("u-image", [imageFilePart("QUJD", "same.png")]),
            ],
            new Set<string>(),
        )!

        const projectToolImage = (base64: string) => {
            const toolState = makeState(10_000, 100_000)
            return projectOverflow(
                toolState,
                makeConfig(),
                [
                    userMessage("u-old"),
                    assistantWithTokenReading("a-anchor", 10_000),
                    assistantMessage("a-tool", [
                        toolPart("call-image", "read", "Image Size: 1x1", {
                            attachments: [imageFilePart(base64, "same.png")],
                        }),
                    ]),
                ],
                new Set<string>(),
            )!
        }
        const smallToolProjection = projectToolImage("QUJD")
        const hugeToolProjection = projectToolImage("QUJD".repeat(125_000))

        assert.equal(userProjection.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.equal(smallToolProjection.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.equal(hugeToolProjection.components.imageMediaTokens, IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.equal(hugeToolProjection.projected, smallToolProjection.projected)
    })

    it("never sends user or tool image transport payloads through the projection batch counter", () => {
        const state = makeState(10_000, 100_000)
        const countedBatches: string[] = []
        const counter = {
            kind: "spy",
            count: (text: string) => text.length,
            countBatch: (texts: string[]) => {
                countedBatches.push(...texts)
                return texts.join(" ").length
            },
        }
        const hugeBase64 = "QUJD".repeat(125_000)
        const makeMessages = () => [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 10_000),
            userMessageWithParts("u-image", [imageFilePart(hugeBase64, "user.png")]),
            assistantMessage("a-tool", [
                toolPart("call-image", "read", "Image Size: 1x1", {
                    attachments: [imageFilePart(hugeBase64, "tool.png")],
                }),
            ]),
        ]

        const projection = projectOverflow(
            state,
            makeConfig(),
            makeMessages(),
            new Set<string>(),
            counter,
        )!

        assert.equal(projection.components.imageMediaTokens, 2 * IMAGE_MEDIA_TOKEN_ALLOWANCE)
        assert.ok(countedBatches.length > 0)
        assert.equal(
            countedBatches.some((text) => text.includes("data:image")),
            false,
        )
        assert.equal(
            countedBatches.some((text) => text.includes(hugeBase64)),
            false,
        )
        assert.equal(
            countedBatches.includes('{"type":"image","mime":"image/png","filename":"user.png"}'),
            true,
        )
        assert.equal(
            countedBatches.includes('{"type":"image","mime":"image/png","filename":"tool.png"}'),
            true,
        )
    })

    it("does not let a large image transport payload hide an older reproducible read from reach", () => {
        const state = makeState(40_000, 50_000)
        const oldRead = toolPart("call-old-read", "read", bigOutput(8_000))
        const msgs = [
            userMessage("u-old"),
            assistantMessage("a-old-read", [oldRead]),
            assistantWithTokenReading("a-anchor", 40_000),
            userMessageWithParts("u-image", [
                { type: "text", text: "review this image" },
                imageFilePart("QUJD".repeat(125_000)),
            ]),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-old-read"), true)
        assert.match(oldRead.state.output, /ICM withheld this tool output/)
    })

    it("does not spend reach-backstop depth on many image heuristics", () => {
        const state = makeState(20_000, 50_000)
        const oldRead = toolPart("call-old-read", "read", bigOutput(8_000))
        const manyImages = Array.from({ length: 12 }, (_, i) =>
            imageFilePart("QUJD", `image-${i}.png`),
        )
        const msgs = [
            userMessage("u-old"),
            assistantMessage("a-old-read", [oldRead]),
            assistantWithTokenReading("a-anchor", 20_000),
            userMessageWithParts("u-images", manyImages),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-old-read"), true)
        assert.match(oldRead.state.output, /ICM withheld this tool output/)
    })

    it("does not let a large tool-image transport payload hide an older reproducible read from reach", () => {
        const state = makeState(40_000, 50_000)
        const oldRead = toolPart("call-old-read", "read", bigOutput(8_000))
        const currentImage = toolPart("call-image", "read", "Image Size: 1x1", {
            attachments: [imageFilePart("QUJD".repeat(125_000))],
        })
        const msgs = [
            userMessage("u-old"),
            assistantMessage("a-old-read", [oldRead]),
            assistantWithTokenReading("a-anchor", 40_000),
            assistantMessage("a-image", [currentImage]),
        ]

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-old-read"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-image"), false)
        assert.match(oldRead.state.output, /ICM withheld this tool output/)
    })

    it("accounts for compacted image tools as input plus the serialized cleared-result stub only", () => {
        const originalOutput = bigOutput(50_000)
        const hugeBase64 = "QUJD".repeat(125_000)
        const makeCompactedPart = () =>
            toolPart("call-compacted", "read", originalOutput, {
                time: { start: 1, end: 2, compacted: 3 },
                attachments: [imageFilePart(hugeBase64)],
            })
        const msgs = [
            userMessage("u-old"),
            assistantWithTokenReading("a-anchor", 40_000),
            assistantMessage("a-compacted", [makeCompactedPart()]),
        ]
        const countedBatches: string[] = []
        const counter = {
            kind: "spy",
            count: (text: string) => text.length,
            countBatch: (texts: string[]) => {
                countedBatches.push(...texts)
                return texts.join(" ").length
            },
        }
        const projection = projectOverflow(
            makeState(40_000, 50_000),
            makeConfig(),
            msgs,
            new Set<string>(),
            counter,
        )!

        const result = applyOverflowProtection(
            makeState(40_000, 50_000),
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(projection.components.imageMediaTokens, 0)
        assert.ok(projection.projected < projection.triggerThreshold)
        assert.equal(countedBatches.includes('{"path":"/tmp/file"}'), true)
        assert.equal(countedBatches.includes("[Old tool result content cleared]"), true)
        assert.equal(
            countedBatches.some((text) => text.includes("overflow output")),
            false,
        )
        assert.equal(
            countedBatches.some((text) => text.includes("data:image")),
            false,
        )
        assert.equal(result.triggered, false)
        assert.equal(result.withheldCount, 0)
        assert.equal(msgs[2].parts[0].state.output, originalOutput)

        const highState = makeState(48_000, 50_000)
        const highPart = makeCompactedPart()
        const highResult = applyOverflowProtection(
            highState,
            noopLogger,
            makeConfig(),
            [
                userMessage("u-old"),
                assistantWithTokenReading("a-anchor", 48_000),
                assistantMessage("a-compacted", [highPart]),
            ],
            new Set<string>(),
        )
        assert.equal(highResult.triggered, true)
        assert.equal(highResult.withheldCount, 0)
        assert.equal(highState.overflowWithheldCallIds.has("call-compacted"), false)
        assert.equal(highPart.state.output, originalOutput)
    })

    it("emits no unsupported attachment blame when a tool image leaves the projection over the boundary", () => {
        const state = makeState(48_000, 50_000)
        const attachmentPart = toolPart("call-attachment", "read", "Image Size: 1x1", {
            attachments: [imageFilePart("QUJD")],
        })

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            messages([attachmentPart]),
            new Set<string>(),
        )

        assert.equal(result.outcome, "prevention-failed")
        assert.equal(state.overflowWithheldCallIds.has("call-attachment"), false)
        assert.deepEqual(
            result.warnings.map((w) => w.kind),
            ["prevention-failed"],
        )
        assert.doesNotMatch(result.warnings[0]?.message ?? "", /attachment|oversized/i)
    })

    it("logs impossible overflow margin configs once while using clamped thresholds", () => {
        const state = makeState(10_000, 50_000)
        const debugMessages: string[] = []
        const logger = {
            ...noopLogger,
            debug(message: string) {
                debugMessages.push(message)
            },
        }
        const cfg = makeConfig({
            overflowProtection: overflowConfig({ safetyMargin: 50_000, operationalRoom: 1 }),
        })
        const msgs = [userMessage(), assistantMessage("a-after", [])]

        applyOverflowProtection(state, logger, cfg, msgs, new Set<string>())
        applyOverflowProtection(state, logger, cfg, msgs, new Set<string>())

        assert.equal(
            debugMessages.filter((m) => m.includes("Overflow protection margin config exceeds"))
                .length,
            1,
        )
        assert.equal(state.overflowMarginConfigWarned, true)
    })

    it("includes post-anchor reasoning content in the overflow projection", () => {
        const baseState = makeState(44_000, 50_000)
        const reasoningState = makeState(44_000, 50_000)
        const anchor = assistantMessage("a-anchor", [], {
            input: 44_000,
            output: 1_000,
            cache: { read: 0, write: 0 },
        })
        const withoutReasoning = [userMessage(), anchor, assistantMessage("a-after", [])]
        const withReasoning = [
            userMessage(),
            anchor,
            assistantMessage("a-after", [{ type: "reasoning", text: bigOutput(8_000) }]),
        ]

        const baseResult = applyOverflowProtection(
            baseState,
            noopLogger,
            makeConfig(),
            withoutReasoning,
            new Set<string>(),
        )
        const reasoningResult = applyOverflowProtection(
            reasoningState,
            noopLogger,
            makeConfig(),
            withReasoning,
            new Set<string>(),
        )

        assert.ok(reasoningResult.projectedBefore > baseResult.projectedBefore)
        assert.equal(reasoningResult.triggered, true)
        assert.equal(reasoningResult.withheldCount, 0)
    })

    it("can withhold a burst group even when individual outputs are below deprioritizeBelowTokens", () => {
        const state = makeState(17_000, 20_000)
        const cfg = makeConfig({
            overflowProtection: overflowConfig({ deprioritizeBelowTokens: 1_000_000 }),
        })
        const msgs = messages([
            toolPart("call-a", "read", bigOutput(2_000)),
            toolPart("call-b", "read", bigOutput(2_000)),
            toolPart("call-c", "read", bigOutput(2_000)),
            toolPart("call-d", "read", bigOutput(2_000)),
        ])

        applyOverflowProtection(state, noopLogger, cfg, msgs, new Set<string>())

        assert.equal(state.overflowWithheldCallIds.has("call-a"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-b"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-c"), true)
        assert.equal(state.overflowWithheldCallIds.has("call-d"), true)
    })

    it("preserves an owning active phase and emits a nested overflow event", () => {
        const state = makeState(92_000, 100_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.turnHasUnresolvedManagementRetry = true
        state.managementPhaseEntryThisStep = false
        const msgs = messages([toolPart("call-read", "read", bigOutput(8_000))])

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(state.phaseReason, "capacity-threshold")
        assert.equal(state.managementPhaseEntryThisStep, false)
        assert.equal(state.overflowEventThisStep, true)
    })

    it("re-applies byte-stable notices until normal management removes them", () => {
        const state = makeState(40_000, 50_000)
        const msgs = messages([toolPart("call-read", "read", bigOutput(8_000))])
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        const firstNotice = msgs[1].parts[0].state.output

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(msgs[1].parts[0].state.output, firstNotice)

        seedCurrentOutputRepresentation(state, { callId: "call-read" })
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(state.overflowWithheldCallIds.has("call-read"), false)
        assert.equal(state.overflowWithheldOutputs.has("call-read"), false)
    })

    it("clears stale withholding metadata when OpenCode later compacts the tool output", () => {
        const state = makeState(20_000, 50_000)
        state.overflowWithheldCallIds.add("call-read")
        state.overflowWithheldOutputs.set("call-read", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 8_000,
        })
        const compactedPart = toolPart("call-read", "read", "stored raw output", {
            time: { start: 1, end: 2, compacted: 3 },
            attachments: [imageFilePart("QUJD")],
        })
        const msgs = messages([compactedPart])

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(result.triggered, false)
        assert.equal(compactedPart.state.output, "stored raw output")
        assert.equal(state.overflowWithheldCallIds.has("call-read"), false)
        assert.equal(state.overflowWithheldOutputs.has("call-read"), false)
        assert.equal(state.persistPending, true)
        assert.equal(state.persistPendingReason, "overflow-withholding-cleared")
    })
})

describe("queue-first overflow preflight", () => {
    it("applies a sufficient queue before withholding and still emits the queue-applied directive", () => {
        const state = makeState(49_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        const target = toolPart("call-old", "read", bigOutput(500))
        const msgs = [
            userMessage(),
            assistantMessage("a-old", [target]),
            assistantWithTokenReading("a-anchor", 49_000),
        ]
        acceptOverflowReading(state, msgs)
        stagePrune(state, "call-old", 5_000)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            msgs,
            new Set<string>(),
        )
        // CP-036 §4.2 — the overflow apply now also records capacity evidence, which can make
        // E.12 due in this SAME transform, and E.12 re-marks persistence with its own reason.
        // `persistPendingReason` is last-writer-wins, so capture the overflow path's reason at
        // the overflow path's own boundary — that is what this test means to pin. Asserting on
        // whatever wrote last would quietly turn this into a test about E.12.
        const overflowPersistReason = state.persistPendingReason
        applyManagement(state, noopLogger, makeConfig(), msgs)
        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )
        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.equal(applied?.opCount, 1)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(
            buildManagementActiveView(state, msgs, ["call-old"]).get("call-old")?.kind,
            "journal-prune",
        )
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 2, "one stage plus one overflow apply")
        assert.equal(result.triggered, false)
        assert.equal(state.overflowWithheldCallIds.size, 0)
        assert.equal(
            state.overflowEventThisStep,
            true,
            "D1: directive event survives under-trigger return",
        )
        assert.match(text, /OVERFLOW-THRESHOLD/)
        assert.match(
            text,
            /Your queued management \(1 operation, ~5K\) was applied first; nothing remains staged\./,
        )
        assert.match(text, /No text tool output was withheld/)
        assert.equal(state.persistPending, true)
        assert.equal(overflowPersistReason, "overflow-queue-apply")
        assert.equal(state.contextAwareness.postManagementBaseline?.baselineCount, 44_000)
        assert.equal(state.contextAwareness.postManagementBaseline?.active, true)
    })

    it("keeps A-currency overflow preflight available before request B and arms an A-currency HOLD", () => {
        const modelA = {
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        }
        const modelB = {
            providerId: "anthropic",
            modelId: "alias-b",
            apiModelId: "claude-sonnet-5",
        }
        const state = makeState(49_000, 50_000)
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = modelB
        state.contextAwareness.managementPhaseActive = true
        const target = toolPart("call-old", "read", bigOutput(500))
        const reading = assistantWithTokenReading("a-reading", 49_000)
        reading.info.providerID = "anthropic"
        reading.info.modelID = "alias-a"
        reading.info.time.created = 20
        const current = userMessageForModel("anthropic", "alias-b", "u-b")
        current.info.time.created = 30
        const msgs = [userMessage("u-a"), assistantMessage("a-old", [target]), reading, current]
        acceptOverflowReading(state, msgs)
        stagePrune(state, "call-old", 5_000)
        const currency = resolveQueueCurrencyIdentity(state, makeConfig(), msgs)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            msgs,
            new Set<string>(),
        )

        assert.equal(currency.provider, "anthropic")
        assert.equal(currency.model, "alias-b", "overflow identity remains request-bound")
        assert.equal(applied?.opCount, 1)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, "call-old"), true)
        assert.deepEqual(state.ordinaryReadingIdentity, modelA)
        assert.equal(state.stats.counterEpoch, state.ordinaryCounterEpoch)
        assert.equal(state.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(state.contextAwareness.postManagementBaseline?.anchorMessageId, "a-reading")
        assert.equal(state.contextAwareness.postManagementBaseline?.baselineCount, 44_000)
    })

    it("retains a stale-epoch queue without degrading, then lets overflow withhold", () => {
        const modelA = {
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        }
        const modelB = {
            providerId: "anthropic",
            modelId: "alias-b",
            apiModelId: "claude-sonnet-5",
        }
        const state = makeState(49_000, 50_000)
        establishTestOrdinaryEpoch(state, modelA)
        state.contextAwareness.managementPhaseActive = true
        const target = toolPart("call-old", "read", bigOutput(8_000))
        const msgs = [
            userMessageForModel("anthropic", "alias-b", "u-b"),
            assistantMessage("a-old", [target]),
            assistantWithTokenReading("a-b", 49_000),
        ]
        msgs[2].info.providerID = "anthropic"
        msgs[2].info.modelID = "alias-b"
        stagePrune(state, "call-old", 5_000)
        const epochB = buildOrdinaryCounterEpoch(modelB)
        assert.ok(epochB)
        state.ordinaryCounterEpoch = epochB
        state.ordinaryReadingIdentity = modelB
        state.modelLimitsFor = modelB
        state.stats.counterEpoch = epochB

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            msgs,
            new Set<string>(),
        )
        const overflow = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(applied, null)
        assert.equal(state.stagedOps.length, 1, "the stale queue remains retryable")
        assert.equal(state.pendingDegradeWarnings, 0, "retention is not a commit degrade")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, "call-old"), false)
        assert.equal(overflow.triggered, true, "transport recovery still withholds")
        assert.equal(state.overflowWithheldCallIds.has("call-old"), true)
    })

    it("publishes one growth-inclusive prepared count while preserving nominal pre/post deltas", () => {
        const state = makeState(49_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        const oldPart = toolPart("call-old", "read", bigOutput(500))
        const newPart = toolPart("call-new", "read", bigOutput(500))
        oldPart.id = "part-old"
        newPart.id = "part-new"
        const msgs = [
            userMessage(),
            assistantMessage("a-old", [oldPart]),
            assistantWithTokenReading("a-anchor", 49_000),
            assistantMessage("a-new", [newPart]),
        ]
        // A genuine tail must be identifiable and later than the reading. Date.now ties
        // formerly selected lexically-greater u1; a clock tick instead exposed id-less tools.
        msgs.forEach((message, index) => {
            message.info.time.created = index + 1
        })
        const reading = acceptOverflowReading(state, msgs)
        const growth = estimatePostAnchorGrowth(state, msgs, {
            active: true, baselineCount: 49_000, baselineUsagePct: 98,
            anchorMessageId: reading.info.id, anchorCreatedAt: reading.info.time.created,
            overflowReasoningCarry: 0,
        }, new Set(), activeOrdinaryCounter(state), true)
        assert.ok(growth > 100, "the post-anchor removal fits its independently priced tail")
        stagePrune(state, "call-old", 1_000)
        // The post-reading body prices near 1K. A 2K debit is now deliberately guarded,
        // so the coherent scope-control uses a debit that can actually fit its growth.
        stagePrune(state, "call-new", 100)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            msgs,
            new Set<string>(),
        )

        assert.equal(applied?.preAnchorDelta, 1_000)
        assert.equal(applied?.postAnchorDelta, 100)
        assert.equal(applied?.removalGuard?.withheldCredit, false)
        assert.equal(state.contextAwareness.lastTokenCount, 49_000 + growth - 1_100)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(state.contextAwareness.postManagementBaseline?.baselineCount,
            state.contextAwareness.lastTokenCount)
    })

    it("clock-tie discriminator: id-less actual tail retains queue; an identifiable tied user tail can apply", () => {
        for (const tied of [false, true]) {
            const state = makeState(49_000, 50_000)
            state.contextAwareness.managementPhaseActive = true
            // `a-new` is the ACTUAL TAIL and its part stays ID-LESS deliberately: this case's
            // subject is that an unselectable tail retains the queue. Giving `toolPart` an id
            // (L4 close) would otherwise have made the tail selectable and dissolved the
            // discriminator into a tautology.
            const msgs = [
                userMessage(),
                assistantMessage("a-old", [toolPart("old", "read", bigOutput(500))]),
                assistantWithTokenReading("a-anchor", 49_000),
                assistantMessage("a-new", [idlessToolPart("new", "read", bigOutput(500))]),
            ]
            msgs.forEach((message, index) => {
                message.info.time.created = tied ? 1 : index + 1
            })
            acceptOverflowReading(state, msgs)
            stagePrune(state, "old", 1_000)
            stagePrune(state, "new", 2_000)
            const warnings: unknown[] = []
            const logger = { ...noopLogger, warn: (...args: unknown[]) => warnings.push(args) }
            const applied = applyQueueOnOverflowPreflight(
                state,
                makeConfig(),
                logger,
                msgs,
                new Set(),
            )
            if (tied)
                assert.ok(applied, "tie picks identifiable u1, reproducing the accidental positive")
            else {
                assert.equal(applied, null)
                assert.equal(state.stagedOps.length, 2)
                assert.match(JSON.stringify(warnings), /no provable raw request-tail sequence/)
            }
        }
    })

    it("runs withholding selection against the post-queue managed view", () => {
        const state = makeState(49_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        const queued = toolPart("call-queued", "read", bigOutput(8_000))
        const stillRaw = toolPart("call-raw", "read", bigOutput(8_000))
        const msgs = messages([queued, stillRaw])
        acceptOverflowReading(state, msgs)
        stagePrune(state, "call-queued", 500)

        applyQueueOnOverflowPreflight(state, makeConfig(), noopLogger, msgs, new Set<string>())
        applyManagement(state, noopLogger, makeConfig(), msgs)
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        assert.equal(
            buildManagementActiveView(state, msgs, ["call-queued"]).get("call-queued")?.kind,
            "journal-prune",
        )
        assert.equal(state.overflowWithheldCallIds.has("call-queued"), false)
        assert.equal(state.overflowWithheldCallIds.has("call-raw"), true)
    })

    it("does not duplicate already-injected compress summaries", () => {
        const state = makeState(49_000, 50_000)
        state.outputAuthority.legacyCompressedMessageIds = ["a-anchor"]
        state.compressSummaries.push({
            blockId: 1,
            anchorMessageId: "a-anchor",
            summary: "summary text <icm-id>b1</icm-id>",
        })
        const base = [
            userMessage(),
            assistantMessage("a-anchor", [toolPart("call-a", "read", "raw")]),
        ]
        state.outputAuthority.records = composeLegacyCompressionJournal({
            compressJournal: [],
            compressSummaries: state.compressSummaries,
        })
        state.outputAuthority.nextCompressBlockId = 2
        applyManagement(state, noopLogger, makeConfig(), base)
        const synthetic = base.find((m) => m.info.id !== "u1")!
        const withDuplicateRisk = [
            userMessage(),
            synthetic,
            assistantMessage("a-anchor", [toolPart("call-a", "read", "raw")]),
        ]

        applyManagement(state, noopLogger, makeConfig(), withDuplicateRisk)

        const summaryMessages = withDuplicateRisk.filter((m) =>
            (m.parts ?? []).some(
                (p: any) => typeof p.text === "string" && p.text.includes("summary text"),
            ),
        )
        assert.equal(summaryMessages.length, 1)
        assert.equal(
            withDuplicateRisk.some((m) => m.info.id === "a-anchor"),
            false,
        )
    })

    it("renders a consumed-block compress cleanly in the same preflight step", () => {
        const diagnostics: unknown[] = []
        const logger = {
            ...noopLogger,
            error: (...args: unknown[]) => diagnostics.push(args),
            debug: (...args: unknown[]) => diagnostics.push(args),
        }
        const state = makeState(49_000, 50_000)
        state.outputAuthority.records = composeLegacyCompressionJournal({
            compressJournal: [],
            compressSummaries: [{ blockId: 1, anchorMessageId: "a-old", summary: "old summary " }],
        })
        const prior = state.outputAuthority.records[0]
        prior.originProof = {
            kind: "legacy-migration",
            originMigrationFingerprint: computeOriginMigrationFingerprint({
                legacyBlockId: 1,
                anchorMessageId: "a-old",
                storedSummary: "old summary ",
                legacyFloorEvidence: [],
            }),
        }
        prior.recordIntegrityFingerprint = candidateIntegrity(prior)
        state.outputAuthority.nextCompressBlockId = 2
        state.contextAwareness.managementPhaseActive = true
        state.compressSummaries.push({
            blockId: 1,
            anchorMessageId: "a-old",
            summary: "old summary <icm-id>b1</icm-id>",
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a-new",
            expandedSummary: "new summary with (b1)",
            consumedBlockIds: [1],
            manageableToolIds: ["call-new"],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            manageableMessageIds: ["a-new"],
            preserveCallIds: [],
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 5_000,
            plannedDelta: 4_990,
            origins: new Map(),
        })
        const msgs = [
            userMessage(),
            assistantMessage("a-old", [toolPart("call-old", "read", "old")]),
            assistantMessage("a-new", [toolPart("call-new", "read", "new")]),
            assistantWithTokenReading("a-anchor", 49_000),
        ]
        acceptOverflowReading(state, msgs)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            msgs,
            new Set<string>(),
        )
        assert.ok(
            applied,
            JSON.stringify(diagnostics, (_key, value) =>
                value instanceof Error ? { message: value.message, stack: value.stack } : value,
            ),
        )
        applyManagement(state, noopLogger, makeConfig(), msgs)
        const text = injectedText(msgs)

        assert.equal(
            state.compressSummaries.some((s: any) => s.blockId === 1),
            false,
        )
        assert.deepEqual(
            state.outputAuthority.legacyCompressedMessageIds,
            ["a-new"],
            "the healthy overflow local-swap installs the degraded batch's durable floor",
        )
        assert.deepEqual(
            state.outputAuthority.records.map(
                (record: any) => `${record.kind}:b${record.createdBlockId}`,
            ),
            ["legacy-compress:b1", "legacy-compress:b2"],
            "the pre-install bridge and degraded successor land atomically",
        )
        assert.equal(state.persistPending, true)
        assert.equal(state.persistPendingReason, "overflow-queue-apply")
        assert.match(text, /new summary with \(b1\)/)
        assert.doesNotMatch(text, /old summary/)
    })
})

describe("CP-ctx-053 Phase A — unestablished ordinary currency does not gate overflow", () => {
    it("still projects and withholds from an established transport base", () => {
        const state = createUnestablishedSessionState()
        state.modelContextLimit = 50_000
        state.modelInputLimit = 50_000
        state.contextAwareness.usableCapacity = 50_000
        state.contextAwareness.lastTokenCount = 49_000
        state.contextAwareness.lastTokenCountProvenance = "measured"
        const part = toolPart("call-raw", "read", bigOutput(8_000))
        const msgs = messages([part])

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            msgs,
            new Set<string>(),
        )

        assert.equal(state.ordinaryCounterEpoch, null)
        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-raw"), true)
    })
})

describe("overflow injection wiring", () => {
    it("renders the overflow phase indicator and entry directive", () => {
        const state = makeState(40_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "overflow"
        state.managementPhaseEntryThisStep = true
        state.overflowWithheldCallIds.add("call-read")
        state.overflowWithheldOutputs.set("call-read", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 30_000,
        })
        state.lastOverflowProjection = {
            projectedTokens: 42_000,
            triggerThreshold: 48_000,
            recoveryTarget: 44_000,
            effectiveBoundary: 50_000,
            withheldTokens: 30_000,
            withheldCount: 1,
            eligibleCount: 3,
            withholdingCapped: true,
            headroomAfter: 8_000,
            outcome: "full-success",
        }
        const msgs = messages([toolPart("call-read", "read", "placeholder")])

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.match(text, /MANAGEMENT PHASE · cycle 1 · overflow/)
        assert.match(text, /OVERFLOW-THRESHOLD/)
        assert.match(text, /· read \(call call-read\) ~30K/)
        assert.match(text, /very large \(~30K, over half the model input limit\)/)
        assert.match(text, /1 of 3 recent outputs withheld/)
        assert.doesNotMatch(text, /before compaction/)
        assert.match(text, /model input limit/)
    })

    it("emits overflow directives for repeat overflow events within an overflow phase", () => {
        const state = makeState(40_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "overflow"
        state.managementPhaseEntryThisStep = false
        state.overflowEventThisStep = true
        state.overflowWithheldCallIds.add("call-read")
        state.overflowWithheldOutputs.set("call-read", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 12_000,
        })
        state.lastOverflowProjection = {
            projectedTokens: 42_000,
            triggerThreshold: 48_000,
            recoveryTarget: 44_000,
            effectiveBoundary: 50_000,
            withheldTokens: 12_000,
            withheldCount: 1,
            eligibleCount: 1,
            withholdingCapped: false,
            headroomAfter: 8_000,
            outcome: "full-success",
        }
        const msgs = messages([toolPart("call-read", "read", "placeholder")])

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.match(text, /OVERFLOW-THRESHOLD/)
        assert.match(text, /model input limit/)
        assert.match(
            text,
            /ICM's preflight projection initially crossed the safety-buffer threshold/,
        )
        assert.match(
            text,
            /ICM's preflight projection places this request ~8K under the model input limit/,
        )
    })

    it("keeps nested overflow directives under capacity phases", () => {
        const state = makeState(92_000, 100_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.managementPhaseEntryThisStep = false
        state.overflowEventThisStep = true
        state.overflowWithheldCallIds.add("call-read")
        state.overflowWithheldOutputs.set("call-read", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 12_000,
        })
        state.lastOverflowProjection = {
            projectedTokens: 92_000,
            triggerThreshold: 98_000,
            recoveryTarget: 94_000,
            effectiveBoundary: 100_000,
            withheldTokens: 12_000,
            withheldCount: 1,
            eligibleCount: 1,
            withholdingCapped: false,
            headroomAfter: 8_000,
            outcome: "full-success",
        }
        const msgs = messages([toolPart("call-read", "read", "placeholder")])

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.match(text, /OVERFLOW-THRESHOLD/)
        assert.match(text, /model input limit/)
    })

    it("renders a coherent overflow directive when nothing could be withheld", () => {
        const state = makeState(48_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "overflow"
        state.managementPhaseEntryThisStep = true
        state.lastOverflowProjection = {
            projectedTokens: 51_000,
            triggerThreshold: 48_000,
            recoveryTarget: 44_000,
            effectiveBoundary: 50_000,
            withheldTokens: 0,
            withheldCount: 0,
            eligibleCount: 0,
            withholdingCapped: false,
            headroomAfter: -1_000,
            outcome: "prevention-failed",
        }
        const msgs = messages([])

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.match(text, /No text tool output was withheld/)
        assert.match(text, /What to do next is your call/)
        assert.match(
            text,
            /ICM's preflight projection places this request ~1K over the model input limit/,
        )
        assert.match(text, /Recover capacity if possible/)
        assert.match(
            text,
            /keep working if ICM's preflight projection places the request under the model input limit/,
        )
        assert.doesNotMatch(text, /What to do with the withheld output\(s\)/)
        assert.doesNotMatch(text, /To bring one back/)
    })

    it("uses the overflow cooldown variant instead of generic phase-exit notices", () => {
        const state = makeState(40_000, 50_000)
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.phaseReason = "overflow"
        state.phaseHadManagementTool = false
        state.lastExitTier = 1
        const msgs = messages([])

        insertManagementContext(state, makeConfig(), noopLogger, msgs)
        const text = injectedText(msgs)

        assert.match(text, /Overflow phase closed/)
        assert.doesNotMatch(text, /Management phase reached its per-cycle retention floor/)
        assert.doesNotMatch(text, /Management phase closed — no management this cycle/)
    })
})

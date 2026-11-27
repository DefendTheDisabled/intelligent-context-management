/**
 * CP-ctx-066 P5 — the overflow directive after overflow applies the queue (CP §3.10, §4.1; §8 T4
 * and T4b).
 *
 * When overflow's own application of the staged queue brings the projected request below the
 * capacity-threshold, nothing is withheld and capacity no longer holds the phase open, so the
 * directive offers "keep working" first and names the price of a further application. Every other
 * case keeps its action lines. The expected texts below are written out from the CP rather than
 * imported from the builder, so a drift on either side is caught.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { nativeResetFloor } from "./native-reset-floor-fixture"
import { createA3Fixture, texts } from "./host-v2-a3-phaseb-fixture"
import { createTestSessionState, establishTestOrdinaryEpoch, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import {
    defaultConfig,
    deepCloneConfig,
    resolveEnrolledContextAwarenessPolicy,
} from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

// CP §3.10(b), PROPOSED.
const NEW_KEEP =
    "• Keep working if the work ahead fits well within that margin: it runs to the model input limit, and the capacity-threshold comes first."
const NEW_MORE =
    "• If the work ahead needs more room, stage and execute more, weighing the reprocessing cost of another application."
// CP §3.10(b), CURRENT — still the lines for every other case without withheld output.
const CURRENT_RECOVER =
    "• Recover capacity if possible with extract-distill, compress, or prune; non-withholdable content may require starting a new session or avoiding more context."
const CURRENT_KEEP =
    "• Or keep working if ICM's preflight projection places the request under the model input limit."
// Unchanged lines for the two remaining cases (CP §3.10: "The withheld-output lines and the
// closed-phase line (after a reset completes) are unchanged").
const CLOSED_RECOVER =
    // CP-ctx-094 C-4: the closed-phase line no longer claims the queue recovered capacity.
    "• No management phase is open, so recovering capacity would need a new one — do so as your mode and configuration provide."
const WITHHELD_ACTIONS =
    "• To bring one back: a file read or search returns the same output when re-run; a state-changing command must not be re-run — read its saved output from session storage instead. A large output may not fit until you recover capacity — how much to recover is your judgment.\n• Or keep working without it."

// CP §3.10, "The directive as the agent sees it, in the new case", with its placeholders filled
// for three operations recovering ~12K and a projection of 44,000 against a 50,000 input limit.
const EXPECTED_NEW_CASE = [
    "OVERFLOW-THRESHOLD. ICM's preflight projection initially crossed the safety-buffer threshold below — and indicated risk of exceeding — the model input limit, the hard ceiling past which a request cannot be sent. ICM did not withhold text tool output after applying the queue:",
    "",
    // CP-ctx-094 C-4 (CP-ctx-085 D-11) names the queue's figure as its net change; the rest of §3.10 is unchanged.
    "Your queued management (3 operations, ~12K tokens recovered) was applied first; nothing remains staged.",
    "",
    "· No text tool output was withheld. Non-withholdable content may still be present; the preflight projection below shows the remaining margin or overage.",
    "",
    "ICM's preflight projection places this request ~6K under the model input limit. What to do next is your call:",
    NEW_KEEP,
    NEW_MORE,
    "",
    "Management tools are licensed; `<context-topology>` reports what your context holds and `icm-cmd enumerate` names its occurrences.",
].join("\n")

const TRIGGER = 48_000
const BOUNDARY = 50_000
const USABLE = 50_000

function directiveConfig(managementPhase = 90): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.contextAwareness.thresholds = { ...config.contextAwareness.thresholds, managementPhase }
    config.compactionAuto = false
    return config
}

interface BuilderOptions {
    managementPhase?: number
    enrolled?: boolean
    usable?: number | null
    phaseOpen?: boolean
    completedReset?: boolean
    withheld?: boolean
}

/**
 * The state `buildOverflowDirectiveText` reads, as the overflow path leaves it after applying the
 * queue: the queue-applied event, the projection after the queue, the enrolled policy, the usable
 * capacity and whether the phase is still open. Each case below changes one of them.
 */
function builderState(projectedTokens: number, options: BuilderOptions = {}): any {
    const config = directiveConfig(options.managementPhase ?? 90)
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = BOUNDARY
    state.modelInputLimit = BOUNDARY
    state.contextAwareness.usableCapacity = options.usable === undefined ? USABLE : options.usable
    state.contextAwareness.managementPhaseActive = options.phaseOpen ?? true
    state.enrolledContextAwareness =
        options.enrolled === false
            ? undefined
            : resolveEnrolledContextAwarenessPolicy(config.contextAwareness, "test-agent")
    state.overflowQueueAppliedThisStep = {
        opCount: 3,
        totalDelta: 12_000,
        completedReset: options.completedReset ?? false,
    }
    state.lastOverflowProjection = {
        projectedTokens,
        triggerThreshold: TRIGGER,
        recoveryTarget: TRIGGER - 4_000,
        effectiveBoundary: BOUNDARY,
        withheldTokens: options.withheld ? 3_000 : 0,
        withheldCount: options.withheld ? 1 : 0,
        eligibleCount: options.withheld ? 1 : 0,
        withholdingCapped: false,
        headroomAfter: BOUNDARY - projectedTokens,
        outcome: projectedTokens <= TRIGGER - 4_000 ? "full-success" : "partial-success",
    }
    if (options.withheld) {
        state.overflowWithheldCallIds.add("call-w")
        state.overflowWithheldOutputs.set("call-w", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 3_000,
        })
    }
    return { state, config }
}

function assertCurrentPair(text: string, label: string): void {
    assert.ok(
        text.includes(`${CURRENT_RECOVER}\n${CURRENT_KEEP}`),
        `${label}: the CURRENT pair renders`,
    )
    assert.ok(!text.includes(NEW_KEEP), `${label}: no keep-working-first line`)
    assert.ok(!text.includes(NEW_MORE), `${label}: no further-application line`)
}

describe("CP-ctx-066 P5 — overflow directive after overflow applies the queue (T4)", () => {
    it("below the capacity-threshold after the queue: §3.10(b)'s lines, and no recover-first line", () => {
        const { state, config } = builderState(44_000) // 88% of 50,000; under the 48,000 trigger
        const text = buildOverflowDirectiveText(state, config)

        assert.equal(text, EXPECTED_NEW_CASE)
        assert.ok(!text.includes("Recover capacity if possible"))
    })

    it("the percentage rounds as the critical check rounds: 89.48% counts as below 90%", () => {
        const { state, config } = builderState(44_740)
        const text = buildOverflowDirectiveText(state, config)

        assert.ok(text.includes(`${NEW_KEEP}\n${NEW_MORE}`))
        assert.ok(!text.includes(CURRENT_RECOVER))
    })

    it("BOUNDARY: under the trigger but at or above 90% (89.52% rounds to 90), the CURRENT pair renders", () => {
        for (const projected of [44_760, 45_000, 46_000]) {
            const { state, config } = builderState(projected)
            assert.ok(projected <= TRIGGER, "the boundary case stays under the trigger")
            const text = buildOverflowDirectiveText(state, config)
            assertCurrentPair(text, `projected ${projected}`)
            assert.ok(
                text.includes("was applied first; nothing remains staged."),
                "the queue-applied line takes its new wording in every case",
            )
        }
    })

    it("no enrolled policy, managementPhase 0, or no usable capacity: the CURRENT pair renders", () => {
        const cases: [string, BuilderOptions][] = [
            ["no enrolled policy", { enrolled: false }],
            ["managementPhase 0", { managementPhase: 0 }],
            ["usableCapacity null", { usable: null }],
            ["usableCapacity 0", { usable: 0 }],
        ]
        for (const [label, options] of cases) {
            const { state, config } = builderState(40_000, options) // 80%: would qualify otherwise
            assertCurrentPair(buildOverflowDirectiveText(state, config), label)
        }
        // Positive control for the loop above: the same projection with every input present.
        const { state, config } = builderState(40_000)
        assert.ok(buildOverflowDirectiveText(state, config).includes(`${NEW_KEEP}\n${NEW_MORE}`))
    })

    it("still over the trigger after the queue, nothing withheld: the CURRENT pair renders", () => {
        // Usable capacity is set far above the boundary so that the projection reads as 5%, and
        // the trigger comparison is the only condition that fails. At real capacities a projection
        // over the trigger is also above 90%, which would hide a missing trigger comparison.
        const { state, config } = builderState(49_000, { usable: 1_000_000 })
        const text = buildOverflowDirectiveText(state, config)

        assert.ok(state.lastOverflowProjection.projectedTokens > TRIGGER)
        assertCurrentPair(text, "over the trigger")
        assert.ok(text.includes("~1K under the model input limit."))
    })

    it("outputs withheld: the withheld-output lines render unchanged, and no new lines", () => {
        const { state, config } = builderState(40_000, { withheld: true })
        const text = buildOverflowDirectiveText(state, config)

        assert.ok(text.includes("What to do with the withheld output(s) is your call:"))
        assert.ok(text.includes(WITHHELD_ACTIONS))
        assert.ok(!text.includes(NEW_KEEP))
        assert.ok(!text.includes(NEW_MORE))
        assert.ok(!text.includes(CURRENT_RECOVER))
    })

    it("phase closed by a completed reset: the closed-phase lines render, not the new ones", () => {
        const { state, config } = builderState(40_000, { phaseOpen: false, completedReset: true })
        const text = buildOverflowDirectiveText(state, config)

        assert.ok(text.includes(`${CLOSED_RECOVER}\n${CURRENT_KEEP}`))
        assert.ok(
            text.includes(
                "was applied first; nothing remains staged. The staged reset queue applied and reset elevation closed before re-projection; overflow recovery continues from the transformed view.",
            ),
        )
        assert.ok(!text.includes(NEW_KEEP))
        assert.ok(!text.includes(NEW_MORE))
    })
})

// ================================================================
// T4b — delivery through the real transform
// ================================================================

const SES = "ses_cp066_p5"
const READING_IDENTITY = { providerId: "anthropic", modelId: "claude-test", apiModelId: null }

function captureLogger(): any {
    const entries: { level: string; message: string; data?: any }[] = []
    const l: any = {
        entries,
        debug(message: string, data?: any) {
            entries.push({ level: "debug", message, data })
        },
        info(message: string, data?: any) {
            entries.push({ level: "info", message, data })
        },
        warn(message: string, data?: any) {
            entries.push({ level: "warn", message, data })
        },
        error(message: string, data?: any) {
            entries.push({ level: "error", message, data })
        },
        async saveContext() {},
    }
    l.forSession = () => l
    return l
}

/** A client that accepts user-facing warnings; the model catalog is left unavailable. */
function fakeClient(): any {
    return { session: { prompt: async () => {} } }
}

/**
 * Shipped defaults, with the settings `cache-injection-gating.test.ts`'s same-transform overflow
 * harness uses: auto-compaction off (the boundary is the model input limit), step protection 0,
 * test-scale overflow margins, and an Anthropic token factor of 1 so that the projection and the
 * staged queue are valued in the same arithmetic and overflow applies the queue.
 */
function transformConfig(): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.compactionAuto = false
    config.contextAwareness.stepProtection = 0
    config.contextAwareness.overflowProtection.safetyMargin = 2_000
    config.contextAwareness.overflowProtection.operationalRoom = 4_000
    config.contextAwareness.overflowProtection.deprioritizeBelowTokens = 100
    config.contextAwareness.overflowProtection.anthropicTokenFactor = 1
    return config
}

function userMessage(id: string, created: number): any {
    return {
        info: {
            id,
            sessionID: SES,
            role: "user",
            time: { created },
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-test" },
        },
        parts: [{ type: "text", text: "user turn", id: `${id}_p`, messageID: id, sessionID: SES }],
    }
}

function assistantMessage(id: string, created: number, parts: any[], extra: any = {}): any {
    return { info: { id, sessionID: SES, role: "assistant", time: { created }, ...extra }, parts }
}

/** The step's reading: a finished tool-calls step, so no turn boundary closes the phase. */
function readingMessage(id: string, created: number, total: number, reasoning: number): any {
    return assistantMessage(id, created, [{ type: "text", id: `prt_${id}`, text: "reading" }], {
        providerID: READING_IDENTITY.providerId,
        modelID: READING_IDENTITY.modelId,
        finish: "tool-calls",
        tokens: {
            input: total - 100,
            output: 100,
            reasoning,
            cache: { read: 0, write: 0 },
        },
    })
}

function sessionState(): any {
    const state: any = createTestSessionState()
    state.sessionId = SES
    establishTestOrdinaryEpoch(state, READING_IDENTITY)
    state.modelLimitsFor = { ...READING_IDENTITY }
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.lastUserMessageId = "u-current"
    return state
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
        }
    }
    return out
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

describe("CP-ctx-066 P5 — T4b: actual Core floor and native driver delivery", () => {
    it("an open capacity phase whose queue overflow applies to below 90% gets §3.10(b)'s lines by the event path", async () => {
        // R47 replacement: real bound usage -> floor commit -> proof/adoption ->
        // actual post-floor capture. Same boundary relationship at 20K, not the
        // retired v1 request writer or its fixture's guessed 150K queue estimate.
        const actual = await nativeResetFloor(20000, { reset: false, managementThreshold: 90, initialTotal: 18200 })
        const state = actual.state

        // The state that selected the lines.
        assert.equal(state.overflowQueueAppliedThisStep?.opCount, 1, "overflow applied the queue")
        assert.equal(state.stagedOps.length, 0, "nothing remains staged")
        assert.equal(state.overflowWithheldCallIds.size, 0, "nothing was withheld")
        assert.equal(state.overflowEventThisStep, true, "the overflow event is raised")
        const projection = state.lastOverflowProjection
        assert.ok(projection, "the projection after the queue is recorded")
        assert.ok(projection.triggerThreshold !== undefined, "the recorded projection carries a triggerThreshold")
        assert.ok(projection.projectedTokens <= projection.triggerThreshold, "under the trigger")
        assert.equal(projection.withheldCount, 0)
        assert.equal(state.enrolledContextAwareness?.thresholds.managementPhase, 90)
        const usable = state.contextAwareness.usableCapacity
        assert.ok(usable !== null, "usableCapacity must be non-null")
        assert.ok(
            Math.round((projection.projectedTokens / usable) * 100) < 90,
            "below the capacity-threshold, computed as the critical check computes it",
        )
        assert.equal(state.contextAwareness.managementPhaseActive, true, "the phase stays open")
        assert.equal(state.phaseReason, "capacity-threshold", "for its capacity reason")
        assert.equal(state.managementPhaseEntryThisStep, false, "the event path, not phase entry")

        // The directive the agent receives.
        const text = actual.text
        assert.equal(occurrences(text, "OVERFLOW-THRESHOLD."), 1, "one directive")
        assert.ok((actual.receipt!.queueApplied!.totalDelta ?? 0) > 0, "the actual applied queue earns real relief")
        assert.match(text, /\(1 operation, ~[^)]+\) was applied first; nothing remains staged\./)
        assert.ok(text.includes(`What to do next is your call:\n${NEW_KEEP}\n${NEW_MORE}`))
        assert.ok(!text.includes("Recover capacity if possible"))
    })

    it("CONTROL: an over-trigger request with no accepted batch measures N but emits no overflow directive", async () => {
        // User260: no accepted batch means no overflow-owned directive. The old
        // v1 unconditional entry route is retired; current-pair composition stays
        // covered by the actual composer cases above, not a fabricated entry.
        // Capacity entry is disabled here so it cannot supply another phase.
        // All fixture tool outputs are read outputs, explicitly excluded from recovery.
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds.managementPhase = 0
                config.contextAwareness.accumulationInterval.optimize = 10000000
                config.contextAwareness.overflowProtection.excludedTools = ["read"]
            } })
        try {
            await h.prepare("msg_no_candidate_warm")
            assert.equal(h.state().contextAwareness.managementPhaseActive, false)
            h.append({ id: "msg_nonrecoverable_user", type: "user",
                text: "large unrecoverable input ".repeat(40000) })
            h.window(40000)
            const before = await h.prepare("msg_no_candidate", 0, { finish: false })
            assert.equal(before.projection.overTrigger, true, "actual qualified projection crossed")
            assert.equal(h.state().stagedOps.length, 0)
            const outcome = await h.floor(before)
            assert.equal(outcome.floor.accepted, "none", "the actual Core accepted no recovery batch")
            const after = await h.prepare("msg_no_candidate", 0, { promote: false, finish: false })
            const state = h.state()
            assert.equal(state.overflowWithheldCallIds.size, 0, "excluded outputs cannot be withheld")
            assert.equal(state.overflowQueueAppliedThisStep, undefined, "no queue was applied")
            assert.equal(state.contextAwareness.managementPhaseActive, false,
                "without acceptance there is no overflow-owned phase")
            assert.equal(state.phaseReason, null)
            assert.equal(state.managementPhaseEntryThisStep, false)
            assert.equal(state.overflowEventThisStep, false)
            assert.equal(state.nextRequestEstimate?.count, after.projection.figure,
                "the current measurement remains available independently of recovery")
            assert.ok(after.event.tail, "after.event.tail must be defined")
            const text = texts(after.event.tail).join("\n")
            assert.equal(occurrences(text, "OVERFLOW-THRESHOLD."), 0, "no unearned overflow directive")
            assert.ok(!text.includes("ICM could not withhold any text tool output"))
            // Core late-none/provider-error visibility is a separate Native walk
            // obligation; this component test does not claim its execution.
        } finally { await h.close() }
    })
})

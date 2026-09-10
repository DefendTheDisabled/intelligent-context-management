/**
 * CP-ctx-047 audit S4 - THE CLOSING TRANSFORM: topology must not ride out under WORK PHASE.
 *
 * THE DEFECT. `hooks.ts:2254` builds the topology block while `managementPhaseActive` is still
 * true. `insertManagementContext` then closes the phase (`exitManagementPhase`, inject.ts:1792),
 * rebuilds the phase indicator from CURRENT state - deliberately post-transition, per the comment
 * at inject.ts:1986-1990 - and appended the precomputed block anyway. The result was a management
 * surface addressed to an agent that had just been told to return to the work.
 *
 * `sync.ts:606-607` documents the window this lives in: "Phase preservation: managementPhaseActive
 * stays true while cooldownPending is set, so inject.ts's threshold gate can fire the cooldown and
 * clear it." The phase is held nominally active so the close can be ANNOUNCED - not so a management
 * surface can be emitted alongside the announcement.
 *
 * WHY THE REAL TRANSFORM. A steady-state fixture cannot produce this. The defect exists only on a
 * transform that BUILDS the block under an active phase and CLOSES the phase before assembly, so
 * any test that calls the assembly directly - or that starts from an already-closed phase - is
 * testing a different situation. Only `createChatMessageTransformHandler` runs both halves in the
 * one pass, which is why this file pays for the full harness.
 *
 * THE VACUITY GUARD, AND WHY IT IS NOT AN ASSERTION. A test that only checked "no topology on a
 * closing transform" would pass just as well against a build where the block is never constructed
 * at all - absence for the wrong reason. This file does not assert construction; it MEASURES it.
 * Mutation M1 restores the unconditional append: if the block were never built, M1 would survive.
 * M1 killing these tests is the evidence that the block exists and the gate is what suppresses it.
 *
 * THE MINIMAL PAIR. Both arms are identical except for one field, `executeCompletedPendingExit`.
 * Tier 0 (`phase-transitions.ts:106`) fires on `executeCompleted && stagedOpsEmpty`, which is the
 * ordinary close: the agent ran execute-management and the phase ends. Every other tier is out of
 * play by construction, not by contrivance - Tier 1's floor is entry-relative
 * (`hardFloorTokens = managementEntryTokenCount * retentionPct`, sync.ts:511) and this phase has no
 * entry baseline, so `overManagementFloor` is 0 and `thresholdPct < 0` is unreachable; Tier 2 needs
 * a turn-boundary signal; Tier 3 needs 6 steps of sunset and this is step 1.
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { rm } from "node:fs/promises"

import { createChatMessageTransformHandler } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const SES = "ses_closingtopo00000000000000000000"
const PROVIDER = "test-provider"
const MODEL = "test-model"

const TEST_XDG = join(HERE, ".tmp-closing-topology")
process.env.XDG_DATA_HOME = TEST_XDG
__setPhysicalWriteForTests(async () => {})
after(async () => {
    __setPhysicalWriteForTests(null)
    await rm(TEST_XDG, { recursive: true, force: true })
})

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
    saveContext() {},
}

/**
 * `session.messages` is required: `hooks.ts` reads storage for region evidence, and a throw there
 * is recorded as a FAILED read rather than surfacing. Supplying it keeps this harness on the same
 * path production takes.
 */
function clientWith(contextLimit: number, messages: any[]): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: contextLimit, output: 8_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
        session: {
            messages: async () => ({ data: messages }),
        },
    }
}

function config(): any {
    return {
        compactionAuto: false,
        compactionReserved: 2_000,
        snapshots: "off",
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            capacityListRefresh: true,
            manageableListCap: 40,
            maxRearms: 2,
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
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
    }
}

function managementState(limit: number): any {
    const s: any = createSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    s.contextAwareness.activated = true
    s.contextAwareness.managementPhaseActive = true
    s.contextAwareness.managementPhaseShown = true
    s.resolvedMode = "optimize"
    s.phaseReason = "agent-initiated"
    s.modelContextLimit = limit
    s.modelInputLimit = limit
    s.contextAwareness.usableCapacity = Math.floor(limit * 0.955)
    s.contextAwareness.lastTokenCount = 40_000
    s.contextAwareness.lastUsagePct = 93
    s.modelLimitsFor = { providerId: PROVIDER, modelId: MODEL, apiModelId: null }
    return s
}

let seq = 0
const pid = () => `prt_close${String(++seq).padStart(19, "0")}`

function conversation(): any[] {
    return [
        {
            info: {
                id: "u1",
                sessionID: SES,
                role: "user",
                time: { created: 1 },
                agent: "test-agent",
                model: { providerID: PROVIDER, modelID: MODEL },
            },
            parts: [{ id: pid(), type: "text", text: "OPENING INSTRUCTION ".repeat(40) }],
        },
        {
            info: {
                id: "a1",
                sessionID: SES,
                role: "assistant",
                providerID: PROVIDER,
                modelID: MODEL,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: {
                    input: 30_000,
                    output: 500,
                    reasoning: 0,
                    cache: { read: 0, write: 1_000 },
                },
            },
            parts: [
                { id: pid(), type: "step-start", messageID: "a1", sessionID: SES },
                {
                    id: pid(),
                    type: "tool",
                    tool: "read",
                    callID: "toolu_closeread1",
                    messageID: "a1",
                    sessionID: SES,
                    state: {
                        status: "completed",
                        input: { filePath: "/tmp/example.ts" },
                        output: "FILE CONTENT ".repeat(600),
                    },
                },
                { id: pid(), type: "step-finish", messageID: "a1", sessionID: SES },
            ],
        },
    ]
}
/**
 * THE TRANSCRIPT DELIBERATELY ENDS ON A TOOL-BEARING ASSISTANT, and that is load-bearing.
 *
 * A trailing plain-text assistant with `finish: "stop"` is a genuine TURN BOUNDARY: ICM logs
 * `Terminal assistant observed` with `liveContinuationTool: false` and TIER 2
 * (`phase-transitions.ts:131`) closes the phase. That closed the control arm too, making the pair
 * useless - measured, not assumed, by a probe that dumped the decision.
 *
 * Ending mid-tool-call keeps `liveContinuationTool: true`, so no turn boundary arms and the only
 * exit left is the one this file varies. It is also the honest shape of a live management phase:
 * the agent is between tool calls, not at the end of a turn.
 */

function emittedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

const TOPOLOGY = /<context-topology>[\s\S]*?<\/context-topology>/

async function runTransform(seed?: (s: any) => void): Promise<{ text: string; state: any }> {
    const limit = 1_000_000
    const s = managementState(limit)
    if (seed) seed(s)
    const messages = conversation()
    const handler = createChatMessageTransformHandler(
        clientWith(limit, messages),
        new Map([[SES, s]]),
        noopLogger,
        config(),
    )
    const output: any = { messages }
    await handler({}, output)
    return { text: emittedText(output.messages), state: s }
}

/** The whole contract in one line: a topology may appear only beside an active-phase indicator. */
function assertTopologyAgreesWithPhase(text: string): void {
    const hasTopology = TOPOLOGY.test(text)
    const saysWorkPhase = /WORK PHASE/.test(text)
    if (hasTopology && saysWorkPhase) {
        assert.fail(
            "topology emitted alongside a WORK PHASE indicator - the S4 defect: a management " +
                "surface addressed to an agent told to return to the work",
        )
    }
}

describe("CP-ctx-047 S4 - topology is not emitted on a closing transform", () => {
    it("CONTROL: a non-closing transform emits a real topology grid under an active phase", async () => {
        const { text, state } = await runTransform()

        // The phase genuinely stayed open - if a tier had fired, this arm would be vacuous and
        // every absence assertion in the closing arm would prove nothing.
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "control arm must NOT close the phase, or it cannot serve as the positive case",
        )

        const block = text.match(TOPOLOGY)?.[0]
        assert.ok(block, "control arm must emit a topology block - otherwise the fixture is inert")

        // Anchored, not a substring: `unavailable (` legitimately appears in the `fixed` line of a
        // perfectly healthy grid, so an unanchored check would fire on success.
        assert.ok(
            !block.startsWith("<context-topology>unavailable ("),
            `topology rendered unavailable - the fixture is not exercising the grid:\n${block}`,
        )
        assert.match(block, /^\d \(\d+-\d+%\)/m, "expected at least one band row in the grid")
        assert.doesNotMatch(text, /WORK PHASE/, "control arm must not have transitioned")
    })

    it("CLOSING (tier 0, execute-management): no topology, and the indicator says WORK PHASE", async () => {
        const { text, state } = await runTransform((s) => {
            s.executeCompletedPendingExit = true
        })

        assert.equal(
            state.contextAwareness.managementPhaseActive,
            false,
            "this arm must actually close the phase - otherwise it is testing the control again",
        )
        // Assert what SHOULD be on the line, not only what should not: a bare `doesNotMatch` for
        // the topology would pass against a build that emits nothing at all.
        assert.match(text, /WORK PHASE/, "a closing transform must render the post-transition phase")
        assert.doesNotMatch(
            text,
            TOPOLOGY,
            "topology must be suppressed once the phase has closed in this same transform",
        )
        assertTopologyAgreesWithPhase(text)
    })

    it("CLOSING with management tools used (normal complete notice) also suppresses topology", async () => {
        // The other close branch: `hadManagementTool` routes to the ordinary complete notice at
        // inject.ts:1840 rather than the no-tool notice at :1832. The suppression must hold on
        // BOTH, or the fix is branch-specific.
        const { text, state } = await runTransform((s) => {
            s.executeCompletedPendingExit = true
            s.phaseHadManagementTool = true
        })

        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.match(text, /WORK PHASE/)
        assert.doesNotMatch(text, TOPOLOGY)
        assertTopologyAgreesWithPhase(text)
    })

    it("the closing transform still announces the close - suppression is not silence", async () => {
        // Guards the opposite failure: a fix that suppressed the whole U1 bucket would also pass
        // the absence assertions above while destroying the close announcement.
        const { text } = await runTransform((s) => {
            s.executeCompletedPendingExit = true
        })

        assert.match(
            text,
            /Management (complete|phase closed)/,
            "the close must still be announced to the agent",
        )
    })

    it("the phase/topology invariant holds across both arms", async () => {
        const control = await runTransform()
        const closing = await runTransform((s) => {
            s.executeCompletedPendingExit = true
        })

        assertTopologyAgreesWithPhase(control.text)
        assertTopologyAgreesWithPhase(closing.text)

        // And the two arms genuinely differ, so the invariant is not holding trivially.
        assert.ok(TOPOLOGY.test(control.text), "control must carry a topology")
        assert.ok(!TOPOLOGY.test(closing.text), "closing must not carry a topology")
    })
})

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE,
    CONTEXT_STATUS_DISABLED_MESSAGE,
    handleContextStatus,
    formatContextReadout,
    NO_USAGE_READING_MESSAGE,
    UNKNOWN_CONTEXT_LIMIT_MESSAGE,
} from "../lib/commands/context-status.js"
import { formatContextFigure } from "../lib/messages/inject.js"

function makeConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            modeAutoThreshold: 300_000,
            agentOverrides: {},
            agentModes: {},
            modelModes: {},
        },
    }
}

function makeState(tokens = 240_000, usagePct = 24): any {
    const state = createSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = usagePct
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000, compact: 250_000 }),
    })
    state.resolvedMode = "optimize"
    return state
}

describe("CP-045 pure context-figure formatter", () => {
    it("formats the input-ceiling figure byte-exactly without moving status latches or accounting", () => {
        const state = makeState(84_221, 33)
        const config = makeConfig()
        state.modelInputLimit = 258_400
        state.contextAwareness.advisoryShown = true
        state.contextAwareness.managementPhaseShown = false
        state.contextAwareness.criticalShown = true
        const before = {
            contextAwareness: structuredClone(state.contextAwareness),
            lastStepHadManagementTool: state.lastStepHadManagementTool,
            modelContextLimit: state.modelContextLimit,
            modelInputLimit: state.modelInputLimit,
        }

        const first = formatContextFigure(state, config)
        const second = formatContextFigure(state, config)

        assert.equal(
            first,
            "ICM · [context: 84.2K/258.4K tokens (33%) | ~174.2K before model input limit]",
        )
        assert.equal(second, first, "repeat reads are byte-stable")
        assert.deepEqual(
            {
                contextAwareness: state.contextAwareness,
                lastStepHadManagementTool: state.lastStepHadManagementTool,
                modelContextLimit: state.modelContextLimit,
                modelInputLimit: state.modelInputLimit,
            },
            before,
            "the formatter performs zero state writes",
        )
    })

    it("marks only explicit derived provenance, not tool or baseline presence", () => {
        const state = makeState()
        const config = makeConfig()
        const measured =
            "ICM · [context: 240.0K/1000.0K tokens (24%) | ~760.0K before model input limit]"
        const expected =
            "ICM · [context: ~240.0K/1000.0K tokens (~24%) | ~760.0K before model input limit, ICM-derived estimate]"

        state.lastStepHadManagementTool = true
        state.contextAwareness.postManagementBaseline = { active: true }
        assert.equal(formatContextFigure(state, config), measured)

        state.lastStepHadManagementTool = false
        state.contextAwareness.postManagementBaseline = null
        state.contextAwareness.lastTokenCountProvenance = "derived"
        assert.equal(formatContextFigure(state, config), expected)
    })
})

describe("CP-045 context-status command output", () => {
    it("returns the live phase, current figure and checkpoint distance, excluding refs and timestamps", () => {
        const state = makeState()
        const config = makeConfig()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.contextAwareness.managementCycleCount = 8
        state.accumulationCounter = 65_000
        state.manageableIdMap.set("msg0007-aBc123", "toolu_aBc123")
        state.messageRefs.byRef.set("msg0007", "raw-message-id")

        const result = handleContextStatus({ state, config })

        assert.deepEqual(result, {
            success: true,
            message:
                "ICM · MANAGEMENT PHASE · cycle 9\nICM · [context: 240.0K/1000.0K tokens (24%) | ~760.0K before model input limit]\nNext assessment checkpoint: ~110.0K more tokens of accumulated work",
        })
        assert.match(result.message, /^ICM · MANAGEMENT PHASE · cycle 9/)
        assert.doesNotMatch(result.message, /msg0007|aBc123|manageable-outputs/)
        assert.doesNotMatch(result.message, /\d{4}-\d{2}-\d{2}T\d{2}:/)
    })

    it("returns a truthful no-reading result before the first usage sample", () => {
        const state = createSessionState()
        const result = handleContextStatus({ state, config: makeConfig() })

        assert.deepEqual(result, {
            success: true,
            message: `ICM · WORK PHASE\n${NO_USAGE_READING_MESSAGE}`,
        })
        assert.equal(state.contextAwareness.activated, false)
        assert.equal(state.managementStatusDueThisStep, false)
    })

    it("classifies disabled, no-reading, unknown-limit, and complete readouts without mutation", () => {
        const config = makeConfig()

        const disabled = makeState()
        const disabledConfig = makeConfig()
        disabledConfig.contextAwareness.enabled = false
        assert.equal(formatContextReadout(disabled, disabledConfig), CONTEXT_STATUS_DISABLED_MESSAGE)

        const absent = createSessionState()
        assert.equal(
            formatContextReadout(absent, config),
            `ICM · WORK PHASE\n${NO_USAGE_READING_MESSAGE}`,
        )

        const unknownLimit = createSessionState()
        unknownLimit.contextAwareness.lastTokenCount = 240_000
        unknownLimit.contextAwareness.lastTokenCountProvenance = "derived"
        assert.equal(
            formatContextReadout(unknownLimit, config),
            `ICM · WORK PHASE\n${UNKNOWN_CONTEXT_LIMIT_MESSAGE}`,
        )

        const complete = makeState()
        const before = structuredClone(complete.contextAwareness)
        assert.match(formatContextReadout(complete, config), /^ICM · WORK PHASE\nICM · \[context:/)
        assert.deepEqual(complete.contextAwareness, before)
    })

    it("leaves the complete session state byte-equivalent across every readout class", () => {
        const enabled = makeConfig()
        const disabledConfig = makeConfig()
        disabledConfig.contextAwareness.enabled = false
        const disabled = makeState()
        const noReading = createSessionState()
        const unknownLimit = createSessionState()
        unknownLimit.contextAwareness.lastTokenCount = 240_000
        unknownLimit.contextAwareness.lastTokenCountProvenance = "derived"
        const complete = makeState()
        complete.manageableIdMap.set("msg0007-aBc123", "toolu_aBc123")
        complete.messageRefs.byRef.set("msg0007", "raw-message-id")

        for (const [state, config] of [
            [disabled, disabledConfig],
            [noReading, enabled],
            [unknownLimit, enabled],
            [complete, enabled],
        ] as const) {
            const before = structuredClone(state)
            handleContextStatus({ state, config })
            assert.deepEqual(state, before)
        }
    })

    it("reports disabled context awareness without implying a future reading", () => {
        const state = makeState()
        const config = makeConfig()
        config.contextAwareness.enabled = false

        const result = handleContextStatus({ state, config })

        assert.deepEqual(result, {
            success: true,
            message: "Context status unavailable: context awareness is disabled for this session.",
        })
        assert.doesNotMatch(result.message, /yet|reading recorded/)
    })

    it("purely resolves a missing enrolled policy through the full override precedence chain", () => {
        const state = makeState()
        const config = makeConfig()
        state.enrolledContextAwareness = undefined
        state.resolvedMode = undefined
        state.accumulationCounter = 60_000
        config.contextAwareness.agentOverrides = {
            "test-agent": {
                mode: "optimize",
                accumulationInterval: { optimize: 210_000 },
            },
        }

        const result = handleContextStatus({ state, config })

        assert.match(result.message, /Next assessment checkpoint: ~150\.0K more tokens/)
        assert.equal(
            state.enrolledContextAwareness,
            undefined,
            "pure resolution does not reconstruct policy into session state",
        )
    })

    it("omits checkpoint distance when neither enrolled policy nor agent identity is available", () => {
        const state = makeState()
        state.enrolledContextAwareness = undefined
        state.agentName = undefined

        const result = handleContextStatus({ state, config: makeConfig() })

        assert.deepEqual(result, {
            success: true,
            message:
                "ICM · WORK PHASE\nICM · [context: 240.0K/1000.0K tokens (24%) | ~760.0K before model input limit]",
        })
    })

    it("reports interval-zero sessions without exposing the internal mode name", () => {
        const state = makeState()
        state.enrolledContextAwareness = Object.freeze({
            configuredMode: "cyclic",
            modeSource: "agentOverride",
            thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
            accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000, compact: 250_000 }),
        })
        state.resolvedMode = "cyclic"

        const result = handleContextStatus({ state, config: makeConfig() })

        assert.equal(result.success, true)
        assert.match(
            result.message,
            /^ICM · WORK PHASE\nICM · \[context: 240\.0K\/1000\.0K tokens \(24%\)/,
        )
        assert.match(result.message, /No assessment checkpoint is scheduled for this session\.$/)
        assert.doesNotMatch(result.message, /cyclic|effective mode|accumulation checkpoint/)
    })

    it("withholds checkpoint distance while accumulation remains underived", () => {
        const state = makeState()
        state.accumulationCounter = 0
        state.accumulationAnchor = 75_000
        state.accumulationNeedsDerive = true

        const result = handleContextStatus({ state, config: makeConfig() })

        assert.equal(
            result.message,
            `ICM · WORK PHASE\nICM · [context: 240.0K/1000.0K tokens (24%) | ~760.0K before model input limit]\n${CHECKPOINT_DISTANCE_UNAVAILABLE_MESSAGE}`,
        )
        assert.doesNotMatch(result.message, /~175(?:\.0)?K/)
        assert.equal(state.accumulationNeedsDerive, true, "pure read does not consume derive state")
    })
})

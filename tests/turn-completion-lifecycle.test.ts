import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { observeTerminalAssistant } from "../lib/hooks.js"
import { evaluateExitCondition } from "../lib/state/phase-transitions.js"
import { stageOperation } from "../lib/state/staged-queue.js"

const noopLogger: any = { debug() {} }

function assistant(
    id: string,
    finish: string | undefined,
    options: {
        summary?: boolean
        error?: unknown
        structured?: unknown
        parts?: any[]
        created?: number
    } = {},
): any {
    return {
        info: {
            id,
            role: "assistant",
            time: { created: options.created ?? 1 },
            ...(finish === undefined ? {} : { finish }),
            ...(options.summary ? { summary: true } : {}),
            ...(options.error === undefined ? {} : { error: options.error }),
            ...(options.structured === undefined ? {} : { structured: options.structured }),
        },
        parts: options.parts ?? [],
    }
}

function toolPart(options: {
    providerExecuted?: boolean
    interrupted?: boolean
    providerMarkerInStateOnly?: boolean
} = {}): any {
    return {
        type: "tool",
        callID: "call-1",
        tool: "read",
        ...(options.providerExecuted ? { metadata: { providerExecuted: true } } : {}),
        state: {
            status: options.interrupted ? "error" : "completed",
            ...(options.interrupted ? { metadata: { interrupted: true } } : {}),
            ...(options.providerMarkerInStateOnly
                ? { metadata: { providerExecuted: true } }
                : {}),
        },
    }
}

function activeState(): any {
    const state = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.managementActivityGeneration = 7
    return state
}

describe("CP-042 terminal assistant observation", () => {
    it("selects maximum non-summary assistant ID rather than array position", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [
                assistant("a-009", "stop"),
                assistant("a-999", "stop", { summary: true }),
                assistant("a-010", "unknown"),
                assistant("a-008", "stop"),
            ],
            noopLogger,
        )

        assert.equal(result.assistantId, "a-010")
        assert.equal(result.grade, "I")
        assert.equal(state.turnBoundaryGeneration, 7)
        assert.equal(state.turnBoundaryVoluntary, false)
    })

    it("records outside a phase and never lets the same assistant arm a later phase", () => {
        const state = createSessionState()
        const message = assistant("a-001", "stop")

        const first = observeTerminalAssistant(state, [message], noopLogger)
        assert.equal(first.observed, true)
        assert.equal(first.grade, "V")
        assert.equal(state.turnBoundaryExit, false)

        state.contextAwareness.managementPhaseActive = true
        const duplicate = observeTerminalAssistant(state, [message], noopLogger)
        assert.equal(duplicate.observed, false)
        assert.equal(state.turnBoundaryExit, false)
    })

    it("observes each assistant ID once and a newer terminal carries its own grade", () => {
        const state = activeState()
        const first = assistant("a-001", "stop")
        assert.equal(observeTerminalAssistant(state, [first], noopLogger).grade, "V")
        assert.equal(observeTerminalAssistant(state, [first], noopLogger).observed, false)

        const newer = assistant("a-002", "unknown")
        assert.equal(observeTerminalAssistant(state, [first, newer], noopLogger).grade, "I")
        assert.equal(state.turnBoundaryVoluntary, false)

        const duplicateGradeI = observeTerminalAssistant(state, [first, newer], noopLogger)
        assert.equal(duplicateGradeI.observed, false)
        assert.equal(state.turnBoundaryExit, true)
        assert.equal(state.turnBoundaryVoluntary, false)
    })

    it("assistant error excludes every grade and even length retry", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [assistant("a-001", "length", { error: { name: "ProviderError" } })],
            noopLogger,
        )

        assert.equal(result.grade, null)
        assert.equal(result.lengthSetRetry, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.turnBoundaryExit, false)
    })

    it("length sets active-phase retry before the continuation guard but stamps no grade", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [assistant("a-001", "length", { parts: [toolPart()] })],
            noopLogger,
        )

        assert.equal(result.liveContinuationTool, true)
        assert.equal(result.lengthSetRetry, true)
        assert.equal(result.grade, null)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
    })

    it("length is opportunity-only across no-part, interrupted, and provider-executed shapes", () => {
        const shapes = [
            [],
            [toolPart({ interrupted: true })],
            [toolPart({ providerExecuted: true })],
        ]
        for (const [index, parts] of shapes.entries()) {
            const state = activeState()
            const result = observeTerminalAssistant(
                state,
                [assistant(`a-length-${index}`, "length", { parts })],
                noopLogger,
            )
            assert.equal(result.grade, null)
            assert.equal(result.lengthSetRetry, true)
            assert.equal(state.turnHasUnresolvedManagementRetry, true)
            assert.equal(state.turnBoundaryExit, false)
        }
    })

    it("length outside an active phase creates no retry or boundary state", () => {
        const state = createSessionState()
        const result = observeTerminalAssistant(
            state,
            [assistant("a-length-inactive", "length")],
            noopLogger,
        )
        assert.equal(result.grade, null)
        assert.equal(result.lengthSetRetry, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.turnBoundaryExit, false)
    })

    it("successful structured output is Grade V despite tool-calls and its completed local part", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [assistant("a-001", "tool-calls", { structured: {}, parts: [toolPart()] })],
            noopLogger,
        )

        assert.equal(result.grade, "V")
        assert.equal(state.turnBoundaryExit, true)
        assert.equal(state.turnBoundaryVoluntary, true)
    })

    it("grades stop by top-level provider-executed evidence and unknown as indeterminate", () => {
        for (const testCase of [
            { id: "a-001", finish: "stop", parts: [], grade: "V", voluntary: true },
            {
                id: "a-002",
                finish: "stop",
                parts: [toolPart({ providerExecuted: true })],
                grade: "I",
                voluntary: false,
            },
            { id: "a-003", finish: "unknown", parts: [], grade: "I", voluntary: false },
        ] as const) {
            const state = activeState()
            const result = observeTerminalAssistant(
                state,
                [assistant(testCase.id, testCase.finish, { parts: [...testCase.parts] })],
                noopLogger,
            )
            assert.equal(result.grade, testCase.grade)
            assert.equal(state.turnBoundaryVoluntary, testCase.voluntary)
        }
    })

    it("classifies the normalized finish shapes produced by each supported provider mapper", () => {
        const mappedShapes = [
            {
                source: "Anthropic pause_turn with provider-executed server tool",
                finish: "stop",
                parts: [toolPart({ providerExecuted: true })],
                grade: "I",
            },
            {
                source: "Anthropic missing or unrecognized stop reason",
                finish: "unknown",
                parts: [],
                grade: "I",
            },
            {
                source: "Gemini usage-only response",
                finish: "unknown",
                parts: [],
                grade: "I",
            },
            {
                source: "Responses API unrecognized reason without a local continuation",
                finish: "unknown",
                parts: [],
                grade: "I",
            },
            {
                source: "nonstandard OpenAI-compatible finish reason",
                finish: "unknown",
                parts: [],
                grade: "I",
            },
            {
                source: "ordinary provider stop without provider-executed work",
                finish: "stop",
                parts: [],
                grade: "V",
            },
        ] as const

        for (const [index, shape] of mappedShapes.entries()) {
            const state = activeState()
            const result = observeTerminalAssistant(
                state,
                [assistant(`a-provider-${index}`, shape.finish, { parts: [...shape.parts] })],
                noopLogger,
            )
            assert.equal(result.grade, shape.grade, shape.source)
        }
    })

    it("length remains opportunity-only when sunsetSteps=1 independently closes via Tier 3", () => {
        const state = activeState()
        const observed = observeTerminalAssistant(
            state,
            [assistant("a-length-sunset", "length")],
            noopLogger,
        )
        assert.equal(observed.grade, null)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.turnBoundaryExit, false)

        const exit = evaluateExitCondition({
            thresholdPct: 70,
            managementPhaseThreshold: 90,
            overManagementFloor: 40,
            turnBoundaryExit: state.turnBoundaryExit,
            turnBoundaryGeneration: state.turnBoundaryGeneration,
            turnBoundaryVoluntary: state.turnBoundaryVoluntary,
            managementActivityGeneration: state.managementActivityGeneration,
            lastStepHadManagementTool: false,
            lastManagementSucceeded: false,
            stepsSinceManagement: 0,
            sunsetTurns: 1,
            cliManagementOccurred: false,
            executeCompleted: false,
            stagedOpsEmpty: true,
        })
        assert.equal(exit.shouldExit, true)
        assert.equal(exit.exitTier, 3)
        assert.equal(exit.admittedTurnBoundaryGrade, null)
        assert.equal(state.turnHasUnresolvedManagementRetry, true, "Tier 3 remains independent of R")
    })

    it("uses only top-level providerExecuted and blocks live local continuations", () => {
        const stateOnlyMarker = activeState()
        const blocked = observeTerminalAssistant(
            stateOnlyMarker,
            [
                assistant("a-001", "stop", {
                    parts: [toolPart({ providerMarkerInStateOnly: true })],
                }),
            ],
            noopLogger,
        )
        assert.equal(blocked.providerExecutedPart, false)
        assert.equal(blocked.liveContinuationTool, true)
        assert.equal(blocked.grade, null)

        const interrupted = activeState()
        const admitted = observeTerminalAssistant(
            interrupted,
            [assistant("a-002", "stop", { parts: [toolPart({ interrupted: true })] })],
            noopLogger,
        )
        assert.equal(admitted.liveContinuationTool, false)
        assert.equal(admitted.grade, "V")
    })

    it("fails closed for every nonterminal or out-of-vocabulary finish", () => {
        for (const [index, finish] of [
            "tool-calls",
            "content-filter",
            "error",
            undefined,
            "cancelled",
            "provider-special",
        ].entries()) {
            const state = activeState()
            const result = observeTerminalAssistant(
                state,
                [assistant(`a-${String(index).padStart(3, "0")}`, finish)],
                noopLogger,
            )
            assert.equal(result.grade, null, String(finish))
            assert.equal(state.turnBoundaryExit, false, String(finish))
        }
    })

    it("a newer excluded assistant clears an older unconsumed boundary", () => {
        const state = activeState()
        observeTerminalAssistant(state, [assistant("a-001", "stop")], noopLogger)
        assert.equal(state.turnBoundaryExit, true)

        observeTerminalAssistant(
            state,
            [assistant("a-001", "stop"), assistant("a-002", "tool-calls")],
            noopLogger,
        )
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)

        const duplicateExcluded = observeTerminalAssistant(
            state,
            [assistant("a-001", "stop"), assistant("a-002", "tool-calls")],
            noopLogger,
        )
        assert.equal(duplicateExcluded.observed, false)
        assert.equal(state.turnBoundaryExit, false)
    })

    it("newer continuation evidence supersedes a PATH-A-preserved boundary before PATH B", () => {
        const state = activeState()
        observeTerminalAssistant(state, [assistant("a-001", "stop")], noopLogger)

        const baseInput = {
            managementPhaseThreshold: 90,
            overManagementFloor: 40,
            turnBoundaryExit: state.turnBoundaryExit,
            turnBoundaryGeneration: state.turnBoundaryGeneration,
            turnBoundaryVoluntary: state.turnBoundaryVoluntary,
            managementActivityGeneration: state.managementActivityGeneration,
            lastStepHadManagementTool: false,
            lastManagementSucceeded: false,
            stepsSinceManagement: 0,
            sunsetTurns: 6,
            cliManagementOccurred: false,
            executeCompleted: false,
            stagedOpsEmpty: true,
        }
        const pathA = evaluateExitCondition({ ...baseInput, thresholdPct: 95 })
        assert.equal(pathA.shouldExit, false)
        assert.equal(pathA.turnBoundaryConsumed, false)

        const continuation = assistant("a-002", "tool-calls", { parts: [toolPart()] })
        const observed = observeTerminalAssistant(
            state,
            [assistant("a-001", "stop"), continuation],
            noopLogger,
        )
        assert.equal(observed.grade, null)
        assert.equal(observed.liveContinuationTool, true)
        assert.equal(state.lastObservedTerminalAssistantId, "a-002")
        assert.equal(state.turnBoundaryExit, false)

        const below = evaluateExitCondition({
            ...baseInput,
            thresholdPct: 70,
            turnBoundaryExit: state.turnBoundaryExit,
            turnBoundaryGeneration: state.turnBoundaryGeneration,
            turnBoundaryVoluntary: state.turnBoundaryVoluntary,
        })
        assert.equal(below.exitTier, null)
        assert.equal(below.shouldExit, false)
    })

    it("July-18 replay: mid-loop user admission with a live continuation leaves ten staged records intact", () => {
        const state = activeState()
        for (let index = 1; index <= 10; index++) {
            stageOperation(state, {
                tool: "prune",
                callIDs: [`call-${index}`],
                plannedDelta: index,
                origins: new Map(),
            })
        }
        const generationBeforeObservation = state.managementActivityGeneration
        const liveTool = {
            type: "tool",
            callID: "call-live-continuation",
            tool: "read",
            state: { status: "pending", input: { filePath: "pending.txt" } },
        }
        const messages = [
            assistant("a-live", "tool-calls", { parts: [liveTool] }),
            { info: { id: "u-mid-loop", role: "user", time: { created: 2 } }, parts: [] },
        ]

        const result = observeTerminalAssistant(state, messages, noopLogger)
        assert.equal(result.liveContinuationTool, true)
        assert.equal(result.grade, null)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.managementActivityGeneration, generationBeforeObservation)
        assert.equal(state.stagedOps.length, 10)
        assert.deepEqual(
            state.stagedOps.map((operation: any) => operation.seq),
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        )
    })
})

/**
 * CP-029. OpenCode's `Identifier.create()` packs `Date.now() * 0x1000 + counter` into six bytes,
 * keeping only the LOW 36 BITS of the millisecond clock, so ascending ids wrap every 2^36 ms
 * (~795 days). The most recent wrap was 2026-08-14T11:19:55.136Z: post-wrap `msg_000f…` ids sort
 * lexicographically BELOW every id of the preceding cycle (`msg_ff…`), and January-2026 legacy
 * short-format ids (`msg_19bf…`) already sorted below all modern ids.
 *
 * Every assertion below fails under the previous `String(a.id) > String(b.id)` selection. The
 * older suite above cannot discriminate the two implementations: it creates every assistant with
 * the same `time.created`, so max-id and chronological selection agree on all of it.
 */
describe("CP-029 rollover-safe terminal assistant selection", () => {
    // Realistic identifier shapes: `msg_` + 12 hex chars of the packed six-byte counter + suffix.
    const LEGACY_ID = "msg_19bf7c1a800JanLegacySuffix"
    const POST_WRAP_ID = "msg_000f1a2b3c00LmNoPqRsTu"
    const POST_WRAP_LATER_ID = "msg_000f1a2b3d00VwXyZaBcDe"
    const PRE_WRAP_ID = "msg_ffde20dcaffeQXzBI4kt0XM"

    const WRAP_MS = Date.parse("2026-08-14T11:19:55.136Z")
    const BEFORE_WRAP_MS = WRAP_MS - 5 * 60_000
    const AFTER_WRAP_MS = WRAP_MS + 5 * 60_000
    const LEGACY_MS = Date.parse("2026-01-31T18:00:00.000Z")

    it("fixture check: newest ids sort lowest, oldest ids sort highest", () => {
        // If this ever stops holding, every test below silently stops discriminating.
        assert.ok(POST_WRAP_ID < LEGACY_ID)
        assert.ok(LEGACY_ID < PRE_WRAP_ID)
        assert.ok(AFTER_WRAP_MS > LEGACY_MS && AFTER_WRAP_MS > BEFORE_WRAP_MS)
    })

    it("selects the post-wrap assistant over a lexicographically greater pre-wrap one", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [
                assistant(PRE_WRAP_ID, "stop", { created: BEFORE_WRAP_MS }),
                assistant(POST_WRAP_ID, "stop", { created: AFTER_WRAP_MS }),
            ],
            noopLogger,
        )

        assert.equal(result.assistantId, POST_WRAP_ID)
        assert.equal(result.observed, true)
        assert.equal(result.grade, "V")
        assert.equal(state.lastObservedTerminalAssistantId, POST_WRAP_ID)
        assert.equal(state.turnBoundaryExit, true)
    })

    it("selects the post-wrap assistant over a January-2026 legacy short-format id", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [
                assistant(LEGACY_ID, "stop", { created: LEGACY_MS }),
                assistant(POST_WRAP_ID, "unknown", { created: AFTER_WRAP_MS }),
            ],
            noopLogger,
        )

        assert.equal(result.assistantId, POST_WRAP_ID)
        assert.equal(result.grade, "I")
    })

    it("ignores array position: newest first, older last, across all three id eras", () => {
        const state = activeState()
        const result = observeTerminalAssistant(
            state,
            [
                assistant(POST_WRAP_ID, "stop", { created: AFTER_WRAP_MS }),
                assistant(PRE_WRAP_ID, "stop", { created: BEFORE_WRAP_MS }),
                assistant(LEGACY_ID, "stop", { created: LEGACY_MS }),
            ],
            noopLogger,
        )

        assert.equal(result.assistantId, POST_WRAP_ID)
    })

    it("breaks a same-millisecond tie by raw id order, not locale collation", () => {
        // "msg_000f1a2b3c00…" vs "msg_000f1a2b3d00…" at one instant: raw `>` picks 3d00.
        const state = activeState()
        assert.equal(
            observeTerminalAssistant(
                state,
                [
                    assistant(POST_WRAP_LATER_ID, "stop", { created: AFTER_WRAP_MS }),
                    assistant(POST_WRAP_ID, "stop", { created: AFTER_WRAP_MS }),
                ],
                noopLogger,
            ).assistantId,
            POST_WRAP_LATER_ID,
        )

        // Case-differing suffixes at one instant: raw order and `localeCompare` DISAGREE.
        // Raw: "…Qk" < "…qK" (U+0051 < U+0071) → "…qK" wins. localeCompare returns 1 for the
        // same pair and would select "…Qk". Asserting the raw winner pins the comparator.
        const upper = "msg_000f1a2b3c00Qk"
        const lower = "msg_000f1a2b3c00qK"
        assert.ok(upper < lower)
        assert.equal(upper.localeCompare(lower), 1)
        assert.equal(
            observeTerminalAssistant(
                activeState(),
                [
                    assistant(upper, "stop", { created: AFTER_WRAP_MS }),
                    assistant(lower, "stop", { created: AFTER_WRAP_MS }),
                ],
                noopLogger,
            ).assistantId,
            lower,
        )
    })

    it("falls back to raw id when either timestamp is missing or non-finite", () => {
        // Matches OpenCode's comparator exactly: no finite pair, no chronological claim.
        // `time: {}` covers the missing case; NaN covers the case a `typeof` guard alone misses.
        const missing = { info: { id: PRE_WRAP_ID, role: "assistant", time: {} }, parts: [] } as any
        const notFinite = {
            info: { id: POST_WRAP_ID, role: "assistant", time: { created: Number.NaN } },
            parts: [],
        } as any

        assert.equal(
            observeTerminalAssistant(activeState(), [missing, notFinite], noopLogger).assistantId,
            PRE_WRAP_ID,
        )
        assert.equal(
            observeTerminalAssistant(
                activeState(),
                [notFinite, assistant(PRE_WRAP_ID, "stop", { created: AFTER_WRAP_MS })],
                noopLogger,
            ).assistantId,
            PRE_WRAP_ID,
        )
    })

    it("observes the post-wrap assistant exactly once and never re-arms on the stale pre-wrap id", () => {
        const state = activeState()
        const messages = [
            assistant(PRE_WRAP_ID, "stop", { created: BEFORE_WRAP_MS }),
            assistant(POST_WRAP_ID, "stop", { created: AFTER_WRAP_MS }),
        ]

        const first = observeTerminalAssistant(state, messages, noopLogger)
        assert.equal(first.observed, true)
        assert.equal(first.assistantId, POST_WRAP_ID)
        assert.equal(state.turnBoundaryGeneration, 7)

        state.turnBoundaryExit = false
        state.turnBoundaryGeneration = null
        const duplicate = observeTerminalAssistant(state, messages, noopLogger)
        assert.equal(duplicate.observed, false)
        assert.equal(duplicate.assistantId, POST_WRAP_ID)
        assert.equal(duplicate.grade, null)
        assert.equal(state.lastObservedTerminalAssistantId, POST_WRAP_ID)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)

        // A genuinely newer post-wrap assistant is still observed after the duplicate.
        const next = observeTerminalAssistant(
            state,
            [...messages, assistant(POST_WRAP_LATER_ID, "stop", { created: AFTER_WRAP_MS + 1000 })],
            noopLogger,
        )
        assert.equal(next.observed, true)
        assert.equal(next.assistantId, POST_WRAP_LATER_ID)
        assert.equal(state.turnBoundaryExit, true)
    })
})

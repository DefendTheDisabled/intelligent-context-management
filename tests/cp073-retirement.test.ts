import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { NO_USAGE_READING_MESSAGE } from "../lib/commands/context-status.js"
import { handleReset } from "../lib/commands/reset.js"
import { observeTerminalAssistant, updateContextUsage } from "../lib/hooks.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { endResetElevation, decideResetEndPhase } from "../lib/messages/reset-carrier.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { renderResetPrompt, renderSystemPrompt } from "../lib/prompts/index.js"
import { SYSTEM } from "../lib/prompts/_codegen/system.generated.js"
import { RESET } from "../lib/prompts/_codegen/reset.generated.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import {
    beforeCp073,
    CP073_PROVENANCE,
    CP073_RESET_ELIGIBILITY,
    CP073_STANDARD_CLOSE,
} from "./cp073-prompt-fences.js"
import { beforeCp077, CP077_PROVENANCE } from "./cp077-prompt-fences.js"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const read = (rel: string): string =>
    readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replaceAll("\r\n", "\n")
const payload = (text: string): string => text.replace(/^<!--[^\n]*-->\n/, "")
const log: any = { info() {}, debug() {}, warn() {}, error() {} }
let serial = 0

function fixture(mode: "optimize" | "cyclic" | "compact", managementPhase = 90) {
    const config = deepCloneConfig(defaultConfig)
    config.compactionAuto = false
    config.contextAwareness.mode = mode
    config.contextAwareness.thresholds = { advisory: 0, managementPhase, critical: 0 }
    config.contextAwareness.accumulationInterval = { cyclic: 0, optimize: 0, compact: 0 }
    const state = createTestSessionState() as any
    state.sessionId = `ses_cp073_${++serial}`
    state.agentName = "test-agent"
    state.resolvedMode = mode
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.contextAwareness.lastTokenCount = 900_000
    state.contextAwareness.lastTokenCountProvenance = "measured"
    return { state, config }
}

const reading = (id: string, count: number, finish = "tool-calls"): any => ({
    info: {
        id,
        role: "assistant",
        finish,
        time: { created: 100 },
        tokens: { input: count - 1, output: 1, cache: { read: 0, write: 0 }, reasoning: 0 },
    },
    parts: [],
})
const shownText = (messages: any[]): string =>
    messages.flatMap((message) => message.parts.map((part: any) => part.text ?? "")).join("\n")

describe("CP-ctx-073: real entry → reconciliation → injection", () => {
    for (const mode of ["optimize", "cyclic"] as const) {
        for (const threshold of [0, 90]) {
            for (const closer of ["none", "terminal", "sunset"] as const) {
                it(`${mode}, capacity ${threshold}, large→small, ${closer}`, async () => {
                    const { state, config } = fixture(mode, threshold)
                    const entry = await handleInitManagement({
                        state,
                        config,
                        logger: log,
                        client: {},
                        sessionId: state.sessionId,
                        messages: [],
                    })
                    assert.equal(entry.success, true)
                    assert.equal(entry.message, "Management phase initiated.")
                    assert.equal(state.phaseReason, "optimization-checkpoint")
                    assert.equal(Object.hasOwn(state, "managementEntryTokenCount"), false)
                    // Mark an already-presented entry, not an unseen stored-notice lifetime.
                    state.managementPhaseActiveLastStep = true
                    const messages = [
                        {
                            info: {
                                id: "u-work",
                                sessionID: state.sessionId,
                                role: "user",
                                agent: "test-agent",
                                model: { providerID: "test", modelID: "test-model" },
                                time: { created: 1 },
                            },
                            parts: [{ type: "text", text: "ordinary work" }],
                        },
                        reading("a-small", 10_000, closer === "terminal" ? "stop" : "tool-calls"),
                    ]
                    if (closer === "terminal") {
                        assert.equal(observeTerminalAssistant(state, messages, log).grade, "V")
                    }
                    if (closer === "sunset") state.stepsSinceManagement = 5
                    updateContextUsage(state, config, log, messages, new Set(), false)
                    assert.equal(
                        state.contextAwareness.lastTokenCount,
                        10_000,
                        "real reading reconciled",
                    )
                    assert.equal(
                        state.lastExitTier,
                        closer === "terminal" ? 2 : closer === "sunset" ? 3 : null,
                    )
                    insertManagementContext(state, config, log, messages)
                    assert.equal(
                        state.contextAwareness.managementPhaseActive,
                        closer === "none",
                        "token reduction alone cannot close; genuine terminal/sunset still can",
                    )
                    assert.equal(state.cooldownPending, false)
                    assert.equal(
                        state.initManagementUsedThisEpoch,
                        true,
                        "entry opportunity stays spent",
                    )
                    assert.doesNotMatch(shownText(messages), /retention floor|over-managed/)
                    if (closer === "none") {
                        assert.match(
                            shownText(messages),
                            /MANAGEMENT PHASE/,
                            "a live carrier rendered",
                        )
                        assert.doesNotMatch(
                            shownText(messages),
                            /Management phase closed|Management complete/,
                        )
                    } else
                        assert.match(
                            shownText(messages),
                            /Management phase closed — no management this cycle/,
                        )
                })
            }
        }
    }

    for (const mode of ["optimize", "cyclic", "compact"] as const) {
        for (const count of [null, 0, 500_000]) {
            it(`${mode} entry diagnostic distinguishes ${count} from unavailable`, async () => {
                const { state, config } = fixture(mode)
                state.contextAwareness.lastTokenCount = count
                const result = await handleInitManagement({
                    state,
                    config,
                    logger: log,
                    client: {},
                    sessionId: state.sessionId,
                    messages: [],
                })
                assert.equal(result.success, true)
                assert.equal(
                    result.message,
                    count === null
                        ? `Management phase initiated. ${NO_USAGE_READING_MESSAGE}`
                        : "Management phase initiated.",
                )
                assert.doesNotMatch(result.message, /floor/i)
            })
        }
    }
})

describe("CP-ctx-073: existing queue projection branches, without advice", () => {
    for (const mode of ["optimize", "cyclic", "compact"] as const) {
        it(`${mode}: exact projection, current-only, unavailable and known-zero`, async () => {
            const { state, config } = fixture(mode)
            // Establish the 900K entry through the real handler. Reinstating the old entry
            // capture and advisory would have a 450K basis, not an inactive zero-entry fixture.
            const entry = await handleInitManagement({
                state,
                config,
                logger: log,
                client: {},
                sessionId: state.sessionId,
                messages: [],
            })
            assert.equal(entry.success, true)
            stageOperation(state, {
                tool: "prune",
                callIDs: ["large"],
                plannedDelta: 300_000,
                origins: new Map(),
            })
            const total = "Queue: 1 operation, ~300.0K planned."
            state.contextAwareness.lastTokenCount = 800_000
            assert.deepEqual(buildQueuedProjectionLines(state, config), [
                total,
                "Projected after execution: ~50% (~500.0K before model input limit) — currently ~80%.",
            ])
            state.contextAwareness.lastTokenCount = 500_000
            assert.deepEqual(buildQueuedProjectionLines(state, config), [
                total,
                "Projected after execution: ~20% (~800.0K before model input limit) — currently ~50%.",
            ])
            state.nextRequestEstimate = {
                count: 600_000,
                currency: "projection",
                requiresPValuation: true,
                imageMediaTokens: 0,
            }
            assert.deepEqual(buildQueuedProjectionLines(state, config), [
                total,
                "Currently: ~60% (~400.0K before model input limit).",
            ])
            state.nextRequestEstimate = null
            state.contextAwareness.lastTokenCount = null
            assert.deepEqual(buildQueuedProjectionLines(state, config), [total])
            state.contextAwareness.lastTokenCount = 0
            assert.deepEqual(buildQueuedProjectionLines(state, config), [
                total,
                "Projected after execution: ~0% (~1000.0K before model input limit) — currently ~0%.",
            ])
            state.modelContextLimit = 0
            assert.deepEqual(buildQueuedProjectionLines(state, config), [total])
        })
    }
})

describe("CP-ctx-073: reset retarget identity survives removal of its number", () => {
    for (const preexisting of [false, true]) {
        it(`carrier loss, preexisting phase=${preexisting}, reason=null`, async () => {
            const { state, config } = fixture("optimize")
            state.contextAwareness.lastTokenCount = 10_000
            state.capacityManagementOccurred = true
            state.contextAwareness.managementPhaseActive = preexisting
            state.phaseReason = null
            const result = await handleReset({
                state,
                config,
                logger: log,
                client: {},
                sessionId: state.sessionId,
                messages: [],
                invoker: {
                    kind: "tool-call",
                    messageId: "a-reset",
                    partId: "p-reset",
                    callId: "c-reset",
                },
            })
            assert.equal(result.success, true)
            assert.equal(
                result.message,
                "In-session reset initiated. Outputs under tool-name or step protection are now eligible; all other rules unchanged. Review your context and plan before staging; `execute-management` applies the queue.",
            )
            assert.deepEqual(
                state.resetCarrier.retargetedPhase,
                preexisting ? { reason: null } : null,
            )
            endResetElevation(state, "protocol-not-presented", log)
            assert.equal(
                decideResetEndPhase(state, config, log),
                preexisting ? "restored" : "closing",
            )
            assert.equal(state.resetActive, false)
            assert.equal(state.allPromoted, false)
            assert.equal(state.cooldownPending, !preexisting)
            assert.equal(state.phaseReason, preexisting ? null : "in-session-reset")
        })
    }
})

describe("CP-ctx-073: current prompt contract independently of historical inverses", () => {
    for (const [file, generated, fence] of [
        ["lib/prompts/system.md", SYSTEM, CP073_STANDARD_CLOSE],
        ["lib/prompts/reset.md", RESET, CP073_RESET_ELIGIBILITY],
    ] as const) {
        it(`${file}: exact base edit, latest provenance and actual generated parity`, () => {
            const source = read(file)
            assert.match(source.split("\n")[0], file.endsWith("system.md") ? CP077_PROVENANCE : CP073_PROVENANCE)
            const current = payload(source)
            const base = spawnSync("git", ["show", `2f53cbf:${file}`], {
                cwd: ROOT,
                encoding: "utf8",
            })
            assert.equal(base.status, 0, base.stderr)
            const previous = payload(base.stdout.replaceAll("\r\n", "\n"))
            assert.equal(previous.split(fence.current).length - 1, 1)
            assert.equal(
                beforeCp077(current),
                previous.replace(fence.current, () => fence.proposed),
            )
            assert.equal(generated, current, "direct parity: no historical normalization")
            assert.equal(current.split(fence.proposed).length - 1, 1)
            assert.ok(!current.includes(fence.current), "missed removal fails before normalization")
            assert.equal(beforeCp073(current), previous)
            const confusable = fence.proposed.replace(" ", "  ")
            assert.equal(
                beforeCp073(confusable),
                confusable,
                "inverse is exact, not a loose eraser",
            )
        })
    }
    it("all rendered modes and reset omit the floor; mode bodies and independent bounds survive", () => {
        for (const mode of ["optimize", "cyclic", "compact"]) {
            const prompt = renderSystemPrompt({
                distill: true,
                compress: true,
                prune: true,
                modeOptimize: mode === "optimize",
                modeCompact: mode === "compact",
                contextAwareness: true,
                promotionEnabled: true,
            })
            assert.doesNotMatch(prompt, /half of what it held|retention floor|over-managed/)
            if (mode !== "compact") assert.ok(prompt.includes(CP073_STANDARD_CLOSE.proposed))
            else assert.match(prompt, /including an empty one/)
        }
        const reset = renderResetPrompt()
        assert.ok(reset.includes(CP073_RESET_ELIGIBILITY.proposed))
        assert.doesNotMatch(reset, /retention floor/)
        assert.match(reset, /Nothing you release is indexed for retrieval\s+automatically/)
    })
})
